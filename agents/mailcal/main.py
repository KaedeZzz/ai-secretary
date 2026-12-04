"""Mail & calendar specialist (local helper + cloud OAuth2 autonomous runner)."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from agents.mailcal.google_api import (  # noqa: E402
    GoogleCloudClient,
    detect_calendar_conflicts,
    has_google_oauth_creds,
    run_local_oauth_flow,
)
from shared.llm import generate_text, has_api_key  # noqa: E402
from shared.notify import send_notification  # noqa: E402
from shared.state import StateStore  # noqa: E402

AGENT_DIR = Path(__file__).resolve().parent
CN_TZ = timezone(timedelta(hours=8))
_JSON_FENCE_RE = re.compile(r"```(?:json)?\s*(\{.*?\})\s*```", re.DOTALL)


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _render_placeholders(text: str) -> str:
    """Replace template placeholders when running from *.example.* in public cloud repos."""
    replacements = {
        "{{MAILCAL_NAME}}": (os.getenv("MAILCAL_DISPLAY_NAME") or "Bernard BOT").strip(),
        "{{INTEL_NAME}}": (os.getenv("INTEL_DISPLAY_NAME") or "Hermes BOT").strip(),
        "{{FINANCE_NAME}}": (os.getenv("FINANCE_DISPLAY_NAME") or "Keynes BOT").strip(),
        "{{SECRETARY_NAME}}": (os.getenv("SECRETARY_DISPLAY_NAME") or "Humphrey BOT").strip(),
        "{{RESEARCH_NAME}}": (os.getenv("RESEARCH_DISPLAY_NAME") or "Mendel BOT").strip(),
    }
    rendered = text
    for placeholder, value in replacements.items():
        rendered = rendered.replace(placeholder, value)
    return rendered


def _parse_csv_env(var_name: str) -> list[str]:
    raw = (os.getenv(var_name) or "").strip()
    if not raw:
        return []
    return [part.strip() for part in raw.split(",") if part.strip()]


def load_config() -> dict[str, Any]:
    """Load mail & calendar agent configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    raw_text = _render_placeholders(cfg_path.read_text(encoding="utf-8"))
    return yaml.safe_load(raw_text)


def _resolve_repo_path(rel_or_abs: str) -> Path:
    path = Path(rel_or_abs)
    return path if path.is_absolute() else (REPO_ROOT / path)


def _extract_json_object(raw_text: str) -> dict[str, Any]:
    """Extract a JSON object from LLM text output (with or without markdown fences)."""
    text = raw_text.strip()
    match = _JSON_FENCE_RE.search(text)
    if match:
        text = match.group(1).strip()
    else:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end != -1 and end > start:
            text = text[start : end + 1]
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else {}
    except json.JSONDecodeError:
        return {}


def _load_prompt_and_memory(config: dict[str, Any]) -> tuple[str, str]:
    prompt_file = AGENT_DIR / "prompt.md"
    if not prompt_file.exists():
        prompt_file = AGENT_DIR / "prompt.example.md"
    prompt_text = (
        _render_placeholders(prompt_file.read_text(encoding="utf-8").strip())
        if prompt_file.exists()
        else ""
    )

    paths_cfg = config.get("paths", {})
    memory_path = _resolve_repo_path(str(paths_cfg.get("memory_file", "data/memory/preferences.md")))
    if not memory_path.exists():
        fallback = REPO_ROOT / "data" / "memory" / "preferences.example.md"
        memory_path = fallback if fallback.exists() else memory_path
    memory_text = memory_path.read_text(encoding="utf-8").strip() if memory_path.exists() else ""
    return prompt_text, memory_text


def _is_protected_subject(subject: str, prefixes: list[str]) -> bool:
    subj_l = subject.lower()
    return any(p.strip().lower() in subj_l for p in prefixes if p.strip())


def _matches_auto_archive(msg: dict[str, Any], keywords: list[str]) -> bool:
    haystack = f"{msg.get('from', '')} {msg.get('subject', '')} {msg.get('snippet', '')}".lower()
    return any(kw.strip().lower() in haystack for kw in keywords if kw.strip())


