"""Chief of Staff (secretary / Humphrey BOT) team management & cloud health-check agent."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import yaml
from dotenv import load_dotenv

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from shared.llm import generate_text, has_api_key  # noqa: E402
from shared.notify import send_notification  # noqa: E402
from shared.state import StateStore  # noqa: E402

load_dotenv(REPO_ROOT / ".env")

AGENT_DIR = Path(__file__).resolve().parent
RAW_DIR = REPO_ROOT / "data" / "raw" / "secretary"
CN_TZ = timezone(timedelta(hours=8))
USER_AGENT = "Humphrey-BOT-HealthCheck/1.0 (+https://github.com)"

_GITHUB_REMOTE_RE = re.compile(
    r"(?:github\.com[:/])([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$",
    re.IGNORECASE,
)


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _render_placeholders(text: str) -> str:
    """Replace template placeholders when running from *.example.* in public cloud repos."""
    replacements = {
        "{{SECRETARY_NAME}}": (os.getenv("SECRETARY_DISPLAY_NAME") or "Humphrey BOT").strip(),
        "{{INTEL_NAME}}": (os.getenv("INTEL_DISPLAY_NAME") or "Hermes BOT").strip(),
        "{{FINANCE_NAME}}": (os.getenv("FINANCE_DISPLAY_NAME") or "Keynes BOT").strip(),
        "{{MAILCAL_NAME}}": (os.getenv("MAILCAL_DISPLAY_NAME") or "Bernard BOT").strip(),
        "{{RESEARCH_NAME}}": (os.getenv("RESEARCH_DISPLAY_NAME") or "Mendel BOT").strip(),
    }
    rendered = text
    for placeholder, value in replacements.items():
        rendered = rendered.replace(placeholder, value)
    return rendered


def load_config() -> dict[str, Any]:
    """Load secretary team configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    return yaml.safe_load(_render_placeholders(cfg_path.read_text(encoding="utf-8")))


def load_prompt() -> str:
    """Load secretary system prompt (falling back to prompt.example.md)."""
    prompt_path = AGENT_DIR / "prompt.md"
    if not prompt_path.exists():
        prompt_path = AGENT_DIR / "prompt.example.md"
    return _render_placeholders(prompt_path.read_text(encoding="utf-8")).strip()


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_cn_dt(dt_utc: datetime | None) -> str:
    if dt_utc is None:
        return "无"
    return dt_utc.astimezone(CN_TZ).strftime("%Y-%m-%d %H:%M")


def _format_mtime(path: Path) -> str:
    """Format file modification time in UTC+8."""
    dt = datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).astimezone(CN_TZ)
    return dt.strftime("%Y-%m-%d %H:%M")


def _count_seen(state_path: Path) -> int:
    """Return the number of tracked deduplication IDs in a state JSON file."""
    if not state_path.exists():
        return 0
    raw = state_path.read_text(encoding="utf-8").strip()
    if not raw:
        return 0
    data = json.loads(raw)
    seen = data.get("seen", {})
    return len(seen) if isinstance(seen, dict) else 0


def _latest_raw_dump(raw_dir: Path) -> Path | None:
    """Find the most recent JSON dump in a raw data directory."""
    if not raw_dir.exists():
        return None
    json_files = [
        p
        for p in raw_dir.iterdir()
        if p.is_file() and p.suffix == ".json" and p.name != "articles_excerpt.json"
    ]
    if not json_files:
        return None
    return max(json_files, key=lambda p: p.stat().st_mtime)


def _check_file_or_example(rel_path: str) -> str:
    """Return 'ok', 'template', or 'missing' for a config/prompt file."""
    if not rel_path:
        return "missing"
    target = REPO_ROOT / rel_path
    if target.exists():
        return "ok"
    example = target.with_name(f"{target.stem}.example{target.suffix}")
    if example.exists():
        return "template"
    return "missing"


