#!/usr/bin/env python3
"""Synthetic tests for the storm-type stage 1 (spec docs/storm-type-spec-2026-11-30.md). Run before any real data:
    python3 scripts/model/test_storm_type.py
Checks: st-1 label boundaries and rule order, DST days, missing instants; the ERA5 builder on synthetic arrays; the thermal split;
a SIGNAL world (Utah precipitation tripled in NWN flow, forecasts blind to it) must separate at both thresholds with every placebo
below the real result; a NOISE control (labels independent of outcomes) must NOT separate; an ALREADY-KNOWN control (the forecasts
include the flow effect) must fail the residual test; wrong inputs are refused loudly.

STAGE 1F (addendum docs/storm-type-spec-2026-11-30-addendum-forecast-flow.md): run picker (every resort time zone, leads 1-7, DST days), the
st-1f builder and its fallbacks, the HRES reader on synthetic GRIB (when eccodes is installed), day_events/placebo reducing to st-1 (C4), forecast
labels = truth labels reproduce stage 1 exactly, a signal world with noisy forecast flow (LS > 0 but smaller, smaller at 4-7), the NOISE control
must FAIL, the HINDSIGHT TRAP (ERA5 labels carry the outcome, forecast labels independent) must separate in stage 1 and FAIL stage 1F.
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
import hres_flow as hf  # noqa: E402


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


# ================================================================================================ stage 1F tests
def test_run_picker():
    resorts = ef.resort_points()
    days = ["2025-01-15", "2025-03-09", "2025-11-02", "2025-11-01", "2026-04-30", "2025-03-30"]
    n = 0
    for r in resorts:
        for day in days:
            dates, times = st.grid_instants(day, day, r["tz"])
            ds = hf.day_starts(dates, r["tz"])
            for lead in range(1, 8):
                init = hf.flow_run_for(ds, lead)[0]
                assert init.hour in (0, 12), (r["id"], day, lead, init)
                bound = (ds[0] - pd.Timedelta(hours=24 * lead)).floor("6h")
                assert init <= bound and bound - init < pd.Timedelta(hours=12), (r["id"], day, lead, init, bound)    # newest 00z/12z not after floor6
                assert hf.flow_run_for(ds[0], lead) == init                                                         # scalar and index agree
                steps = ((pd.DatetimeIndex(times[0]) - init) / pd.Timedelta(hours=1)).astype(int)
                america = r["tz"].startswith("America/")
                if america:
                    assert init.hour == 0 and init.date() == (pd.Timestamp(day) - pd.Timedelta(days=lead)).date(), (r["id"], day, lead, init)
                    assert all(s in hf.STEPS for s in steps) and min(steps) >= 24 * lead + 6 and max(steps) <= 24 * lead + 30, (r["id"], day, lead, list(steps))
                    assert 30 <= min(steps) and max(steps) <= 198
                elif r["tz"] in ("Asia/Tokyo", "Asia/Tbilisi"):
                    assert init.hour == 12, (r["id"], day, lead, init)
                n += 1
    # the five load-bearing worked cases
    assert hf.flow_run_for(pd.Timestamp("2025-01-15 07:00"), 1) == pd.Timestamp("2025-01-14 00:00")            # Denver, lead 1 -> 00z of L-1
    assert hf.flow_run_for(pd.Timestamp("2025-01-15 08:00"), 3) == pd.Timestamp("2025-01-12 00:00")            # Los Angeles lead 3
    assert hf.flow_run_for(pd.Timestamp("2025-01-14 23:00"), 1) == pd.Timestamp("2025-01-13 12:00")            # Zurich: a 12z run (not pulled)
    assert len(hf.STEPS) == 29 and hf.STEPS[0] == 30 and hf.STEPS[-1] == 198 and len(hf.winter_inits(2024)) == 187
    print(f"  run picker: {n} (resort, day, lead) cases")


def test_day_events_c4():
    d = pd.DataFrame({"resort_id": ["a"] * 6, "local_date": pd.to_datetime(["2025-01-01"] * 3 + ["2025-01-02"] * 3), "lead": [1, 2, 3] * 2,
                      "obs": [12.0] * 6, "region": "R", "stype": ["W_WARM", "W_WARM", "SSW_WARM", "W_WARM", "W_WARM", "W_WARM"]})
    c = st.day_events(d, 10.0, "stype")
    assert c["W_WARM"] == 2 and c["SSW_WARM"] == 1, c               # a resort-day counts once per type it carries at any lead
    assert st.day_events(d, 10.0)["all"] == 2
    d["tp"] = d["stype"]
    assert st.day_events(d, 10.0, ["region", "tp"]).sum() == 3
    # placebo series keyed by lead move on their own and reduce to st-1 when labels do not vary by lead
    lab = pd.DataFrame({"resort_id": "a", "local_date": pd.date_range("2025-01-01", periods=60), "stype": [f"T{i % 7}" for i in range(60)]})
    base = st.shift_labels(lab, 3)
    labf = pd.concat([lab.assign(lead=l) for l in (1, 2)], ignore_index=True)
    sh = st.shift_labels(labf, 3, extra=("lead",))
    for l in (1, 2):
        assert (sh[sh["lead"] == l]["stype"].to_numpy() == base["stype"].to_numpy()).all()


def synthetic_instants(resorts, w=2024, u=12.0, v=0.0, t=-8.0):
    inits = hf.winter_inits(w)
    rows = []
    for init in inits:
        for step in hf.STEPS:
            for r in resorts:
                rows.append((init, 0, step, init + pd.Timedelta(hours=step), r["id"], u, v, t, 3000.0))
    return pd.DataFrame(rows, columns=["init_utc", "cycle", "step_h", "valid_utc", "resort_id", "u700", "v700", "t700", "gh700"])


def test_hres_labels():
    allr = ef.resort_points()
    den = next(r for r in allr if r["tz"] == "America/Denver"); tok = next(r for r in allr if r["tz"] == "Asia/Tokyo")
    resorts = [den, tok]
    split = {den["id"]: -9.0, tok["id"]: -9.0}
    inst = synthetic_instants(resorts)
    d = hf.build_labels(inst, resorts, split, winters=(2024,))
    x = d[d["resort_id"] == den["id"]]
    assert len(x) == 181 * 7 + 0 or len(x) == 7 * len(pd.date_range("2024-11-01", "2025-04-30")), len(x)
    assert (x["status"] == "ok").all() and (x["cls"] == "W").all() and (x["n_inst"] == 4).all() and not x["run_fallback"].any() and not x["label_12h"].any()
    assert (x["thermal"] == "WARM").all() and (x["storm_type"] == "W_WARM").all() and (x["label_version"] == "st-1f").all()
    assert (pd.to_datetime(x["init_utc"]).dt.hour == 0).all()
    one = x[(x["local_date"] == "2025-01-15") & (x["lead"] == 2)].iloc[0]
    assert pd.Timestamp(one["init_utc"]) == pd.Timestamp("2025-01-13 00:00"), one
    y = d[d["resort_id"] == tok["id"]]
    assert (y["status"] == "run_not_pulled").all() and y["cls"].isna().all()              # a 12z-run time zone is not labelled, never imputed
    # one instant missing (the 06 UTC step of one run): rows that use it get the _12h label, flagged; nothing else changes
    hit = inst[(inst["init_utc"] == "2025-01-13") & (inst["step_h"] == 66)]       # valid 2025-01-15 18:00 UTC? 13th 00z + 66 h = 15th 18:00
    inst2 = inst.drop(hit.index)
    d2 = hf.build_labels(inst2, resorts, split, winters=(2024,))
    x2 = d2[d2["resort_id"] == den["id"]]
    flagged = x2[x2["label_12h"]]
    assert len(flagged) >= 1 and (flagged["n_inst"] == 2).all() and (flagged["cls"] == "W").all() and not flagged["run_fallback"].any(), flagged
    assert (x2[~x2["label_12h"]]["n_inst"] == 4).all() and x2["cls"].notna().all()
    # the 06 or 18 UTC instant lost: _12h label survives; a 00 or 12 UTC instant lost: NaN (never imputed)
    hit = inst[(inst["init_utc"] == "2025-01-13") & (inst["step_h"] == 60)]         # 15th 12:00 UTC
    d3 = hf.build_labels(inst.drop(hit.index), resorts, split, winters=(2024,))
    x3 = d3[d3["resort_id"] == den["id"]]
    assert (x3["status"] == "no_label").sum() >= 1 and x3[x3["status"] == "no_label"]["cls"].isna().all()
    # the whole 00z run missing: the 12z run of the previous day (same valid times) labels the rows, flagged
    inst4 = inst[inst["init_utc"] != "2025-01-13"]
    fb = inst[inst["init_utc"] == "2025-01-13"].copy()
    fb["init_utc"] = pd.Timestamp("2025-01-12 12:00"); fb["step_h"] = fb["step_h"] + 12; fb["cycle"] = 12
    d4 = hf.build_labels(pd.concat([inst4, fb], ignore_index=True), resorts, split, winters=(2024,))
    x4 = d4[d4["resort_id"] == den["id"]]
    f4 = x4[x4["run_fallback"]]
    assert len(f4) >= 1 and (f4["cls"] == "W").all() and (pd.to_datetime(f4["init_utc"]).dt.hour == 12).all() and (f4["n_inst"] == 4).all(), f4
    assert (pd.to_datetime(f4["init_utc"]) < pd.Timestamp("2025-01-13")).all()               # never newer than the chosen run
    d5 = hf.build_labels(inst4, resorts, split, winters=(2024,))                              # no fallback available: NaN, not imputed
    x5 = d5[(d5["resort_id"] == den["id"]) & (d5["status"] == "no_label")]
    assert len(x5) >= 1 and x5["cls"].isna().all()
    # labels use st.label_day: a SHIFT and an EAST wind on the same builder
    inst_e = synthetic_instants([den], u=-12.0, v=0.0)
    de = hf.build_labels(inst_e, [den], {den["id"]: -9.0}, winters=(2024,))
    assert (de["cls"] == "EAST").all(), de["cls"].value_counts()
    print("  st-1f builder: labels, fallbacks (a), (b), (c), 12z time zones not labelled")


def make_grib(var, init, step, field):
    import eccodes
    gid = eccodes.codes_grib_new_from_samples("regular_ll_pl_grib2")
    try:
        for k, v in (("Ni", 1440), ("Nj", 721), ("latitudeOfFirstGridPointInDegrees", 90.0), ("latitudeOfLastGridPointInDegrees", -90.0),
                     ("longitudeOfFirstGridPointInDegrees", 0.0), ("longitudeOfLastGridPointInDegrees", 359.75),
                     ("iDirectionIncrementInDegrees", 0.25), ("jDirectionIncrementInDegrees", 0.25), ("dataDate", int(init.strftime("%Y%m%d"))),
                     ("dataTime", init.hour * 100), ("step", step), ("shortName", var), ("level", 700)):
            eccodes.codes_set(gid, k, v)
        eccodes.codes_set(gid, "bitsPerValue", 24)
        eccodes.codes_set_values(gid, field.ravel())
        return eccodes.codes_get_message(gid)
    finally:
        eccodes.codes_release(gid)


def test_hres_reader():
    try:
        import eccodes  # noqa: F401
    except Exception:
        print("  HRES reader: eccodes not installed, skipped")
        return
    import hres_flow as h
    # index parsing: only the 700 hPa pl messages of this file's date/time/step; a duplicate or a mismatching row is not used
    idx = "\n".join(json.dumps(r) for r in [
        {"param": "u", "levtype": "pl", "levelist": "700", "date": "20250113", "time": "0000", "step": "66", "_offset": 100, "_length": 50},
        {"param": "v", "levtype": "pl", "levelist": "700", "date": "20250113", "time": "0000", "step": "66", "_offset": 150, "_length": 50},
        {"param": "t", "levtype": "pl", "levelist": "850", "date": "20250113", "time": "0000", "step": "66", "_offset": 200, "_length": 50},
        {"param": "gh", "levtype": "pl", "levelist": "700", "date": "20250113", "time": "0000", "step": "67", "_offset": 250, "_length": 50}])
    sel = h.pick_messages(idx, pd.Timestamp("2025-01-13"), 66)
    assert sel == {"u": (100, 50), "v": (150, 50)}, sel
    # a synthetic 1440 x 721 field: u = latitude row / 10, so the decoded value shows which cell was read
    i_idx = np.repeat(np.arange(721)[:, None], 1440, 1).astype(float)
    fields = {"u": i_idx / 10.0, "v": np.full((721, 1440), 1.0), "t": np.full((721, 1440), 263.15), "gh": np.full((721, 1440), 3000.0)}
    init = pd.Timestamp("2025-01-13")
    job = {"blobs": {k: make_grib(k, init, 66, f) for k, f in fields.items()}, "init": init.isoformat(), "step": 66,
           "lats": [40.5876, 38.9], "lons": [-111.6381, -106.9]}
    r = h.decode_messages(job)
    ii, jj = h.cell_indices(np.array(job["lats"]), np.array(job["lons"]), 90.0, 0.0)
    assert np.allclose(r["u"], ii / 10.0, atol=1e-4) and np.allclose(r["t"], -10.0, atol=1e-3) and np.allclose(r["gh"], 3000, atol=1e-2), r
    assert np.allclose(r["cell_lat"], [40.5, 39.0]) and np.allclose(r["cell_lon"], [-111.75, -107.0]), (r["cell_lat"], r["cell_lon"])
    h.check_values({k: r[k] for k in ("u", "v", "t", "gh")}, "test")
    # a resort exactly midway between two cells takes the ERA5 cell (identical by construction) and the pull checks it is the nearest
    with tempfile.TemporaryDirectory() as tt:
        rs = [{"id": "tie", "lat": 39.63, "lon": -105.875}, {"id": "ok", "lat": 40.0, "lon": -111.0}]
        ce = pd.DataFrame({"resort_id": ["tie", "ok"], "cell_lat": [39.75, 40.0], "cell_lon": [-105.75, -111.0]})
        con = duckdb.connect(); con.register("ce", ce); con.execute(f"COPY ce TO '{tt}/c.parquet' (FORMAT parquet)")
        la, lo = h.read_cell_points(rs, f"{tt}/c.parquet")
        assert list(la) == [39.75, 40.0] and list(lo) == [-105.75, -111.0]
        con.execute(f"COPY (SELECT 'tie' AS resort_id, 41.0 AS cell_lat, -105.75 AS cell_lon UNION ALL SELECT 'ok', 40.0, -111.0) TO '{tt}/bad.parquet' (FORMAT parquet)")
        try:
            h.read_cell_points(rs, f"{tt}/bad.parquet")
            raise AssertionError("an ERA5 cell that is not the nearest cell must fail")
        except SystemExit:
            pass
    for k, bad in (("u", 130.0), ("t", 320.0), ("gh", 1000.0)):
        try:
            h.check_values({"u": np.array([bad]), "v": np.array([0.0])} if k == "u" else {k: np.array([bad])}, "test")
            raise AssertionError(f"{k} outside its range must fail loudly")
        except SystemExit:
            pass
    bad_job = dict(job, step=72)                                           # the message says step 66: a key mismatch is a loud failure
    try:
        h.decode_messages(bad_job)
        raise AssertionError("a message that disagrees with its file must fail")
    except ValueError:
        pass
    # the whole pull on a faked network: clean run; an absent step covered by the 12z fallback; an uncovered gap fails loudly
    resorts = ef.resort_points()[:3]
    # messages carry their init: build per (init, step) so the key checks pass
    def exact_fetch(absent=()):
        def f(init, step):
            if (init, step) in absent:
                return {"blobs": {}, "absent": True, "errors": []}
            return {"blobs": {v: make_grib(v, init, step, fields[v]) for v in hf.VARS}, "absent": False, "errors": []}
        return f
    real = h.fetch_step
    try:
        h.fetch_step = exact_fetch()
        df, rep = h.pull_winter(2024, resorts, smoke=1)
        assert rep["messages_expected"] == 116 and rep["messages_missing_after_fallback"] == 0 and rep["fallback_step_files_fetched"] == 0, rep
        assert len(df) == 29 * len(resorts) and set(df["cycle"]) == {0}
        assert {"issue_date", "cycle", "init_utc", "step_h", "valid_utc", "resort_id", "u700", "v700", "t700", "gh700", "cell_lat", "cell_lon", "source", "parser_version"} <= set(df.columns)
        mid = hf.winter_inits(2024)[len(hf.winter_inits(2024)) // 2]
        h.fetch_step = exact_fetch(absent={(mid, 66)})
        df2, rep2 = h.pull_winter(2024, resorts, smoke=1)
        assert rep2["fallback_step_files_fetched"] == 1 and rep2["fallback_step_files_used"] == 1 and rep2["messages_missing_after_fallback"] == 0, rep2
        assert (df2["cycle"] == 12).sum() == len(resorts) and ((df2["cycle"] == 12) & (df2["step_h"] == 78)).sum() == len(resorts)
        h.fetch_step = exact_fetch(absent={(mid, 66), (mid - pd.Timedelta(hours=12), 78)})
        try:
            h.pull_winter(2024, resorts, smoke=1)
            raise AssertionError("an uncovered gap above 0.5% must fail loudly")
        except SystemExit as e:
            assert "LOUD FAILURE" in str(e), e
    finally:
        h.fetch_step = real
    print("  HRES reader: index, decode, key checks, range checks, pull with fallback and loud failure on synthetic GRIB")


# ------------------------------------------------------------------------------------------------ stage 1F worlds
SPLIT_C = -8.0
TRUTH_WIND = {"LIGHT": ([3.0] * 4, [0.0] * 4), "SHIFT": ([10.0, 10.0, -10.0, -10.0], [0.0] * 4), "SSW": None, "W": None, "NWN": None, "EAST": None}


def class_wind(cls: str):
    """Four-instant (u, v) of a day of class `cls` (speeds 12 m/s, directions at the sector centres)."""
    if cls in TRUTH_WIND and TRUTH_WIND[cls]:
        return TRUTH_WIND[cls]
    d = {"SSW": 202.0, "W": 270.0, "NWN": 340.0, "EAST": 90.0}[cls]
    u, v = wind(d, 12.0)
    return [u] * 4, [v] * 4


def forecast_labels(tmp: Path, mode: str, seed: int = 3) -> None:
    """Writes st-1f.parquet next to the world's st-1.parquet. mode: copy (forecast = truth at every lead) | noisy (u, v = truth + Gaussian noise,
    sd 2 + 1.5 lead m/s per instant; T700 + N(0, 1) C) | indep (labels permuted within each (resort, lead): no link to the outcome)."""
    rng = np.random.default_rng(seed)
    L = duckdb.connect().execute(f"SELECT * FROM '{tmp / 'st-1.parquet'}'").df()
    L["local_date"] = pd.to_datetime(L["local_date"])
    frames = []
    for lead in range(1, 8):
        x = L[["resort_id", "local_date", "cls", "thermal", "storm_type"]].copy()
        x["lead"] = lead
        if mode == "copy":
            frames.append(x); continue
        if mode == "indep":
            x["storm_type"] = x.groupby("resort_id")["storm_type"].transform(lambda s: rng.permutation(s.to_numpy()))
            x["cls"] = x["storm_type"].str.split("_").str[0]; x["thermal"] = x["storm_type"].str.split("_").str[1]
            frames.append(x); continue
        uv = np.array([class_wind(c) for c in x["cls"]])                       # (n, 2, 4)
        sd = 2.0 + 1.5 * lead
        u = uv[:, 0, :] + rng.normal(0, sd, uv[:, 0, :].shape); v = uv[:, 1, :] + rng.normal(0, sd, uv[:, 1, :].shape)
        o = st.label_day(u, v)
        t = np.where(x["thermal"] == "WARM", SPLIT_C + 3.0, SPLIT_C - 3.0) + rng.normal(0, 1.0, len(x))
        th = st.thermal_of(t, np.full(len(x), SPLIT_C))
        x["cls"], x["thermal"] = o["cls"], th
        x["storm_type"] = st.storm_type_of(o["cls"], th)
        frames.append(x)
    F = pd.concat(frames, ignore_index=True)
    F["run_fallback"] = False; F["label_12h"] = False; F["status"] = "ok"
    con = duckdb.connect(); con.register("F", F.assign(local_date=F["local_date"].dt.date))
    con.execute(f"COPY F TO '{tmp / 'st-1f.parquet'}' (FORMAT parquet)")


def run1f(mode: str, fmode: str, seed: int = 11, also_stage1: bool = False):
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, mode, seed=seed)
        forecast_labels(t, fmode)
        s1 = None
        if also_stage1:
            assert st.stage1(str(t / "p.parquet"), str(t / "b.json"), str(t / "st-1.parquet"), str(t)) == 0
            s1 = json.loads((t / "storm-type-report.json").read_text())
        assert st.stage1f(str(t / "p.parquet"), str(t / "b.json"), str(t / "st-1.parquet"), str(t), str(t / "st-1f.parquet"), strict_ref=False) == 0
        return json.loads((t / "storm-type-report-1f.json").read_text()), s1


def test_stage1f_worlds():
    # forecast labels = truth labels: every number equals stage 1 (C4 reduces to st-1), and ERA5 labels equal forecast labels
    r, s1 = run1f("signal", "copy", also_stage1=True)
    for fold in "AB":
        for k, c in r["results"][fold].items():
            for kind in ("res", "v1"):
                a, b = c[kind], s1["results"][fold][k][kind]
                for f in ("ls", "lo90", "hi90", "ll0", "ll1", "placebo_max", "placebo_median", "rank"):
                    assert a[f] == b[f], (fold, k, kind, f, a[f], b[f])
                assert a["placebo"] == b["placebo"], (fold, k, kind)
                e = c[kind + "_era5"]
                assert e["ls"] == a["ls"] and c[kind + "_perfect_prog"]["ls"] == a["ls"], (fold, k, kind)
            assert c["events_days"] == s1["results"][fold][k]["events_days"]
    assert r["verdict"]["overall"] == "PASS-F", r["verdict"]
    print("  copy: forecast labels = truth labels reproduce stage 1 exactly (all cells, placebos, ranks) -> PASS-F")
    # signal with noisy forecast flow: LS stays > 0 but shrinks, and shrinks with lead
    n, _ = run1f("signal", "noisy")
    for k in ("2.5", "10"):
        for f in "AB":
            c13, c47 = n["results"][f][f"{k}|1-3"], n["results"][f][f"{k}|4-7"]
            assert 0 < c13["res"]["ls"] < c13["res_era5"]["ls"], (k, f, c13["res"]["ls"], c13["res_era5"]["ls"])
            assert c47["res"]["ls"] < c13["res"]["ls"], (k, f, c47["res"]["ls"], c13["res"]["ls"])
            assert c13["res"]["hindsight_share"] > 0 and c47["res"]["hindsight_share"] > c13["res"]["hindsight_share"], (k, f)
    print("  noisy: residual LS A/B at 10 mm leads 1-3 " + f"{n['results']['A']['10|1-3']['res']['ls']:+.3f}/{n['results']['B']['10|1-3']['res']['ls']:+.3f} "
          f"(ERA5 labels {n['results']['A']['10|1-3']['res_era5']['ls']:+.3f}/{n['results']['B']['10|1-3']['res_era5']['ls']:+.3f}); leads 4-7 "
          f"{n['results']['A']['10|4-7']['res']['ls']:+.3f}/{n['results']['B']['10|4-7']['res']['ls']:+.3f}; verdict {n['verdict']['overall']}")
    # noise control: labels independent of outcomes in BOTH sources must FAIL
    z, _ = run1f("noise", "indep")
    assert z["verdict"]["overall"] == "FAIL-F", z["verdict"]
    assert not z["verdict"]["per_threshold"]["2.5"]["passes"], z["verdict"]
    print(f"  noise control: FAIL-F (residual LS A/B at 10 mm {z['results']['A']['10|1-3']['res']['ls']:+.3f}/{z['results']['B']['10|1-3']['res']['ls']:+.3f})")
    # hindsight trap: ERA5 labels carry the outcome, forecast labels independent of it: stage 1 separates, stage 1F FAILS
    h, s1h = run1f("signal", "indep", also_stage1=True)
    assert s1h["verdict"]["per_threshold"]["10"]["separates"] and s1h["verdict"]["per_threshold"]["2.5"]["separates"], s1h["verdict"]
    assert h["verdict"]["overall"] == "FAIL-F" and not h["verdict"]["per_threshold"]["2.5"]["passes"], h["verdict"]
    c = h["results"]["A"]["10|1-3"]
    assert c["res_era5"]["ls"] > st.LS_MIN and c["res"]["ls"] < st.LS_MIN, c
    print(f"  hindsight trap: stage 1 separates (ERA5-label LS {c['res_era5']['ls']:+.3f}), stage 1F FAIL-F (forecast-label LS {c['res']['ls']:+.3f})")


def test_loud_1f():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, "noise", seed=5)
        forecast_labels(t, "copy")
        args = (str(t / "p.parquet"), str(t / "b.json"), str(t / "st-1.parquet"), str(t), str(t / "st-1f.parquet"))
        assert st.stage1f(*args) == 2                                         # strict: the stage-1 inputs only
        os.environ["EXPECT_FLOWF_SHA"] = "0" * 64
        assert st.stage1f(*args, strict_ref=False) == 2                       # another st-1f is refused
        del os.environ["EXPECT_FLOWF_SHA"]
        con = duckdb.connect()
        con.execute(f"COPY (SELECT * FROM '{t / 'st-1f.parquet'}' WHERE local_date < DATE '2025-01-01') TO '{t / 'half.parquet'}'")
        assert st.stage1f(*args[:4], str(t / "half.parquet"), strict_ref=False) == 2      # too many unlabelled rows is loud
        assert st.agree(args[2], str(t / "half.parquet"), args[0], args[1], args[3]) == 2
    print("  loud: wrong inputs, unlabelled rows")


def add_flow_columns(t: Path) -> None:
    """The world's st-1 / st-1f carry class names only: add the wind columns of truth (classes at their wind) so the agreement step has U, V, S, D, t700."""
    L = duckdb.connect().execute(f"SELECT * FROM '{t / 'st-1.parquet'}'").df()
    uv = np.array([class_wind(c) for c in L["cls"]])
    o = st.label_day(uv[:, 0, :], uv[:, 1, :])
    for k in ("U", "V", "S", "D"):
        L[k] = o[k]
    L["t700"] = np.where(L["thermal"] == "WARM", SPLIT_C + 3.0, SPLIT_C - 3.0); L["n_inst"] = 4
    F = duckdb.connect().execute(f"SELECT * FROM '{t / 'st-1f.parquet'}'").df()
    for k in ("U", "V", "S", "D", "t700"):
        F[k] = np.nan
    F["n_inst"] = 4
    uvf = np.array([class_wind(c) if isinstance(c, str) else class_wind("W") for c in F["cls"]])
    of = st.label_day(uvf[:, 0, :], uvf[:, 1, :])
    for k in ("U", "V", "S", "D"):
        F[k] = of[k]
    F["t700"] = np.where(F["thermal"] == "WARM", SPLIT_C + 3.0, SPLIT_C - 3.0)
    con = duckdb.connect(); con.register("L", L); con.register("F", F)
    con.execute(f"COPY L TO '{t / 'st-1.parquet'}' (FORMAT parquet)"); con.execute(f"COPY F TO '{t / 'st-1f.parquet'}' (FORMAT parquet)")


