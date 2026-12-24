#!/usr/bin/env python3
"""The wind rows scripts/wind/build.js needs, read from the archive (claude/wind-veto-spec-2026-12-22.md, sections 2 and 6).

    python3 scripts/wind/chain_read.py [outDir] [--archive <dir>] [--now <ISO>]     # outDir default "out"; R2 by default

Writes <outDir>/wind-sources.json:
    {"version": "wind-sources-1", "generatedAt": ..., "reads": {"<source>": {"ok", "files", "series", "error"}},
     "series": [{"source", "tier", "model", "variable", "station", "resort", "member", "period", "unit",
                 "issued", "fetched", "blocks": [[start, end, value], ...]}]}
Times are UTC epoch seconds. A null value stays null (missing, never zero). No age limit is applied here: the limits are in
chain.js, so what is too old is counted and printed there.

THE OUTPUT HOLDS PAID ROWS. Never upload it, never print its values. No request to any forecast site: R2 only.

Files are picked by the date in their name (archive/source=<s>/month=<YYYY-MM>/<date>T...parquet), today and 3 days back.
One unreadable source is a warning and counts as missing. Exit 1 and no file when nothing at all could be read.
Env (R2): R2_BUCKET, R2_ACCOUNT_ID, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY.
"""
from __future__ import annotations

import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BACK_DAYS = 3

# What to read, one entry per archive source. "run" is the column that tells one run from another. chain.js holds the codes,
# the age limits and which are paid; a test there keeps the two in step.
READS = {
    "snow-forecast": dict(name="*", variables=("wind_speed",), tiers=("top", "mid"), models=None, run="fetched_at", paid=True),
    "nws": dict(name="*", variables=("wind_speed", "wind_gust"), tiers=None, models=None, run="fetched_at"),
    "dynamical-ens": dict(name="*", variables=("wind_speed_max", "gust_max"), tiers=None,
                          models=("ecmwf_ifs_ens", "gefs", "ecmwf_aifs_ens"), run="issued_at"),
    "open-meteo-ensemble": dict(name="*", variables=("wind_speed_max",), tiers=None, models=("ecmwf_ifs025",), run="fetched_at"),
    "nbm": dict(name="*-nbm-*", variables=("wind_speed_max",), tiers=None, models=("nbm",), run="issued_at"),
    "noaa-hrrr": dict(name="*-sfc*", variables=("wind_speed_max",), tiers=None, models=("hrrr",), run="issued_at"),
    "msc-hrdps": dict(name="*-sfc*", variables=("wind_speed_max",), tiers=None, models=("hrdps",), run="issued_at"),
}


def connect(archive: str | None):
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    if archive:
        return con, str(archive)
    con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute(f"SET s3_region='auto'; SET s3_endpoint='{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com'; SET s3_url_style='path';")
    con.execute(f"SET s3_access_key_id='{os.environ['AWS_ACCESS_KEY_ID']}'; SET s3_secret_access_key='{os.environ['AWS_SECRET_ACCESS_KEY']}';")
    return con, f"s3://{os.environ['R2_BUCKET']}/archive"


def patterns(base: str, source: str, name: str, now: datetime) -> list[str]:
    """One glob per day, newest first; the month folder follows the day, so a month edge needs nothing special."""
    days = [(now - timedelta(days=i)).date() for i in range(BACK_DAYS + 1)]
    return [f"{base}/source={source}/month={d:%Y-%m}/{d:%Y-%m-%d}T{name}.parquet" for d in days]


def quoted(values) -> str:
    return ", ".join("'" + str(v).replace("'", "") + "'" for v in values)


