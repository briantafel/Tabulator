"""The record of official looks (rule A7 of prereg.json), kept in the private bucket under issued/looks/.

    issued/looks/look<N>/run<k>/claim.json    written BEFORE any score is computed: the slot is taken
                               /result.json   the verdict, written before the reports
                               /<reports>     the sealed .json and .md

Nothing is ever overwritten or deleted. A later run needs a written reason and who confirmed the error. The latest
finished run is the verdict; every earlier run is reported beside it.
"""
from __future__ import annotations

import json
import re
import tempfile
from pathlib import Path

from r2 import Store, fail


def key(look: int, run: int, name: str) -> str:
    return f"issued/looks/look{look}/run{run}/{name}"


def runs(store: Store, look: int) -> list[dict]:
    """Every official run of the look so far, oldest first. One without a result did not finish."""
    keys = store.list(f"issued/looks/look{look}/")
    numbers = sorted({int(m[1]) for k in keys if (m := re.search(r"/run(\d+)/", k))})
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        for n in numbers:
            if key(look, n, "claim.json") not in keys:
                fail(f"look {look} run {n} has files but no claim; check the record by hand")
            claim = json.loads(store.get(key(look, n, "claim.json"), Path(tmp) / "c.json").read_text())
            result = None
            if key(look, n, "result.json") in keys:
                result = json.loads(store.get(key(look, n, "result.json"), Path(tmp) / "r.json").read_text())
            out.append({"run": n, **claim, "verdict": result["verdict"] if result else None})
    return out


def write(store: Store, look: int, run: int, name: str, text: str) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / name
        f.write_text(text)
        store.put_new(key(look, run, name), f)


def current_verdict(finished: list[str]) -> str:
    """The verdicts of the finished official runs, oldest first. The latest counts, whether it helps or hurts us."""
    return finished[-1] if finished else "UNRESOLVED"
