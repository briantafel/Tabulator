#!/usr/bin/env python3
"""Plumbing for .github/workflows/issued-score.yml. No forecast logic and no scoring here.

    weekly.py fingerprint --repo <clone> --pairs-etag <etag>    what this run would read; equal = nothing changed
    weekly.py guard <stored manifest.json> <new manifest.json>  refuse to overwrite R2 with fewer issues
    weekly.py quiet --log <file> -- <command ...>               run it; the PUBLIC log gets only known-safe error lines

The repo and its logs are public and the inputs hold paid rows, so a traceback must not be echoed: its message can
quote a value. quiet keeps the full stderr in <file> (for the private bucket) and prints the error type and code lines only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FORECASTS = ("public/blend-forecast.json", "public/forecast.json")
# Lines export_git.py and score.py write themselves: counts and refusals, never a value.
SAFE = ("REFUSED:", "refused:", "FAILED", "skipped:", "our blend:", "paid source:")
ERROR_TYPE = re.compile(r"^([A-Za-z_][\w.]*(?:Error|Exception|Exit|Interrupt))\b")
FRAME = re.compile(r'^  File "[^"]+", line \d+, in [\w<>]+$')


def fingerprint(repo: Path, pairs_etag: str) -> str:
    def git(*args: str) -> str:
        return subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, check=True).stdout.strip()

    if not pairs_etag.strip():
        raise SystemExit("refused: no ETag for pairs.parquet")
    h = hashlib.sha256(pairs_etag.strip().encode())
    for path in FORECASTS:
        sha = git("log", "-1", "--first-parent", "--format=%H", "HEAD", "--", path)
        if not sha:
            raise SystemExit(f"refused: no commit holds {path}")
        h.update(sha.encode())
    for f in [*sorted(HERE.glob("*.py")), HERE / "prereg.json", repo / "src/data/resorts.json"]:
        if not f.name.startswith("test_"):
            h.update(f.read_bytes())
    return h.hexdigest()


def shrunk(old: dict, new: dict) -> list[str]:
    """Files that would lose issues. A rewritten git history must not wipe the only other copy."""
    out = []
    for name, stats in old["files"].items():
        have = new["files"].get(name, {}).get("issues", 0)
        if have < stats["issues"]:
            out.append(f"{name}: {stats['issues']} issues stored, {have} in this export")
    return out


def safe_lines(stderr: str, code: int) -> list[str]:
    lines = stderr.splitlines()
    out = [x for x in lines if x.startswith(SAFE)]
    if code:
        types = [m[1] for m in map(ERROR_TYPE.match, lines) if m]
        out += [x for x in lines if FRAME.match(x)]
        out.append(f"command failed with exit {code}" + (f" ({types[-1]})" if types else "")
                   + "; the full message is kept only in the private bucket")
    return out


def quiet(log: Path, command: list[str]) -> int:
    r = subprocess.run(command, stderr=subprocess.PIPE, text=True, errors="replace")
    log.write_text(r.stderr)
    for line in safe_lines(r.stderr, r.returncode):
        print(line, file=sys.stderr)
    return r.returncode if r.returncode >= 0 else 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    f = sub.add_parser("fingerprint")
    f.add_argument("--repo", type=Path, required=True)
    f.add_argument("--pairs-etag", required=True)
    g = sub.add_parser("guard")
    g.add_argument("old", type=Path)
    g.add_argument("new", type=Path)
    q = sub.add_parser("quiet")
    q.add_argument("--log", type=Path, required=True)
    q.add_argument("command", nargs="+")
    a = ap.parse_args(argv)
    if a.cmd == "fingerprint":
        print(fingerprint(a.repo, a.pairs_etag))
        return 0
    if a.cmd == "quiet":
        return quiet(a.log, a.command)
    lost = shrunk(json.loads(a.old.read_text()), json.loads(a.new.read_text()))
    for line in lost:
        print(f"REFUSED: {line}", file=sys.stderr)
    return 2 if lost else 0


if __name__ == "__main__":
    sys.exit(main())
