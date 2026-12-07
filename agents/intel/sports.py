"""Evening sports & esports watch-guide module (football, F1, CS2, Valorant)."""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx
import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from shared.llm import generate_text, has_api_key  # noqa: E402
from shared.notify import send_notification  # noqa: E402
from shared.state import StateStore  # noqa: E402

AGENT_DIR = Path(__file__).resolve().parent
RAW_DIR = REPO_ROOT / "data" / "raw" / "intel"
CN_TZ = timezone(timedelta(hours=8))
USER_AGENT = "Personal-Intel-Sports/1.0 (+https://github.com)"

_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_VLR_ITEM_RE = re.compile(
    r'<a\s+href="(/\d+/[^"]+)"\s+class="wf-module-item match-item[^"]*">(.*?)</a>',
    re.DOTALL,
)
_VLR_TEAM_RE = re.compile(
    r'<div\s+class="match-item-vs-team-name">\s*<div\s+class="text-of">(.*?)</div>',
    re.DOTALL,
)
_VLR_STATUS_RE = re.compile(r'<div\s+class="ml-status[^"]*">(.*?)</div>', re.DOTALL)
_VLR_ETA_RE = re.compile(r'<div\s+class="ml-eta[^"]*">(.*?)</div>', re.DOTALL)
_VLR_SERIES_RE = re.compile(
    r'<div\s+class="match-item-event-series[^"]*">(.*?)</div>',
    re.DOTALL,
)
_VLR_EVENT_RE = re.compile(
    r'<div\s+class="match-item-event\s+text-of">(.*?)</div>\s*<div\s+class="match-item-icon"',
    re.DOTALL,
)
_ETA_PART_RE = re.compile(r"(\d+)\s*([wdhm])", re.IGNORECASE)


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _clean_html(raw: str) -> str:
    """Strip HTML tags, unescape entities, and collapse whitespace."""
    return _WS_RE.sub(" ", html.unescape(_TAG_RE.sub(" ", raw))).strip()


def _parse_iso_utc(raw: str) -> datetime | None:
    """Parse an ISO8601 timestamp string into a UTC-aware datetime."""
    if not raw:
        return None
    normalized = raw.strip().replace("Z", "+00:00")
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _format_cn_time(dt_utc: datetime, base_date_cn: datetime) -> str:
    """Format a UTC datetime as concise Beijing time relative to tonight."""
    dt_cn = dt_utc.astimezone(CN_TZ)
    day_diff = (dt_cn.date() - base_date_cn.date()).days
    if day_diff == 0:
        return dt_cn.strftime("%H:%M")
    if day_diff == 1:
        return f"次日 {dt_cn.strftime('%H:%M')}"
    return dt_cn.strftime("%m-%d %H:%M")


def _parse_vlr_eta(eta_text: str) -> timedelta | None:
    """Parse VLR relative countdown like '2m', '3h 20m', '1d 4h' into timedelta."""
    if not eta_text:
        return None
    total = timedelta()
    matched = False
    for value_s, unit in _ETA_PART_RE.findall(eta_text):
        matched = True
        value = int(value_s)
        u = unit.lower()
        if u == "w":
            total += timedelta(weeks=value)
        elif u == "d":
            total += timedelta(days=value)
        elif u == "h":
            total += timedelta(hours=value)
        elif u == "m":
            total += timedelta(minutes=value)
    return total if matched else None


def _in_watch_window(
    start_utc: datetime,
    is_live: bool,
    window_start_utc: datetime,
    window_end_utc: datetime,
) -> bool:
    """Return True if a match is live or starts within tonight's watch window."""
    if is_live:
        return True
    return window_start_utc <= start_utc <= window_end_utc


def _team_matches_any(team_name: str, patterns: list[str]) -> bool:
    """Case-insensitive substring check against configured team patterns."""
    lowered = team_name.lower()
    return any(p.lower() in lowered for p in patterns)