def resolve_github_repo(config: dict[str, Any]) -> str:
    """Resolve owner/repo from env, config, or local git remote."""
    env_repo = (os.getenv("GITHUB_REPOSITORY") or "").strip()
    if env_repo and "/" in env_repo:
        return env_repo

    cfg_repo = str(config.get("github_actions", {}).get("repo", "")).strip()
    if cfg_repo and "/" in cfg_repo:
        return cfg_repo

    try:
        proc = subprocess.run(
            ["git", "-C", str(REPO_ROOT), "remote", "get-url", "origin"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=5,
        )
        if proc.returncode == 0:
            match = _GITHUB_REMOTE_RE.search(proc.stdout.strip())
            if match:
                return match.group(1)
    except Exception:
        pass
    return ""


def _github_headers() -> dict[str, str]:
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
    }
    token = (os.getenv("GITHUB_TOKEN") or "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return headers


def _inspect_failed_job_detail(
    client: httpx.Client, repo: str, run_id: int
) -> dict[str, Any]:
    """Fetch failed step name, duration, and direct job URL for a failed run."""
    url = f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/jobs"
    try:
        resp = client.get(url)
        resp.raise_for_status()
        jobs = resp.json().get("jobs") or []
    except Exception:
        return {}

    for job in jobs:
        if job.get("conclusion") == "failure":
            failed_step_name = ""
            duration_sec: int | None = None
            for step in job.get("steps") or []:
                if step.get("conclusion") == "failure":
                    failed_step_name = f"Step {step.get('number')}: {step.get('name')}"
                    st = _parse_iso_utc(step.get("started_at"))
                    ed = _parse_iso_utc(step.get("completed_at"))
                    if st and ed:
                        duration_sec = max(0, int((ed - st).total_seconds()))
                    break
            hint = ""
            if duration_sec is not None and duration_sec <= 3:
                hint = "启动 1~3 秒内即退出，高度疑似 GitHub Secrets 缺失/未配置或 GEMINI_MODEL 不可用。"
            return {
                "job_name": job.get("name") or "",
                "job_url": job.get("html_url") or "",
                "failed_step": failed_step_name or "未知步骤",
                "duration_sec": duration_sec,
                "hint": hint,
            }
    return {}


def inspect_member_cloud(
    client: httpx.Client,
    repo: str,
    member: dict[str, Any],
    default_stale_hours: int,
    now_utc: datetime,
) -> dict[str, Any]:
    """Inspect recent GitHub Actions workflow runs for one team member."""
    workflow_file = str(member.get("workflow", "")).strip()
    cloud_scheduled = bool(member.get("cloud_scheduled", False))
    workflow_path = REPO_ROOT / ".github" / "workflows" / workflow_file if workflow_file else None
    workflow_exists = bool(workflow_path and workflow_path.exists())

    if not cloud_scheduled:
        return {
            "cloud_scheduled": False,
            "workflow": workflow_file or "无",
            "workflow_exists": workflow_exists,
            "health": "local_only",
            "summary": "仅本地调度（云端不设定时任务）",
        }

    if not workflow_file or not workflow_exists:
        return {
            "cloud_scheduled": True,
            "workflow": workflow_file or "未登记",
            "workflow_exists": False,
            "health": "unhealthy",
            "summary": f"缺少 GitHub Actions 配置文件 .github/workflows/{workflow_file}",
        }

    url = f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_file}/runs"
    try:
        resp = client.get(url, params={"per_page": 5})
        resp.raise_for_status()
        runs = resp.json().get("workflow_runs") or []
    except Exception as exc:
        return {
            "cloud_scheduled": True,
            "workflow": workflow_file,
            "workflow_exists": True,
            "health": "unknown",
            "summary": f"无法查询 GitHub Actions API: {exc}",
        }

    if not runs:
        return {
            "cloud_scheduled": True,
            "workflow": workflow_file,
            "workflow_exists": True,
            "health": "unhealthy",
            "consecutive_failures": 0,
            "summary": "尚未在 GitHub Actions 上产生任何运行记录",
        }

    latest = runs[0]
    latest_run_id = int(latest.get("id", 0))
    latest_status = str(latest.get("status", ""))
    latest_conclusion = str(latest.get("conclusion") or latest_status)
    latest_created = _parse_iso_utc(latest.get("created_at"))
    latest_url = str(latest.get("html_url", ""))

    completed_runs = [r for r in runs if r.get("status") == "completed"]
    consecutive_failures = 0
    for r in completed_runs:
        if r.get("conclusion") == "success":
            break
        consecutive_failures += 1

    last_success = next((r for r in completed_runs if r.get("conclusion") == "success"), None)
    last_success_dt = _parse_iso_utc(last_success.get("created_at")) if last_success else None
    hours_since_success = (
        round((now_utc - last_success_dt).total_seconds() / 3600, 1) if last_success_dt else None
    )
    stale_hours = int(member.get("stale_hours", default_stale_hours))

    is_failed = bool(completed_runs and completed_runs[0].get("conclusion") != "success")
    is_stale = (hours_since_success is None) or (hours_since_success > stale_hours)

    failure_detail: dict[str, Any] = {}
    if is_failed and completed_runs:
        failed_run_id = int(completed_runs[0].get("id", 0))
        if failed_run_id:
            failure_detail = _inspect_failed_job_detail(client, repo=repo, run_id=failed_run_id)

    if is_failed:
        health = "unhealthy"
        step_text = failure_detail.get("failed_step") or "未知步骤"
        dur = failure_detail.get("duration_sec")
        dur_text = f" ({dur}s)" if dur is not None else ""
        summary = f"最近连续失败 {consecutive_failures} 次 | 卡在 {step_text}{dur_text}"
    elif is_stale:
        health = "unhealthy"
        summary = f"超过 {stale_hours} 小时未有成功运行（最近成功: {_format_cn_dt(last_success_dt)}）"
    else:
        health = "healthy"
        summary = f"正常运行（最近成功: {_format_cn_dt(last_success_dt)}）"

    return {
        "cloud_scheduled": True,
        "workflow": workflow_file,
        "workflow_exists": True,
        "health": health,
        "latest_run_id": latest_run_id,
        "latest_status": latest_status,
        "latest_conclusion": latest_conclusion,
        "latest_created_at_cn": _format_cn_dt(latest_created),
        "latest_url": failure_detail.get("job_url") or latest_url,
        "consecutive_failures": consecutive_failures,
        "last_success_at_cn": _format_cn_dt(last_success_dt),
        "hours_since_success": hours_since_success,
        "failure_detail": failure_detail,
        "summary": summary,
    }


