"""Safely push public `main` to `origin` and sync code + private configs to `private/main`.

Usage:
    python scripts/push_all.py            # push origin/main and sync-push private/main
    python scripts/push_all.py --dry-run  # preview actions without pushing
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent

# Personal cloud config files synced ONLY into the private repository (never into public origin/main).
PRIVATE_CONFIG_FILES = [
    "agents/intel/config.yaml",
    "agents/intel/prompt.md",
    "agents/intel/sports_config.yaml",
    "agents/intel/sports_prompt.md",
    "agents/mailcal/config.yaml",
    "agents/mailcal/prompt.md",
    "agents/research/config.yaml",
    "agents/research/prompt.md",
    "agents/secretary/config.yaml",
    "agents/secretary/prompt.md",
    "data/memory/preferences.md",
]


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")


def _run(args: list[str], cwd: Path = REPO_ROOT, check: bool = True) -> subprocess.CompletedProcess[str]:
    proc = subprocess.run(
        args,
        cwd=str(cwd),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if check and proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip()
        raise RuntimeError(f"Command failed ({' '.join(args)}): {detail}")
    return proc


def main() -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="Push public main and sync to private/main safely.")
    parser.add_argument("--dry-run", action="store_true", help="Preview without pushing to remotes.")
    args = parser.parse_args()

    branch = _run(["git", "rev-parse", "--abbrev-ref", "HEAD"]).stdout.strip()
    if branch != "main":
        print(f"[ERR] Current branch is '{branch}', expected 'main'.", file=sys.stderr)
        return 1

    dirty = _run(["git", "status", "--porcelain"]).stdout.strip()
    if dirty:
        print("[ERR] Working tree has uncommitted changes. Commit them on 'main' first:", file=sys.stderr)
        print(dirty, file=sys.stderr)
        return 1

    remotes = _run(["git", "remote"]).stdout.splitlines()
    if "origin" not in remotes or "private" not in remotes:
        print(
            "[ERR] Both 'origin' (public) and 'private' remotes must be configured.",
            file=sys.stderr,
        )
        return 1

    # 1. Push public main -> origin/main
    if args.dry_run:
        print("[DRY-RUN] Would run: git push origin main")
    else:
        print("[1/3] Pushing public branch 'main' to origin...")
        _run(["git", "push", "origin", "main"])
        print("      origin/main updated.")

    # 2. Fetch private/main and merge public main inside an isolated temporary worktree
    print("[2/3] Fetching private/main and preparing isolated merge...")
    _run(["git", "fetch", "private", "main"])

    with tempfile.TemporaryDirectory(prefix="ai-sec-private-sync-") as tmp_dir:
        wt_path = Path(tmp_dir) / "worktree"
        try:
            _run(["git", "worktree", "add", "--detach", str(wt_path), "private/main"])

            # Merge public main into detached private/main (preferring public code on non-private conflicts)
            merge_proc = _run(["git", "merge", "--no-edit", "main"], cwd=wt_path, check=False)
            if merge_proc.returncode != 0:
                print(
                    "[ERR] Automatic merge of 'main' into 'private/main' encountered conflicts:\n"
                    + (merge_proc.stdout + "\n" + merge_proc.stderr).strip(),
                    file=sys.stderr,
                )
                return 1

            # Sync latest personal cloud config files (force-added because they are gitignored in public main)
            synced_files: list[str] = []
            for rel_path in PRIVATE_CONFIG_FILES:
                src = REPO_ROOT / rel_path
                if not src.exists():
                    continue
                dst = wt_path / rel_path
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src, dst)
                synced_files.append(rel_path)

            if synced_files:
                _run(["git", "add", "-f", *synced_files], cwd=wt_path)
                diff_check = _run(["git", "diff", "--cached", "--quiet"], cwd=wt_path, check=False)
                if diff_check.returncode != 0:
                    _run(
                        ["git", "commit", "-m", "chore(private): sync personal cloud configs"],
                        cwd=wt_path,
                    )
                    print(f"      Committed updated private configs ({len(synced_files)} tracked).")

            head_sha = _run(["git", "rev-parse", "--short", "HEAD"], cwd=wt_path).stdout.strip()
            if args.dry_run:
                print(f"[DRY-RUN] Would push private worktree HEAD ({head_sha}) -> private/main")
            else:
                print(f"[3/3] Pushing synced private branch ({head_sha}) to private/main...")
                _run(["git", "push", "private", "HEAD:main"], cwd=wt_path)
                print("      private/main updated.")
        finally:
            _run(["git", "worktree", "remove", "--force", str(wt_path)], check=False)

    print("[OK] Dual push complete (public origin/main + private/main).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
