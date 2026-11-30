#!/usr/bin/env python3
"""Synthetic tests for the storm-type stage 1 (spec docs/storm-type-spec-2026-11-30.md). Run before any real data:
    python3 scripts/model/test_storm_type.py
Checks: st-1 label boundaries and rule order, DST days, missing instants; the ERA5 builder on synthetic arrays; the thermal split;
a SIGNAL world (Utah precipitation tripled in NWN flow, forecasts blind to it) must separate at both thresholds with every placebo
below the real result; a NOISE control (labels independent of outcomes) must NOT separate; an ALREADY-KNOWN control (the forecasts
include the flow effect) must fail the residual test; wrong inputs are refused loudly.
"""
import json
import os
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

HERE = Path(__file__).parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parents[1] / "scripts" / "archive"))
import event_model as em  # noqa: E402
import storm_type as st  # noqa: E402
import era5_flow as ef  # noqa: E402


# ------------------------------------------------------------------------------------------------ label units
def wind(from_deg, speed):
    r = np.radians(from_deg)
    return -speed * np.sin(r), -speed * np.cos(r)


def test_labels():
    for d, want in ((0, "NWN"), (22.4999, "NWN"), (22.5, "EAST"), (90, "EAST"), (157.4999, "EAST"), (157.5, "SSW"), (247.4999, "SSW"),
                    (247.5, "W"), (292.4999, "W"), (292.5, "NWN"), (359.99, "NWN")):
        assert st.direction_class(np.array([d]))[0] == want, (d, want)
    for d, want in ((10, "NWN"), (45, "EAST"), (135, "EAST"), (180, "SSW"), (225, "SSW"), (270, "W"), (315, "NWN")):
        u, v = wind(d, 12.0)
        o = st.label_day(np.full((1, 4), u), np.full((1, 4), v))
        assert o["cls"][0] == want and abs(o["D"][0] - d) < 1e-6 and o["speed_bin"][0] == "MOD", (d, o)
    o = st.label_day(np.full((1, 4), wind(270, 20)[0]), np.full((1, 4), wind(270, 20)[1]))
    assert o["speed_bin"][0] == "STRONG" and o["cls"][0] == "W"
    # LIGHT before SHIFT: weak wind that reverses is LIGHT; strong wind that reverses is SHIFT
    o = st.label_day(np.array([[5.0, 5.0, -5.0, -5.0]]), np.zeros((1, 4)))
    assert o["cls"][0] == "LIGHT" and o["R"][0] < 0.01, o
    o = st.label_day(np.array([[10.0, 10.0, -10.0, -10.0]]), np.zeros((1, 4)))
    assert o["cls"][0] == "SHIFT" and abs(o["S"][0] - 10) < 1e-9, o
    # R just above and below 0.6 (steady component / mean speed)
    for rr, want in ((0.65, "W"), (0.55, "SHIFT")):
        s = 12.0
        # four instants: mean vector length rr*s with the rest of the speed in the cross-flow direction
        cross = s * np.sqrt(1 - rr ** 2)
        u = np.array([[-rr * s] * 4]); v = np.array([[cross, -cross, cross, -cross]])
        # mean U = -rr*s (blowing toward west, from the east) -> EAST; use +rr*s for a westerly
        o = st.label_day(-u, v)
        assert o["cls"][0] == ("W" if want == "W" else "SHIFT") and abs(o["R"][0] - rr) < 1e-9, (rr, o)
    # a missing instant gives NaN, never a class; a missing instant outside the 12h variant does not
    u = np.full((1, 4), 12.0); v = np.zeros((1, 4)); u[0, 1] = np.nan
    o = st.label_day(u, v)
    assert o["cls"][0] is None and np.isnan(o["U"][0]) and o["n"][0] == 3, o
    o12 = st.label_day(u, v, use=np.array([[True, False, True, False]]))
    assert o12["cls"][0] == "W" and o12["n"][0] == 2, o12
    # precipitation weighting: no precipitation -> undefined, never a class
    assert st.label_day(np.full((1, 4), 12.0), np.zeros((1, 4)), w=np.zeros((1, 4)))["cls"][0] is None
    ow = st.label_day(np.array([[12.0, 12.0, -12.0, -12.0]]), np.zeros((1, 4)), w=np.array([[5.0, 5.0, 0.0, 0.0]]))
    assert ow["cls"][0] == "EAST" or ow["cls"][0] == "W", ow
    assert ow["U"][0] == 12.0 and ow["cls"][0] == "W"
    # four instants per local day, DST days included
    for tz, day in (("America/Denver", "2025-03-09"), ("America/Denver", "2025-11-02"), ("Europe/Zurich", "2026-03-29"),
                    ("Europe/Zurich", "2025-10-26"), ("Asia/Tokyo", "2025-12-01"), ("America/Santiago", "2026-04-04"), ("America/Santiago", "2025-09-07")):
        dates, times = st.grid_instants(day, day, tz)
        assert times.shape == (1, 4), (tz, day)
        hrs = pd.DatetimeIndex(times[0]).hour
        assert set(hrs) == {0, 6, 12, 18}, (tz, day, times)
        start = pd.Timestamp(day).tz_localize(tz, ambiguous=True, nonexistent="shift_forward").tz_convert("UTC").tz_localize(None)
        assert (pd.DatetimeIndex(times[0]) >= start).all() and (pd.DatetimeIndex(times[0]) < start + pd.Timedelta(hours=24)).all(), (tz, day)
    _, times = st.grid_instants("2025-03-09", "2025-03-09", "America/Denver")     # 23 h day: four, the last borrowed from the next local day
    assert [pd.Timestamp(x).strftime("%d %H") for x in times[0]] == ["09 12", "09 18", "10 00", "10 06"], times
    _, times = st.grid_instants("2025-11-02", "2025-11-02", "America/Denver")      # 25 h day: the first four of five
    assert pd.Timestamp(times[0, 0]) == pd.Timestamp("2025-11-02T06:00"), times
    assert len(st.CLASSES) * 2 == 12