def inspect_member(member: dict[str, Any]) -> dict[str, Any]:
    """Inspect local files and latest artifacts for a registered team member."""
    state_path = REPO_ROOT / str(member.get("state_path", ""))
    raw_dir = REPO_ROOT / str(member.get("raw_dir", ""))
    briefing_path = REPO_ROOT / str(member.get("briefing_path", ""))

    latest_raw = _latest_raw_dump(raw_dir)
    config_state = _check_file_or_example(str(member.get("config_path", "")))
    prompt_state = _check_file_or_example(str(member.get("prompt_path", "")))

    return {
        "name": str(member.get("name", "")),
        "display_name": str(member.get("display_name", member.get("name", ""))),
        "department": str(member.get("department", "")),
        "enabled": bool(member.get("enabled", True)),
        "reports_directly": bool(member.get("reports_directly", True)),
        "schedule": str(member.get("schedule", "未设置")),
        "workflow": str(member.get("workflow", "")),
        "cloud_scheduled": bool(member.get("cloud_scheduled", False)),
        "config_state": config_state,
        "prompt_state": prompt_state,
        "config_ok": config_state in {"ok", "template"},
        "prompt_ok": prompt_state in {"ok", "template"},
        "seen_count": _count_seen(state_path),
        "latest_raw": f"{latest_raw.name} ({_format_mtime(latest_raw)})" if latest_raw else "无",
        "latest_briefing": _format_mtime(briefing_path) if briefing_path.exists() else "无",
    }


