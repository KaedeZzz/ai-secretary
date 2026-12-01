"""Personal finance agent (parse -> analyze -> notify)."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import sys
from collections import defaultdict
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from typing import Any

import openpyxl
import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from shared.notify import send_notification  # noqa: E402
from shared.state import StateStore  # noqa: E402

AGENT_DIR = Path(__file__).resolve().parent
CN_TZ = timezone(timedelta(hours=8))

_HEADER_HINTS = (
    "交易日期",
    "记账日期",
    "日期",
    "交易时间",
    "支出",
    "收入",
    "交易金额",
    "金额",
    "余额",
    "对方户名",
    "附言",
    "摘要",
)


def _configure_stdio() -> None:
    """Ensure UTF-8 console output on Windows."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def load_config() -> dict[str, Any]:
    """Load finance agent configuration (falling back to config.example.yaml)."""
    cfg_path = AGENT_DIR / "config.yaml"
    if not cfg_path.exists():
        cfg_path = AGENT_DIR / "config.example.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _resolve_repo_path(rel_or_abs: str) -> Path:
    path = Path(rel_or_abs)
    return path if path.is_absolute() else (REPO_ROOT / path)


def _clean_cell(value: Any) -> str:
    if value is None:
        return ""
    return re.sub(r"\s+", " ", str(value)).strip()


