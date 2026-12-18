#!/usr/bin/env python3
"""NBM's 10 m wind at every app resort, from the archive, for scripts/blend/build.js (model wind for the sheet's wind and the 45 mph veto).

    python3 scripts/blend/nbm_wind.py <outDir> --resorts a,b,c [--archive <dir>]     # R2 by default (env as nbm_snowline.py)

Writes <outDir>/nbm-wind.json:
    {"version": "nbm-wind-1", "generatedAt": ..., "source": "r2"|"local", "seconds": ..., "newestCycle": ...,
     "resorts": {"<id>": {"<cycle ISO>": [[valid_start ISO, wind_speed_max km/h], ...]}}}
a null means the archive has no value for that block (missing, never zero).

WHAT THE NUMBER IS: nbm.py's wind_speed_max, the highest of NBM's 3-hourly 10 m SUSTAINED wind speeds inside each 6-hour block. It is
NOT a gust and not a ridge wind. It is the public, already-archived wind we have, and it is unscored for lift-top wind (no wind
observations exist for most app resorts). build.js turns it into a per-day lift-hours maximum and labels it as model wind.

Same archive, same DuckDB route and same failure rule as nbm_snowline.py: exit 1 and no file on any failure; build.js then writes no
wind for those days (absent, never zero) and says so.
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nbm_snowline import connect, iso, cycle_patterns  # noqa: E402

HOURS = (0, 6, 12, 18)   # every cycle the collector archives: a 6 h block is only complete in a recent one
SPAN_DAYS = 2            # today and the 2 days before; build.js drops a cycle older than its age limit


def read_blocks(con, base: str, resorts: list[str], now: datetime):
    """[(resort_id, issued_s, valid_s, value)] for wind_speed_max, UTC epoch seconds, newest fetch wins. None when no file exists."""
    files = []
    for month, name in cycle_patterns(now, hours=HOURS, span_days=SPAN_DAYS):
        pat = f"{base}/source=nbm/month={month}/{name}"
        try:
            files += [r[0] for r in con.execute("SELECT file FROM glob(?)", [pat]).fetchall()]
        except Exception as e:  # noqa: BLE001 - one unreadable prefix must not hide the others; it is printed
            print(f"nbm_wind: glob {pat} failed: {str(e)[:160]}", file=sys.stderr)
    if not files:
        return None
    ids = "(" + ", ".join("'" + r.replace("'", "") + "'" for r in resorts) + ")"
    lst = "[" + ", ".join("'" + f.replace("'", "") + "'" for f in files) + "]"
    return con.execute(f"""
      SELECT resort_id, CAST(floor(epoch(issued_at)) AS BIGINT) AS issued_s, CAST(floor(epoch(valid_start)) AS BIGINT) AS valid_s, value
      FROM read_parquet({lst}, union_by_name = true)
      WHERE parser_version = 'nbm-3' AND variable = 'wind_speed_max' AND resort_id IN {ids}
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, valid_start ORDER BY fetched_at DESC) = 1""").fetchall()


def build_doc(rows, source: str, seconds: float, now: datetime) -> dict:
    resorts: dict[str, dict[str, list]] = {}
    newest = None
    for rid, issued, vs, value in rows:
        c = iso(issued)
        v = float(value) if value is not None and value == value else None   # None and NaN are missing, never zero
        resorts.setdefault(rid, {}).setdefault(c, []).append([iso(vs), v])
        newest = c if newest is None or c > newest else newest
    for cyc in resorts.values():
        for bl in cyc.values():
            bl.sort(key=lambda x: x[0])
    return {"version": "nbm-wind-1", "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "source": source,
            "seconds": round(seconds, 1), "newestCycle": newest, "resorts": resorts}


def main(argv: list[str]) -> int:
    if not argv or "--resorts" not in argv:
        print(__doc__)
        return 2
    out = argv[0]
    resorts = [x for x in argv[argv.index("--resorts") + 1].split(",") if x]
    archive = argv[argv.index("--archive") + 1] if "--archive" in argv else None
    t0 = time.time()
    now = datetime.now(timezone.utc)
    con, base, source = connect(archive)
    rows = read_blocks(con, base, resorts, now)
    if not rows:
        print("::error title=NBM wind::no NBM wind rows in the archive for the last 3 days; the sheet shows no model wind", file=sys.stderr)
        return 1
    doc = build_doc(rows, source, time.time() - t0, now)
    missing = sorted(set(resorts) - set(doc["resorts"]))
    if missing:
        print(f"nbm_wind: no NBM wind rows for {', '.join(missing)} (no model wind for them)", file=sys.stderr)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, "nbm-wind.json"), "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print(f"nbm_wind: {len(doc['resorts'])}/{len(resorts)} resorts, newest cycle {doc['newestCycle']}, "
          f"{sum(len(c) for c in doc['resorts'].values())} resort-cycles, {doc['seconds']} s ({source})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
