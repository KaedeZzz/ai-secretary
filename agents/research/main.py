"""Mendel BOT daily research log agent (local Git + GitHub inspection -> Research Log)."""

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
RAW_DIR = REPO_ROOT / "data" / "raw" / "research"
CN_TZ = timezone(timedelta(hours=8))
USER_AGENT = "Mendel-BOT-ResearchLog/1.0 (+https://github.com)"

_SKIP_DIRS = {".git", ".venv", "venv", "node_modules", "__pycache__", ".idea", ".vscode", "dist", "build"}
_BOT_AUTHOR_MARKERS = ("[bot]", "github-actions", "dependabot", "renovate")
_BOT_SUBJECT_MARKERS = ("[skip ci]", "[ci skip]", "update deduplication state", "update triage state", "update research log state", "update health alert state")


def _is_bot_commit(author: str, subject: str) -> bool:
    """Return True if a commit is an automated bot / CI state-sync commit."""
    author_l = (author or "").strip().lower()
    subject_l = (subject or "").strip().lower()
    if any(marker in author_l for marker in _BOT_AUTHOR_MARKERS):
        return True
    if any(marker in subject_l for marker in _BOT_SUBJECT_MARKERS):
        return True
    return False
_GITHUB_REMOTE_RE = re.compile(
    r"(?:github\.com[:/])([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$",
    re.IGNORECASE,
)


def _render_placeholders(text: str) -> str:
    """Replace template placeholders when running from *.example.* in public cloud repos."""
    display_name = (os.getenv("RESEARCH_DISPLAY_NAME") or "Mendel BOT").strip()
    return text.replace("{{RESEARCH_NAME}}", display_name)


def _parse_csv_env(var_name: str) -> list[str]:
    raw = (os.getenv(var_name) or "").strip()
    if not raw:
        return []
    return [part.strip() for part in raw.split(",") if part.strip()]


def load_config() -> dict[str, Any]:
    """Load research agent config (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    raw_text = _render_placeholders(cfg_path.read_text(encoding="utf-8"))
    return yaml.safe_load(raw_text)


def load_prompt() -> str:
    """Load research agent system prompt (falling back to prompt.example.md)."""
    prompt_path = AGENT_DIR / "prompt.md"
    if not prompt_path.exists():
        prompt_path = AGENT_DIR / "prompt.example.md"
    return _render_placeholders(prompt_path.read_text(encoding="utf-8")).strip()


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _parse_iso_utc(raw: str) -> datetime | None:
    """Parse ISO8601 timestamp to UTC-aware datetime."""
    if not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _run_git(repo_path: Path, args: list[str], timeout: int = 15) -> tuple[bool, str]:
    """Run a read-only git command inside repo_path."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_path), *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as exc:
        return False, str(exc)
    if proc.returncode != 0:
        return False, (proc.stderr or proc.stdout).strip()
    return True, proc.stdout.strip()


def _extract_github_slug(remote_url: str) -> str:
    """Extract 'owner/repo' from a GitHub HTTPS or SSH remote URL."""
    if not remote_url:
        return ""
    match = _GITHUB_REMOTE_RE.search(remote_url.strip())
    return match.group(1) if match else ""


