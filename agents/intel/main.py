"""Daily intelligence agent (fetch -> extract -> summarize -> notify)."""

from __future__ import annotations

import argparse
import calendar
import html
import json
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, urlencode, urlparse, urlunparse

import feedparser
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
USER_AGENT = "Personal-Intel-Agent/1.0 (+https://github.com)"

_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")
_TRACKING_PARAM_PREFIXES = ("utm_",)
_TRACKING_PARAMS = {"ref", "fbclid", "gclid", "mc_cid", "mc_eid"}
_SKIP_TAGS = {"script", "style", "noscript", "svg", "nav", "footer", "header", "aside"}
_BLOCK_TAGS = {"p", "h1", "h2", "h3", "h4", "li", "blockquote", "div", "section", "article"}


class _ReadableTextExtractor(HTMLParser):
    """Lightweight stdlib HTML parser extracting main readable text."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_l = tag.lower()
        if tag_l in _SKIP_TAGS:
            self._skip_depth += 1
        elif self._skip_depth == 0 and tag_l in _BLOCK_TAGS:
            self._parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        if tag_l in _SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        elif self._skip_depth == 0 and tag_l in _BLOCK_TAGS:
            self._parts.append("\n")

    def handle_data(self, data: str) -> None:
        if self._skip_depth == 0 and data:
            self._parts.append(data)


def extract_readable_text(raw_html: str, max_chars: int = 4500) -> str:
    """Extract clean, whitespace-normalized readable text from HTML."""
    parser = _ReadableTextExtractor()
    parser.feed(raw_html)
    parser.close()

    lines: list[str] = []
    for raw_line in "".join(parser._parts).splitlines():
        cleaned = _WHITESPACE_RE.sub(" ", html.unescape(raw_line)).strip()
        if cleaned:
            lines.append(cleaned)

    text = "\n".join(lines)
    if len(text) > max_chars:
        return text[: max_chars - 3].rstrip() + "..."
    return text


def fetch_article_excerpts(
    urls: list[str],
    output_path: Path,
    max_chars: int = 4500,
) -> Path:
    """Fetch full-article HTML excerpts for selected candidate URLs."""
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    headers = {"User-Agent": USER_AGENT}
    articles: list[dict[str, Any]] = []

    with httpx.Client(timeout=20.0, follow_redirects=True, headers=headers) as client:
        for url in urls:
            entry: dict[str, Any] = {
                "url": url,
                "status": None,
                "ok": False,
                "char_count": 0,
                "text": "",
                "error": "",
            }
            try:
                resp = client.get(url)
                entry["status"] = resp.status_code
                resp.raise_for_status()
                content_type = resp.headers.get("content-type", "").lower()
                if "html" not in content_type and "xml" not in content_type and "text" not in content_type:
                    entry["error"] = f"Skipped non-text content-type: {content_type or 'unknown'}"
                else:
                    text = extract_readable_text(resp.text, max_chars=max_chars)
                    entry["ok"] = bool(text)
                    entry["char_count"] = len(text)
                    entry["text"] = text
                    if not text:
                        entry["error"] = "No readable text extracted"
            except Exception as exc:
                entry["error"] = str(exc)

            status_label = "OK" if entry["ok"] else f"SKIP ({entry['error']})"
            print(f"[ARTICLE] {url} -> {status_label} ({entry['char_count']} chars)")
            articles.append(entry)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "fetched_at": now_cn.isoformat(),
        "count": len(articles),
        "articles": articles,
    }
    output_path.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"ARTICLES_FILE={output_path.resolve()}")
    return output_path


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows without crashing on special chars."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def canonicalize_url(raw_url: str) -> str:
    """Normalize a URL by removing tracking query params and fragments."""
    url = raw_url.strip()
    if not url:
        return ""
    parsed = urlparse(url)
    clean_query = [
        (k, v)
        for k, v in parse_qsl(parsed.query, keep_blank_values=True)
        if not k.lower().startswith(_TRACKING_PARAM_PREFIXES)
        and k.lower() not in _TRACKING_PARAMS
    ]
    normalized_path = parsed.path.rstrip("/") or "/"
    return urlunparse(
        (
            parsed.scheme.lower(),
            parsed.netloc.lower(),
            normalized_path,
            parsed.params,
            urlencode(clean_query),
            "",
        )
    )


def clean_text(raw_text: str, max_len: int = 400) -> str:
    """Strip HTML tags, unescape entities, collapse whitespace, and truncate."""
    if not raw_text:
        return ""
    text = html.unescape(_TAG_RE.sub(" ", raw_text))
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if len(text) > max_len:
        return text[: max_len - 3].rstrip() + "..."
    return text


def parse_entry_datetime(entry: Any) -> datetime | None:
    """Extract a UTC-aware datetime from a feedparser entry if available."""
    for field in ("published_parsed", "updated_parsed", "created_parsed"):
        parsed_struct = entry.get(field)
        if parsed_struct:
            try:
                ts = calendar.timegm(parsed_struct)
                return datetime.fromtimestamp(ts, tz=timezone.utc)
            except (TypeError, ValueError, OverflowError):
                continue
    return None


def fetch_source(
    client: httpx.Client,
    source: dict[str, Any],
    default_lookback_hours: int,
    max_items: int,
    exclude_keywords: list[str],
    now_utc: datetime,
) -> tuple[list[dict[str, Any]], bool]:
    """Fetch and normalize items from a single RSS/Atom/API source."""
    name = str(source["name"])
    category = str(source["category"])
    url = str(source["url"])
    lookback_hours = int(source.get("lookback_hours", default_lookback_hours))
    cutoff = now_utc - timedelta(hours=lookback_hours)

    try:
        resp = client.get(url)
        resp.raise_for_status()
    except Exception as exc:
        print(f"[WARN] Failed to fetch '{name}' ({url}): {exc}", file=sys.stderr)
        return [], False

    feed = feedparser.parse(resp.text)
    if getattr(feed, "bozo", False) and not getattr(feed, "entries", None):
        print(
            f"[WARN] Failed to parse feed '{name}' ({url}): {getattr(feed, 'bozo_exception', 'unknown error')}",
            file=sys.stderr,
        )
        return [], False

    items: list[dict[str, Any]] = []
    for entry in feed.entries[:max_items]:
        title = clean_text(str(entry.get("title", "")), max_len=200)
        link = canonicalize_url(str(entry.get("link", "")))
        if not title or not link:
            continue

        published_dt = parse_entry_datetime(entry)
        if published_dt is not None and published_dt < cutoff:
            continue

        raw_summary = entry.get("summary") or entry.get("description") or ""
        if not raw_summary and entry.get("content"):
            content_list = entry.get("content")
            if isinstance(content_list, list) and content_list:
                raw_summary = content_list[0].get("value", "")
        summary = clean_text(str(raw_summary), max_len=2000)

        haystack = f"{title} {summary}".lower()
        if any(kw in haystack for kw in exclude_keywords):
            continue

        items.append(
            {
                "id": link,
                "title": title,
                "url": link,
                "source": name,
                "category": category,
                "published_at": published_dt.isoformat() if published_dt else "",
                "summary": summary,
            }
        )

    return items, True


def dedupe_and_balance(
    items: list[dict[str, Any]],
    state: StateStore,
    max_total: int,
) -> list[dict[str, Any]]:
    """Deduplicate items within batch and against historical state, then balance categories."""
    seen_ids: set[str] = set()
    seen_titles: set[str] = set()
    unique_items: list[dict[str, Any]] = []

    for item in items:
        item_id = str(item["id"])
        norm_title = _WHITESPACE_RE.sub(" ", item["title"].lower()).strip()
        if item_id in seen_ids or norm_title in seen_titles:
            continue
        seen_ids.add(item_id)
        seen_titles.add(norm_title)
        unique_items.append(item)

    fresh_items = state.filter_new(unique_items, id_key="id")
    if len(fresh_items) <= max_total:
        return fresh_items

    buckets: dict[str, list[dict[str, Any]]] = defaultdict(list)
    category_order: list[str] = []
    for item in fresh_items:
        cat = item["category"]
        if cat not in buckets:
            category_order.append(cat)
        buckets[cat].append(item)

    balanced: list[dict[str, Any]] = []
    idx = 0
    while len(balanced) < max_total:
        added_any = False
        for cat in category_order:
            cat_items = buckets[cat]
            if idx < len(cat_items):
                balanced.append(cat_items[idx])
                added_any = True
                if len(balanced) >= max_total:
                    break
        if not added_any:
            break
        idx += 1

    return balanced


def save_raw_items(items: list[dict[str, Any]], now_cn: datetime) -> Path:
    """Persist fetched candidates to data/raw/intel/ for decoupled inspection."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    raw_path = RAW_DIR / f"{now_cn.strftime('%Y%m%d_%H%M%S')}.json"
    payload = {
        "fetched_at": now_cn.isoformat(),
        "count": len(items),
        "items": items,
    }
    raw_path.write_text(
        json.dumps(payload, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    return raw_path


def format_candidates_for_llm(items: list[dict[str, Any]], now_cn: datetime) -> str:
    """Render candidate items into a compact prompt payload for Gemini."""
    lines = [
        f"当前时间（北京时间）：{now_cn.strftime('%Y-%m-%d %H:%M')}",
        f"候选条目总数：{len(items)}",
        "",
        "请从以下候选中筛选并生成简报：",
    ]
    for i, item in enumerate(items, start=1):
        lines.append(
            f"[{i}] 方向: {item['category']} | 来源: {item['source']} | 发布时间: {item['published_at'] or '未知'}\n"
            f"标题: {item['title']}\n"
            f"链接: {item['url']}\n"
            f"摘要: {item['summary'] or '无'}\n"
        )
    return "\n".join(lines)


def format_dry_run_preview(items: list[dict[str, Any]], raw_path: Path) -> str:
    """Format a readable preview when GEMINI_API_KEY is not configured during --dry-run."""
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for item in items:
        grouped[item["category"]].append(item)

    lines = [
        "[DRY-RUN] 未检测到 GEMINI_API_KEY，跳过 Gemini 总结；已保存原始抓取数据。",
        f"[DRY-RUN] 原始数据文件: {raw_path}",
        f"[DRY-RUN] 候选条目预览（共 {len(items)} 条）：",
    ]
    for category, cat_items in grouped.items():
        lines.append(f"\n=== {category} ({len(cat_items)} 条) ===")
        for idx, item in enumerate(cat_items[:8], start=1):
            lines.append(f"{idx}. [{item['source']}] {item['title']}")
            lines.append(f"   {item['url']}")
    return "\n".join(lines)


def run_send_file(
    config: dict[str, Any],
    briefing_path: Path,
    mark_raw_path: Path | None,
    dry_run: bool,
) -> int:
    """Send a synthesized Markdown briefing to the configured channel and mark state."""
    if not briefing_path.exists():
        print(f"[ERR] Briefing file not found: {briefing_path}", file=sys.stderr)
        return 1

    body = briefing_path.read_text(encoding="utf-8").strip()
    if not body:
        print(f"[ERR] Briefing file is empty: {briefing_path}", file=sys.stderr)
        return 1

    notify_cfg = config.get("notify", {})
    agent_cfg = config.get("agent", {})
    display_name = str(agent_cfg.get("display_name", "Intel Agent"))
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 情报简报]"))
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

    if mark_raw_path is not None:
        if not mark_raw_path.exists():
            print(f"[WARN] Raw file not found for state update: {mark_raw_path}", file=sys.stderr)
            return 1
        raw_payload = json.loads(mark_raw_path.read_text(encoding="utf-8"))
        items = raw_payload.get("items", [])
        item_ids = [str(item["id"]) for item in items if isinstance(item, dict) and item.get("id")]
        if item_ids:
            retention_days = int(agent_cfg.get("retention_days", 30))
            state = StateStore(agent_name=str(agent_cfg.get("name", "intel")), retention_days=retention_days)
            state.mark_seen(item_ids)
            state.save()
            print(f"[INFO] Marked {len(item_ids)} items as seen in data/state/intel.json.")

    return 0


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Daily intelligence agent.")
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print briefing or candidate preview without sending notifications or updating state.",
    )
    parser.add_argument(
        "--collect",
        action="store_true",
        help="Fetch raw candidates, save JSON, and print paths for direct reporting.",
    )
    parser.add_argument(
        "--fetch-only",
        action="store_true",
        help="Alias for --collect (fetch and save raw candidates, then exit).",
    )
    parser.add_argument(
        "--fetch-articles",
        nargs="+",
        metavar="URL",
        default=None,
        help="Fetch readable article excerpts for selected URLs and save JSON.",
    )
    parser.add_argument(
        "--send-file",
        type=Path,
        default=None,
        help="Path to synthesized Markdown briefing to send via configured channel.",
    )
    parser.add_argument(
        "--sports",
        action="store_true",
        help="Run evening sports & esports watch guide (football, F1, CS2, Valorant).",
    )
    parser.add_argument(
        "--mark-raw",
        type=Path,
        default=None,
        help="Optional raw JSON path whose items should be marked seen after sending.",
    )
    return parser.parse_args()