def read_source(con, base: str, source: str, spec: dict, resorts: list[str], now: datetime):
    """(number of files, series list). Raises when the source cannot be listed or read."""
    files = []
    for pat in patterns(base, source, spec["name"], now):
        files += [r[0] for r in con.execute("SELECT file FROM glob(?)", [pat]).fetchall()]
    if not files:
        return 0, []
    where = [f"variable IN ({quoted(spec['variables'])})", f"resort_id IN ({quoted(resorts)})",
             f"epoch(valid_end) > {int(now.timestamp()) - 36 * 3600}", f"epoch(valid_start) < {int(now.timestamp()) + 8 * 86400}"]
    if spec["tiers"]:
        where.append(f"tier IN ({quoted(spec['tiers'])})")
    if spec["models"]:
        where.append(f"model IN ({quoted(spec['models'])})")
    # Times are cast to epoch IN SQL: DuckDB needs pytz to hand a timestamptz to Python (nbm_snowline.py, 2026-12-08).
    rows = con.execute(f"""
      WITH r AS (
        SELECT tier, model, variable, station_id, resort_id, member, period_label, unit, issued_at, fetched_at, valid_start, valid_end, value
        FROM read_parquet([{quoted(files)}], union_by_name = true)
        WHERE {" AND ".join(where)}
        QUALIFY row_number() OVER (PARTITION BY tier, model, variable, station_id, resort_id, member, period_label, valid_start, valid_end, {spec['run']}
                                   ORDER BY fetched_at DESC) = 1)
      SELECT tier, model, variable, station_id, resort_id, member, period_label, unit,
             CAST(floor(epoch(issued_at)) AS BIGINT) AS issued, CAST(floor(epoch(fetched_at)) AS BIGINT) AS fetched,
             list([floor(epoch(valid_start)), floor(epoch(valid_end)), value] ORDER BY valid_start) AS blocks
      FROM r GROUP BY ALL ORDER BY ALL""").fetchall()
    keys = ("tier", "model", "variable", "station", "resort", "member", "period", "unit", "issued", "fetched")
    series = []
    for row in rows:
        s = dict(zip(keys, row[:-1]), source=source)
        # NaN is missing, like null.
        s["blocks"] = [[int(a), int(b), v if v is not None and v == v else None] for a, b, v in row[-1]]
        series.append(s)
    return len(files), series


def app_resorts() -> list[str]:
    doc = json.loads((ROOT / "src/data/resorts.json").read_text())
    return [r["id"] for r in doc["resorts"] if not r.get("archiveOnly")]


def main(argv: list[str]) -> int:
    args = list(argv)
    opt = {}
    for flag in ("--archive", "--now"):
        if flag in args:
            i = args.index(flag)
            opt[flag] = args[i + 1]
            del args[i:i + 2]
    if len(args) > 1 or (args and args[0].startswith("-")):
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(args[0] if args else "out")
    now = datetime.fromisoformat(opt["--now"].replace("Z", "+00:00")) if "--now" in opt else datetime.now(timezone.utc)
    t0 = time.time()
    target = out / "wind-sources.json"
    target.unlink(missing_ok=True)   # a file left by an earlier run must never stand in for a failed read
    con, base = connect(opt.get("--archive"))
    resorts = app_resorts()
    reads, series = {}, []
    for source, spec in READS.items():
        who = "a paid source" if spec.get("paid") else source
        try:
            n, got = read_source(con, base, source, spec, resorts, now)
        except Exception as e:  # noqa: BLE001 - one unreadable source must not hide the others; it is warned and recorded
            # A paid source's error text can carry its path or a value: only the error's type is printed for it.
            detail = type(e).__name__ if spec.get("paid") else f"{type(e).__name__}: {' '.join(str(e).split())[:200]}"
            print(f"::warning title=wind read failed::{who} could not be read and counts as missing ({detail})")
            reads[source] = {"ok": False, "files": 0, "series": 0, "error": type(e).__name__}
            continue
        reads[source] = {"ok": True, "files": n, "series": len(got), "error": None}
        series += got
        if not got:
            print(f"::warning title=wind read empty::{who} has no usable rows in the last {BACK_DAYS} days ({n} files)")
        print(f"chain_read: {source}: {n} files, {len(got)} series", file=sys.stderr)
    if not series:
        print("::error title=wind read::nothing readable from the archive; public/wind.json is not rebuilt")
        return 1
    out.mkdir(parents=True, exist_ok=True)
    doc = {"version": "wind-sources-1", "generatedAt": now.strftime("%Y-%m-%dT%H:%M:%SZ"), "reads": reads, "series": series}
    target.write_text(json.dumps(doc, separators=(",", ":"), allow_nan=False))
    print(f"chain_read: {len(series)} series in {time.time() - t0:.0f} s", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