def _record_triage_payload(
    config: dict[str, Any],
    events_count: int,
    drafts_count: int,
    archived_count: int,
    summary: str,
) -> Path:
    paths_cfg = config.get("paths", {})
    agent_cfg = config.get("agent", {})
    triage_path = _resolve_repo_path(
        str(paths_cfg.get("triage_log_file", "data/raw/mailcal/latest_triage.json"))
    )
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    run_id = now_cn.strftime("%Y%m%d_%H%M%S")

    payload = {
        "recorded_at": now_cn.isoformat(),
        "run_id": run_id,
        "events_count": events_count,
        "drafts_count": drafts_count,
        "archived_count": archived_count,
        "summary": summary.strip(),
    }
    triage_path.parent.mkdir(parents=True, exist_ok=True)
    triage_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    retention_days = int(agent_cfg.get("retention_days", 90))
    state = StateStore(agent_name=str(agent_cfg.get("name", "mailcal")), retention_days=retention_days)
    state.mark_seen([f"triage_{run_id}"])
    state.save()
    return triage_path


def handle_record_triage(args: argparse.Namespace, config: dict[str, Any]) -> int:
    """Persist structured triage run counts and mark latest run in state."""
    triage_path = _record_triage_payload(
        config=config,
        events_count=args.events_count,
        drafts_count=args.drafts_count,
        archived_count=args.archived_count,
        summary=args.summary,
    )
    display_name = str(config.get("agent", {}).get("display_name", "Mail & Calendar Agent"))
    print(f"[INFO] Recorded {display_name} triage run -> {triage_path}")
    return 0


def handle_send_file(config: dict[str, Any], briefing_path: Path, dry_run: bool) -> int:
    """Send mail & calendar daily briefing via Gmail."""
    if not briefing_path.exists():
        print(f"[ERR] Briefing file not found: {briefing_path}", file=sys.stderr)
        return 1

    body = briefing_path.read_text(encoding="utf-8").strip()
    if not body:
        print(f"[ERR] Briefing file is empty: {briefing_path}", file=sys.stderr)
        return 1

    notify_cfg = config.get("notify", {})
    display_name = str(config.get("agent", {}).get("display_name", "Mail & Calendar Agent"))
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 日程与邮件简报]"))
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d %H:%M')}"

    if dry_run:
        print(f"[DRY-RUN] Channel: {channel}")
        print(f"[DRY-RUN] Subject: {subject}")
        print("[DRY-RUN] Preview (first 400 chars):")
        print(body[:400])
        return 0

    send_notification(channel=channel, subject=subject, markdown_body=body)
    print(f"[INFO] Sent {display_name} briefing via {channel}: {subject}")
    return 0