def run_health_inspection(config: dict[str, Any], check_cloud: bool = True) -> dict[str, Any]:
    """Run local + optional GitHub Actions cloud health inspection across all members."""
    now_utc = datetime.now(timezone.utc)
    now_cn = now_utc.astimezone(CN_TZ)
    gh_cfg = config.get("github_actions", {})
    cloud_enabled = check_cloud and bool(gh_cfg.get("enabled", True))
    repo = resolve_github_repo(config) if cloud_enabled else ""
    default_stale_hours = int(gh_cfg.get("stale_hours_default", 36))

    memory_state = _check_file_or_example(str(config.get("memory_file", "data/memory/preferences.md")))
    feedback_state = _check_file_or_example(str(config.get("feedback_file", "data/memory/feedback_log.md")))
    prompt_state = _check_file_or_example("agents/secretary/prompt.md")

    members_report: list[dict[str, Any]] = []
    client: httpx.Client | None = None
    if cloud_enabled and repo:
        client = httpx.Client(timeout=15.0, headers=_github_headers(), follow_redirects=True)

    try:
        for member in config.get("team_members", []):
            info = inspect_member(member)
            if client is not None:
                cloud_info = inspect_member_cloud(
                    client=client,
                    repo=repo,
                    member=member,
                    default_stale_hours=default_stale_hours,
                    now_utc=now_utc,
                )
            elif not info["cloud_scheduled"]:
                cloud_info = {
                    "cloud_scheduled": False,
                    "workflow": info["workflow"] or "无",
                    "health": "local_only",
                    "summary": "仅本地调度（云端不设定时任务）",
                }
            else:
                reason = "已跳过云端检查 (--no-cloud)" if not check_cloud else "未解析到 GitHub 仓库地址"
                cloud_info = {
                    "cloud_scheduled": True,
                    "workflow": info["workflow"] or "未登记",
                    "health": "unknown",
                    "summary": reason,
                }
            info["cloud"] = cloud_info
            members_report.append(info)
    finally:
        if client is not None:
            client.close()

    unhealthy = [
        m for m in members_report if m["enabled"] and m["cloud"].get("health") == "unhealthy"
    ]
    unknown = [
        m for m in members_report if m["enabled"] and m["cloud"].get("health") == "unknown"
    ]

    return {
        "checked_at_cn": now_cn.strftime("%Y-%m-%d %H:%M"),
        "date_cn": now_cn.strftime("%Y-%m-%d"),
        "repo": repo,
        "memory_state": memory_state,
        "feedback_state": feedback_state,
        "prompt_state": prompt_state,
        "members": members_report,
        "unhealthy_count": len(unhealthy),
        "unknown_count": len(unknown),
        "all_cloud_healthy": len(unhealthy) == 0 and len(unknown) == 0,
    }


