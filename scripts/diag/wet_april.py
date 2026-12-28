"""Read-only: how many frozen boards and stations had complete rows in the days before 24 April in the two past winters. Counts and days only, no amounts, nothing after 2026-12-28.
    python3 scripts/diag/wet_april.py <pairs> <wpairs>"""
import datetime as D
import json
import sys
from pathlib import Path

import duckdb

import wet_forward as W

pairs, wpairs = sys.argv[1:3]
tz = [(r["id"], r["tz"]) for r in json.loads((Path(__file__).resolve().parents[2] / "src/data/resorts.json").read_text())["resorts"]]
for y in (2025, 2026):
    W.P["first_valid_day"], last = f"{y - 1}-12-29", f"{y}-04-24"
    con = duckdb.connect(); con.execute("SET TimeZone='UTC'")
    for name, x in (("A", W.boards(con, pairs, wpairs, tz, last)), ("B", W.days(con, pairs, last))):
        new = {}
        for s in sorted({s for ss in W.P[f"stations_{name.lower()}"].values() for s in ss}):
            by = [x["d"][(x["st"] == s) & (x["lead"] == n)] for n in (1, 2, 3)]
            new[s] = min(b.max() for b in by).astype(D.date) if all(len(b) for b in by) else None
        end = D.date.fromisoformat(last)
        print(f"APRIL {y} {name}: {len(new)} frozen;", "; ".join(f"within {k} days {sum(d is not None and (end - d).days <= k for d in new.values())}" for k in (0, 1, 3, 7, 14, 21, 30)), "; last days:", ", ".join(f"{s} {d}" for s, d in new.items()))
