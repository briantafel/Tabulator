"""Made-up data only. Run: python3 -m pytest -q scripts/trials"""
import json
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import old_winters as T  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


def make(path, seed=1, nbm_skill=False, extra_days=()):
    """Storms every 8 days or so; three noisy models. nbm_skill: NBM and HRRR see the truth."""
    r = np.random.default_rng(seed); rows = []
    res = [(f"r{i}", reg) for i, reg in enumerate(["Utah"] * 5 + ["Colorado"] * 5)]
    days = [date(y, 11, 1) + timedelta(d) for y in (2024, 2025) for d in range(181)] + list(extra_days)
    for d in days:
        storm = (d.toordinal() % 9) < 3
        for rid, reg in res:
            obs = float(r.gamma(2, 11)) if storm else float(r.choice([0, 0, 0, 2.5]))
            for lead in (1, 2, 3, 4, 5, 6, 7):
                base = max(obs * r.lognormal(0, .35) + r.normal(0, 1), 0)
                f = {m: max(base * r.lognormal(0, .25), 0) for m in T.OM}
                sp = "train" if d < date(2025, 7, 1) else "test" if d < date(2026, 7, 1) else "live"
                add = lambda s, lab, v, iss, lh: rows.append((s, lab, reg, rid, d, lead, lh, iss, sp, "liquid", "strict", "mid", v, -3.0, obs))
                for m, v in f.items():
                    add(T.B.SOURCE, f"{T.B.SOURCE}:{m}", v, None, 24.0 * lead - 10)
                if lead <= 3:
                    mid = datetime(d.year, d.month, d.day) - timedelta(days=lead)
                    for src, hs in (("nbm", (12, 24)), ("noaa-hrrr", (12, 18, 24) if lead == 1 else ())):
                        for h in hs:
                            v = obs * r.lognormal(0, .05) if nbm_skill else base * r.lognormal(0, .3)
                            add(src, src, v, mid + timedelta(hours=h), 24.0 * lead + 7 - h)
    c = duckdb.connect()
    df = pd.DataFrame(rows, columns=["source", "source_label", "region", "resort_id", "local_date", "lead_day", "lead_hours", "issue_ts", "split",
                                     "space", "pair_quality", "tier", "fc_amount", "fc_temp_c", "obs"])
    df["issue_ts"] = pd.to_datetime(df["issue_ts"])
    c.register("df", df)
    c.execute(f"COPY (SELECT * REPLACE (CAST(local_date AS DATE) AS local_date) FROM df) TO '{path}' (FORMAT parquet)")


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    monkeypatch.setattr(T, "DRAWS", 200)


def rules(n=5):
    return {"old_winter_rules": {"bound": True, "storm_share": .3, "storm_gap_days": 2, "ideas_tried": [str(i) for i in range(n)]}}


def run(tmp_path, **k):
    make(tmp_path / "p.parquet", **k)
    T.old_only(str(tmp_path / "p.parquet"), str(tmp_path / "o.parquet"))
    return T.score(str(tmp_path / "o.parquet"), str(ROOT / "public/blend.json"), rules())


@pytest.mark.parametrize("d", ["2024-01-20", "2023-12-01", "2026-12-05", "2026-11-01", "2025-07-01"])
def test_held_winter_and_this_season_are_refused(d):
    T.refuse(["2025-01-01", "2026-04-30"], "ok")
    with pytest.raises(T.Refused):
        T.refuse(["2025-01-01", d], "x")


def test_opening_another_winter_is_refused(monkeypatch):
    monkeypatch.setitem(T.WINTERS, 2023, ("2023-11-01", "2024-04-30"))
    with pytest.raises(T.Refused):
        T.refuse(["2024-01-20"], "x")


def test_only_old_winters_are_read_from_a_file_that_holds_more(tmp_path):
    make(tmp_path / "p.parquet", extra_days=[date(2024, 1, 5), date(2026, 12, 5)])
    T.old_only(str(tmp_path / "p.parquet"), str(tmp_path / "o.parquet"))
    lo, hi = duckdb.connect().execute(f"SELECT min(local_date), max(local_date) FROM read_parquet('{tmp_path}/o.parquet')").fetchone()
    assert (str(lo), str(hi)) == ("2024-11-01", "2026-04-30")