def save_raw_health(payload: dict[str, Any]) -> Path:
    """Persist raw health inspection snapshot to data/raw/secretary/."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    latest_path = RAW_DIR / "latest_health.json"
    latest_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return latest_path


def print_console_status(config: dict[str, Any], report: dict[str, Any], dry_run: bool) -> None:
    """Print concise status overview to stdout."""
    display_name = str(config.get("agent", {}).get("display_name", "Humphrey BOT"))
    prefix = "[DRY-RUN] " if dry_run else ""
    print(f"{prefix}=== {display_name} 个人秘书团队管理巡检 ({report['checked_at_cn']} UTC+8) ===")
    if report["repo"]:
        print(f"GitHub 仓库: {report['repo']}")
    print(
        f"团队底座: 记忆本={report['memory_state'].upper()} | "
        f"反馈本={report['feedback_state'].upper()} | "
        f"秘书长规范={report['prompt_state'].upper()}"
    )
    print(
        f"云端健康总览: 异常 {report['unhealthy_count']} 名 | "
        f"未知 {report['unknown_count']} 名 | "
        f"已登记专员 {len(report['members'])} 名"
    )

    for info in report["members"]:
        mode = "直报本人" if info["reports_directly"] else "汇总汇报"
        status = "启用" if info["enabled"] else "停用"
        cfg_health = "OK" if (info["config_ok"] and info["prompt_ok"]) else "ERR"
        cloud = info["cloud"]
        cloud_tag = str(cloud.get("health", "unknown")).upper()
        print(
            f"\n- {info['display_name']} ({info['department']} / {info['name']})\n"
            f"  状态: {status} | 本地配置: {cfg_health} | 汇报模式: {mode} | 排期: {info['schedule']}\n"
            f"  云端 Action [{cloud_tag}] ({cloud.get('workflow', '无')}): {cloud.get('summary', '')}"
        )
        if cloud.get("latest_url"):
            print(f"  最近运行链接: {cloud['latest_url']}")
        if cloud.get("failure_detail", {}).get("hint"):
            print(f"  诊断提示: {cloud['failure_detail']['hint']}")
        print(
            f"  本地状态: 已去重 {info['seen_count']} 条 | "
            f"最近抓取: {info['latest_raw']} | 最近简报: {info['latest_briefing']}"
        )


def build_deterministic_report(config: dict[str, Any], report: dict[str, Any]) -> str:
    """Build a clear, reliable Markdown health briefing without requiring an LLM."""
    display_name = str(config.get("agent", {}).get("display_name", "Humphrey BOT"))
    unhealthy = [m for m in report["members"] if m["enabled"] and m["cloud"].get("health") == "unhealthy"]
    healthy = [m for m in report["members"] if m["enabled"] and m["cloud"].get("health") == "healthy"]
    local_only = [m for m in report["members"] if m["enabled"] and m["cloud"].get("health") == "local_only"]

    headline = (
        f"## {display_name} 团队健康告警（{len(unhealthy)} 个云端专员异常）"
        if unhealthy
        else f"## {display_name} 团队健康巡检简报（全员正常）"
    )
    lines = [
        headline,
        f"- 巡检时间：{report['checked_at_cn']} (UTC+8)",
        f"- 监控仓库：`{report['repo'] or '未配置'}`",
        f"- 状态概览：异常 **{len(unhealthy)}** 名 / 正常 **{len(healthy)}** 名 / 本地运行 **{len(local_only)}** 名",
        "",
    ]

    if unhealthy:
        lines.append("### 异常专员与故障定位")
        for m in unhealthy:
            c = m["cloud"]
            detail = c.get("failure_detail") or {}
            lines.append(f"- **{m['display_name']}（{m['department']} / `{c.get('workflow', '')}`）**")
            lines.append(f"  - 状态：{c.get('summary', '异常')}")
            if c.get("latest_created_at_cn"):
                lines.append(f"  - 最近触发：{c['latest_created_at_cn']} (UTC+8)")
            if detail.get("hint"):
                lines.append(f"  - 初步诊断：{detail['hint']}")
            if c.get("latest_url"):
                lines.append(f"  - 故障日志：[查看 GitHub Actions Job]({c['latest_url']})")
        lines.extend(
            [
                "",
                "### 建议优先排查清单",
                "- 前往 GitHub 仓库 **Settings → Secrets and variables → Actions**，确认以下 Secrets 已配置且无多余空格：",
                "  - 共用：`GEMINI_API_KEY`、`GMAIL_USER`、`GMAIL_APP_PASSWORD`、`GMAIL_TO`",
                "  - 日程邮箱部 (`mailcal`) 专用：`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET`、`GOOGLE_REFRESH_TOKEN`",
                "- 若 Secrets 均已就绪，请点开上方故障日志链接核对具体报错，或在本地运行 `--dry-run` 复现。",
                "",
            ]
        )

    lines.append("### 团队全员状态一览")
    for m in report["members"]:
        c = m["cloud"]
        tag = str(c.get("health", "unknown")).upper()
        lines.append(
            f"- **{m['display_name']}**（{m['department']}）：`{tag}` — {c.get('summary', '')}（排期：{m['schedule']}）"
        )

    return "\n".join(lines).strip()


def compose_briefing(config: dict[str, Any], report: dict[str, Any]) -> str:
    """Compose Markdown report; optionally prepend a concise Humphrey note via Gemini."""
    base_md = build_deterministic_report(config=config, report=report)
    if not has_api_key():
        return base_md

    try:
        system_prompt = load_prompt()
        compact_summary = {
            "checked_at_cn": report["checked_at_cn"],
            "unhealthy_count": report["unhealthy_count"],
            "members": [
                {
                    "display_name": m["display_name"],
                    "department": m["department"],
                    "health": m["cloud"].get("health"),
                    "summary": m["cloud"].get("summary"),
                    "hint": (m["cloud"].get("failure_detail") or {}).get("hint", ""),
                }
                for m in report["members"]
            ],
        }
        user_prompt = (
            "以下是本次团队云端健康巡检的结构化结果。请你以秘书长身份写一段极简短的开场批注（2~3 句话，总字数不超过 120 字）：\n"
            "1. 直接点明当前团队是否健康、有哪几位专员异常；\n"
            "2. 给出一句最核心的处置建议；\n"
            "3. 不要重复列举完整表格，不要使用任何 Markdown 标题。\n\n"
            + json.dumps(compact_summary, ensure_ascii=False)
        )
        opening = generate_text(
            prompt=user_prompt,
            system_instruction=system_prompt,
            temperature=0.3,
            max_output_tokens=200,
        )
        if opening:
            return f"{opening.strip()}\n\n---\n\n{base_md}"
    except Exception as exc:
        print(f"[WARN] Gemini note skipped (fallback to deterministic report): {exc}", file=sys.stderr)

    return base_md


def _alert_fingerprints(report: dict[str, Any]) -> list[str]:
    """Build deduplication keys for currently unhealthy cloud workflows."""
    keys: list[str] = []
    for m in report["members"]:
        c = m["cloud"]
        if m["enabled"] and c.get("health") == "unhealthy":
            run_id = c.get("latest_run_id") or report["date_cn"]
            fails = c.get("consecutive_failures") or 0
            keys.append(f"alert:{m['name']}:{run_id}:{fails}")
    return keys


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Humphrey BOT team management and cloud health checker.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Inspect team status and preview alert report without sending email or updating state.",
    )
    parser.add_argument(
        "--status",
        action="store_true",
        help="Print current local & cloud status of all registered department agents and exit.",
    )
    parser.add_argument(
        "--always-notify",
        action="store_true",
        help="Send health briefing email even when all cloud agents are healthy.",
    )
    parser.add_argument(
        "--no-cloud",
        action="store_true",
        help="Skip GitHub Actions API calls and inspect local files only.",
    )
    return parser.parse_args()


def main() -> int:
    _configure_stdio()
    args = parse_args()
    config = load_config()

    report = run_health_inspection(config=config, check_cloud=not args.no_cloud)
    raw_path = save_raw_health(report)
    print_console_status(config=config, report=report, dry_run=args.dry_run)
    print(f"\n[INFO] Health snapshot saved to: {raw_path}")

    if args.status:
        return 0

    gh_cfg = config.get("github_actions", {})
    alert_on_failure = bool(gh_cfg.get("alert_on_failure", True))
    alert_only_unhealthy = bool(gh_cfg.get("alert_only_when_unhealthy", True))
    has_unhealthy = report["unhealthy_count"] > 0

    should_notify = args.always_notify or (not alert_only_unhealthy) or (alert_on_failure and has_unhealthy)
    if not should_notify:
        print("[INFO] All monitored cloud agents are healthy. Staying quiet (no email sent).")
        return 0

    agent_cfg = config.get("agent", {})
    retention_days = int(agent_cfg.get("retention_days", 30))
    state = StateStore(agent_name=str(agent_cfg.get("name", "secretary")), retention_days=retention_days)
    fingerprints = _alert_fingerprints(report)
    new_fingerprints = [fp for fp in fingerprints if not state.is_seen(fp)]

    if has_unhealthy and not args.always_notify and not args.dry_run and not new_fingerprints:
        print("[INFO] Current failure state was already alerted earlier. Skipping duplicate email.")
        return 0

    markdown_body = compose_briefing(config=config, report=report)
    briefing_path = REPO_ROOT / str(
        config.get("briefing_output_file", "data/raw/secretary/latest_briefing.md")
    )

    notify_cfg = config.get("notify", {})
    channel = str(notify_cfg.get("channel", "gmail"))
    display_name = str(agent_cfg.get("display_name", "Humphrey BOT"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 团队健康巡检]"))
    status_label = f"告警：{report['unhealthy_count']} 项异常" if has_unhealthy else "全员正常"
    subject = f"{subject_prefix} {report['date_cn']} ({status_label})"

    if args.dry_run:
        print("\n========== DRY-RUN HEALTH BRIEFING ==========\n")
        print(f"Subject: {subject}\n")
        print(markdown_body)
        print("\n=============================================")
        return 0

    briefing_path.parent.mkdir(parents=True, exist_ok=True)
    briefing_path.write_text(markdown_body + "\n", encoding="utf-8")

    send_notification(channel=channel, subject=subject, markdown_body=markdown_body)
    if new_fingerprints:
        state.mark_seen(new_fingerprints)
        state.save()
    print(f"[INFO] Sent {display_name} health report via {channel}: {subject}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
