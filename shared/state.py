"""Local JSON-based deduplication state store."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable

REPO_ROOT = Path(__file__).resolve().parent.parent


def _parse_iso_utc(value: str) -> datetime | None:
    """Parse an ISO timestamp string into a UTC-aware datetime."""
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class StateStore:
    """Persist seen item IDs in a local JSON file with TTL pruning."""

    def __init__(
        self,
        agent_name: str,
        state_dir: Path | None = None,
        retention_days: int = 30,
    ) -> None:
        self.agent_name = agent_name
        base_dir = state_dir or (REPO_ROOT / "data" / "state")
        self.path = Path(base_dir) / f"{agent_name}.json"
        self.retention_days = retention_days
        self._seen: dict[str, str] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        raw = self.path.read_text(encoding="utf-8").strip()
        if not raw:
            return
        data = json.loads(raw)
        seen = data.get("seen", {})
        if isinstance(seen, dict):
            self._seen = {str(k): str(v) for k, v in seen.items()}

    def is_seen(self, item_id: str) -> bool:
        """Return True if item_id is already recorded."""
        return item_id in self._seen

    def filter_new(self, items: list[dict], id_key: str = "id") -> list[dict]:
        """Return items whose IDs have not been seen yet."""
        return [item for item in items if not self.is_seen(str(item[id_key]))]

    def mark_seen(self, item_ids: Iterable[str]) -> None:
        """Record item IDs with the current UTC timestamp."""
        now_iso = datetime.now(timezone.utc).isoformat()
        for item_id in item_ids:
            if item_id:
                self._seen[str(item_id)] = now_iso

    def save(self) -> None:
        """Prune expired entries and write state JSON to disk."""
        if self.retention_days > 0:
            cutoff = datetime.now(timezone.utc) - timedelta(days=self.retention_days)
            pruned: dict[str, str] = {}
            for item_id, ts in self._seen.items():
                dt = _parse_iso_utc(ts)
                if dt is None or dt >= cutoff:
                    pruned[item_id] = ts
            self._seen = pruned

        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {"seen": self._seen}
        self.path.write_text(
            json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
