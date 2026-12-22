"""The record of official looks (rule A7 of prereg.json), kept in the private bucket under issued/looks/.

    issued/looks/look<N>/run<k>/claim.json    written BEFORE any score is computed: the slot is taken
                               /result.json   the verdict, written before the reports
                               /<reports>     the sealed .json and .md

Nothing is ever overwritten or deleted. A second run needs a written reason, and every run is reported.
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


def verdict_of_record(verdicts: list[str]) -> str:
    """Least favourable to our forecast: a rerun can take a win away or add a loss, never add a win or remove a loss."""
    if "BEHIND" in verdicts:
        return "BEHIND"
    return "AHEAD" if verdicts and set(verdicts) == {"AHEAD"} else "UNRESOLVED"