def handle_cloud_run(config: dict[str, Any], dry_run: bool) -> int:
    """Run full autonomous cloud workflow via Google REST API + Gemini + Gmail notify."""
    if not has_google_oauth_creds():
        msg = (
            "[WARN] Google OAuth 凭据未配置（需 GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN）。"
        )
        if dry_run:
            print(msg + " 回退执行配置自检。")
            return handle_dry_run(config)
        print(msg, file=sys.stderr)
        return 1

    if not has_api_key():
        print("[ERR] GEMINI_API_KEY 未配置，无法执行云端邮件分拣与简报生成。", file=sys.stderr)
        return 1

    cal_cfg = config.get("calendar", {})
    triage_cfg = config.get("triage_rules", {})
    paths_cfg = config.get("paths", {})
    notify_cfg = config.get("notify", {})
    display_name = str(config.get("agent", {}).get("display_name", "Mail & Calendar Agent"))

    lookahead_days = int(cal_cfg.get("lookahead_days", 3))
    ignore_calendars = list(cal_cfg.get("ignore_calendars", [])) + _parse_csv_env(
        "MAILCAL_IGNORE_CALENDARS"
    )
    default_cal_id = str(cal_cfg.get("default_write_calendar", "primary"))
    auto_write_events = bool(cal_cfg.get("auto_write_personal_events", True))

    protected_prefixes = list(triage_cfg.get("protected_subject_prefixes", []))
    auto_cleanup_allowed = bool(triage_cfg.get("auto_cleanup_allowed", True))
    auto_archive_keywords = list(triage_cfg.get("auto_archive_keywords", [])) + _parse_csv_env(
        "MAILCAL_AUTO_ARCHIVE_KEYWORDS"
    )
    draft_only = bool(triage_cfg.get("draft_only_for_replies", True))

    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    slot_label = "晨间简报（聚焦今日日程与隔夜重要邮件）" if now_cn.hour < 15 else "晚间次日预告（聚焦明日关键日程、行前准备与日间重要邮件）"
    day_start = now_cn.replace(hour=0, minute=0, second=0, microsecond=0)
    window_end = day_start + timedelta(days=lookahead_days + 1)

    with GoogleCloudClient() as gclient:
        calendars = gclient.list_calendars(ignore_names=ignore_calendars)
        events = gclient.list_events(calendars=calendars, time_min=day_start, time_max=window_end)
        conflicts = detect_calendar_conflicts(events)
        unread_msgs = gclient.list_unread_messages(
            query="in:inbox is:unread newer_than:3d", max_results=30
        )

        # Deterministic pre-classification for safety & keyword rules
        msg_by_id: dict[str, dict[str, Any]] = {}
        protected_ids: set[str] = set()
        deterministic_archive_ids: list[str] = []

        for msg in unread_msgs:
            mid = msg["id"]
            msg_by_id[mid] = msg
            if _is_protected_subject(msg["subject"], protected_prefixes):
                protected_ids.add(mid)
            elif auto_cleanup_allowed and _matches_auto_archive(msg, auto_archive_keywords):
                deterministic_archive_ids.append(mid)

        # Ask Gemini for structured triage actions
        triage_input = {
            "now_cn": now_cn.isoformat(),
            "existing_events": [
                {"summary": e["summary"], "start": e["start"], "end": e["end"]} for e in events
            ],
            "unread_messages": [
                {
                    "id": m["id"],
                    "from": m["from"],
                    "subject": m["subject"],
                    "date": m["date"],
                    "protected": m["id"] in protected_ids,
                    "excerpt": m["body_excerpt"][:800] or m["snippet"],
                }
                for m in unread_msgs
            ],
        }
        triage_system = (
            "你是精准的邮件与日程分拣引擎。严格只输出一个合法 JSON 对象（不要额外解释），字段如下：\n"
            "{\n"
            '  "archive_ids": ["明确属于营销广告、促销群发、已过期验证码 OTP 的邮件 id；protected=true 的邮件严禁放入"],\n'
            '  "events_to_create": [{"summary": "中文事件标题", "start": "YYYY-MM-DDTHH:MM:SS+08:00 或 YYYY-MM-DD", "end": "YYYY-MM-DDTHH:MM:SS+08:00 或 YYYY-MM-DD", "description": "简短备注", "location": ""}],\n'
            '  "drafts_to_create": [{"message_id": "需回复的重要邮件 id", "to": "收件人邮箱", "subject": "Re: 原主题", "body": "礼貌得体的回复草稿正文"}],\n'
            '  "important_emails": [{"id": "邮件 id", "from": "发件人", "subject": "主题", "summary": "1句话核心诉求", "suggestion": "处理建议"}]\n'
            "}\n"
            "规则：\n"
            "1. events_to_create 仅提取本人已确认的航班/火车/酒店/预约/会议或明确账单/任务截止日，且不得与 existing_events 重复。\n"
            "2. drafts_to_create 仅针对真正需要用户本人回复的重要邮件；普通通知、账单、团队简报无需写草稿。\n"
            "3. 无对应条目时返回空数组 []。"
        )
        raw_decision = generate_text(
            prompt=json.dumps(triage_input, ensure_ascii=False),
            system_instruction=triage_system,
            temperature=0.1,
        )
        decision = _extract_json_object(raw_decision)

        # Validate & merge archive IDs (strictly exclude protected IDs)
        llm_archive = [
            str(mid)
            for mid in (decision.get("archive_ids") or [])
            if str(mid) in msg_by_id and str(mid) not in protected_ids
        ]
        final_archive_ids: list[str] = []
        for mid in deterministic_archive_ids + llm_archive:
            if mid not in protected_ids and mid not in final_archive_ids:
                final_archive_ids.append(mid)

        # Validate events to create (dedup against existing events by normalized summary + date prefix)
        existing_keys = {
            (e["summary"].strip().lower(), str(e["start"])[:10]) for e in events
        }
        planned_events: list[dict[str, str]] = []
        if auto_write_events:
            for item in decision.get("events_to_create") or []:
                if not isinstance(item, dict):
                    continue
                summary = str(item.get("summary", "")).strip()
                start_s = str(item.get("start", "")).strip()
                end_s = str(item.get("end", "")).strip()
                if not (summary and start_s and end_s):
                    continue
                if (summary.lower(), start_s[:10]) in existing_keys:
                    continue
                planned_events.append(
                    {
                        "summary": summary,
                        "start": start_s,
                        "end": end_s,
                        "description": str(item.get("description", "")).strip(),
                        "location": str(item.get("location", "")).strip(),
                    }
                )

        # Validate drafts to create
        planned_drafts: list[dict[str, str]] = []
        if draft_only:
            for item in decision.get("drafts_to_create") or []:
                if not isinstance(item, dict):
                    continue
                mid = str(item.get("message_id", "")).strip()
                to_addr = str(item.get("to", "")).strip()
                subject = str(item.get("subject", "")).strip()
                body_text = str(item.get("body", "")).strip()
                if not (to_addr and subject and body_text):
                    continue
                src_msg = msg_by_id.get(mid, {})
                planned_drafts.append(
                    {
                        "message_id": mid,
                        "to": to_addr,
                        "subject": subject,
                        "body": body_text,
                        "thread_id": str(src_msg.get("threadId", "")),
                        "in_reply_to": str(src_msg.get("message_id_header", "")),
                    }
                )

        # Execute safe mutations (skipped in --dry-run)
        archived_count = 0
        created_events: list[dict[str, Any]] = []
        created_drafts: list[dict[str, Any]] = []

        if not dry_run:
            if auto_cleanup_allowed and final_archive_ids:
                archived_count = gclient.archive_messages(final_archive_ids)
            for ev in planned_events:
                try:
                    created_events.append(
                        gclient.create_personal_event(
                            summary=ev["summary"],
                            start_iso=ev["start"],
                            end_iso=ev["end"],
                            description=ev["description"],
                            location=ev["location"],
                            calendar_id=default_cal_id,
                        )
                    )
                except Exception as exc:
                    print(f"[WARN] Failed to create calendar event '{ev['summary']}': {exc}", file=sys.stderr)
            for dr in planned_drafts:
                try:
                    created_drafts.append(
                        gclient.create_draft(
                            to_addr=dr["to"],
                            subject=dr["subject"],
                            body_text=dr["body"],
                            thread_id=dr["thread_id"],
                            in_reply_to=dr["in_reply_to"],
                        )
                    )
                except Exception as exc:
                    print(f"[WARN] Failed to create draft '{dr['subject']}': {exc}", file=sys.stderr)

    archived_preview = [
        {"from": msg_by_id[mid]["from"], "subject": msg_by_id[mid]["subject"]}
        for mid in final_archive_ids
        if mid in msg_by_id
    ]

    briefing_context = {
        "now_cn": now_cn.strftime("%Y-%m-%d %H:%M (Asia/Shanghai)"),
        "briefing_slot": slot_label,
        "dry_run": dry_run,
        "calendar_events": events,
        "calendar_conflicts": conflicts,
        "auto_created_events": planned_events if dry_run else created_events,
        "important_emails": decision.get("important_emails") or [],
        "created_drafts": (
            [{"to": d["to"], "subject": d["subject"]} for d in planned_drafts]
            if dry_run
            else created_drafts
        ),
        "archived_count": len(final_archive_ids) if dry_run else archived_count,
        "archived_examples": archived_preview[:10],
    }

    prompt_text, memory_text = _load_prompt_and_memory(config)
    system_instruction = prompt_text
    if memory_text:
        system_instruction = f"{prompt_text}\n\n---\n\n{memory_text}"

    briefing_prompt = (
        "以下是本次云端巡检已核实的真实日程、冲突、自动入历、重要邮件、草稿与清理结果（JSON）。\n"
        "请严格基于以下真实数据，按你的角色设定与固定输出格式撰写中文每日简报（绝不编造任何未出现的内容）：\n\n"
        + json.dumps(briefing_context, ensure_ascii=False, indent=2)
    )
    briefing = generate_text(prompt=briefing_prompt, system_instruction=system_instruction)
    if not briefing:
        print("[ERR] Gemini returned an empty briefing.", file=sys.stderr)
        return 1

    briefing_path = _resolve_repo_path(
        str(paths_cfg.get("briefing_output_file", "data/raw/mailcal/latest_briefing.md"))
    )
    briefing_path.parent.mkdir(parents=True, exist_ok=True)
    briefing_path.write_text(briefing.strip() + "\n", encoding="utf-8")

    if dry_run:
        print("\n========== DRY-RUN CLOUD BRIEFING ==========\n")
        print(briefing)
        print("\n============================================")
        print(
            f"[DRY-RUN] Planned actions: archive={len(final_archive_ids)}, "
            f"events={len(planned_events)}, drafts={len(planned_drafts)}"
        )
        return 0

    _record_triage_payload(
        config=config,
        events_count=len(events) + len(created_events),
        drafts_count=len(created_drafts),
        archived_count=archived_count,
        summary=(
            f"云端巡检: 日程 {len(events)} 条, 自动入历 {len(created_events)} 条, "
            f"草稿 {len(created_drafts)} 封, 归档 {archived_count} 封"
        ),
    )

    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 日程与邮件简报]"))
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d %H:%M')}"
    send_notification(channel=channel, subject=subject, markdown_body=briefing)
    print(f"[INFO] Sent {display_name} cloud briefing via {channel}: {subject}")
    return 0


