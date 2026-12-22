#!/usr/bin/env python3
"""Synthetic test for refit.py. ECMWF reads half the real water in both 2025-26 and the live season; the stale v1
parameters still carry factor 1.0, so the refit (which learns ~2) must win forward, use only days after each cutoff,
and stay 'ok'. The revert rule and its stickiness are tested on the pure decide().
    python3 scripts/model/test_refit.py
"""
import json
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import refit  # noqa: E402

rng = np.random.default_rng(5)
rows = []
for split, start, n in (("test", date(2025, 12, 1), 100), ("live", date(2026, 11, 1), 50)):
    for d in range(n):
        day = start + timedelta(days=d)
        for resort, region in (("alta", "Utah"), ("vail", "Colorado"), ("crystal", "Washington")):
            obs = float(rng.choice([0, 0, 0, 3, 8, 15, 25]) * rng.uniform(0.8, 1.2))
            for lead in range(1, 8):
                for model, fc in (("ecmwf_ifs025", obs * 0.5 + rng.normal(0, 0.4)), ("gem_seamless", obs + rng.normal(0, 2)),
                                  ("gfs_seamless", obs + rng.normal(0, 5))):
                    rows.append(("open-meteo-previous-runs", f"open-meteo-previous-runs:{model}", region, resort, day, lead, split,
                                 "liquid", "strict", "mid", max(fc, 0.0), obs))
