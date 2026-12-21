#!/usr/bin/env python3
"""Drop from a new batch of wind-obs rows every observation already in the archive.

    python3 scripts/archive/wind_dedupe.py <existingParquetDir> <newRows.ndjson.gz> <outDir>

An observation is identified by (station_id, variable, valid_end, period_label) among kind='observation' rows: the archive has no
id column, but those four fields name one reading uniquely (the hourly collector, the backfill and the recovery all write them
the same way). Prints how many rows came in, were already archived, and are written. A missing/empty existing dir is an error,
not 'nothing archived', because that would double count the whole history."""
import sys
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).resolve().parent))
from to_parquet import SCHEMA  # the archive's column types: the same ones the hourly path writes with


def main(existing: str, new: str, out: str) -> int:
    import gzip as _gz
    with _gz.open(new, "rt") as f:
        if not f.readline():
            print("wind_dedupe: 0 rows in (nothing was fetched), 0 to write")
            return 0
    files = sorted(Path(existing).rglob("*.parquet"))
    if not files:
        print(f"no parquet files under {existing}: refusing to de-duplicate against nothing", file=sys.stderr)
        return 2
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute(f"CREATE TABLE have AS SELECT DISTINCT station_id, variable, CAST(valid_end AS VARCHAR) AS ve, period_label FROM read_parquet({[str(f) for f in files]!r}, union_by_name=true) WHERE kind = 'observation'")
    # Explicit column types (never inferred: DuckDB infers from the first 20,480 rows only, so a file that starts with whole
    # numbers would round every later decimal). A value that does not fit its type raises here and fails the step.
    # Whole-number columns are read as DOUBLE first and checked, because DuckDB would otherwise round 12.5 into an INTEGER silently.
    whole = [k for k, v in SCHEMA.items() if v in ("INTEGER", "SMALLINT")]
    read_types = {k: ("DOUBLE" if k in whole else v) for k, v in SCHEMA.items()}
    columns = "{" + ", ".join(f"'{k}': '{v}'" for k, v in read_types.items()) + "}"
    con.execute(f"CREATE TABLE raw AS SELECT * FROM read_json('{new}', format='newline_delimited', columns={columns}, compression='gzip')")
    for k in whole:
        bad = con.execute(f'SELECT count(*) FROM raw WHERE "{k}" IS NOT NULL AND "{k}" <> round("{k}")').fetchone()[0]
        if bad:
            print(f"wind_dedupe: {bad} rows have a non-whole value in {k} (archive type {SCHEMA[k]}); refusing to round it", file=sys.stderr)
            return 3
    casts = ", ".join(f'CAST("{k}" AS {SCHEMA[k]}) AS "{k}"' if k in whole else f'"{k}"' for k in SCHEMA)
    con.execute(f"CREATE TABLE new AS SELECT {casts} FROM raw")
    total = con.execute("SELECT count(*) FROM new").fetchone()[0]
    con.execute("""CREATE TABLE keep AS SELECT n.* FROM new n WHERE NOT EXISTS (
        SELECT 1 FROM have h WHERE h.station_id = n.station_id AND h.variable = n.variable
          AND h.ve = CAST(CAST(n.valid_end AS TIMESTAMPTZ) AS VARCHAR) AND h.period_label IS NOT DISTINCT FROM n.period_label)""")
    kept = con.execute("SELECT count(*) FROM keep").fetchone()[0]
    # One file per month of the observation (valid_end, UTC): the archive partitions by month.
    import gzip, shutil
    months = [m for (m,) in con.execute("SELECT DISTINCT strftime(CAST(valid_end AS TIMESTAMPTZ), '%Y-%m') FROM keep ORDER BY 1").fetchall()]
    for m in months:
        d = Path(out) / m
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / "wind-obs.tmp.json"
        con.execute(f"COPY (SELECT * FROM keep WHERE strftime(CAST(valid_end AS TIMESTAMPTZ), '%Y-%m') = '{m}') TO '{tmp}' (FORMAT json)")
        with open(tmp, "rb") as a, gzip.open(d / "wind-obs.ndjson.gz", "wb") as b:
            shutil.copyfileobj(a, b)
        tmp.unlink()
    print(f"wind_dedupe: {total} rows in, {total - kept} already archived, {kept} to write in months {', '.join(months) or 'none'} ({len(files)} archive files read)")
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:4]) if len(sys.argv) == 4 else 2)
