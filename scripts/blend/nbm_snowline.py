#!/usr/bin/env python3
"""NBM's snow level and precipitation at the blend's resorts, from the archive, for scripts/blend/build.js.

    python3 scripts/blend/nbm_snowline.py <outDir> --resorts a,b,c [--archive <dir>] [--name <file>]   # R2 by default (env below)

Writes <outDir>/nbm-snowlevel.json (or --name, used by the record-only second read):
    {"version": "nbm-snowlevel-1", "generatedAt": ..., "source": "r2"|"local", "seconds": ..., "newestCycle": ...,
     "resorts": {"<id>": {"<cycle ISO>": [[valid_start ISO, precip mm, snow_level_min m, snow_level_max m], ...]}}}
a null means the archive has no value for that block (missing, never zero).

WHY THE ARCHIVE AND NOT THE GRIB FILES: the NBM collector (scripts/archive/nbm.py, workflow nbm.yml, every 3 hours) already
puts every 00z/06z/12z/18z cycle at our resort points into the bucket as one small parquet per cycle
(archive/source=nbm/month=YYYY-MM/<cycle>Z-nbm-<run>.parquet). Reading the last few cycles of 14 resorts is a few seconds of
DuckDB; downloading and decoding NOAA's GRIB2 in the blend job would add minutes and a second place to break. The blend never
waits for NBM: it uses the newest cycle that is already archived (build.js refuses one older than NBM_LINE.maxAgeH).

Env (R2): R2_BUCKET, R2_ACCOUNT_ID, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY.
Exit 1 and no file on any failure: build.js then falls back to the 2 C rule for every resort-day, loudly (the step is
continue-on-error, so a failure here never blocks the blend).
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone

HOURS = (0, 12)          # the cycles the check scored
SPAN_DAYS = 3            # cycles looked at: today and the 3 days before (build.js drops anything older than its age limit)
VARS = ("precip", "snow_level_min", "snow_level_max")


def cycle_patterns(now: datetime, hours=HOURS, span_days: int = SPAN_DAYS) -> list[tuple[str, str]]:
    """[(month, file glob)] for every wanted cycle of the last span_days days, newest first."""
    out = []
    for i in range(span_days + 1):
        d = (now - timedelta(days=i)).date()
        for h in sorted(hours, reverse=True):
            out.append((d.strftime("%Y-%m"), f"{d:%Y-%m-%d}T{h:02d}00Z-nbm-*.parquet"))
    return out


def connect(archive: str | None):
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    if archive:
        return con, str(archive), "local"
    con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute(f"SET s3_region='auto'; SET s3_endpoint='{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com'; SET s3_url_style='path';")
    con.execute(f"SET s3_access_key_id='{os.environ['AWS_ACCESS_KEY_ID']}'; SET s3_secret_access_key='{os.environ['AWS_SECRET_ACCESS_KEY']}';")
    return con, f"s3://{os.environ['R2_BUCKET']}/archive", "r2"


def read_blocks(con, base: str, resorts: list[str], now: datetime):
    """List of (resort_id, issued_at, valid_start, variable, value) for the wanted cycles; the two times are UTC epoch seconds (int).
    Plain Python: the blend job installs only duckdb, no pandas, numpy or pytz. The timestamptz columns are cast to epoch IN SQL
    because DuckDB converts a timestamptz it returns to a Python datetime with pytz (the 2026-12-08 live runs fell back 42/42 on
    "No module named 'pytz'"). Cycles absent from the archive are
    simply not there (a pattern with no file is skipped); the caller decides what that means."""
    files = []
    for month, name in cycle_patterns(now):
        pat = f"{base}/source=nbm/month={month}/{name}"
        try:
            got = [r[0] for r in con.execute("SELECT file FROM glob(?)", [pat]).fetchall()]
        except Exception as e:  # noqa: BLE001 - one unreadable prefix must not hide the others; it is printed
            print(f"nbm_snowline: glob {pat} failed: {str(e)[:160]}", file=sys.stderr)
            got = []
        files += got
    if not files:
        return None
    ids = "(" + ", ".join("'" + r.replace("'", "") + "'" for r in resorts) + ")"
    lst = "[" + ", ".join("'" + f.replace("'", "") + "'" for f in files) + "]"
    return con.execute(f"""
      SELECT resort_id, CAST(floor(epoch(issued_at)) AS BIGINT) AS issued_s, CAST(floor(epoch(valid_start)) AS BIGINT) AS valid_s, variable, value
      FROM read_parquet({lst}, union_by_name = true)
      WHERE parser_version = 'nbm-3' AND variable IN ('precip', 'snow_level_min', 'snow_level_max')
        AND resort_id IN {ids}
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, variable, valid_start ORDER BY fetched_at DESC) = 1""").fetchall()


def iso(t) -> str:
    """UTC epoch seconds (what read_blocks returns) or a datetime (naive = UTC) to 'YYYY-MM-DDTHH:MM:SSZ'."""
    if isinstance(t, (int, float)):
        return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return (t if t.tzinfo else t.replace(tzinfo=timezone.utc)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_doc(rows, source: str, seconds: float, now: datetime) -> dict:
    """Group the rows into the file build.js reads. Pure Python (no pandas): tested on a synthetic archive."""
    blocks: dict[tuple, dict] = {}
    newest = None
    for rid, issued, vs, var, value in rows:
        key = (rid, iso(issued), iso(vs))
        d = blocks.setdefault(key, {})
        if value is not None and value == value:      # None and NaN are missing, never zero
            d[var] = float(value)
        newest = key[1] if newest is None or key[1] > newest else newest
    resorts: dict[str, dict[str, list]] = {}
    for (rid, c, v), d in blocks.items():
        resorts.setdefault(rid, {}).setdefault(c, []).append([v, d.get("precip"), d.get("snow_level_min"), d.get("snow_level_max")])
    for cyc in resorts.values():
        for bl in cyc.values():
            bl.sort(key=lambda x: x[0])
    return {"version": "nbm-snowlevel-1", "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "source": source,
            "seconds": round(seconds, 1), "newestCycle": newest, "resorts": resorts}


def main(argv: list[str]) -> int:
    if not argv or "--resorts" not in argv:
        print(__doc__)
        return 2
    out = argv[0]
    resorts = [x for x in argv[argv.index("--resorts") + 1].split(",") if x]
    archive = argv[argv.index("--archive") + 1] if "--archive" in argv else None
    name = argv[argv.index("--name") + 1] if "--name" in argv else "nbm-snowlevel.json"
    t0 = time.time()
    now = datetime.now(timezone.utc)
    con, base, source = connect(archive)
    df = read_blocks(con, base, resorts, now)
    if not df:
        print("::error title=NBM snow line::no NBM cycle (00z/12z, last 3 days) found in the archive; the sheet uses the 2 C rule", file=sys.stderr)
        return 1
    doc = build_doc(df, source, time.time() - t0, now)
    missing = sorted(set(resorts) - set(doc["resorts"]))
    if missing:
        print(f"nbm_snowline: no NBM rows for {', '.join(missing)} (build.js will fall those back to 2 C)", file=sys.stderr)
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, name), "w") as f:
        json.dump(doc, f, separators=(",", ":"))
    print(f"nbm_snowline: {len(doc['resorts'])}/{len(resorts)} resorts, newest cycle {doc['newestCycle']}, "
          f"{sum(len(c) for c in doc['resorts'].values())} resort-cycles, {doc['seconds']} s ({source})")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