# ------------------------------------------------------------------------------------------------ ERA5 builder
def test_builder():
    resorts = [{"id": "den", "lat": 40, "lon": -105, "tz": "America/Denver", "region": "Colorado"},
               {"id": "tok", "lat": 36, "lon": 138, "tz": "Asia/Tokyo", "region": "Japan"}]
    T = np.arange(np.datetime64("2025-10-30T00"), np.datetime64("2026-05-02T00") + np.timedelta64(6, "h"), np.timedelta64(6, "h"))
    n = (len(T), 2)
    arr = {"u700": np.full(n, 12.0), "v700": np.zeros(n), "t700": np.full(n, -8.0), "t850": np.full(n, -4.0), "u850": np.full(n, 5.0),
           "v850": np.zeros(n), "tp": np.full(n, 1.0)}
    d = ef.build_daily_winter(T, arr, resorts, 2025)
    assert len(d) == 2 * 181 and (d["n_inst"] == 4).all() and (d["cls"] == "W").all(), d["n_inst"].value_counts()
    assert (d["cls_12h"] == "W").all() and (d["n_inst_12h"] == 2).all() and (d["cls_pw"] == "W").all()
    assert ef.check_daily(d) == 0.0
    # one missing instant: that local day (and no other) loses its label; the 12h variant survives when the lost instant is 06 or 18 UTC
    k = int(np.where(T == np.datetime64("2026-01-15T06"))[0][0])
    arr2 = {a: x.copy() for a, x in arr.items()}; arr2["u700"][k, 0] = np.nan
    d2 = ef.build_daily_winter(T, arr2, resorts, 2025)
    bad = d2[(d2["resort_id"] == "den") & d2["cls"].isna()]
    assert len(bad) == 1 and bad["n_inst"].iloc[0] == 3 and bad["cls_12h"].iloc[0] == "W", bad
    assert d2[(d2["resort_id"] == "tok")]["cls"].notna().all()
    k = int(np.where(T == np.datetime64("2026-01-15T12"))[0][0])
    arr3 = {a: x.copy() for a, x in arr.items()}; arr3["u700"][k, 0] = np.nan
    d3 = ef.build_daily_winter(T, arr3, resorts, 2025)
    assert d3[(d3["resort_id"] == "den") & d3["cls"].isna()]["cls_12h"].isna().all()
    arr4 = {a: x.copy() for a, x in arr.items()}; arr4["tp"][:] = 0.0
    assert ef.build_daily_winter(T, arr4, resorts, 2025)["cls_pw"].isna().all()
    # thermal split: a region with >= 100 wet days uses its own median, the other falls back to the all-region median
    dd = d.copy()
    dd["t700"] = np.where(dd["region"] == "Colorado", np.linspace(-14, -2, len(dd)), -3.0)
    wet = dd[dd["region"] == "Colorado"][["resort_id", "local_date"]].iloc[:150].assign(local_date=lambda x: x["local_date"].dt.date)
    wet = pd.concat([wet, dd[dd["region"] == "Japan"][["resort_id", "local_date"]].iloc[:10].assign(local_date=lambda x: x["local_date"].dt.date)])
    sp, overall, counts = ef.thermal_splits(dd, wet)
    assert counts["Colorado"] == 150 and counts["Japan"] == 10 and sp["Japan"] == overall and sp["Colorado"] != overall, (sp, overall)
    out = ef.apply_thermal(dd, sp)
    assert out["storm_type"].dropna().str.endswith(("WARM", "COLD")).all() and set(out["thermal"].dropna()) == {"WARM", "COLD"}
    assert out["storm_type"].isna().sum() == 0 and out["label_version"].iloc[0] == "st-1"
    try:
        ef.thermal_splits(dd, wet.iloc[:0])
        raise AssertionError("an empty wet-day set must fail loudly")
    except SystemExit:
        pass


