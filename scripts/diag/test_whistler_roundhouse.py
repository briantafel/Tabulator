#!/usr/bin/env python3
"""Made-up data for whistler_roundhouse.py. Plain script: python3 scripts/diag/test_whistler_roundhouse.py"""
import json
import sys
import tempfile
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import whistler_roundhouse as w  # noqa: E402

BLEND = json.loads((w.ROOT / "public/blend.json").read_text())
# The real factors move water at leads 1-3 by about 15%, too little for a clear verdict even on made-up data. Here they are made 1.5 times as strong.
BLEND["factors"] = {k: v * 1.5 for k, v in BLEND["factors"].items()}


def make(folder: Path, scale: float, nbm: float, seed=3, days=181):
    """Models = truth x scale with noise. Every 10th gauge day is missing and the day after holds 500 mm: a multi-day total that must not count."""
    rng, P, T = np.random.default_rng(seed), [], []
    for y in (2024, 2025):
        for i, day in enumerate(pd.date_range(f"{y}-11-01", periods=days)):
            obs = float(rng.gamma(0.6, 18))
            if i % 10 != 5:
                T.append(dict(resort_id="whistler", station_id="1108906", local_date=day.date(), obs=500.0 if i % 10 == 6 else obs, flag=None))
            for lead in range(1, 8):
                for src, model, x in [("open-meteo-previous-runs", m, scale) for m in w.OM] + [("nbm", "nbm", nbm)]:
                    P.append(dict(resort_id="whistler", source=src, model=model, lead_day=lead, local_date=day.date(), fc_amount=obs * x * float(rng.lognormal(0, 0.15))))
    P.append(dict(resort_id="whistler", source="not-public", model="x", lead_day=1, local_date=pd.Timestamp("2024-12-01").date(), fc_amount=1.0))
    duckdb.from_df(pd.DataFrame(P)).write_parquet(str(folder / "p.parquet"))
    duckdb.from_df(pd.DataFrame(T).astype({"flag": "string"})).write_parquet(str(folder / "t.parquet"))
    return w.forecasts(folder / "p.parquet", BLEND), w.gauge(folder / "t.parquet")


with tempfile.TemporaryDirectory() as t:
    t = Path(t)
    fc, g = make(t, 1.0, 0.4)
    d = w.join(fc, g)
    assert d.obs.max() < 400 and w.join(fc, g, keep_after_gap=True).obs.max() == 500, "the day after a gap must be dropped"
    assert "not-public" not in fc.columns
    row = fc[(fc.lead == 2)].iloc[0]
    want = sum(BLEND["weights"]["2"][m] * BLEND["factors"][f"{m}|2|Canada"] * row[n] for m, n in w.OM.items()) / sum(BLEND["weights"]["2"].values())
    assert abs(row[w.CANADA] - want) < 1e-9
    big = fc[(fc.lead == 6) & (fc[w.SHIPPED] > 60)].iloc[0]
    f6 = lambda m: BLEND["factors"][f"{m}|{4 if m == 'gfs_seamless' else 6}|Canada"]
    full = sum(BLEND["weights"]["6"][m] * f6(m) * big[n] for m, n in w.OM.items()) / sum(BLEND["weights"]["6"].values())
    assert abs(big[w.CANADA_FAR] - (big[w.SHIPPED] + (full / big[w.SHIPPED] - 1) * 25)) < 1e-9
    text, res = w.score(fc, g)
    assert [v["verdict"] for v in res["verdicts"]] == ["BLEND x1.0 HIGHER"] * 2, res["verdicts"]
    assert abs(res["tables"][0]["volume"][0] - 1) < 0.05
    # The truth sits where the Canada factors put the forecast: factor 1.0 must come out lower.
    fc2, g2 = make(t, 0.6, 1.0)
    assert [v["verdict"] for v in w.score(fc2, g2)[1]["verdicts"]] == ["BLEND x1.0 LOWER"] * 2
    # Same skill: no difference. Missing model: no blend, never a zero.
    same = fc.assign(NBM=fc[w.SHIPPED])
    assert w.verdict(w.join(same, g), "NBM")["verdict"] == "NO DIFFERENCE SHOWN"
    hole = fc.copy(); hole.loc[hole.lead == 1, "GEM"] = np.nan
    assert w.add_blends(hole.copy(), BLEND).loc[hole.lead == 1, w.SHIPPED].isna().all()
    assert w.verdict(d[d.date < "2026-01-01"], w.CANADA)["verdict"] == "NOT ENOUGH DATA"
    # Counts mode must not change when the gauge amounts do.
    assert w.counts(fc, g) == w.counts(fc, g.assign(obs=g.obs * 7 + 3))

days = pd.DataFrame({"date": pd.to_datetime(["2024-12-01", "2024-12-03", "2024-12-06", "2024-12-08", "2025-12-08"]), "obs": [12, 15, 10, 1, 1.0], "winter": [2024] * 4 + [2025]})
s = list(w.storms(days).values())
assert s[0] == s[1] != s[2] and s[3] == s[2] and s[4] not in s[:4], s
assert abs(w.t_quantile(0.975, 9) - 2.262) < 0.001
print("whistler_roundhouse made-up data: OK")