def fetch_football(
    client: httpx.Client,
    cfg: dict[str, Any],
    now_cn: datetime,
    window_start_utc: datetime,
    window_end_utc: datetime,
    preview_end_utc: datetime,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, str]]:
    """Fetch tonight's football matches and upcoming configured priority-team previews from ESPN."""
    priority_teams = [str(t) for t in cfg.get("priority_teams", [])]
    notable_teams = [str(t) for t in cfg.get("notable_teams", [])]
    leagues = cfg.get("leagues", [])

    query_dates = [
        now_cn.strftime("%Y%m%d"),
        (now_cn + timedelta(days=1)).strftime("%Y%m%d"),
    ]

    matches: list[dict[str, Any]] = []
    highlights: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    ok_count = 0

    for league in leagues:
        slug = str(league["slug"])
        league_name = str(league["name"])
        always_include = bool(league.get("always_include_all", False))
        league_ok = False

        for date_str in query_dates:
            url = (
                f"https://site.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard"
                f"?dates={date_str}"
            )
            try:
                resp = client.get(url)
                resp.raise_for_status()
                data = resp.json()
                league_ok = True
            except Exception as exc:
                print(f"[WARN] ESPN soccer '{league_name}' ({date_str}) failed: {exc}", file=sys.stderr)
                continue

            for ev in data.get("events", []):
                ev_id = str(ev.get("id", ""))
                if not ev_id or ev_id in seen_ids:
                    continue

                start_utc = _parse_iso_utc(str(ev.get("date", "")))
                if start_utc is None:
                    continue

                comp = (ev.get("competitions") or [{}])[0]
                competitors = comp.get("competitors") or []
                if len(competitors) < 2:
                    continue

                home = next((c for c in competitors if c.get("homeAway") == "home"), competitors[0])
                away = next((c for c in competitors if c.get("homeAway") == "away"), competitors[1])
                home_name = str(home.get("team", {}).get("displayName", "TBD"))
                away_name = str(away.get("team", {}).get("displayName", "TBD"))

                status_type = comp.get("status", {}).get("type", {})
                state = str(status_type.get("state", "pre")).lower()
                is_live = state == "in"
                if state == "post":
                    continue

                if not _in_watch_window(start_utc, is_live, window_start_utc, window_end_utc):
                    continue

                is_priority = _team_matches_any(home_name, priority_teams) or _team_matches_any(
                    away_name, priority_teams
                )
                notable_count = int(_team_matches_any(home_name, notable_teams)) + int(
                    _team_matches_any(away_name, notable_teams)
                )

                if not (is_priority or always_include or notable_count >= 1):
                    continue

                seen_ids.add(ev_id)
                link = ""
                for lnk in ev.get("links") or []:
                    if isinstance(lnk, dict) and lnk.get("href"):
                        link = str(lnk["href"])
                        break

                matches.append(
                    {
                        "id": f"football:{ev_id}",
                        "sport": "football",
                        "league": league_name,
                        "home": home_name,
                        "away": away_name,
                        "matchup": f"{home_name} vs {away_name}",
                        "start_utc": start_utc.isoformat(),
                        "start_cn": _format_cn_time(start_utc, now_cn),
                        "status": "LIVE" if is_live else "UPCOMING",
                        "is_priority": is_priority,
                        "notable_score": (3 if is_priority else 0) + notable_count + (1 if always_include else 0),
                        "url": link,
                    }
                )

        if league_ok:
            ok_count += 1

    for team_cfg in cfg.get("preview_teams", []):
        league_slug = str(team_cfg.get("league", "")).strip()
        team_id = str(team_cfg.get("team_id", "")).strip()
        team_tag = str(team_cfg.get("tag", "焦点队预告")).strip()
        if not league_slug or not team_id:
            continue
        try:
            team_resp = client.get(
                f"https://site.api.espn.com/apis/site/v2/sports/soccer/{league_slug}/teams/{team_id}/schedule"
            )
            team_resp.raise_for_status()
            team_data = team_resp.json()
            now_utc = now_cn.astimezone(timezone.utc)
            for ev in team_data.get("events", []):
                start_utc = _parse_iso_utc(str(ev.get("date", "")))
                if start_utc is None or not (window_end_utc < start_utc <= preview_end_utc):
                    continue
                comp = (ev.get("competitions") or [{}])[0]
                state = str(comp.get("status", {}).get("type", {}).get("state", "pre")).lower()
                if state == "post" or start_utc < now_utc:
                    continue
                name = str(ev.get("name") or ev.get("shortName") or "Upcoming Match")
                league_label = str(ev.get("seasonType", {}).get("name") or league_slug)
                highlights.append(
                    {
                        "sport": "football",
                        "league": league_label,
                        "title": name,
                        "start_utc": start_utc.isoformat(),
                        "start_cn": start_utc.astimezone(CN_TZ).strftime("%m-%d %H:%M"),
                        "tag": team_tag,
                    }
                )
                break
        except Exception as exc:
            print(f"[WARN] ESPN team preview fetch failed ({league_slug}/{team_id}): {exc}", file=sys.stderr)

    matches.sort(key=lambda m: (not m["is_priority"], -m["notable_score"], m["start_utc"]))
    status = {"football": f"OK ({ok_count}/{len(leagues)} leagues, {len(matches)} matches)"}
    return matches, highlights, status