# ------------------------------------------------------------------------------------------------ synthetic worlds for stage 1
TYPES = [(c, t) for c in st.CLASSES for t in ("WARM", "COLD")]


def make_world(tmp: Path, mode: str, seed: int = 11):
    """mode: signal (Utah obs x3 on NWN days, forecasts blind) | noise (no effect) | known (forecasts carry the NWN doubling)."""
    rng = np.random.default_rng(seed)
    res = [(f"ut{i}", "Utah") for i in range(8)] + [(f"co{i}", "Colorado") for i in range(4)]
    rows, lab = [], []
    for split, y0 in (("train", 2024), ("test", 2025)):
        start = date(y0, 11, 1)
        n = 181
        for r, reg in res:
            p = np.array([0.1, 0.1, 0.1, 0.15, 0.3, 0.1, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0])   # placeholder, replaced below
            w = np.array([1.0 if c != "NWN" else 2.2 for c, _ in TYPES]); w /= w.sum()
            cur = rng.choice(len(TYPES), p=w)
            seq = []
            for d in range(n):
                if rng.random() < 0.35:
                    cur = rng.choice(len(TYPES), p=w)
                seq.append(cur)
            base = rng.choice([0, 0, 0, 0, 3, 6, 14, 25], size=n) * rng.uniform(0.6, 1.4, n)
            for d in range(n):
                day = start + timedelta(days=d)
                cls, th = TYPES[seq[d]]
                lab.append((r, day, f"{cls}_{th}", cls, th))
                mult = 3.0 if (mode in ("signal", "known") and reg == "Utah" and cls == "NWN") else 1.0
                obs = float(base[d] * mult * np.exp(rng.normal(0, 0.45)))
                fcb = base[d] * (mult if mode == "known" else 1.0)
                for lead in range(1, 8):
                    for m in em.MODELS:
                        fc = fcb * np.exp(rng.normal(0, 0.25)) + rng.normal(0, 0.8 + 0.3 * lead)
                        rows.append(("open-meteo-previous-runs", f"open-meteo-previous-runs:{m}", reg, r, day, lead, split, "liquid",
                                     "strict", "mid", max(float(fc), 0.0), -3.0 + rng.normal(0, 3), obs))
    con = duckdb.connect()
    con.execute("""CREATE TABLE p(source VARCHAR, source_label VARCHAR, region VARCHAR, resort_id VARCHAR, local_date DATE,
      lead_day INT, split VARCHAR, space VARCHAR, pair_quality VARCHAR, tier VARCHAR, fc_amount DOUBLE, fc_temp_c DOUBLE, obs DOUBLE)""")
    con.executemany("INSERT INTO p VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    con.execute(f"COPY p TO '{tmp / 'p.parquet'}' (FORMAT parquet)")
    L = pd.DataFrame(lab, columns=["resort_id", "local_date", "storm_type", "cls", "thermal"])
    if mode == "noise":
        L["storm_type"] = L.groupby("resort_id")["storm_type"].transform(lambda s: rng.permutation(s.to_numpy()))   # same climatology, no link to outcomes
    con.register("L", L)
    con.execute(f"COPY L TO '{tmp / 'st-1.parquet'}' (FORMAT parquet)")
    json.dump({"weights": {str(l): {m: 1 / 3 for m in em.MODELS} for l in range(1, 8)},
               "factors": {f"{m}|1|Utah": 1.0 for m in em.MODELS},
               "pooled_factors": {f"{m}|{l}": 1.0 for m in em.MODELS for l in range(1, 8)}}, open(tmp / "b.json", "w"))


def run(mode: str):
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, mode)
        assert st.stage1(str(t / "p.parquet"), str(t / "b.json"), str(t / "st-1.parquet"), str(t)) == 0
        return json.loads((t / "storm-type-report.json").read_text())