def test_wrong_file_and_unbound_rules_are_refused(tmp_path, monkeypatch):
    (tmp_path / "x").write_bytes(b"x")
    with pytest.raises(T.Refused):
        T.main(["score", str(tmp_path / "x"), "b", "t"])
    make(tmp_path / "p.parquet")
    monkeypatch.setattr(T, "SNAPSHOT_SHA", T.hashlib.sha256((tmp_path / "p.parquet").read_bytes()).hexdigest())
    (tmp_path / "t.json").write_text(json.dumps({"old_winter_rules": {"bound": False}}))
    with pytest.raises(T.Refused):
        T.main(["score", str(tmp_path / "p.parquet"), "b", str(tmp_path / "t.json")])


def test_equal_calls_matches_a_count_by_hand():
    r = np.random.default_rng(0); n = 300
    a, b, o = r.gamma(1, 12, n), r.gamma(1, 12, n), r.random(n) < .3
    st = np.arange(n) // 30
    C = r.integers(0, 3, (4, 10)).astype(float)
    got = T.gains(a, b, o, C[:, st], 20.0)
    for i in range(4):
        idx = np.repeat(np.arange(n), C[i, st].astype(int))
        A, Bb, O = a[idx], b[idx], o[idx]
        f = A >= 20; g = np.zeros(len(idx), bool); g[np.argsort(-Bb, kind="stable")[:f.sum()]] = True
        assert abs(got[i] - ((f & O).sum() / (f | O).sum() - (g & O).sum() / (g | O).sum())) < 1e-9


def test_calling_more_often_is_no_gain():
    r = np.random.default_rng(2); b = r.gamma(1, 12, 4000); o = b * r.lognormal(0, .5, 4000) >= 20
    assert abs(T.gains(b * 1.4, b, o, np.ones((1, 4000)), 20.0)[0]) < 1e-12
    assert abs(T.gains(b * 1.4, b, o, np.ones((1, 4000)), 20.0, own=True)[0]) < 1e-12


def test_a_real_gain_is_found_and_both_arms_share_rows(tmp_path):
    r = run(tmp_path, nbm_skill=True)
    x = r["res"]["nbm-hrrr"]
    assert x["word"] == "lead", (x["why"], r["luck"])
    assert all(q["gain"] > .02 for q in x["winters"].values())


def test_same_information_is_not_a_lead_and_words_are_allowed(tmp_path, capsys):
    r = run(tmp_path, seed=5)
    assert r["res"]["lone-model"]["word"] in ("no sign", "killed")
    assert {x["word"] for k, x in r["res"].items() if "word" in x} <= {"lead", "no sign", "killed"}
    assert "better" not in capsys.readouterr().out.lower()


def test_lone_rule_uses_the_middle_value(monkeypatch):
    ec, gem, gfs = T.OM
    x = pd.DataFrame({ec: [10., 10., 10., 30., 0.], gem: [70., 25., 21., 28., 41.], gfs: [12., 12., 12., 26., 20.], "blend": [28., 21., 20., 28., 19.9]})
    monkeypatch.setattr(T, "fitted", lambda rows, w: x.copy())
    y = T.arm_lone(None, 2024)
    # 70 and 25 stand alone over 2 x 11 = 22; 21 does not; three wet models do not; a blend under 20 mm is left alone
    assert y.acts.tolist() == [True, True, False, False, False]
    assert y.trial.tolist() == [12., 12., 20., 28., 19.9]


def test_each_winter_is_judged_by_the_other(tmp_path):
    make(tmp_path / "p.parquet"); T.old_only(str(tmp_path / "p.parquet"), str(tmp_path / "o.parquet"))
    rows = T.read_rows(str(tmp_path / "o.parquet"))
    assert set(T.winter_of(T.fitted(rows, 2024).local_date)) == {2025} and set(T.winter_of(T.fitted(rows, 2025).local_date)) == {2024}


def test_same_age_runs_only(tmp_path):
    make(tmp_path / "p.parquet"); T.old_only(str(tmp_path / "p.parquet"), str(tmp_path / "o.parquet"))
    d = T.read_rows(str(tmp_path / "o.parquet"), (12, 18))
    assert set(d[d.model == "hrrr"].lead) == {1} and set(d[d.model == "nbm"].lead) == {1, 2, 3}
    assert (d.groupby(["resort_id", "local_date", "lead"]).model.nunique() == np.where(d.groupby(["resort_id", "local_date", "lead"]).lead.first() == 1, 5, 4)).all()
