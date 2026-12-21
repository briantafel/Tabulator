#!/usr/bin/env python3
"""Which 12z NBM cycles the Tahoe grid backfill needs: the ones the hindcast can pair with NBM's snow line.

    python3 scripts/maps/nbm_grid_cycles.py <out.txt> [--region tahoe] [--since YYYYMMDD] [--until YYYYMMDD] [--min-blocks 12]

READ-ONLY (R2 archive via DuckDB; env R2_BUCKET, R2_ACCOUNT_ID, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY). Writes <out.txt>, one cycle
YYYYMMDDHH per line, and prints how many cycles pass at several thresholds.

Why a list and not a date range: the gate's census (claude/plan-tahoe-map-gate-2026-12-11.md 6a) sized the backfill at 381 12z cycles,
the cycles behind the ~375-379 paired days, not every day since 2024-11-01 (that range is 768 cycles). A day is paired only when the
archive has NBM's resort-point snow level (the NBM line) for it, so the needed cycles are the 12z cycles with parser nbm-3 snow_level
rows at every chip resort of the region for the blocks that end f024..f090 (the 12 blocks the grid backfill reads). `--min-blocks`
is how many of those 12 blocks each resort must have (default all 12).
"""
from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "blend"))
RESORTS = {"tahoe": ["palisades", "homewood", "northstar", "sugar-bowl", "mt-rose", "heavenly", "kirkwood", "sierra-at-tahoe"]}


def months(since: datetime, until: datetime):
    d = since.replace(day=1)
    while d <= until:
        yield f"{d:%Y-%m}"
        d = (d.replace(day=28) + timedelta(days=4)).replace(day=1)


def cycle_counts(con, base: str, region: str, since: datetime, until: datetime) -> dict[datetime, dict[str, int]]:
    """{cycle: {resort: blocks with a snow level}} for 12z cycles, blocks whose end is cycle+24..+90 h (6 h apart)."""
    ids = "(" + ", ".join(f"'{r}'" for r in RESORTS[region]) + ")"
    out: dict[datetime, dict[str, int]] = {}
    for mo in months(since, until):
        pat = f"{base}/source=nbm/month={mo}/*T1200Z-nbm-*.parquet"
        try:
            files = [r[0] for r in con.execute("SELECT file FROM glob(?)", [pat]).fetchall()]
        except Exception as e:  # noqa: BLE001 - printed, then treated as no files for the month
            print(f"glob {pat} failed: {str(e)[:160]}", file=sys.stderr)
            continue
        if not files:
            continue
        lst = "[" + ", ".join("'" + f.replace("'", "") + "'" for f in files) + "]"
        rows = con.execute(f"""
          SELECT resort_id, CAST(floor(epoch(issued_at)) AS BIGINT) AS iss, count(DISTINCT CAST(floor(epoch(valid_end)) AS BIGINT)) AS n
          FROM read_parquet({lst}, union_by_name = true)
          WHERE parser_version = 'nbm-3' AND variable = 'snow_level_min' AND resort_id IN {ids}
            AND epoch(valid_end) - epoch(issued_at) BETWEEN 24 * 3600 AND 90 * 3600
          GROUP BY 1, 2""").fetchall()
        for rid, iss, n in rows:
            c = datetime.fromtimestamp(iss, timezone.utc)
            out.setdefault(c, {})[rid] = int(n)
    return out


def select(counts: dict, region: str, min_blocks: int) -> list[datetime]:
    need = RESORTS[region]
    return sorted(c for c, per in counts.items() if c.hour == 12 and all(per.get(r, 0) >= min_blocks for r in need))


def main(a: list[str]) -> int:
    if not a:
        print(__doc__)
        return 2
    region = a[a.index("--region") + 1] if "--region" in a else "tahoe"
    since = datetime.strptime(a[a.index("--since") + 1] if "--since" in a else "20241101", "%Y%m%d").replace(tzinfo=timezone.utc)
    until = datetime.strptime(a[a.index("--until") + 1] if "--until" in a else "20261208", "%Y%m%d").replace(tzinfo=timezone.utc)
    min_blocks = int(a[a.index("--min-blocks") + 1]) if "--min-blocks" in a else 12
    import nbm_snowline
    con, base, _src = nbm_snowline.connect(None)
    counts = cycle_counts(con, base, region, since, until)
    for mb in (12, 11, 10, 8, 6, 1):
        print(f"cycles with a snow level at all {len(RESORTS[region])} resorts for >= {mb} of 12 blocks: {len(select(counts, region, mb))}")
    sel = [c for c in select(counts, region, min_blocks) if since <= c <= until + timedelta(hours=23)]
    Path(a[0]).write_text("".join(f"{c:%Y%m%d%H}\n" for c in sel))
    print(f"wrote {len(sel)} cycles ({sel[0]:%Y-%m-%d} .. {sel[-1]:%Y-%m-%d}) to {a[0]}" if sel else "NO CYCLES")
    by_mo: dict[str, int] = {}
    for c in sel:
        by_mo[f"{c:%Y-%m}"] = by_mo.get(f"{c:%Y-%m}", 0) + 1
    print("per month:", " ".join(f"{k}:{v}" for k, v in sorted(by_mo.items())))
    return 0 if sel else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
