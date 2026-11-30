#!/usr/bin/env python3
"""Synthetic test for event_model.py. Colorado's models put the water into too few days (under-calling) and a fifth of
storms arrive a day later than forecast; blend-v1 carries factor 1. Calibration (1a) must raise Colorado's call count
and the event model (2) must use the neighbour-day forecast; both must PASS. A control where forecasts carry no
information must FAIL method 2.
    python3 scripts/model/test_event_model.py
"""
import json, sys, tempfile
from datetime import date, timedelta
from pathlib import Path
import duckdb, numpy as np
sys.path.insert(0, str(Path(__file__).parent))
import event_model as em  # noqa: E402

def make(tmp, informative=True, seed=3):
    rng = np.random.default_rng(seed); rows = []
    res = [(f"co{i}", "Colorado") for i in range(5)] + [(f"ut{i}", "Utah") for i in range(5)]
    for split, start, n in (("train", date(2024, 11, 1), 240), ("test", date(2025, 11, 1), 240), ("live", date(2026, 11, 1), 28)):
        storms = {r: rng.choice([0, 0, 0, 0, 3, 6, 14, 25], size=n + 2) * rng.uniform(0.6, 1.4, n + 2) for r, _ in res}
        lates = {r: rng.random(n + 2) < 0.2 for r, _ in res}
        for d in range(n):
            day = start + timedelta(days=d)
            for r, reg in res:
                storm, late = storms[r], lates[r]
                obs = float(storm[d + 1] * rng.uniform(0.8, 1.2))
                fc_true = storm[d] if late[d] else storm[d + 1]        # forecast sometimes a day early
                for lead in range(1, 8):
                    for m in em.MODELS:
                        if informative:
                            fc = fc_true * (0.45 if reg == "Colorado" else 1.0) + rng.normal(0, 0.8 + 0.3 * lead)
                        else:
                            fc = float(rng.choice([0, 0, 0, 5, 12]))
                        rows.append(("open-meteo-previous-runs", f"open-meteo-previous-runs:{m}", reg, r, day, lead, split,
                                     "liquid", "strict", "mid", max(fc, 0.0), -3.0 + rng.normal(0, 3), obs))
    con = duckdb.connect()
    con.execute("""CREATE TABLE p(source VARCHAR, source_label VARCHAR, region VARCHAR, resort_id VARCHAR, local_date DATE,
      lead_day INT, split VARCHAR, space VARCHAR, pair_quality VARCHAR, tier VARCHAR, fc_amount DOUBLE, fc_temp_c DOUBLE, obs DOUBLE)""")
    con.executemany("INSERT INTO p VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    con.execute(f"COPY p TO '{tmp / 'p.parquet'}' (FORMAT parquet)")
    json.dump({"weights": {str(l): {m: 1 / 3 for m in em.MODELS} for l in range(1, 8)},
               "factors": {f"{m}|1|Utah": 1.0 for m in em.MODELS},
               "pooled_factors": {f"{m}|{l}": 1.0 for m in em.MODELS for l in range(1, 8)}}, open(tmp / "b.json", "w"))

with tempfile.TemporaryDirectory() as t:
    t = Path(t); make(t)
    assert em.main(str(t / "p.parquet"), str(t / "b.json"), str(t)) == 0
    rep = json.loads((t / "event-report.json").read_text())
    assert rep["gate"]["1a"]["pass"], rep["gate"]["1a"]
    assert rep["gate"]["2"]["pass"], rep["gate"]["2"]
    a = rep["results"]["A"]["1a"]["2.5"]["1-3"]
    assert a["v1"]["bias"] < 0.9 and abs(a["new"]["bias"] - 1) < abs(a["v1"]["bias"] - 1), a
    co = rep["coefficients_foldA"]["2.5"]
    assert co["log_nb_m1"] > 0 or co["log_nb_p1"] > 0, co       # neighbour day carries the late storms
with tempfile.TemporaryDirectory() as t:
    t = Path(t); make(t, informative=False)
    em.main(str(t / "p.parquet"), str(t / "b.json"), str(t))
    rep = json.loads((t / "event-report.json").read_text())
    assert not rep["gate"]["2"]["pass"], "noise forecasts must not pass"
with tempfile.TemporaryDirectory() as t:
    t = Path(t); make(t)
    con = duckdb.connect(); con.execute(f"COPY (SELECT * FROM '{t / 'p.parquet'}' WHERE split = 'live') TO '{t / 'q.parquet'}'")
    assert em.main(str(t / "q.parquet"), str(t / "b.json"), str(t)) == 2   # NO DATA is loud
print("event model tests passed")