def test_worlds():
    sig = run("signal")
    v = sig["verdict"]
    assert not v["insufficient_10mm"], v["insufficient_detail"]
    for k in ("2.5", "10"):
        assert v["per_threshold"][k]["separates"], (k, v["per_threshold"][k], {f: sig["results"][f][f"{k}|1-3"]["res"] for f in "AB"})
        for f in "AB":
            c = sig["results"][f][f"{k}|1-3"]["res"]
            assert c["ls"] > c["placebo_max"] and c["placebo_median"] < st.LS_MIN, (f, k, c)     # placebo shifts do not separate
    assert v["overall"].startswith("STAGE 1 PASSED at 2.5 mm and 10 mm"), v["overall"]
    pv = sig["provenance"]
    assert len(pv["pairs_sha256"]) == 64 and len(pv["flow_sha256"]) == 64 and pv["spec_commit"] == "6ba9f69"
    print(f"  signal: residual LS A/B at 2.5 mm {sig['results']['A']['2.5|1-3']['res']['ls']:+.3f}/{sig['results']['B']['2.5|1-3']['res']['ls']:+.3f}, "
          f"10 mm {sig['results']['A']['10|1-3']['res']['ls']:+.3f}/{sig['results']['B']['10|1-3']['res']['ls']:+.3f}")
    noi = run("noise")
    for k in ("2.5", "10"):
        assert not noi["verdict"]["per_threshold"][k]["separates"], (k, {f: noi["results"][f][f"{k}|1-3"]["res"] for f in "AB"})
        assert not noi["verdict"]["v1_per_threshold"][k]["separates"], k
    assert noi["verdict"]["overall"].startswith("STOP"), noi["verdict"]["overall"]
    print(f"  noise:  residual LS A/B at 2.5 mm {noi['results']['A']['2.5|1-3']['res']['ls']:+.3f}/{noi['results']['B']['2.5|1-3']['res']['ls']:+.3f}, "
          f"10 mm {noi['results']['A']['10|1-3']['res']['ls']:+.3f}/{noi['results']['B']['10|1-3']['res']['ls']:+.3f}")
    kn = run("known")
    for k in ("2.5", "10"):
        assert not kn["verdict"]["per_threshold"][k]["separates"], (k, {f: kn["results"][f][f"{k}|1-3"]["res"] for f in "AB"})
    print(f"  known:  residual LS A/B at 2.5 mm {kn['results']['A']['2.5|1-3']['res']['ls']:+.3f}/{kn['results']['B']['2.5|1-3']['res']['ls']:+.3f}, "
          f"10 mm {kn['results']['A']['10|1-3']['res']['ls']:+.3f}/{kn['results']['B']['10|1-3']['res']['ls']:+.3f}")


def test_loud():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, "noise", seed=5)
        args = (str(t / "p.parquet"), str(t / "b.json"), str(t / "st-1.parquet"), str(t))
        os.environ["EXPECT_FLOW_SHA"] = "0" * 64
        assert st.stage1(*args) == 2                       # another labels file is refused
        del os.environ["EXPECT_FLOW_SHA"]
        os.environ["EXPECT_PAIRS_SHA"] = "0" * 64
        assert st.stage1(*args) == 2                       # another pairs file is refused
        del os.environ["EXPECT_PAIRS_SHA"]
        con = duckdb.connect()
        con.execute(f"COPY (SELECT * FROM '{t / 'st-1.parquet'}' WHERE local_date < DATE '2025-01-01') TO '{t / 'half.parquet'}'")
        assert st.stage1(args[0], args[1], str(t / "half.parquet"), args[3]) == 2    # too many unlabelled rows is loud
        con.execute(f"COPY (SELECT * FROM '{t / 'p.parquet'}' WHERE split = 'train') TO '{t / 'one.parquet'}'")
        assert st.stage1(str(t / "one.parquet"), args[1], args[2], args[3]) == 2     # one winter only: NO DATA


if __name__ == "__main__":
    test_labels(); print("label tests passed")
    test_builder(); print("builder tests passed")
    test_loud(); print("loud-failure tests passed")
    test_worlds(); print("storm type tests passed")