def _render_placeholders(text: str) -> str:
    """Replace template placeholders when running from *.example.* in public cloud repos."""
    display_name = (os.getenv("INTEL_DISPLAY_NAME") or "Hermes BOT").strip()
    return text.replace("{{INTEL_NAME}}", display_name)


def load_config() -> dict[str, Any]:
    """Load intel agent configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    return yaml.safe_load(_render_placeholders(cfg_path.read_text(encoding="utf-8")))


def collect_intel(verbose: bool = True) -> dict[str, Any]:
    """Fetch, filter, deduplicate, and persist raw intel candidates."""
    config = load_config()
    agent_cfg = config.get("agent", {})
    filter_cfg = config.get("filters", {})
    sources = config.get("sources", [])

    agent_name = str(agent_cfg.get("name", "intel"))
    lookback_hours = int(agent_cfg.get("lookback_hours", 24))
    max_items_per_source = int(agent_cfg.get("max_items_per_source", 15))
    max_total_candidates = int(agent_cfg.get("max_total_candidates", 60))
    retention_days = int(agent_cfg.get("retention_days", 30))
    exclude_keywords = [str(kw).lower() for kw in filter_cfg.get("exclude_keywords", [])]

    now_utc = datetime.now(timezone.utc)
    now_cn = now_utc.astimezone(CN_TZ)

    state = StateStore(agent_name=agent_name, retention_days=retention_days)
    all_fetched: list[dict[str, Any]] = []
    ok_sources = 0

    headers = {"User-Agent": USER_AGENT}
    with httpx.Client(timeout=20.0, follow_redirects=True, headers=headers) as client:
        for source in sources:
            items, ok = fetch_source(
                client=client,
                source=source,
                default_lookback_hours=lookback_hours,
                max_items=max_items_per_source,
                exclude_keywords=exclude_keywords,
                now_utc=now_utc,
            )
            if ok:
                ok_sources += 1
            if verbose:
                print(
                    f"[FETCH] {source['name']} ({source['category']}): "
                    f"{'OK' if ok else 'ERR'} - {len(items)} items"
                )
            all_fetched.extend(items)

    candidates = dedupe_and_balance(all_fetched, state=state, max_total=max_total_candidates)
    raw_path = save_raw_items(candidates, now_cn=now_cn)
    if verbose:
        print(
            f"[INFO] Sources OK: {ok_sources}/{len(sources)} | "
            f"Fetched: {len(all_fetched)} | New candidates: {len(candidates)} | Raw: {raw_path}"
        )

    return {
        "config": config,
        "now_cn": now_cn,
        "state": state,
        "candidates": candidates,
        "raw_path": raw_path,
        "ok_sources": ok_sources,
        "total_sources": len(sources),
        "fetched_count": len(all_fetched),
    }


def main() -> int:
    _configure_stdio()
    args = parse_args()

    if args.sports:
        from agents.intel.sports import run_sports

        return run_sports(
            dry_run=args.dry_run,
            collect=args.collect or args.fetch_only,
            send_file=args.send_file,
        )

    config = load_config()

    if args.fetch_articles is not None:
        articles_path = (
            REPO_ROOT / str(config.get("articles_output_file", "data/raw/intel/articles_excerpt.json"))
        ).resolve()
        fetch_article_excerpts(urls=args.fetch_articles, output_path=articles_path)
        return 0

    if args.send_file is not None:
        return run_send_file(
            config=config,
            briefing_path=args.send_file,
            mark_raw_path=args.mark_raw,
            dry_run=args.dry_run,
        )

    result = collect_intel(verbose=True)
    now_cn = result["now_cn"]
    state = result["state"]
    candidates = result["candidates"]
    raw_path = Path(result["raw_path"]).resolve()

    if args.collect or args.fetch_only:
        memory_path = (REPO_ROOT / str(config.get("memory_file", "data/memory/preferences.md"))).resolve()
        prompt_path = (AGENT_DIR / "prompt.md").resolve()
        briefing_path = (
            REPO_ROOT / str(config.get("briefing_output_file", "data/raw/intel/latest_briefing.md"))
        ).resolve()
        articles_path = (
            REPO_ROOT / str(config.get("articles_output_file", "data/raw/intel/articles_excerpt.json"))
        ).resolve()
        print(f"RAW_FILE={raw_path}")
        print(f"NEW_COUNT={len(candidates)}")
        print(f"MEMORY_FILE={memory_path}")
        print(f"PROMPT_FILE={prompt_path}")
        print(f"BRIEFING_FILE={briefing_path}")
        print(f"ARTICLES_FILE={articles_path}")
        return 0

    notify_cfg = config.get("notify", {})
    prompt_file = AGENT_DIR / "prompt.md"
    if not prompt_file.exists():
        prompt_file = AGENT_DIR / "prompt.example.md"
    system_prompt = _render_placeholders(prompt_file.read_text(encoding="utf-8")).strip()
    memory_file = REPO_ROOT / str(config.get("memory_file", "data/memory/preferences.md"))
    if memory_file.exists():
        memory_text = memory_file.read_text(encoding="utf-8").strip()
        if memory_text:
            system_prompt = f"{system_prompt}\n\n---\n\n{memory_text}"

    if not candidates:
        print("[INFO] No new candidates found in lookback window. Skipping LLM and notification.")
        return 0

    if args.dry_run and not has_api_key():
        print("\n" + format_dry_run_preview(candidates, raw_path))
        return 0

    user_prompt = format_candidates_for_llm(candidates, now_cn=now_cn)
    briefing = generate_text(prompt=user_prompt, system_instruction=system_prompt)
    if not briefing:
        print("[WARN] Gemini returned an empty briefing.", file=sys.stderr)
        return 1

    if args.dry_run:
        print("\n========== DRY-RUN BRIEFING ==========\n")
        print(briefing)
        print("\n======================================")
        return 0

    if "本时段无高价值新增情报" in briefing:
        print("[INFO] Briefing indicates no high-value updates; marking candidates seen and skipping email.")
        state.mark_seen([item["id"] for item in candidates])
        state.save()
        return 0

    channel = str(notify_cfg.get("channel", "gmail"))
    display_name = str(config.get("agent", {}).get("display_name", "Intel Agent"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 情报简报]"))
    subject = f"{subject_prefix} {now_cn.strftime('%Y-%m-%d %H:%M')}"

    send_notification(channel=channel, subject=subject, markdown_body=briefing)
    state.mark_seen([item["id"] for item in candidates])
    state.save()
    print(f"[INFO] Sent {display_name} briefing via {channel} and updated state ({len(candidates)} items marked seen).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
