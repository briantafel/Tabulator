"""Synthetic check for gfs_lead57.py: a planted GFS shortfall at leads 5-7 is found; without it, none is."""
import contextlib, io, sys, tempfile
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
import gfs_lead57 as g


def build(d, fault):
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    (d / "prev").mkdir(parents=True); (d / "live").mkdir()
    base = """FROM (SELECT 'r' || r AS resort_id, m AS model, TIMESTAMPTZ '2026-12-01 00:00+00' + to_hours(6 * b) AS valid_start
      FROM range(5) a(r), (SELECT unnest(['ecmwf_ifs025','gem_seamless','gfs_seamless']) AS m), range(80) c(b)) x"""
    cut = f"CASE WHEN model = 'gfs_seamless' AND n >= 5 THEN {0.5 if fault else 1.0} ELSE 1.0 END"
    con.execute(f"""COPY (SELECT 'open-meteo-previous-runs' AS source, 'precip' AS variable, x.*, 'previous_day' || n AS period_label,
      TIMESTAMPTZ '2026-12-22 00:00+00' AS fetched_at, 2.0 * {cut} AS value {base}, range(1, 8) l(n)) TO '{d}/prev/a.parquet'""")
    con.execute(f"""COPY (SELECT 'open-meteo-forecast' AS source, 'precip' AS variable, x.*, CAST(NULL AS VARCHAR) AS period_label,
      valid_start - to_hours(24 * n - 6) AS fetched_at, 2.0 AS value {base}, range(1, 8) l(n)) TO '{d}/live/a.parquet'""")


for fault, want in ((True, "PREVIOUS RUNS FAULT"), (False, "NO FEED DIFFERENCE")):
    with tempfile.TemporaryDirectory() as t:
        build(Path(t), fault)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            g.main(f"{t}/prev", f"{t}/live")
        assert f"VERDICT: {want}" in out.getvalue(), out.getvalue()
print("gfs_lead57: all checks passed")
