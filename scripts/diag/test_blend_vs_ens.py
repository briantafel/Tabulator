#!/usr/bin/env python3
"""Synthetic end-to-end test for blend_vs_ens.py: known weights, factors, windows and members in, known numbers out."""
import contextlib
import io
import json
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "scripts/diag"), str(ROOT / "scripts/projections")]
import blend_vs_ens as B  # noqa: E402
from build_dyn import pooled_quantiles  # noqa: E402

rng = np.random.default_rng(1)
a, b = rng.gamma(0.5, 20, 51), rng.gamma(0.5, 8, 31)
q = pooled_quantiles([a, b])
assert np.allclose([round(x, 2) for x in B.pooled([a, b])], [q["p50"], q["p75"]])

tmp = Path(tempfile.mkdtemp())
W = {"ecmwf_ifs025": 0.5, "gem_seamless": 0.25, "gfs_seamless": 0.25}
blend = {"weights": {str(l): W for l in range(1, 8)}, "factors": {f"gfs_seamless|{l}|Utah": 2.0 for l in range(1, 8)},
         "pooled_factors": {f"ecmwf_ifs025|{l}": 1.5 for l in range(1, 8)}}
(tmp / "blend.json").write_text(json.dumps(blend))
rz = [{"id": "alta", "tz": "America/Denver"}, {"id": "stowe", "tz": "America/New_York"}]
(tmp / "resorts.json").write_text(json.dumps({"resorts": rz}))
days = [date(2026, 1, 1) + timedelta(days=i) for i in range(40)]
pr, wr, er = [], [], []
fc = {"ecmwf_ifs025": 40.0, "gem_seamless": 20.0, "gfs_seamless": 0.0}
for i, day in enumerate(days):
    wet = i % 4 == 0
    obs = 30.0 if i % 8 == 0 else 0.0
    ws = datetime(day.year, day.month, day.day, 12, tzinfo=timezone.utc)
    for lead in range(1, 8):
        for m, v in fc.items():
            v = v if wet else 0.0
            lab = f"open-meteo-previous-runs:{m}"
            pr.append(("open-meteo-previous-runs", False, lab, "Utah", "alta", day, lead, "test", "liquid", "strict", "mid", v, -5.0, obs, obs))
            wr.append(("open-meteo-previous-runs", False, lab, "Vermont", "stowe", ws, ws + timedelta(days=1), lead, "test", "cocorahs", "liquid", "slope", 10.0, v, obs))
    pr.append(("snow-forecast", True, "snow-forecast", "Utah", "alta", day, 4, "test", "liquid", "strict", "mid", 999.0, -5.0, obs, obs))