def handle_dry_run(config: dict[str, Any]) -> int:
    """Verify mail & calendar config, prompt, shared memory, and plugin/OAuth readiness."""
    paths_cfg = config.get("paths", {})
    cal_cfg = config.get("calendar", {})
    triage_cfg = config.get("triage_rules", {})
    display_name = str(config.get("agent", {}).get("display_name", "Mail & Calendar Agent"))

    memory_path = _resolve_repo_path(str(paths_cfg.get("memory_file", "data/memory/preferences.md")))
    prompt_path = (AGENT_DIR / "prompt.md").resolve()
    briefing_path = _resolve_repo_path(
        str(paths_cfg.get("briefing_output_file", "data/raw/mailcal/latest_briefing.md"))
    )

    gmail_bin = shutil.which("gmail") or shutil.which("gmail.cmd") or "managed-by-runner"
    gcal_bin = shutil.which("gcalendar") or shutil.which("gcalendar.cmd") or "managed-by-runner"

    print(f"[DRY-RUN] === {display_name} 日程与邮箱专员自检 ===")
    print(f"配置与提示词: config=True | prompt={prompt_path.exists()} | memory={memory_path.exists()}")
    print(f"本地插件 CLI: gmail={gmail_bin} | gcalendar={gcal_bin}")
    print(f"云端 OAuth2: configured={has_google_oauth_creds()} | gemini_api_key={has_api_key()}")
    print(
        f"日程展望窗口: {cal_cfg.get('lookahead_days', 3)} 天 ({cal_cfg.get('timezone', 'Asia/Shanghai')})"
    )
    print(
        f"安全规则: auto_cleanup_allowed={triage_cfg.get('auto_cleanup_allowed', True)} | "
        f"draft_only_for_replies={triage_cfg.get('draft_only_for_replies', True)}"
    )
    print(f"简报输出路径: {briefing_path.resolve()}")
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Mail and calendar specialist helper.")
    parser.add_argument("--dry-run", action="store_true", help="Verify setup or preview briefing without sending or modifying state.")
    parser.add_argument("--cloud", action="store_true", help="Run autonomous cloud mode via Google OAuth2 REST API + Gemini.")
    parser.add_argument("--auth-google", action="store_true", help="Run one-time local OAuth2 flow to print GOOGLE_REFRESH_TOKEN.")
    parser.add_argument("--record-triage", action="store_true", help="Record structured triage counts and state.")
    parser.add_argument("--archived-count", type=int, default=0, help="Number of auto-archived ads/OTPs.")
    parser.add_argument("--drafts-count", type=int, default=0, help="Number of reply drafts created.")
    parser.add_argument("--events-count", type=int, default=0, help="Number of calendar events reviewed.")
    parser.add_argument("--summary", type=str, default="", help="Brief summary for triage log.")
    parser.add_argument("--send-file", type=Path, default=None, help="Markdown briefing file to send via Gmail.")
    return parser.parse_args()


def main() -> int:
    _configure_stdio()
    args = parse_args()
    config = load_config()

    if args.auth_google:
        token = run_local_oauth_flow()
        print("\n授权成功！请将以下一行添加到本地 .env 与私有 GitHub 仓库的 Actions Secrets 中：\n")
        print(f"GOOGLE_REFRESH_TOKEN={token}\n")
        return 0
    if args.cloud:
        return handle_cloud_run(config=config, dry_run=args.dry_run)
    if args.record_triage:
        return handle_record_triage(args, config)
    if args.send_file is not None:
        return handle_send_file(config, args.send_file, args.dry_run)
    return handle_dry_run(config)


if __name__ == "__main__":
    raise SystemExit(main())