def _parse_amount(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return round(float(value), 2)
    raw = str(value).strip()
    if not raw or raw in {"-", "--", "N/A", "null", "None"}:
        return None
    cleaned = raw.replace(",", "").replace("¥", "").replace("￥", "").replace("RMB", "").replace("CNY", "").strip()
    if cleaned.startswith("(") and cleaned.endswith(")"):
        cleaned = "-" + cleaned[1:-1].strip()
    try:
        return round(float(cleaned), 2)
    except ValueError:
        return None


def _parse_datetime_parts(date_val: Any, time_val: Any = None) -> tuple[datetime | None, bool]:
    """Parse separate or combined date/time cells into a naive local datetime and has_time flag."""
    if isinstance(date_val, datetime):
        if time_val and isinstance(time_val, time):
            return datetime.combine(date_val.date(), time_val), True
        has_time = date_val.hour != 0 or date_val.minute != 0 or date_val.second != 0
        if time_val:
            parsed_combined, parsed_has_time = _parse_datetime_parts(date_val.strftime("%Y-%m-%d"), time_val)
            if parsed_combined:
                return parsed_combined, parsed_has_time
        return date_val.replace(tzinfo=None), has_time

    date_str = _clean_cell(date_val)
    if not date_str:
        return None, False

    time_str = ""
    if isinstance(time_val, datetime):
        time_str = time_val.strftime("%H:%M:%S")
    elif isinstance(time_val, time):
        time_str = time_val.strftime("%H:%M:%S")
    else:
        time_str = _clean_cell(time_val)

    combined = f"{date_str} {time_str}".strip() if time_str else date_str

    for fmt in (
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%Y/%m/%d %H:%M:%S",
        "%Y/%m/%d %H:%M",
        "%Y%m%d %H:%M:%S",
        "%Y%m%d %H%M%S",
        "%Y%m%d %H:%M",
        "%Y.%m.%d %H:%M:%S",
        "%Y.%m.%d %H:%M",
    ):
        try:
            return datetime.strptime(combined, fmt), True
        except ValueError:
            continue

    for fmt in ("%Y-%m-%d", "%Y/%m/%d", "%Y%m%d", "%Y.%m.%d"):
        try:
            return datetime.strptime(date_str[:10] if len(date_str) >= 10 and fmt != "%Y%m%d" else date_str, fmt), False
        except ValueError:
            continue

    try:
        dt = datetime.fromisoformat(combined)
        has_time = dt.hour != 0 or dt.minute != 0 or dt.second != 0
        return dt.replace(tzinfo=None), has_time
    except ValueError:
        return None, False


def _find_header_row(rows: list[list[Any]]) -> tuple[int | None, dict[str, int]]:
    """Locate the transaction table header row and map canonical column names."""
    for idx, row in enumerate(rows[:20]):
        cells = [_clean_cell(c) for c in row]
        hint_hits = sum(1 for cell in cells if any(h in cell for h in _HEADER_HINTS))
        if hint_hits < 2:
            continue

        col_map: dict[str, int] = {}
        for c_idx, col_name in enumerate(cells):
            if not col_name:
                continue
            if "date" not in col_map and any(k in col_name for k in ("交易日期", "记账日期", "日期")):
                col_map["date"] = c_idx
            elif "time" not in col_map and any(k in col_name for k in ("交易时间", "时间")):
                col_map["time"] = c_idx
            elif "expense" not in col_map and any(k in col_name for k in ("支出金额", "支出", "借方金额", "借方发生额")):
                col_map["expense"] = c_idx
            elif "income" not in col_map and any(k in col_name for k in ("收入金额", "收入", "贷方金额", "贷方发生额")):
                col_map["income"] = c_idx
            elif "amount" not in col_map and any(k in col_name for k in ("交易金额", "发生额", "金额")):
                col_map["amount"] = c_idx
            elif "balance" not in col_map and any(k in col_name for k in ("余额", "账户余额", "交易后余额")):
                col_map["balance"] = c_idx
            elif "merchant" not in col_map and any(
                k in col_name for k in ("对方户名", "对方账号名称", "对方名称", "商户名称", "交易场所")
            ):
                col_map["merchant"] = c_idx
            elif "summary" not in col_map and any(
                k in col_name for k in ("附言", "业务摘要", "摘要", "交易附言", "备注")
            ):
                col_map["summary"] = c_idx

        if "date" in col_map and ("expense" in col_map or "income" in col_map or "amount" in col_map):
            return idx, col_map

    return None, {}


def _build_tx_id(
    date_str: str,
    time_str: str,
    direction: str,
    amount: float,
    balance: float | None,
    merchant: str,
    summary: str,
) -> str:
    raw_key = "|".join(
        [
            date_str,
            time_str,
            direction,
            f"{amount:.2f}",
            f"{balance:.2f}" if balance is not None else "",
            merchant.strip(),
            summary.strip(),
        ]
    )
    return hashlib.sha256(raw_key.encode("utf-8")).hexdigest()[:20]


def _rows_to_transactions(rows: list[list[Any]], source_file: str) -> list[dict[str, Any]]:
    """Convert raw table rows from a BOC statement into normalized transactions."""
    header_idx, col_map = _find_header_row(rows)
    if header_idx is None:
        return []

    txs: list[dict[str, Any]] = []
    for row in rows[header_idx + 1 :]:
        if not row or all(_clean_cell(c) == "" for c in row):
            continue

        def cell(key: str) -> Any:
            idx = col_map.get(key)
            if idx is None or idx >= len(row):
                return None
            return row[idx]

        dt, has_time = _parse_datetime_parts(cell("date"), cell("time"))
        if dt is None:
            continue

        expense_val = _parse_amount(cell("expense"))
        income_val = _parse_amount(cell("income"))
        signed_val = _parse_amount(cell("amount"))

        direction = ""
        amount = 0.0
        if expense_val and abs(expense_val) > 0:
            direction = "expense"
            amount = abs(expense_val)
        elif income_val and abs(income_val) > 0:
            direction = "income"
            amount = abs(income_val)
        elif signed_val is not None and signed_val != 0:
            if signed_val < 0:
                direction = "expense"
                amount = abs(signed_val)
            else:
                direction = "income"
                amount = signed_val
        else:
            continue

        balance = _parse_amount(cell("balance"))
        merchant = _clean_cell(cell("merchant"))
        summary = _clean_cell(cell("summary"))
        if not merchant and summary:
            merchant = summary[:40]

        date_str = dt.strftime("%Y-%m-%d")
        time_str = dt.strftime("%H:%M:%S") if has_time else ""
        tx_id = _build_tx_id(date_str, time_str, direction, amount, balance, merchant, summary)

        txs.append(
            {
                "id": tx_id,
                "source": "bank_statement",
                "source_file": source_file,
                "bucket": "主银行卡",
                "timestamp": dt.isoformat(),
                "date": date_str,
                "time": time_str,
                "has_time": has_time,
                "direction": direction,
                "amount": round(amount, 2),
                "balance": balance,
                "merchant": merchant,
                "summary": summary,
            }
        )

    return txs


def parse_statement_file(path: Path) -> list[dict[str, Any]]:
    """Parse a single .xlsx or .csv Bank of China statement file."""
    suffix = path.suffix.lower()
    if suffix == ".xlsx":
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        try:
            all_txs: list[dict[str, Any]] = []
            for sheet in wb.worksheets:
                rows = [list(r) for r in sheet.iter_rows(values_only=True)]
                txs = _rows_to_transactions(rows, source_file=path.name)
                if txs:
                    all_txs.extend(txs)
                    break
            return all_txs
        finally:
            wb.close()

    if suffix == ".csv":
        for encoding in ("utf-8-sig", "gb18030", "utf-8"):
            try:
                text = path.read_text(encoding=encoding)
                rows = list(csv.reader(text.splitlines()))
                return _rows_to_transactions(rows, source_file=path.name)
            except UnicodeDecodeError:
                continue
        raise ValueError(f"Unable to decode CSV file with UTF-8 or GB18030: {path}")

    return []


def load_manual_ledger(ledger_path: Path) -> list[dict[str, Any]]:
    """Load manually logged chat transactions from JSON."""
    if not ledger_path.exists():
        return []
    raw = ledger_path.read_text(encoding="utf-8").strip()
    if not raw:
        return []
    data = json.loads(raw)
    items = data.get("transactions", [])
    return items if isinstance(items, list) else []


def load_buckets_state(buckets_path: Path, config: dict[str, Any]) -> dict[str, Any]:
    """Load latest 4-bucket water levels, falling back to config definitions."""
    existing: dict[str, Any] = {}
    if buckets_path.exists():
        raw = buckets_path.read_text(encoding="utf-8").strip()
        if raw:
            existing = json.loads(raw)

    stored_levels = existing.get("levels", {})
    bucket_views: list[dict[str, Any]] = []
    for b in config.get("buckets", []):
        key = str(b["key"])
        bucket_views.append(
            {
                "key": key,
                "name": b["name"],
                "channel": b["channel"],
                "target_rule": b["target_rule"],
                "anti_bleed_rule": b["anti_bleed_rule"],
                "current_balance": stored_levels.get(key),
            }
        )

    return {
        "updated_at": existing.get("updated_at", ""),
        "gbp_done_this_month": existing.get("gbp_done_this_month"),
        "note": existing.get("note", ""),
        "buckets": bucket_views,
    }


def classify_transaction(
    tx: dict[str, Any],
    merchant_rules: list[dict[str, Any]],
) -> tuple[str, bool]:
    """Classify a transaction using explicit category or ordered merchant keyword rules."""
    explicit_cat = str(tx.get("category", "")).strip()
    if explicit_cat:
        exclude = any(
            r.get("category") == explicit_cat and bool(r.get("exclude_from_expense", False))
            for r in merchant_rules
        )
        return explicit_cat, exclude

    haystack = f"{tx.get('merchant', '')} {tx.get('summary', '')}".lower()
    for rule in merchant_rules:
        keywords = [str(kw).lower() for kw in rule.get("keywords", [])]
        if any(kw in haystack for kw in keywords):
            return str(rule["category"]), bool(rule.get("exclude_from_expense", False))

    if tx.get("direction") == "income":
        return "其他收入/入账", True
    return "未分类其他支出", False


def _is_night_tx(tx: dict[str, Any], start_hour: int, end_hour: int, end_minute: int) -> bool:
    if not tx.get("has_time") or not tx.get("time"):
        return False
    try:
        parts = str(tx["time"]).split(":")
        hour = int(parts[0])
        minute = int(parts[1])
    except (ValueError, IndexError):
        return False
    return hour >= start_hour or hour < end_hour or (hour == end_hour and minute <= end_minute)


def _budget_status(actual: float, target: float) -> str:
    if target <= 0:
        return "无目标"
    ratio = actual / target
    if ratio <= 0.85:
        return "绿灯"
    if ratio <= 1.0:
        return "黄灯（接近上限）"
    return "红灯（已超标）"


def analyze_transactions(
    txs: list[dict[str, Any]],
    config: dict[str, Any],
    state: StateStore,
    buckets_state: dict[str, Any],
    statement_files: list[str],
    is_synthetic: bool = False,
) -> dict[str, Any]:
    """Run deterministic financial analysis across transactions and budgets."""
    rules_cfg = config.get("rules", {})
    budgets_cfg = config.get("budgets", {})
    cat_budgets = budgets_cfg.get("categories", {})
    merchant_rules = config.get("merchant_categories", [])
    watchlist = config.get("subscriptions_watchlist", [])

    night_cfg = rules_cfg.get("night_window", {})
    night_start = int(night_cfg.get("start_hour", 23))
    night_end = int(night_cfg.get("end_hour", 5))
    night_end_min = int(night_cfg.get("end_minute", 30))

    small_cfg = rules_cfg.get("small_ticket", {})
    small_min = float(small_cfg.get("min_amount", 10.0))
    small_max = float(small_cfg.get("max_amount", 50.0))

    penetration_cats = set(rules_cfg.get("card_penetration_categories", []))

    unique_txs: dict[str, dict[str, Any]] = {}
    for tx in txs:
        unique_txs[str(tx["id"])] = dict(tx)

    sorted_txs = sorted(unique_txs.values(), key=lambda x: str(x.get("timestamp", "")))

    inflow_total = 0.0
    real_expense_total = 0.0
    internal_transfer_out_total = 0.0
    category_stats: dict[str, dict[str, Any]] = defaultdict(lambda: {"count": 0, "amount": 0.0})
    unclassified_merchants: dict[str, dict[str, Any]] = defaultdict(lambda: {"count": 0, "amount": 0.0})

    night_items: list[dict[str, Any]] = []
    small_ticket_count = 0
    small_ticket_amount = 0.0
    penetration_items: list[dict[str, Any]] = []

    sub_matches: list[dict[str, Any]] = []
    for sub in watchlist:
        sub_matches.append(
            {
                "name": sub["name"],
                "expected_day": sub.get("expected_day"),
                "expected_amount": sub.get("expected_amount"),
                "keywords": [str(k).lower() for k in sub.get("keywords", [])],
                "action_note": sub.get("action_note", ""),
                "matched_count": 0,
                "matched_amount": 0.0,
                "matched_dates": [],
            }
        )

    latest_balance: float | None = None
    for tx in sorted_txs:
        category, exclude_from_expense = classify_transaction(tx, merchant_rules)
        tx["category"] = category
        amount = float(tx["amount"])
        direction = tx["direction"]

        if tx.get("balance") is not None:
            latest_balance = float(tx["balance"])

        if direction == "income":
            inflow_total += amount
            continue

        if exclude_from_expense:
            internal_transfer_out_total += amount
            continue

        real_expense_total += amount
        category_stats[category]["count"] += 1
        category_stats[category]["amount"] += amount

        if category == "未分类其他支出":
            m_name = tx.get("merchant") or "未知商户"
            unclassified_merchants[m_name]["count"] += 1
            unclassified_merchants[m_name]["amount"] += amount

        if _is_night_tx(tx, night_start, night_end, night_end_min):
            night_items.append(
                {
                    "date": tx["date"],
                    "time": tx["time"],
                    "merchant": tx["merchant"],
                    "amount": amount,
                    "category": category,
                }
            )

        if small_min <= amount <= small_max:
            small_ticket_count += 1
            small_ticket_amount += amount

        bucket_str = str(tx.get("bucket", ""))
        card_label = str(config.get("agent", {}).get("bank_card_label", "主银行卡"))
        if (
            tx.get("source") == "bank_statement"
            or (card_label and card_label in bucket_str)
            or "银行卡" in bucket_str
        ) and (
            category in penetration_cats
        ):
            penetration_items.append(
                {
                    "date": tx["date"],
                    "merchant": tx["merchant"],
                    "amount": amount,
                    "category": category,
                }
            )

        haystack = f"{tx.get('merchant', '')} {tx.get('summary', '')}".lower()
        for sub in sub_matches:
            if any(kw in haystack for kw in sub["keywords"]):
                sub["matched_count"] += 1
                sub["matched_amount"] = round(sub["matched_amount"] + amount, 2)
                if tx["date"] not in sub["matched_dates"]:
                    sub["matched_dates"].append(tx["date"])

    dates = [str(tx["date"]) for tx in sorted_txs if tx.get("date")]
    period_start = min(dates) if dates else ""
    period_end = max(dates) if dates else ""
    span_days = 0
    if period_start and period_end:
        span_days = (
            datetime.strptime(period_end, "%Y-%m-%d") - datetime.strptime(period_start, "%Y-%m-%d")
        ).days + 1
    months_factor = max(span_days / 30.0, 1.0) if span_days > 31 else 1.0

    monthly_expense_est = round(real_expense_total / months_factor, 2)
    target_monthly_expense = float(budgets_cfg.get("target_monthly_expense", 5000.0))

    budget_comparison = {
        "total_monthly_target": target_monthly_expense,
        "monthly_expense_run_rate": monthly_expense_est,
        "status": _budget_status(monthly_expense_est, target_monthly_expense),
        "categories": {},
    }
    for cat_name, cat_target in cat_budgets.items():
        actual_cat = round(category_stats[cat_name]["amount"] / months_factor, 2)
        budget_comparison["categories"][cat_name] = {
            "target": float(cat_target),
            "monthly_actual": actual_cat,
            "period_actual": round(category_stats[cat_name]["amount"], 2),
            "status": _budget_status(actual_cat, float(cat_target)),
        }

    night_total = round(sum(i["amount"] for i in night_items), 2)
    penetration_total = round(sum(i["amount"] for i in penetration_items), 2)

    formatted_categories = [
        {
            "category": cat,
            "count": stats["count"],
            "amount": round(stats["amount"], 2),
            "share_pct": round((stats["amount"] / real_expense_total) * 100, 1)
            if real_expense_total > 0
            else 0.0,
        }
        for cat, stats in sorted(category_stats.items(), key=lambda kv: kv[1]["amount"], reverse=True)
    ]

    top_unclassified = [
        {"merchant": m, "count": s["count"], "amount": round(s["amount"], 2)}
        for m, s in sorted(unclassified_merchants.items(), key=lambda kv: kv[1]["amount"], reverse=True)[:8]
    ]

    for sub in sub_matches:
        sub.pop("keywords", None)

    new_txs = state.filter_new(sorted_txs, id_key="id")
    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)

    return {
        "analyzed_at": now_cn.isoformat(),
        "is_synthetic_sample": is_synthetic,
        "has_new_data": bool(new_txs),
        "statement_files": statement_files,
        "tx_count": len(sorted_txs),
        "new_tx_count": len(new_txs),
        "tx_ids": [str(tx["id"]) for tx in sorted_txs],
        "period": {
            "start": period_start,
            "end": period_end,
            "span_days": span_days,
            "months_factor": round(months_factor, 2),
        },
        "summary": {
            "inflow_total": round(inflow_total, 2),
            "real_expense_total": round(real_expense_total, 2),
            "internal_transfer_out_total": round(internal_transfer_out_total, 2),
            "net_cashflow": round(inflow_total - real_expense_total, 2),
            "latest_balance": latest_balance,
        },
        "budget_comparison": budget_comparison,
        "night_radar": {
            "window": f"{night_start:02d}:00–{night_end:02d}:{night_end_min:02d}",
            "count": len(night_items),
            "amount": night_total,
            "share_pct": round((night_total / real_expense_total) * 100, 1) if real_expense_total > 0 else 0.0,
            "top_items": sorted(night_items, key=lambda x: x["amount"], reverse=True)[:8],
        },
        "small_ticket_streak": {
            "range": f"¥{small_min:.0f}–¥{small_max:.0f}",
            "count": small_ticket_count,
            "amount": round(small_ticket_amount, 2),
            "share_pct": round((small_ticket_amount / real_expense_total) * 100, 1)
            if real_expense_total > 0
            else 0.0,
        },
        "card_penetration_alert": {
            "card": str(config.get("agent", {}).get("bank_card_label", "主银行卡")),
            "count": len(penetration_items),
            "amount": penetration_total,
            "top_items": sorted(penetration_items, key=lambda x: x["amount"], reverse=True)[:8],
        },
        "subscriptions_tracker": sub_matches,
        "category_breakdown": formatted_categories,
        "top_unclassified_merchants": top_unclassified,
        "buckets_state": buckets_state,
    }