def test_agree_noisy():
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, "signal")
        forecast_labels(t, "copy")
        add_flow_columns(t)
        assert st.agree(str(t / "st-1.parquet"), str(t / "st-1f.parquet"), str(t / "p.parquet"), str(t / "b.json"), str(t)) == 0
        b = json.loads((t / "storm-type-agree.json").read_text())["per_lead"]["all rows"]["1"]
        assert b["agree"] == 1.0 and b["kappa"] == 1.0 and b["rmse_U"] == 0.0 and b["thermal_agree"] == 1.0, b       # identical labels agree perfectly
    with tempfile.TemporaryDirectory() as t:
        t = Path(t)
        make_world(t, "signal")
        forecast_labels(t, "noisy")
        add_flow_columns(t)
        assert st.agree(str(t / "st-1.parquet"), str(t / "st-1f.parquet"), str(t / "p.parquet"), str(t / "b.json"), str(t)) == 0
        rep = json.loads((t / "storm-type-agree.json").read_text())
        a = [rep["per_lead"]["all rows"][str(l)]["agree"] for l in range(1, 8)]
        assert a[0] > a[6] and a[0] > 0.5, a                                  # noise grows with lead: agreement falls
        assert sum(map(sum, rep["per_lead"]["all rows"]["1"]["confusion"])) == rep["per_lead"]["all rows"]["1"]["rows"]
    print("  agreement on noisy forecast labels falls with lead: " + ", ".join(f"{x:.2f}" for x in a))


if __name__ == "__main__":
    test_labels(); print("label tests passed")
    test_builder(); print("builder tests passed")
    test_run_picker(); print("run picker tests passed")
    test_day_events_c4(); print("C4 counting tests passed")
    test_hres_labels(); print("st-1f builder tests passed")
    test_hres_reader(); print("HRES reader tests passed")
    if "quick" in sys.argv[1:]:                         # the pull jobs run the fast tests only; the full suite runs before stage 1 / stage 1F
        print("quick tests passed")
        sys.exit(0)
    test_loud(); print("loud-failure tests passed")
    test_loud_1f(); print("stage 1F loud-failure tests passed")
    test_agree_noisy(); print("agreement tests passed")
    test_worlds(); print("storm type tests passed")
    test_stage1f_worlds(); print("stage 1F tests passed")