with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    con = duckdb.connect()
    con.execute("""CREATE TABLE p(source VARCHAR, source_label VARCHAR, region VARCHAR, resort_id VARCHAR, local_date DATE,
                   lead_day INTEGER, split VARCHAR, space VARCHAR, pair_quality VARCHAR, tier VARCHAR, fc_amount DOUBLE, obs DOUBLE)""")
    con.executemany("INSERT INTO p VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    con.execute(f"COPY p TO '{tmp / 'pairs.parquet'}' (FORMAT parquet)")
    v1 = {"version": "blend-v1", "weights": {str(l): {"ecmwf_ifs025": 0.34, "gem_seamless": 0.33, "gfs_seamless": 0.33} for l in range(1, 8)},
          "factors": {f"{m}|{l}|{r}": 1.0 for m in ("ecmwf_ifs025", "gem_seamless", "gfs_seamless") for l in range(1, 8) for r in ("Utah", "Colorado")},
          "pooled_factors": {f"{m}|{l}": 1.0 for m in ("ecmwf_ifs025", "gem_seamless", "gfs_seamless") for l in range(1, 8)},
          "best_single_on_train": {"1": "gfs_seamless"}, "trace_floor_mm": {"1": 0.0}, "trace_floor_promote": {"1": False}}
    (tmp / "v1.json").write_text(json.dumps(v1))
    rc = refit.run(tmp / "pairs.parquet", tmp / "v1.json", tmp, first_cut=date(2026, 11, 8), official_start=date(2026, 11, 22))
    doc = json.loads((tmp / "blend-refit.json").read_text())
    rep = json.loads((tmp / "refit-report.json").read_text())
    assert rc == 0 and doc["status"] == "ok", (rc, doc["status"], doc["reason"])
    f = doc["factors"]["ecmwf_ifs025|1|Utah"]
    assert 1.7 < f <= 2.0, f"refit should learn ECMWF ~2, got {f}"
    assert doc["version"] == "blend-v1-refit" and doc["trace_floor_promote"] == {"1": False}
    # cutoffs are Sundays from first_cut to the last live day; each day uses a candidate fit strictly before it
    assert rep["cutoffs"][0] == "2026-11-08" and all(date.fromisoformat(c).weekday() == 6 for c in rep["cutoffs"]), rep["cutoffs"]
    wf, off = rep["walk_forward"]["leads_1_3"], rep["official"]["leads_1_3"]
    assert wf["days"] == 50 - 8 and off["days"] == 50 - 22, (wf["days"], off["days"])   # 11-09..12-20 (42) and 11-23..12-20 (28)
    for x in (wf, off):
        assert x["csi2.5"]["diff"] > 0 and x["csi2.5"]["lo90"] > 0, x["csi2.5"]
        assert abs(x["volume_refit"] - 1.0) < abs(x["volume_v1"] - 1.0), x
    # each lead group has its own gate; the top-level status and the report's official numbers are the old ones
    assert doc["groups"]["1-3"]["status"] == "ok" and doc["groups"]["4-7"]["status"] == "held", doc["groups"]
    assert rep["groups"] == doc["groups"] and rep["next_review"][-2:] == "08"
    # leads 4-7 made bad for the refit: only that group reverts, the run goes red once, and it stays reverted
    free = {n: {**g, "start": date(2026, 11, 22), "hold": None} for n, g in refit.GROUPS.items()}
    real = refit.compare
    def worse_late(r, lo, hi, since):
        x = real(r, lo, hi, since)
        return {**x, "csi2.5": {**x["csi2.5"], "diff": -.1, "lo90": -.2, "hi90": -.01}} if lo == 4 else x
    refit.compare = worse_late
    args = dict(first_cut=date(2026, 11, 8), official_start=date(2026, 11, 22), groups=free)
    try:
        rcs = [refit.run(tmp / "pairs.parquet", tmp / "v1.json", tmp, **args) for _ in range(2)]
    finally:
        refit.compare = real
    doc = json.loads((tmp / "blend-refit.json").read_text())
    assert rcs == [3, 0] and doc["status"] == "ok", (rcs, doc["status"])
    assert (doc["groups"]["1-3"]["status"], doc["groups"]["4-7"]["status"]) == ("ok", "reverted"), doc["groups"]
    # a second run keeps the status and does not duplicate anything
    assert refit.run(tmp / "pairs.parquet", tmp / "v1.json", tmp, first_cut=date(2026, 11, 8), official_start=date(2026, 11, 22)) == 0

# the pure rule
good = {"days": 20, "csi2.5": {"diff": 0.01, "lo90": -0.02, "hi90": 0.04}, "csi10": {"diff": 0.0, "lo90": -0.03, "hi90": 0.03}}
assert refit.decide(good, None)[0] == "ok"
assert refit.decide({"days": 13, "csi2.5": {"diff": -0.2, "lo90": -0.3, "hi90": -0.1}, "csi10": good["csi10"]}, None)[0] == "ok"   # too few days
bad25 = {"days": 14, "csi2.5": {"diff": -0.05, "lo90": -0.09, "hi90": -0.01}, "csi10": good["csi10"]}
bad10 = {"days": 30, "csi2.5": good["csi2.5"], "csi10": {"diff": -0.08, "lo90": -0.12, "hi90": -0.02}}
assert refit.decide(bad25, None)[0] == "reverted" and refit.decide(bad10, None)[0] == "reverted"
assert refit.decide(good, "reverted")[0] == "reverted"          # sticky
assert refit.decide({"days": 0}, None)[0] == "ok"
# one gate per lead group
assert refit.decide_group("4-7", bad25, None, "faulty")[0] == "held"                      # a hold is never judged, so never sticky
assert refit.decide_group("4-7", good, {"groups": {"4-7": {"status": "held"}}}, None)[0] == "ok"
assert refit.decide_group("4-7", bad25, None, None)[0] == "reverted" and "leads 4-7" in refit.decide_group("4-7", bad25, None, None)[1]
assert refit.decide_group("4-7", good, {"status": "reverted"}, None)[0] == "ok"           # a leads 1-3 revert is not 4-7's
assert refit.decide_group("1-3", good, {"status": "reverted"}, None)[0] == "reverted"     # a file from before the split
assert refit.decide_group("1-3", good, {"groups": {"4-7": {"status": "reverted"}, "1-3": {"status": "ok"}}}, None)[0] == "ok"
assert refit.next_review(date(2026, 12, 22)) == date(2027, 1, 8) and refit.next_review(date(2027, 1, 8)) == date(2027, 1, 8)
print("refit tests passed")