def fetch_f1(
    client: httpx.Client,
    cfg: dict[str, Any],
    now_cn: datetime,
    window_start_utc: datetime,
    window_end_utc: datetime,
    preview_end_utc: datetime,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], dict[str, str]]:
    """Fetch F1 sessions from Jolpica Ergast-compatible API."""
    if not cfg.get("enabled", True):
        return [], [], {"f1": "DISABLED"}

    url = str(cfg.get("jolpica_url", "https://api.jolpi.ca/ergast/f1/current.json"))
    include_practice = bool(cfg.get("include_practice", False))

    try:
        resp = client.get(url)
        resp.raise_for_status()
        races = resp.json().get("MRData", {}).get("RaceTable", {}).get("Races", [])
    except Exception as exc:
        print(f"[WARN] Jolpica F1 fetch failed: {exc}", file=sys.stderr)
        return [], [], {"f1": f"ERR ({exc})"}

    session_defs = [
        ("SprintQualifying", "冲刺排位赛"),
        ("Sprint", "冲刺赛"),
        ("Qualifying", "排位赛"),
    ]
    if include_practice:
        session_defs = [
            ("FirstPractice", "一练"),
            ("SecondPractice", "二练"),
            ("ThirdPractice", "三练"),
        ] + session_defs

    matches: list[dict[str, Any]] = []
    highlights: list[dict[str, Any]] = []
    now_utc = now_cn.astimezone(timezone.utc)

    for race in races:
        race_name = str(race.get("raceName", "F1 Grand Prix"))
        circuit_name = str(race.get("Circuit", {}).get("circuitName", ""))
        wiki_url = str(race.get("url", ""))
        round_no = str(race.get("round", ""))

        sessions: list[tuple[str, datetime]] = []
        for key, label in session_defs:
            sec = race.get(key)
            if isinstance(sec, dict) and sec.get("date") and sec.get("time"):
                dt = _parse_iso_utc(f"{sec['date']}T{sec['time']}")
                if dt:
                    sessions.append((label, dt))

        if race.get("date") and race.get("time"):
            race_dt = _parse_iso_utc(f"{race['date']}T{race['time']}")
            if race_dt:
                sessions.append(("正赛", race_dt))

        for label, dt_utc in sessions:
            is_live = dt_utc <= now_utc <= dt_utc + timedelta(hours=2)
            if _in_watch_window(dt_utc, is_live, window_start_utc, window_end_utc):
                matches.append(
                    {
                        "id": f"f1:{round_no}:{label}",
                        "sport": "f1",
                        "league": f"F1 第 {round_no} 站",
                        "matchup": f"{race_name} · {label}",
                        "circuit": circuit_name,
                        "start_utc": dt_utc.isoformat(),
                        "start_cn": _format_cn_time(dt_utc, now_cn),
                        "status": "LIVE" if is_live else "UPCOMING",
                        "is_priority": True,
                        "url": wiki_url,
                    }
                )
            elif window_end_utc < dt_utc <= preview_end_utc and label in {"排位赛", "冲刺赛", "正赛"}:
                highlights.append(
                    {
                        "sport": "f1",
                        "league": f"F1 第 {round_no} 站",
                        "title": f"{race_name} · {label}",
                        "start_utc": dt_utc.isoformat(),
                        "start_cn": dt_utc.astimezone(CN_TZ).strftime("%m-%d %H:%M"),
                        "tag": "F1 预告",
                    }
                )

    matches.sort(key=lambda m: m["start_utc"])
    highlights.sort(key=lambda h: h["start_utc"])
    return matches, highlights[:3], {"f1": f"OK ({len(matches)} tonight, {len(highlights)} upcoming)"}