start = days[0] - timedelta(days=9)
for k in range(50):
    init = datetime(start.year, start.month, start.day, tzinfo=timezone.utc) + timedelta(days=k)
    for rid, tz in (("alta", "America/Denver"), ("stowe", "America/New_York")):
        for m, n in B.FULL.items():
            for blk in range(0, 9 * 4):
                vs = init + timedelta(hours=6 * blk)
                # member value tells which run it came from: 6 h amount = member share x run number
                for mem in (range(n)):
                    er.append((rid, m, mem, init, vs, vs + timedelta(hours=6), (k + (mem >= n // 2 + 1) * 100) / 4))
con = duckdb.connect()
con.execute("SET TimeZone='UTC'")
P = "source VARCHAR, paid BOOLEAN, source_label VARCHAR, region VARCHAR, resort_id VARCHAR,"
con.execute(f"CREATE TABLE p({P} local_date DATE, lead_day INT, split VARCHAR, space VARCHAR, pair_quality VARCHAR, tier VARCHAR, fc_amount DOUBLE, fc_temp_c DOUBLE, obs DOUBLE, obs_depth_peak_gain_cm DOUBLE)")
con.executemany("INSERT INTO p VALUES (" + ",".join("?" * 15) + ")", pr)
con.execute(f"CREATE TABLE w({P} ws TIMESTAMPTZ, we TIMESTAMPTZ, lead_day INT, split VARCHAR, product VARCHAR, space VARCHAR, elev_class VARCHAR, station_km DOUBLE, fc DOUBLE, obs DOUBLE)")
con.executemany("INSERT INTO w VALUES (" + ",".join("?" * 15) + ")", wr)
d0 = tmp / "archive/source=dynamical-ens/month=2026-01"
d0.mkdir(parents=True)
con.execute("CREATE TABLE e(resort_id VARCHAR, model VARCHAR, member INT, issued_at TIMESTAMPTZ, valid_start TIMESTAMPTZ, valid_end TIMESTAMPTZ, value DOUBLE)")
import csv  # noqa: E402
with open(tmp / "e.csv", "w", newline="") as f:
    csv.writer(f).writerows([(r[0], r[1], r[2], r[3].isoformat(), r[4].isoformat(), r[5].isoformat(), r[6]) for r in er])
con.execute(f"COPY e FROM '{tmp / 'e.csv'}' (HEADER false)")
con.execute(f"COPY (SELECT *, 'dynamical-ens' source, 'forecast' kind, 'precip' variable, issued_at fetched_at FROM e) TO '{d0 / 'a.parquet'}' (FORMAT parquet)")
con.execute(f"COPY p TO '{tmp / 'p.parquet'}' (FORMAT parquet)")
con.execute(f"COPY w TO '{tmp / 'w.parquet'}' (FORMAT parquet)")

c2 = duckdb.connect()
c2.execute("SET TimeZone='UTC'")
c2.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)")
c2.executemany("INSERT INTO rz VALUES (?,?)", [(r["id"], r["tz"]) for r in rz])
B.load_det(c2, tmp / "p.parquet", tmp / "w.parquet", blend)
d = B.build(c2, B.load_ens(c2, tmp / "archive"))
west = B.sub(d, (d["area"] == "west") & (d["lead"] == 4))
wet = west["blend1"] > 0
assert wet.sum() == 10 and len(wet) == 40, (wet.sum(), len(wet))
assert np.allclose(west["blend1"][wet], 25.0) and np.allclose(west["blend"][wet], 40 * .5 * 1.5 + 20 * .25)   # pooled 1.5, none 1, region 2 x 0
# west lead 4 for local day D: the 00Z run of D-3 (evening of D-4 local). Most members read the run number k.
for r in range(len(west["obs"])):
    D = np.datetime64(west["local_date"][r], "D").astype(object)
    k = (D - timedelta(days=3) - start).days
    assert abs(west["med"][r] - k) < 1e-6 and abs(west["med_old"][r] - (k - 1)) < 1e-6, (D, west["med"][r], k)
    share = west["s40"][r]
    assert 0 < share <= 1 and west["p75"][r] > k + 99
ne = B.sub(d, (d["area"] == "northeast") & (d["lead"] == 4))
assert np.allclose(np.sort(np.unique(ne["blend1"])), [0, 25]) and np.isnan(ne["blend"]).all()
for r in range(len(ne["obs"])):   # window 12Z day D-1 to 12Z day D: run at 00Z of D-1-3 (window starts 84 h in)
    k = (np.datetime64(ne["local_date"][r], "D").astype(object) - timedelta(days=4) - start).days
    assert abs(ne["med"][r] - k) < 1e-6, (ne["local_date"][r], ne["med"][r], k)
assert B.cut(np.array([5., 1, 3]), 2) == 3
(tmp / "slr.json").write_text((ROOT / "public/slr.json").read_text())
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    B.main(tmp / "p.parquet", tmp / "w.parquet", tmp / "archive", tmp / "blend.json", tmp / "slr.json", tmp / "resorts.json")
t = buf.getvalue()
assert "999" not in t and "MAIN: leads 4-7" in t and "NORTHEAST" in t
line = next(x for x in t.split("MAIN")[1].splitlines() if x.startswith("| 20 | blend |"))
assert "| 20 | 5 THIN | 1.00 | 0.50 | 0.500 | 2.00 |" in line, line   # 10 calls, 5 hits, each at 4 leads
print("blend_vs_ens: all checks passed")
