"""Chief of Staff (secretary) team management and health-check script."""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
AGENT_DIR = Path(__file__).resolve().parent
CN_TZ = timezone(timedelta(hours=8))


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def load_config() -> dict[str, Any]:
    """Load secretary team configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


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
    """Find the most recent timestamped JSON dump in a raw data directory."""
    if not raw_dir.exists():
        return None
    json_files = [
        p for p in raw_dir.iterdir() if p.is_file() and p.suffix == ".json" and p.name != "articles_excerpt.json"
    ]
    if not json_files:
        return None
    return max(json_files, key=lambda p: p.stat().st_mtime)


def inspect_member(member: dict[str, Any]) -> dict[str, Any]:
    """Inspect health and latest artifacts for a registered team member."""
    config_path = REPO_ROOT / str(member.get("config_path", ""))
    prompt_path = REPO_ROOT / str(member.get("prompt_path", ""))
    state_path = REPO_ROOT / str(member.get("state_path", ""))
    raw_dir = REPO_ROOT / str(member.get("raw_dir", ""))
    briefing_path = REPO_ROOT / str(member.get("briefing_path", ""))

    latest_raw = _latest_raw_dump(raw_dir)
    return {
        "name": str(member.get("name", "")),
        "display_name": str(member.get("display_name", member.get("name", ""))),
        "department": str(member.get("department", "")),
        "enabled": bool(member.get("enabled", True)),
        "reports_directly": bool(member.get("reports_directly", True)),
        "schedule": str(member.get("schedule", "未设置")),
        "config_ok": config_path.exists(),
        "prompt_ok": prompt_path.exists(),
        "seen_count": _count_seen(state_path),
        "latest_raw": f"{latest_raw.name} ({_format_mtime(latest_raw)})" if latest_raw else "无",
        "latest_briefing": _format_mtime(briefing_path) if briefing_path.exists() else "无",
    }


def print_team_status(config: dict[str, Any], dry_run: bool) -> int:
    """Print a concise status overview of the secretary team."""
    memory_path = REPO_ROOT / str(config.get("memory_file", "data/memory/preferences.md"))
    feedback_path = REPO_ROOT / str(config.get("feedback_file", "data/memory/feedback_log.md"))
    prompt_path = AGENT_DIR / "prompt.md"
    members = config.get("team_members", [])

    display_name = str(config.get("agent", {}).get("display_name", "Secretary Agent"))
    prefix = "[DRY-RUN] " if dry_run else ""
    print(f"{prefix}=== {display_name} 个人秘书团队管理巡检 ===")
    print(f"团队共享记忆本: {'OK' if memory_path.exists() else 'MISSING'} ({memory_path})")
    print(f"用户反馈记录本: {'OK' if feedback_path.exists() else 'MISSING'} ({feedback_path})")
    print(f"秘书长职责规范: {'OK' if prompt_path.exists() else 'MISSING'} ({prompt_path})")
    print(f"已登记部门专员: {len(members)} 名")

    for member in members:
        info = inspect_member(member)
        mode = "直报本人" if info["reports_directly"] else "汇总汇报"
        status = "启用" if info["enabled"] else "停用"
        health = "OK" if (info["config_ok"] and info["prompt_ok"]) else "ERR"
        print(
            f"\n- {info['display_name']} ({info['department']} / {info['name']})\n"
            f"  状态: {status} | 配置健康: {health} | 汇报模式: {mode} | 排期: {info['schedule']}\n"
            f"  历史已去重条目: {info['seen_count']} | 最近抓取: {info['latest_raw']} | 最近简报: {info['latest_briefing']}"
        )
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Secretary team management and status checker.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Inspect team status without making external calls or modifying state.",
    )
    parser.add_argument(
        "--status",
        action="store_true",
        help="Print current status of all registered department agents.",
    )
    return parser.parse_args()


def main() -> int:
    _configure_stdio()
    args = parse_args()
    config = load_config()
    return print_team_status(config=config, dry_run=args.dry_run)


if __name__ == "__main__":
    raise SystemExit(main())