def fetch_cs2(
    client: httpx.Client,
    cfg: dict[str, Any],
    now_cn: datetime,
    window_start_utc: datetime,
    window_end_utc: datetime,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Fetch top-tier CS2 matches from BO3.gg public API."""
    if not cfg.get("enabled", True):
        return [], {"cs2": "DISABLED"}

    url = str(cfg.get("api_url", ""))
    allowed_tiers = {str(t).lower() for t in cfg.get("allowed_tiers", ["s", "a"])}
    top_rank = int(cfg.get("top_rank_threshold", 20))
    max_matches = int(cfg.get("max_matches", 10))

    try:
        resp = client.get(url)
        resp.raise_for_status()
        results = resp.json().get("results", [])
    except Exception as exc:
        print(f"[WARN] BO3.gg CS2 fetch failed: {exc}", file=sys.stderr)
        return [], {"cs2": f"ERR ({exc})"}

    matches: list[dict[str, Any]] = []
    for item in results:
        tier = str(item.get("tier") or "").lower()
        t1 = item.get("team1") or {}
        t2 = item.get("team2") or {}
        t1_name = str(t1.get("name") or "TBD")
        t2_name = str(t2.get("name") or "TBD")
        r1 = t1.get("rank")
        r2 = t2.get("rank")
        has_top_team = (isinstance(r1, int) and 0 < r1 <= top_rank) or (
            isinstance(r2, int) and 0 < r2 <= top_rank
        )
        if tier not in allowed_tiers and not has_top_team:
            continue

        start_utc = _parse_iso_utc(str(item.get("start_date") or ""))
        if start_utc is None:
            continue

        status_raw = str(item.get("status") or "").lower()
        is_live = status_raw == "current"
        if not _in_watch_window(start_utc, is_live, window_start_utc, window_end_utc):
            continue

        tournament_name = str((item.get("tournament") or {}).get("name") or "CS2 赛事")
        bo_type = item.get("bo_type")
        bo_label = f"BO{bo_type}" if bo_type else ""
        slug = str(item.get("slug") or "")

        rank_str = []
        if isinstance(r1, int) and r1 > 0:
            rank_str.append(f"{t1_name} #{r1}")
        if isinstance(r2, int) and r2 > 0:
            rank_str.append(f"{t2_name} #{r2}")

        tier_rank = {"s": 0, "a": 1, "b": 2, "c": 3}.get(tier, 4)
        matches.append(
            {
                "id": f"cs2:{item.get('id')}",
                "sport": "cs2",
                "league": tournament_name,
                "tier": tier.upper() if tier else "OTHER",
                "bo": bo_label,
                "matchup": f"{t1_name} vs {t2_name}",
                "ranks": " / ".join(rank_str),
                "start_utc": start_utc.isoformat(),
                "start_cn": _format_cn_time(start_utc, now_cn),
                "status": "LIVE" if is_live else "UPCOMING",
                "is_priority": tier == "s",
                "_sort_tier": tier_rank,
                "url": f"https://bo3.gg/matches/{slug}" if slug else "",
            }
        )

    matches.sort(key=lambda m: (m["_sort_tier"], m["start_utc"]))
    for m in matches:
        m.pop("_sort_tier", None)
    matches = matches[:max_matches]
    return matches, {"cs2": f"OK ({len(matches)} matches)"}


def fetch_valorant(
    client: httpx.Client,
    cfg: dict[str, Any],
    now_cn: datetime,
    window_start_utc: datetime,
    window_end_utc: datetime,
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Fetch upcoming and live Valorant matches from VLR.gg."""
    if not cfg.get("enabled", True):
        return [], {"valorant": "DISABLED"}

    url = str(cfg.get("matches_url", "https://www.vlr.gg/matches"))
    priority_keywords = [str(k).lower() for k in cfg.get("priority_event_keywords", [])]
    max_matches = int(cfg.get("max_matches", 10))

    try:
        resp = client.get(url)
        resp.raise_for_status()
        page_html = resp.text
    except Exception as exc:
        print(f"[WARN] VLR.gg Valorant fetch failed: {exc}", file=sys.stderr)
        return [], {"valorant": f"ERR ({exc})"}

    now_utc = now_cn.astimezone(timezone.utc)
    priority_matches: list[dict[str, Any]] = []
    fallback_matches: list[dict[str, Any]] = []

    for href, block in _VLR_ITEM_RE.findall(page_html):
        teams = [_clean_html(t) for t in _VLR_TEAM_RE.findall(block)]
        if len(teams) < 2:
            continue
        t1, t2 = teams[0], teams[1]

        status_m = _VLR_STATUS_RE.search(block)
        status_text = _clean_html(status_m.group(1)) if status_m else ""
        is_live = status_text.upper() == "LIVE"

        eta_m = _VLR_ETA_RE.search(block)
        eta_text = _clean_html(eta_m.group(1)) if eta_m else ""
        if is_live:
            start_utc = now_utc
        else:
            delta = _parse_vlr_eta(eta_text)
            if delta is None:
                continue
            start_utc = now_utc + delta

        if not _in_watch_window(start_utc, is_live, window_start_utc, window_end_utc):
            continue

        series_m = _VLR_SERIES_RE.search(block)
        series_text = _clean_html(series_m.group(1)) if series_m else ""
        event_m = _VLR_EVENT_RE.search(block)
        event_raw = event_m.group(1) if event_m else ""
        if series_m:
            event_raw = event_raw.replace(series_m.group(0), "")
        event_name = _clean_html(event_raw) or "Valorant 赛事"

        haystack = f"{event_name} {series_text}".lower()
        is_priority_event = any(kw in haystack for kw in priority_keywords)

        entry = {
            "id": f"valorant:{href}",
            "sport": "valorant",
            "league": event_name,
            "stage": series_text,
            "matchup": f"{t1} vs {t2}",
            "start_utc": start_utc.isoformat(),
            "start_cn": "进行中" if is_live else _format_cn_time(start_utc, now_cn),
            "status": "LIVE" if is_live else "UPCOMING",
            "is_priority": is_priority_event,
            "url": f"https://www.vlr.gg{href}",
        }
        if is_priority_event:
            priority_matches.append(entry)
        else:
            fallback_matches.append(entry)

    selected = priority_matches[:max_matches]
    if len(selected) < 4 and fallback_matches:
        selected.extend(fallback_matches[: max(0, 4 - len(selected))])

    selected.sort(key=lambda m: (not m["is_priority"], m["start_utc"]))
    return selected, {"valorant": f"OK ({len(selected)} matches)"}


def save_raw_schedule(payload: dict[str, Any], now_cn: datetime) -> Path:
    """Persist fetched schedule to data/raw/intel/ for decoupled inspection."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    raw_path = RAW_DIR / f"sports_{now_cn.strftime('%Y%m%d_%H%M%S')}.json"
    serialized = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    raw_path.write_text(serialized, encoding="utf-8")
    (RAW_DIR / "latest_sports_schedule.json").write_text(serialized, encoding="utf-8")
    return raw_path


def format_schedule_for_llm(payload: dict[str, Any]) -> str:
    """Render structured schedule JSON into a clean prompt payload for Gemini."""
    lines = [
        f"当前时间（北京时间）：{payload['fetched_at_cn']}",
        f"观赛时间窗口：{payload['window_cn']}",
        f"今晚候选比赛总数：{payload['total_matches']}",
        "",
        "请严格基于以下真实赛程数据生成晚间观赛指南（禁止编造任何未列出的比赛或时间）：",
        json.dumps(
            {
                "football": payload["football"],
                "f1": payload["f1"],
                "cs2": payload["cs2"],
                "valorant": payload["valorant"],
                "upcoming_highlights": payload["upcoming_highlights"],
            },
            indent=2,
            ensure_ascii=False,
        ),
    ]
    return "\n".join(lines)


def format_dry_run_preview(payload: dict[str, Any], raw_path: Path) -> str:
    """Format a readable preview when GEMINI_API_KEY is not configured during --dry-run."""
    lines = [
        "[DRY-RUN] 未检测到 GEMINI_API_KEY，跳过 Gemini 撰写；已保存原始赛程数据。",
        f"[DRY-RUN] 原始数据文件: {raw_path}",
        f"[DRY-RUN] 观赛窗口: {payload['window_cn']} | 共 {payload['total_matches']} 场候选",
    ]

    sections = [
        ("足球 (Football)", payload["football"]),
        ("F1 赛车", payload["f1"]),
        ("CS2", payload["cs2"]),
        ("Valorant", payload["valorant"]),
    ]
    for title, items in sections:
        lines.append(f"\n=== {title} ({len(items)} 场) ===")
        if not items:
            lines.append("  (今晚暂无符合条件的场次)")
            continue
        for idx, m in enumerate(items, start=1):
            star = "⭐ " if m.get("is_priority") else ""
            extra = f" [{m['tier']} {m['bo']}]" if m.get("tier") else ""
            lines.append(
                f"{idx}. {star}[{m['start_cn']}] [{m['league']}]{extra} {m['matchup']} ({m['status']})"
            )
            if m.get("url"):
                lines.append(f"   {m['url']}")

    if payload["upcoming_highlights"]:
        lines.append("\n=== 未来 7 天重磅预告 ===")
        for h in payload["upcoming_highlights"]:
            lines.append(f"- [{h['tag']}] {h['start_cn']} | {h['league']} | {h['title']}")

    return "\n".join(lines)


def run_send_file(config: dict[str, Any], briefing_path: Path, dry_run: bool) -> int:
    """Send a synthesized Markdown watch guide to the configured channel."""
    if not briefing_path.exists():
        print(f"[ERR] Briefing file not found: {briefing_path}", file=sys.stderr)
        return 1

    body = briefing_path.read_text(encoding="utf-8").strip()
    if not body:
        print(f"[ERR] Briefing file is empty: {briefing_path}", file=sys.stderr)
        return 1

    notify_cfg = config.get("notify", {})
    display_name = str(config.get("agent", {}).get("display_name", "Intel Agent"))
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 晚间观赛指南]"))
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d')}"

    if dry_run:
        print(f"[DRY-RUN] Channel: {channel}")
        print(f"[DRY-RUN] Subject: {subject}")
        print("[DRY-RUN] Preview (first 400 chars):")
        print(body[:400])
        return 0

    send_notification(channel=channel, subject=subject, markdown_body=body)
    print(f"[INFO] Sent {display_name} watch guide via {channel}: {subject}")
    return 0


def collect_schedule(config: dict[str, Any], verbose: bool = True) -> dict[str, Any]:
    """Collect tonight's football, F1, CS2, and Valorant schedule."""
    win_cfg = config.get("window", {})
    start_hour = int(win_cfg.get("start_hour_cn", 17))
    end_next_hour = int(win_cfg.get("end_next_day_hour_cn", 8))
    preview_days = int(win_cfg.get("preview_days", 7))

    now_utc = datetime.now(timezone.utc)
    now_cn = now_utc.astimezone(CN_TZ)

    window_start_cn = now_cn.replace(hour=start_hour, minute=0, second=0, microsecond=0)
    window_end_cn = (now_cn + timedelta(days=1)).replace(
        hour=end_next_hour, minute=0, second=0, microsecond=0
    )
    window_start_utc = window_start_cn.astimezone(timezone.utc)
    window_end_utc = window_end_cn.astimezone(timezone.utc)
    preview_end_utc = (now_cn + timedelta(days=preview_days)).astimezone(timezone.utc)

    headers = {"User-Agent": USER_AGENT}
    with httpx.Client(timeout=15.0, follow_redirects=True, headers=headers) as client:
        football, fb_hi, fb_status = fetch_football(
            client,
            config.get("football", {}),
            now_cn,
            window_start_utc,
            window_end_utc,
            preview_end_utc,
        )
        f1, f1_hi, f1_status = fetch_f1(
            client,
            config.get("f1", {}),
            now_cn,
            window_start_utc,
            window_end_utc,
            preview_end_utc,
        )
        cs2, cs2_status = fetch_cs2(
            client,
            config.get("esports", {}).get("cs2", {}),
            now_cn,
            window_start_utc,
            window_end_utc,
        )
        valorant, val_status = fetch_valorant(
            client,
            config.get("esports", {}).get("valorant", {}),
            now_cn,
            window_start_utc,
            window_end_utc,
        )

    statuses = {**fb_status, **f1_status, **cs2_status, **val_status}
    highlights = sorted(fb_hi + f1_hi, key=lambda h: h["start_utc"])
    total_matches = len(football) + len(f1) + len(cs2) + len(valorant)

    payload = {
        "fetched_at_cn": now_cn.strftime("%Y-%m-%d %H:%M"),
        "date_cn": now_cn.strftime("%Y-%m-%d"),
        "window_cn": (
            f"{window_start_cn.strftime('%m-%d %H:%M')} ~ "
            f"{window_end_cn.strftime('%m-%d %H:%M')} (北京时间)"
        ),
        "sources_status": statuses,
        "total_matches": total_matches,
        "football": football,
        "f1": f1,
        "cs2": cs2,
        "valorant": valorant,
        "upcoming_highlights": highlights,
    }
    raw_path = save_raw_schedule(payload, now_cn=now_cn)

    if verbose:
        for k, v in statuses.items():
            print(f"[FETCH] {k:10s}: {v}")
        print(
            f"[INFO] Window: {payload['window_cn']} | Total matches: {total_matches} | Raw: {raw_path}"
        )

    return {"payload": payload, "raw_path": raw_path, "now_cn": now_cn}


def _render_placeholders(text: str) -> str:
    """Replace template placeholders when running from *.example.* in public cloud repos."""
    display_name = (os.getenv("INTEL_DISPLAY_NAME") or "Hermes BOT").strip()
    return text.replace("{{INTEL_NAME}}", display_name)


def _load_sports_config() -> dict[str, Any]:
    cfg_path = AGENT_DIR / "sports_config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "sports_config.example.yaml"
    return yaml.safe_load(_render_placeholders(cfg_path.read_text(encoding="utf-8")))


def run_sports(
    dry_run: bool = False,
    collect: bool = False,
    send_file: Path | None = None,
) -> int:
    """Execute evening sports & esports watch-guide workflow."""
    _configure_stdio()
    config = _load_sports_config()

    if send_file is not None:
        return run_send_file(config=config, briefing_path=send_file, dry_run=dry_run)

    result = collect_schedule(config=config, verbose=True)
    payload = result["payload"]
    raw_path = Path(result["raw_path"]).resolve()
    now_cn = result["now_cn"]

    if collect:
        memory_path = (REPO_ROOT / str(config.get("memory_file", "data/memory/preferences.md"))).resolve()
        prompt_path = (AGENT_DIR / "sports_prompt.md").resolve()
        briefing_path = (
            REPO_ROOT / str(config.get("briefing_output_file", "data/raw/intel/latest_sports_briefing.md"))
        ).resolve()
        print(f"RAW_FILE={raw_path}")
        print(f"MATCH_COUNT={payload['total_matches']}")
        print(f"MEMORY_FILE={memory_path}")
        print(f"PROMPT_FILE={prompt_path}")
        print(f"BRIEFING_FILE={briefing_path}")
        return 0

    if dry_run and not has_api_key():
        print("\n" + format_dry_run_preview(payload, raw_path))
        return 0

    prompt_file = AGENT_DIR / "sports_prompt.md"
    if not prompt_file.exists():
        prompt_file = AGENT_DIR / "sports_prompt.example.md"
    system_prompt = _render_placeholders(prompt_file.read_text(encoding="utf-8")).strip()
    user_prompt = format_schedule_for_llm(payload)
    briefing = generate_text(prompt=user_prompt, system_instruction=system_prompt)
    if not briefing:
        print("[WARN] Gemini returned an empty watch guide.", file=sys.stderr)
        return 1

    briefing_path = REPO_ROOT / str(
        config.get("briefing_output_file", "data/raw/intel/latest_sports_briefing.md")
    )
    briefing_path.parent.mkdir(parents=True, exist_ok=True)
    briefing_path.write_text(briefing.strip() + "\n", encoding="utf-8")

    if dry_run:
        print("\n========== DRY-RUN WATCH GUIDE ==========\n")
        print(briefing)
        print("\n=========================================")
        return 0

    agent_cfg = config.get("agent", {})
    retention_days = int(agent_cfg.get("retention_days", 14))
    state = StateStore(agent_name="intel", retention_days=retention_days)

    notify_cfg = config.get("notify", {})
    display_name = str(agent_cfg.get("display_name", "Intel Agent"))
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 晚间观赛指南]"))
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d')}"

    send_notification(channel=channel, subject=subject, markdown_body=briefing)
    sent_ids = [f"sports:{payload['date_cn']}"] + [
        m["id"]
        for group in ("football", "f1", "cs2", "valorant")
        for m in payload[group]
        if m.get("id")
    ]
    state.mark_seen(sent_ids)
    state.save()
    print(f"[INFO] Sent {display_name} watch guide via {channel} and updated state ({len(sent_ids)} entries).")
    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evening sports & esports watch guide.")
    parser.add_argument("--dry-run", action="store_true", help="Print guide without sending email.")
    parser.add_argument("--collect", action="store_true", help="Collect raw schedule JSON and print paths.")
    parser.add_argument("--fetch-only", action="store_true", help="Alias for --collect.")
    parser.add_argument("--send-file", type=Path, default=None, help="Send a Markdown guide file via email.")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    return run_sports(
        dry_run=args.dry_run,
        collect=args.collect or args.fetch_only,
        send_file=args.send_file,
    )


if __name__ == "__main__":
    raise SystemExit(main())