def _build_synthetic_sample() -> list[dict[str, Any]]:
    """Built-in synthetic sample used ONLY when --dry-run runs with zero local data."""
    samples = [
        ("2026-11-16", "09:15:00", "income", 8000.0, 12000.0, "工资入账", "月度薪资", "主银行卡"),
        ("2026-11-16", "09:20:00", "expense", 2000.0, 10000.0, "支付宝", "转入余额宝储蓄", "主银行卡"),
        ("2026-11-17", "23:42:00", "expense", 38.0, 9962.0, "美团外卖", "夜宵点单（银行卡穿透示例）", "主银行卡"),
        ("2026-11-18", "12:15:00", "expense", 25.5, None, "全家便利店", "午间饮品", "日常支出桶（微信零钱）"),
        ("2026-11-19", "01:15:00", "expense", 120.0, 9842.0, "Steam", "游戏购买", "主银行卡"),
        ("2026-11-20", "08:00:00", "expense", 50.0, 9792.0, "示例云服务", "月度自动续费", "主银行卡"),
        ("2026-11-22", "18:30:00", "expense", 32.0, None, "滴滴出行", "晚间打车", "日常支出桶（微信零钱）"),
        ("2026-11-24", "23:55:00", "expense", 159.0, None, "京东自营", "日用品补货", "网购预算桶（支付宝余额）"),
    ]
    txs: list[dict[str, Any]] = []
    for date_s, time_s, direction, amt, bal, merch, summ, bucket in samples:
        tx_id = _build_tx_id(date_s, time_s, direction, amt, bal, merch, summ)
        txs.append(
            {
                "id": tx_id,
                "source": "bank_statement" if bucket == "主银行卡" else "manual_ledger",
                "source_file": "SYNTHETIC_SAMPLE",
                "bucket": bucket,
                "timestamp": f"{date_s}T{time_s}",
                "date": date_s,
                "time": time_s,
                "has_time": True,
                "direction": direction,
                "amount": amt,
                "balance": bal,
                "merchant": merch,
                "summary": summ,
            }
        )
    return txs


