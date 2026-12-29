"""The wind test's real steps run from main only: counts, the official run, and the station pull's "pull" (dry or real)
and "layout". The run must be on refs/heads/main AND the checked-out commit must be on main; anything that cannot be
checked refuses. It needs the full history (checkout with fetch-depth: 0): a shallow clone refuses once main has moved.
It guards against a dispatch from the wrong branch, not against code that was edited to skip it."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
MAIN = "refs/heads/main"


def problem(repo: Path = REPO) -> str | None:
    """Why this is not a run of main, or None."""
    ref = os.environ.get("GITHUB_REF")
    if ref != MAIN:
        return f"this step runs from main only; this run is on {ref or 'no GitHub ref'}"

    def git(*a: str) -> int:
        return subprocess.run(["git", "-C", str(repo), *a], capture_output=True, text=True).returncode

    if git("fetch", "--quiet", "origin", MAIN):
        return "this step runs from main only, and main could not be fetched to check the commit"
    if git("merge-base", "--is-ancestor", "HEAD", "FETCH_HEAD"):
        return "this step runs from main only, and the checked-out commit is not on main"
    return None