def discover_local_repos(cfg: dict[str, Any]) -> list[Path]:
    """Discover local Git repositories under configured scan_roots + explicit_repos."""
    if not cfg.get("enabled", True):
        return []

    max_depth = int(cfg.get("max_depth", 2))
    exclude_names = {str(n).lower() for n in cfg.get("exclude_repos", [])}
    discovered: dict[str, Path] = {}

    def walk(directory: Path, depth: int) -> None:
        if depth > max_depth or not directory.exists() or not directory.is_dir():
            return
        if (directory / ".git").exists():
            if directory.name.lower() not in exclude_names:
                discovered[str(directory.resolve()).lower()] = directory.resolve()
            return
        if depth == max_depth:
            return
        try:
            children = sorted(directory.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            return
        for child in children:
            if (
                not child.is_dir()
                or child.name in _SKIP_DIRS
                or child.name.startswith(".")
                or child.name.lower() in exclude_names
            ):
                continue
            walk(child, depth + 1)

    for root_str in cfg.get("scan_roots", []):
        root_path = Path(str(root_str)).expanduser()
        if root_path.exists():
            walk(root_path, 0)

    for repo_str in cfg.get("explicit_repos", []):
        repo_path = Path(str(repo_str)).expanduser()
        if (repo_path / ".git").exists() and repo_path.name.lower() not in exclude_names:
            discovered[str(repo_path.resolve()).lower()] = repo_path.resolve()

    return list(discovered.values())


def inspect_local_repo(
    repo_path: Path,
    since_utc: datetime,
    cfg: dict[str, Any],
    ignore_bot_commits: bool = True,
) -> dict[str, Any]:
    """Collect recent commits and uncommitted working-tree changes for one local Git repo."""
    max_commits = int(cfg.get("max_commits_per_repo", 15))
    max_diff_chars = int(cfg.get("max_diff_chars_per_commit", 1200))
    include_uncommitted = bool(cfg.get("include_uncommitted", True))

    ok_branch, branch = _run_git(repo_path, ["rev-parse", "--abbrev-ref", "HEAD"])
    if not ok_branch:
        branch = "unknown"

    ok_remote, remote_url = _run_git(repo_path, ["remote", "get-url", "origin"])
    github_slug = _extract_github_slug(remote_url) if ok_remote else ""

    since_iso = since_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    ok_log, raw_log = _run_git(
        repo_path,
        [
            "log",
            "--all",
            f"--since={since_iso}",
            f"--max-count={max_commits}",
            "--pretty=format:%H%x1f%aI%x1f%an%x1f%s%x1f%b%x1e",
        ],
    )

    commits: list[dict[str, Any]] = []
    if ok_log and raw_log:
        for record in raw_log.split("\x1e"):
            record = record.strip()
            if not record:
                continue
            parts = record.split("\x1f")
            if len(parts) < 4:
                continue
            sha = parts[0].strip()
            committed_at = parts[1].strip()
            author = parts[2].strip()
            subject = parts[3].strip()
            body = parts[4].strip() if len(parts) > 4 else ""

            if ignore_bot_commits and _is_bot_commit(author, subject):
                continue

            ok_stat, stat_text = _run_git(repo_path, ["show", "--stat", "--format=", sha])
            stat_summary = stat_text[:max_diff_chars].rstrip() if ok_stat else ""

            dt_utc = _parse_iso_utc(committed_at)
            time_cn = dt_utc.astimezone(CN_TZ).strftime("%Y-%m-%d %H:%M") if dt_utc else committed_at

            commits.append(
                {
                    "sha": sha,
                    "short_sha": sha[:7],
                    "committed_at": committed_at,
                    "time_cn": time_cn,
                    "author": author,
                    "subject": subject,
                    "body": body[:400],
                    "stat": stat_summary,
                    "source": "local",
                    "url": f"https://github.com/{github_slug}/commit/{sha}" if github_slug else "",
                }
            )

    uncommitted: dict[str, Any] = {"has_changes": False, "file_count": 0, "files": [], "diff_stat": ""}
    if include_uncommitted:
        ok_status, status_out = _run_git(repo_path, ["status", "--porcelain"])
        if ok_status and status_out:
            lines = [ln for ln in status_out.splitlines() if ln.strip()]
            ok_diff, diff_stat = _run_git(repo_path, ["diff", "--stat"])
            uncommitted = {
                "has_changes": bool(lines),
                "file_count": len(lines),
                "files": lines[:25],
                "diff_stat": diff_stat[:1000].rstrip() if ok_diff else "",
            }

    return {
        "name": repo_path.name,
        "local_path": str(repo_path),
        "github_slug": github_slug,
        "branch": branch,
        "sources": ["local"],
        "commits": commits,
        "uncommitted": uncommitted,
        "issues_prs": [],
    }


def inspect_github(
    cfg: dict[str, Any],
    since_utc: datetime,
    ignore_bot_commits: bool = True,
) -> tuple[list[dict[str, Any]], str]:
    """Fetch recent commits and updated issues/PRs from GitHub REST API."""
    if not cfg.get("enabled", True):
        return [], "DISABLED"

    token_env = str(cfg.get("token_env", "GITHUB_TOKEN"))
    user_env = str(cfg.get("username_env", "GITHUB_USERNAME"))
    token = (os.getenv(token_env) or "").strip()
    username = (os.getenv(user_env) or "").strip()
    explicit_repos = [str(r).strip() for r in cfg.get("repos", []) if str(r).strip()] + _parse_csv_env(
        "RESEARCH_GITHUB_REPOS"
    )
    exclude_repos = {
        str(r).strip().lower()
        for r in (list(cfg.get("exclude_repos", [])) + _parse_csv_env("RESEARCH_EXCLUDE_REPOS"))
        if str(r).strip()
    }
    max_repos = int(cfg.get("max_repos", 15))
    max_commits = int(cfg.get("max_commits_per_repo", 15))
    include_issues_prs = bool(cfg.get("include_issues_prs", True))

    if not token and not username and not explicit_repos:
        return [], "SKIPPED (no GITHUB_TOKEN / GITHUB_USERNAME / github.repos configured)"

    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": USER_AGENT,
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"

    since_iso = since_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    target_repos: list[dict[str, Any]] = []

    with httpx.Client(
        base_url="https://api.github.com",
        headers=headers,
        timeout=20.0,
        transport=httpx.HTTPTransport(retries=3),
    ) as client:
        if explicit_repos:
            for slug in explicit_repos[:max_repos]:
                if slug.lower() in exclude_repos:
                    continue
                try:
                    resp = client.get(f"/repos/{slug}")
                    resp.raise_for_status()
                    target_repos.append(resp.json())
                except Exception as exc:
                    print(f"[WARN] GitHub repo '{slug}' fetch failed: {exc}", file=sys.stderr)
        else:
            endpoint = "/user/repos" if token else f"/users/{username}/repos"
            params: dict[str, Any] = {"sort": "pushed", "direction": "desc", "per_page": 30}
            if token:
                params["affiliation"] = "owner,collaborator"
            try:
                resp = client.get(endpoint, params=params)
                resp.raise_for_status()
                all_repos = resp.json()
            except Exception as exc:
                print(f"[WARN] GitHub repos listing failed: {exc}", file=sys.stderr)
                return [], f"ERR ({exc})"

            for repo in all_repos:
                full_name = str(repo.get("full_name") or "")
                short_name = str(repo.get("name") or "")
                if full_name.lower() in exclude_repos or short_name.lower() in exclude_repos:
                    continue
                pushed_dt = _parse_iso_utc(str(repo.get("pushed_at") or ""))
                updated_dt = _parse_iso_utc(str(repo.get("updated_at") or ""))
                latest_dt = max([d for d in (pushed_dt, updated_dt) if d is not None], default=None)
                if latest_dt is not None and latest_dt >= since_utc:
                    target_repos.append(repo)
                if len(target_repos) >= max_repos:
                    break

        results: list[dict[str, Any]] = []
        for repo in target_repos:
            full_name = str(repo.get("full_name") or "")
            if not full_name:
                continue
            default_branch = str(repo.get("default_branch") or "main")

            commits: list[dict[str, Any]] = []
            try:
                c_resp = client.get(
                    f"/repos/{full_name}/commits",
                    params={"since": since_iso, "per_page": max_commits},
                )
                if c_resp.status_code == 200:
                    for c_item in c_resp.json():
                        sha = str(c_item.get("sha") or "")
                        c_info = c_item.get("commit") or {}
                        message = str(c_info.get("message") or "").strip()
                        subject, _, body = message.partition("\n")
                        author = str((c_info.get("author") or {}).get("name") or "unknown")
                        if ignore_bot_commits and _is_bot_commit(author, subject):
                            continue
                        committed_at = str((c_info.get("author") or {}).get("date") or "")
                        dt_utc = _parse_iso_utc(committed_at)
                        time_cn = dt_utc.astimezone(CN_TZ).strftime("%Y-%m-%d %H:%M") if dt_utc else committed_at

                        # Fetch changed files summary for top 6 commits to keep API usage light
                        stat_lines: list[str] = []
                        if sha and len(commits) < 6:
                            try:
                                d_resp = client.get(f"/repos/{full_name}/commits/{sha}")
                                if d_resp.status_code == 200:
                                    for f in (d_resp.json().get("files") or [])[:12]:
                                        fname = f.get("filename", "")
                                        adds = f.get("additions", 0)
                                        dels = f.get("deletions", 0)
                                        stat_lines.append(f"{fname} (+{adds}/-{dels})")
                            except Exception:
                                pass

                        commits.append(
                            {
                                "sha": sha,
                                "short_sha": sha[:7],
                                "committed_at": committed_at,
                                "time_cn": time_cn,
                                "author": author,
                                "subject": subject.strip(),
                                "body": body.strip()[:400],
                                "stat": "\n".join(stat_lines),
                                "source": "github",
                                "url": str(c_item.get("html_url") or ""),
                            }
                        )
            except Exception as exc:
                print(f"[WARN] GitHub commits for '{full_name}' failed: {exc}", file=sys.stderr)

            issues_prs: list[dict[str, Any]] = []
            if include_issues_prs:
                try:
                    i_resp = client.get(
                        f"/repos/{full_name}/issues",
                        params={"since": since_iso, "state": "all", "sort": "updated", "per_page": 10},
                    )
                    if i_resp.status_code == 200:
                        for item in i_resp.json():
                            is_pr = "pull_request" in item
                            issues_prs.append(
                                {
                                    "type": "PR" if is_pr else "Issue",
                                    "number": item.get("number"),
                                    "title": str(item.get("title") or "").strip(),
                                    "state": str(item.get("state") or ""),
                                    "updated_at": str(item.get("updated_at") or ""),
                                    "url": str(item.get("html_url") or ""),
                                }
                            )
                except Exception as exc:
                    print(f"[WARN] GitHub issues/PRs for '{full_name}' failed: {exc}", file=sys.stderr)

            if commits or issues_prs:
                results.append(
                    {
                        "name": str(repo.get("name") or full_name.split("/")[-1]),
                        "local_path": "",
                        "github_slug": full_name,
                        "branch": default_branch,
                        "sources": ["github"],
                        "commits": commits,
                        "uncommitted": {"has_changes": False, "file_count": 0, "files": [], "diff_stat": ""},
                        "issues_prs": issues_prs,
                    }
                )

    return results, f"OK ({len(target_repos)} repos checked, {len(results)} active)"


def merge_repo_activities(
    local_repos: list[dict[str, Any]],
    github_repos: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Merge local and GitHub repo records and deduplicate commits by SHA."""
    merged: dict[str, dict[str, Any]] = {}

    def key_for(repo: dict[str, Any]) -> str:
        slug = str(repo.get("github_slug") or "").strip().lower()
        return f"gh:{slug}" if slug else f"local:{str(repo.get('name') or '').lower()}"

    for repo in local_repos:
        k = key_for(repo)
        merged[k] = repo

    for gh_repo in github_repos:
        k = key_for(gh_repo)
        if k not in merged:
            merged[k] = gh_repo
            continue

        existing = merged[k]
        if "github" not in existing["sources"]:
            existing["sources"].append("github")

        commits_by_sha: dict[str, dict[str, Any]] = {c["sha"]: c for c in existing["commits"]}
        for c in gh_repo["commits"]:
            if c["sha"] in commits_by_sha:
                if not commits_by_sha[c["sha"]].get("url") and c.get("url"):
                    commits_by_sha[c["sha"]]["url"] = c["url"]
            else:
                commits_by_sha[c["sha"]] = c

        existing["commits"] = sorted(
            commits_by_sha.values(),
            key=lambda x: x.get("committed_at", ""),
            reverse=True,
        )
        existing["issues_prs"] = gh_repo.get("issues_prs", [])

    active = [
        r
        for r in merged.values()
        if r["commits"] or r["uncommitted"].get("has_changes") or r["issues_prs"]
    ]
    active.sort(
        key=lambda r: (
            len(r["commits"]),
            1 if r["uncommitted"].get("has_changes") else 0,
            len(r["issues_prs"]),
        ),
        reverse=True,
    )
    return active


def save_raw_activity(payload: dict[str, Any], now_cn: datetime) -> Path:
    """Persist raw Git & GitHub activity JSON to data/raw/research/."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    raw_path = RAW_DIR / f"{now_cn.strftime('%Y%m%d_%H%M%S')}.json"
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    raw_path.write_text(serialized, encoding="utf-8")
    (RAW_DIR / "latest_activity.json").write_text(serialized, encoding="utf-8")
    return raw_path


def format_activity_for_llm(payload: dict[str, Any]) -> str:
    """Format collected Git & GitHub activity into a compact LLM prompt."""
    lines = [
        f"当前时间（北京时间）：{payload['fetched_at_cn']}",
        f"巡检回溯窗口：过去 {payload['lookback_hours']} 小时",
        f"扫描本地仓库数：{payload['local_repos_scanned']} | 活跃仓库数：{len(payload['active_repos'])}",
        f"新增提交总数：{payload['total_commits']} | 存在未提交改动仓库数：{payload['dirty_repos_count']} | 更新 PR/Issue 数：{payload['total_issues_prs']}",
        "",
        "请严格基于以下真实巡检 JSON 撰写今日 Research Log（严禁编造任何未出现的实验数据或提交）：",
        json.dumps(payload["active_repos"], indent=2, ensure_ascii=False),
    ]
    return "\n".join(lines)


def format_dry_run_preview(payload: dict[str, Any], raw_path: Path) -> str:
    """Render a clean preview when GEMINI_API_KEY is missing in --dry-run mode."""
    lines = [
        "[DRY-RUN] 未检测到 GEMINI_API_KEY，跳过 Gemini 撰写；已保存原始巡检数据。",
        f"[DRY-RUN] 原始数据文件: {raw_path}",
        (
            f"[DRY-RUN] 活跃仓库: {len(payload['active_repos'])} | "
            f"提交数: {payload['total_commits']} | "
            f"未提交仓库: {payload['dirty_repos_count']} | "
            f"PR/Issue: {payload['total_issues_prs']}"
        ),
    ]
    for repo in payload["active_repos"]:
        src = "+".join(repo["sources"])
        lines.append(
            f"\n=== {repo['name']} ({src} | branch: {repo['branch']}) ==="
        )
        for c in repo["commits"][:8]:
            lines.append(f"  - [{c['time_cn']}] {c['short_sha']} {c['subject']}")
        if repo["uncommitted"].get("has_changes"):
            lines.append(
                f"  - [未提交] {repo['uncommitted']['file_count']} 个文件: "
                + ", ".join(repo["uncommitted"]["files"][:5])
            )
        for ip in repo["issues_prs"][:5]:
            lines.append(f"  - [{ip['type']} #{ip['number']}] ({ip['state']}) {ip['title']}")
    return "\n".join(lines)


def run_send_file(config: dict[str, Any], briefing_path: Path, dry_run: bool) -> int:
    """Send a synthesized Markdown Research Log via configured channel."""
    if not briefing_path.exists():
        print(f"[ERR] Research log file not found: {briefing_path}", file=sys.stderr)
        return 1

    body = briefing_path.read_text(encoding="utf-8").strip()
    if not body:
        print(f"[ERR] Research log file is empty: {briefing_path}", file=sys.stderr)
        return 1

    notify_cfg = config.get("notify", {})
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", "[Mendel BOT Research Log]"))
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d')}"

    if dry_run:
        print(f"[DRY-RUN] Channel: {channel}")
        print(f"[DRY-RUN] Subject: {subject}")
        print("[DRY-RUN] Preview (first 400 chars):")
        print(body[:400])
        return 0

    send_notification(channel=channel, subject=subject, markdown_body=body)
    print(f"[INFO] Sent Mendel BOT Research Log via {channel}: {subject}")
    return 0


def collect_activity(
    config: dict[str, Any],
    lookback_hours: int,
    verbose: bool = True,
) -> dict[str, Any]:
    """Inspect all configured local Git repos and GitHub repos."""
    now_utc = datetime.now(timezone.utc)
    now_cn = now_utc.astimezone(CN_TZ)
    since_utc = now_utc - timedelta(hours=lookback_hours)

    agent_cfg = config.get("agent", {})
    ignore_bot_commits = bool(agent_cfg.get("ignore_bot_commits", True))

    local_cfg = config.get("local_git", {})
    local_paths = discover_local_repos(local_cfg)
    local_records = [
        inspect_local_repo(p, since_utc=since_utc, cfg=local_cfg, ignore_bot_commits=ignore_bot_commits)
        for p in local_paths
    ]

    github_records, gh_status = inspect_github(
        config.get("github", {}),
        since_utc=since_utc,
        ignore_bot_commits=ignore_bot_commits,
    )
    active_repos = merge_repo_activities(local_records, github_records)

    total_commits = sum(len(r["commits"]) for r in active_repos)
    dirty_repos_count = sum(1 for r in active_repos if r["uncommitted"].get("has_changes"))
    total_issues_prs = sum(len(r["issues_prs"]) for r in active_repos)

    payload = {
        "fetched_at_cn": now_cn.strftime("%Y-%m-%d %H:%M"),
        "date_cn": now_cn.strftime("%Y-%m-%d"),
        "lookback_hours": lookback_hours,
        "local_repos_scanned": len(local_paths),
        "local_repo_names": [p.name for p in local_paths],
        "github_status": gh_status,
        "total_commits": total_commits,
        "dirty_repos_count": dirty_repos_count,
        "total_issues_prs": total_issues_prs,
        "active_repos": active_repos,
    }
    raw_path = save_raw_activity(payload, now_cn=now_cn)

    if verbose:
        print(
            f"[LOCAL] Scanned {len(local_paths)} repos: "
            + (", ".join(p.name for p in local_paths) if local_paths else "none")
        )
        print(f"[GITHUB] {gh_status}")
        print(
            f"[INFO] Active repos: {len(active_repos)} | Commits: {total_commits} | "
            f"Dirty repos: {dirty_repos_count} | PR/Issues: {total_issues_prs} | Raw: {raw_path}"
        )

    return {"payload": payload, "raw_path": raw_path, "now_cn": now_cn}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Mendel BOT daily research log agent.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print generated Research Log without saving archive, updating state, or sending email.",
    )
    parser.add_argument(
        "--collect",
        action="store_true",
        help="Collect local Git + GitHub activity JSON and print file paths.",
    )
    parser.add_argument(
        "--fetch-only",
        action="store_true",
        help="Alias for --collect.",
    )
    parser.add_argument(
        "--hours",
        type=int,
        default=None,
        help="Override lookback hours from config.yaml (e.g., --hours 72).",
    )
    parser.add_argument(
        "--send-file",
        type=Path,
        default=None,
        help="Send an existing Markdown Research Log file via configured channel.",
    )
    return parser.parse_args()


def main() -> int:
    _configure_stdio()
    args = parse_args()
    config = load_config()

    if args.send_file is not None:
        return run_send_file(config=config, briefing_path=args.send_file, dry_run=args.dry_run)

    agent_cfg = config.get("agent", {})
    lookback_hours = int(args.hours if args.hours is not None else agent_cfg.get("lookback_hours", 24))

    result = collect_activity(config=config, lookback_hours=lookback_hours, verbose=True)
    payload = result["payload"]
    raw_path = Path(result["raw_path"]).resolve()
    now_cn = result["now_cn"]

    log_dir = REPO_ROOT / str(config.get("log_output_dir", "data/logs/research"))
    daily_log_path = (log_dir / f"{payload['date_cn']}.md").resolve()
    briefing_path = (
        REPO_ROOT / str(config.get("briefing_output_file", "data/raw/research/latest_briefing.md"))
    ).resolve()

    if args.collect or args.fetch_only:
        memory_path = (REPO_ROOT / str(config.get("memory_file", "data/memory/preferences.md"))).resolve()
        prompt_path = (AGENT_DIR / "prompt.md").resolve()
        print(f"RAW_FILE={raw_path}")
        print(f"ACTIVE_REPOS={len(payload['active_repos'])}")
        print(f"DAILY_LOG_FILE={daily_log_path}")
        print(f"BRIEFING_FILE={briefing_path}")
        print(f"MEMORY_FILE={memory_path}")
        print(f"PROMPT_FILE={prompt_path}")
        return 0

    skip_email_when_idle = bool(agent_cfg.get("skip_email_when_idle", True))
    has_activity = bool(payload["active_repos"])

    if skip_email_when_idle and not has_activity:
        prefix = "[DRY-RUN] " if args.dry_run else "[INFO] "
        print(
            f"{prefix}No substantive commits, uncommitted changes, or PR/Issue updates in last "
            f"{lookback_hours}h. Skipping LLM and email."
        )
        return 0

    if args.dry_run and not has_api_key():
        print("\n" + format_dry_run_preview(payload, raw_path))
        return 0

    system_prompt = load_prompt()
    user_prompt = format_activity_for_llm(payload)
    log_md = generate_text(prompt=user_prompt, system_instruction=system_prompt)
    if not log_md:
        print("[WARN] Gemini returned an empty Research Log.", file=sys.stderr)
        return 1

    if args.dry_run:
        print("\n========== DRY-RUN RESEARCH LOG ==========\n")
        print(log_md)
        print("\n==========================================")
        print(f"[DRY-RUN] Would archive to: {daily_log_path}")
        return 0

    # 1. Persist daily Research Log archive + latest briefing snapshot
    log_dir.mkdir(parents=True, exist_ok=True)
    content = log_md.strip() + "\n"
    daily_log_path.write_text(content, encoding="utf-8")
    briefing_path.parent.mkdir(parents=True, exist_ok=True)
    briefing_path.write_text(content, encoding="utf-8")
    print(f"[INFO] Archived Research Log to {daily_log_path}")

    # 2. Send Gmail notification
    notify_cfg = config.get("notify", {})
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", "[Mendel BOT Research Log]"))
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d')}"
    send_notification(channel=channel, subject=subject, markdown_body=content)

    # 3. Record state
    retention_days = int(agent_cfg.get("retention_days", 90))
    state = StateStore(agent_name=str(agent_cfg.get("name", "research")), retention_days=retention_days)
    seen_ids = [f"log:{payload['date_cn']}"] + [
        f"commit:{c['sha']}" for r in payload["active_repos"] for c in r["commits"] if c.get("sha")
    ]
    state.mark_seen(seen_ids)
    state.save()
    print(f"[INFO] Sent Mendel BOT Research Log via {channel} and updated state ({len(seen_ids)} entries).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