def handle_log_tx(args: argparse.Namespace, config: dict[str, Any]) -> int:
    """Append a quick manual transaction to the local ledger."""
    if args.amount is None or args.amount <= 0 or not args.merchant:
        print("[ERR] --log-tx requires --amount (>0) and --merchant.", file=sys.stderr)
        return 1

    paths_cfg = config.get("paths", {})
    ledger_path = _resolve_repo_path(str(paths_cfg.get("manual_ledger_file", "data/state/finance_manual_ledger.json")))
    dt, has_time = _parse_datetime_parts(args.time) if args.time else (datetime.now(timezone.utc).astimezone(CN_TZ).replace(tzinfo=None), True)
    if dt is None:
        print(f"[ERR] Unable to parse --time: {args.time}", file=sys.stderr)
        return 1

    date_s = dt.strftime("%Y-%m-%d")
    time_s = dt.strftime("%H:%M:%S") if has_time else ""
    direction = args.direction
    amount = round(float(args.amount), 2)
    merchant = args.merchant.strip()
    note = (args.note or "").strip()
    tx_id = _build_tx_id(date_s, time_s, direction, amount, None, merchant, note)

    tx = {
        "id": tx_id,
        "source": "manual_ledger",
        "source_file": "manual_ledger",
        "bucket": args.bucket,
        "timestamp": dt.isoformat(),
        "date": date_s,
        "time": time_s,
        "has_time": has_time,
        "direction": direction,
        "amount": amount,
        "balance": None,
        "merchant": merchant,
        "summary": note,
        "category": (args.category or "").strip(),
    }

    existing = load_manual_ledger(ledger_path)
    existing.append(tx)
    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    ledger_path.write_text(
        json.dumps({"transactions": existing}, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"[INFO] Logged manual {direction}: {date_s} {time_s} | {merchant} | ¥{amount:.2f} ({args.bucket})")
    return 0


def handle_update_buckets(args: argparse.Namespace, config: dict[str, Any]) -> int:
    """Update current 4-bucket water levels in JSON."""
    paths_cfg = config.get("paths", {})
    buckets_path = _resolve_repo_path(str(paths_cfg.get("buckets_file", "data/state/finance_buckets.json")))

    existing: dict[str, Any] = {}
    if buckets_path.exists():
        raw = buckets_path.read_text(encoding="utf-8").strip()
        if raw:
            existing = json.loads(raw)

    levels = existing.get("levels", {})
    for key, val in (
        ("savings", args.savings),
        ("shopping", args.shopping),
        ("daily", args.daily),
        ("hub", args.hub),
    ):
        if val is not None:
            levels[key] = round(float(val), 2)

    gbp_done = existing.get("gbp_done_this_month")
    if args.gbp_done is not None:
        gbp_done = args.gbp_done.strip().lower() in {"1", "true", "yes", "y", "是"}

    now_cn = datetime.now(timezone.utc).astimezone(CN_TZ)
    payload = {
        "updated_at": now_cn.isoformat(),
        "gbp_done_this_month": gbp_done,
        "note": (args.note or existing.get("note", "")).strip(),
        "levels": levels,
    }
    buckets_path.parent.mkdir(parents=True, exist_ok=True)
    buckets_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[INFO] Updated 4-bucket water levels in {buckets_path}: {levels}")
    return 0


def handle_send_file(
    config: dict[str, Any],
    briefing_path: Path,
    mark_analysis_path: Path | None,
    dry_run: bool,
) -> int:
    """Send finance agent briefing via Gmail and mark analyzed tx IDs as seen."""
    if not briefing_path.exists():
        print(f"[ERR] Briefing file not found: {briefing_path}", file=sys.stderr)
        return 1

    body = briefing_path.read_text(encoding="utf-8").strip()
    if not body:
        print(f"[ERR] Briefing file is empty: {briefing_path}", file=sys.stderr)
        return 1

    notify_cfg = config.get("notify", {})
    agent_cfg = config.get("agent", {})
    display_name = str(agent_cfg.get("display_name", "Finance Agent"))
    channel = str(notify_cfg.get("channel", "gmail"))
    subject_prefix = str(notify_cfg.get("subject_prefix", f"[{display_name} 财务复盘]"))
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

    if mark_analysis_path is not None:
        if not mark_analysis_path.exists():
            print(f"[WARN] Analysis file not found for state update: {mark_analysis_path}", file=sys.stderr)
            return 1
        analysis = json.loads(mark_analysis_path.read_text(encoding="utf-8"))
        if analysis.get("is_synthetic_sample"):
            print("[INFO] Skipping state update for synthetic sample.")
            return 0
        tx_ids = [str(x) for x in analysis.get("tx_ids", []) if x]
        if tx_ids:
            retention_days = int(agent_cfg.get("retention_days", 365))
            state = StateStore(agent_name=str(agent_cfg.get("name", "finance")), retention_days=retention_days)
            state.mark_seen(tx_ids)
            state.save()
            print(f"[INFO] Marked {len(tx_ids)} transactions as seen in data/state/finance.json.")

    return 0


def _print_analysis_summary(report: dict[str, Any], display_name: str = "Finance Agent") -> None:
    tag = "[DRY-RUN][SYNTHETIC SAMPLE] " if report["is_synthetic_sample"] else ""
    s = report["summary"]
    b = report["budget_comparison"]
    nr = report["night_radar"]
    st = report["small_ticket_streak"]
    cp = report["card_penetration_alert"]
    print(
        f"\n{tag}=== {display_name} 确定性财务拆解预览 ===\n"
        f"区间: {report['period']['start'] or '无'} ~ {report['period']['end'] or '无'} "
        f"({report['tx_count']} 笔, 新增未复盘 {report['new_tx_count']} 笔)\n"
        f"入账: ¥{s['inflow_total']:.2f} | 真实支出: ¥{s['real_expense_total']:.2f} | "
        f"净结余: ¥{s['net_cashflow']:.2f} | 内部转桶调拨: ¥{s['internal_transfer_out_total']:.2f}\n"
        f"月均支出跑速: ¥{b['monthly_expense_run_rate']:.2f} / 目标 ¥{b['total_monthly_target']:.2f} ({b['status']})\n"
        f"夜间雷达 ({nr['window']}): {nr['count']} 笔, ¥{nr['amount']:.2f} ({nr['share_pct']}%)\n"
        f"小额连击 ({st['range']}): {st['count']} 笔, ¥{st['amount']:.2f} ({st['share_pct']}%)\n"
        f"{cp['card']}穿透: {cp['count']} 笔, ¥{cp['amount']:.2f}"
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Personal finance agent.")
    parser.add_argument("--dry-run", action="store_true", help="Analyze or preview without sending email or modifying state.")
    parser.add_argument("--analyze", action="store_true", help="Analyze statements and ledger, writing latest_analysis.json.")
    parser.add_argument("--log-tx", action="store_true", help="Log a manual transaction to finance_manual_ledger.json.")
    parser.add_argument("--amount", type=float, default=None, help="Transaction amount for --log-tx.")
    parser.add_argument("--merchant", type=str, default=None, help="Merchant name for --log-tx.")
    parser.add_argument("--time", type=str, default=None, help="Timestamp (YYYY-MM-DD HH:MM) for --log-tx.")
    parser.add_argument("--bucket", type=str, default="日常支出桶（微信零钱）", help="Bucket name for --log-tx.")
    parser.add_argument("--note", type=str, default="", help="Optional memo/note.")
    parser.add_argument("--category", type=str, default="", help="Optional explicit category.")
    parser.add_argument("--direction", choices=("expense", "income"), default="expense", help="Transaction direction.")
    parser.add_argument("--update-buckets", action="store_true", help="Update 4-bucket water levels.")
    parser.add_argument("--savings", type=float, default=None, help="Balance in savings bucket.")
    parser.add_argument("--shopping", type=float, default=None, help="Balance in shopping bucket.")
    parser.add_argument("--daily", type=float, default=None, help="Balance in daily bucket.")
    parser.add_argument("--hub", type=float, default=None, help="Balance in main bank hub bucket.")
    parser.add_argument("--gbp-done", type=str, default=None, help="Whether this month's scheduled FX transfer is done (true/false).")
    parser.add_argument("--send-file", type=Path, default=None, help="Markdown briefing file to send via Gmail.")
    parser.add_argument("--mark-analysis", type=Path, default=None, help="Analysis JSON path whose tx_ids to mark seen.")
    return parser.parse_args()


def main() -> int:
    _configure_stdio()
    args = parse_args()
    config = load_config()

    if args.log_tx:
        return handle_log_tx(args, config)
    if args.update_buckets:
        return handle_update_buckets(args, config)
    if args.send_file is not None:
        return handle_send_file(config, args.send_file, args.mark_analysis, args.dry_run)

    paths_cfg = config.get("paths", {})
    agent_cfg = config.get("agent", {})

    statements_dir = _resolve_repo_path(str(paths_cfg.get("statements_dir", "data/raw/finance/statements")))
    ledger_path = _resolve_repo_path(str(paths_cfg.get("manual_ledger_file", "data/state/finance_manual_ledger.json")))
    buckets_path = _resolve_repo_path(str(paths_cfg.get("buckets_file", "data/state/finance_buckets.json")))
    analysis_path = _resolve_repo_path(str(paths_cfg.get("analysis_output_file", "data/raw/finance/latest_analysis.json")))
    briefing_path = _resolve_repo_path(str(paths_cfg.get("briefing_output_file", "data/raw/finance/latest_briefing.md")))
    memory_path = _resolve_repo_path(str(paths_cfg.get("memory_file", "data/memory/preferences.md")))
    prompt_path = (AGENT_DIR / "prompt.md").resolve()

    statements_dir.mkdir(parents=True, exist_ok=True)
    statement_paths = sorted(
        [p for p in statements_dir.iterdir() if p.is_file() and p.suffix.lower() in {".xlsx", ".csv"}]
    )

    all_txs: list[dict[str, Any]] = []
    for sp in statement_paths:
        parsed = parse_statement_file(sp)
        print(f"[PARSE] {sp.name}: {len(parsed)} transactions")
        all_txs.extend(parsed)

    manual_txs = load_manual_ledger(ledger_path)
    if manual_txs:
        print(f"[LEDGER] {ledger_path.name}: {len(manual_txs)} manual transactions")
        all_txs.extend(manual_txs)

    is_synthetic = False
    if args.dry_run and not all_txs:
        is_synthetic = True
        all_txs = _build_synthetic_sample()
        print("[DRY-RUN] No real statements or manual entries found; using built-in synthetic sample.")

    retention_days = int(agent_cfg.get("retention_days", 365))
    state = StateStore(agent_name=str(agent_cfg.get("name", "finance")), retention_days=retention_days)
    buckets_state = load_buckets_state(buckets_path, config)

    report = analyze_transactions(
        txs=all_txs,
        config=config,
        state=state,
        buckets_state=buckets_state,
        statement_files=[p.name for p in statement_paths],
        is_synthetic=is_synthetic,
    )

    if not args.dry_run:
        analysis_path.parent.mkdir(parents=True, exist_ok=True)
        analysis_path.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(f"ANALYSIS_FILE={analysis_path.resolve()}")
    print(f"HAS_NEW_DATA={'true' if report['has_new_data'] else 'false'}")
    print(f"TX_COUNT={report['tx_count']}")
    print(f"NEW_TX_COUNT={report['new_tx_count']}")
    print(f"STATEMENT_FILES={len(statement_paths)}")
    print(f"MEMORY_FILE={memory_path.resolve()}")
    print(f"PROMPT_FILE={prompt_path}")
    print(f"BRIEFING_FILE={briefing_path.resolve()}")

    if args.dry_run or not args.analyze:
        display_name = str(agent_cfg.get("display_name", "Finance Agent"))
        _print_analysis_summary(report, display_name=display_name)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
