"""Mail & calendar specialist helper."""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from shared.notify import send_notification  # noqa: E402
from shared.state import StateStore  # noqa: E402

AGENT_DIR = Path(__file__).resolve().parent
CN_TZ = timezone(timedelta(hours=8))


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def load_config() -> dict[str, Any]:
    """Load mail & calendar agent configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _resolve_repo_path(rel_or_abs: str) -> Path:
    path = Path(rel_or_abs)
    return path if path.is_absolute() else (REPO_ROOT / path)


def handle_record_triage(args: argparse.Namespace, config: dict[str, Any]) -> int:
    """Persist structured triage run counts and mark latest run in state."""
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
        "events_count": args.events_count,
        "drafts_count": args.drafts_count,
        "archived_count": args.archived_count,
        "summary": args.summary.strip(),
    }
    triage_path.parent.mkdir(parents=True, exist_ok=True)
    triage_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    retention_days = int(agent_cfg.get("retention_days", 90))
    state = StateStore(agent_name=str(agent_cfg.get("name", "mailcal")), retention_days=retention_days)
    state.mark_seen([f"triage_{run_id}"])
    state.save()
    display_name = str(agent_cfg.get("display_name", "Mail & Calendar Agent"))
    print(f"[INFO] Recorded {display_name} triage run ({run_id}) -> {triage_path}")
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


def handle_dry_run(config: dict[str, Any]) -> int:
    """Verify mail & calendar config, prompt, shared memory, and plugin CLI readiness."""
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
    print(f"插件 CLI 检测: gmail={gmail_bin} | gcalendar={gcal_bin}")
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

    if args.record_triage:
        return handle_record_triage(args, config)
    if args.send_file is not None:
        return handle_send_file(config, args.send_file, args.dry_run)
    return handle_dry_run(config)


if __name__ == "__main__":
    raise SystemExit(main())
