#!/usr/bin/env python3
"""Synthetic tests for neighbour_shrink.py (run before any real data; the workflow runs them first).

    python3 scripts/model/test_neighbour_shrink.py

Worlds are built from real resort ids and the real groups file so the whole path (load, collapse to station units, census,
fit, score, verdicts, b10/b40 reproduction of resort_signal.py) is exercised on a parquet file shaped like pairs.parquet.
  planted      group factors 0.7 / 1.0 / 1.4 (resort scatter sd 0.05)  -> PASS-AMOUNT and PASS-PRIOR
  noise        no group or resort effect at all                         -> both fail
  wrong groups resort factors unrelated to groups                       -> PASS-PRIOR must fail
  shared trap  one station copied as three resorts                      -> same unit count and P1 as the one-station world
  nesting      all groups inactive                                      -> c equals b20 exactly
  missing      a resort with dropped days drops rows, never zeros
  reproduction the b10/b40 check really stops the run when they differ
  fail-loud    unknown resort, two stations per resort, wrong sha, fewer than 3 active groups, spec table equals groups json
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import re
import sys
import tempfile
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import neighbour_shrink as ns  # noqa: E402

REPO = Path(__file__).resolve().parents[2]
GROUPS = str(Path(__file__).resolve().parent / "neighbour_groups.json")
MODELS = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
USE_GROUPS = ("CA-W", "CA-L", "CO-E", "CO-I", "UT-F", "UT-B", "CAN-W", "CAN-P", "CAN-O")
G = ns.load_groups(GROUPS)
REGION = G["region_of"]
FAILS: list[str] = []


def check(name: str, ok: bool, detail: str = ""):
    print(("ok   " if ok else "FAIL ") + name + (f"  {detail}" if detail else ""), flush=True)
    if not ok:
        FAILS.append(name)


def quiet(fn, *a, **k):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        try:
            return fn(*a, **k)
        finally:
            quiet.last = buf.getvalue()


# ------------------------------------------------------------------ synthetic pairs.parquet
def dates():
    out = []
    for split, start, n in (("train", "2024-12-01", 100), ("test", "2025-12-01", 100), ("live", "2026-12-01", 24)):
        out += [(split, d) for d in pd.date_range(start, periods=n)]
    return out


def world(groups=USE_GROUPS, mode="planted", seed=1, shared=None, drop=None, extra=()):
    """Returns (pairs DataFrame, blend json dict). mode: planted | noise | wrong. shared = (station resort, [copies])."""
    rng = np.random.default_rng(seed)
    members = [(g, r) for g in groups for r in G["json"]["groups"][g]["members"]]
    members += [(None, r) for r in extra]
    gfac = {g: [0.7, 1.0, 1.4][i % 3] for i, g in enumerate(groups)}
    tf = {}
    for g, r in members:
        if mode == "planted":
            tf[r] = gfac.get(g, 1.0) * np.exp(rng.normal(0, 0.05))
        elif mode == "noise":
            tf[r] = 1.0
        else:
            tf[r] = float(np.exp(rng.normal(0, 0.3)))
    byreg = {}
    for g, r in members:
        byreg.setdefault(REGION[r], []).append(r)
    for reg, rs in byreg.items():      # blend-v1 already carries the region level: region mean ratio = 1
        m = np.mean([tf[r] for r in rs])
        for r in rs:
            tf[r] /= m
    ds = dates()
    storm = {reg: np.where(rng.random(len(ds)) < 0.5, rng.gamma(1.5, 6.0, len(ds)), 0.0) for reg in byreg}
    rows = []
    for g, r in members:
        reg = REGION[r]
        local = np.exp(rng.normal(0, 0.25, len(ds)))
        for li, lead in enumerate(range(1, 8)):
            fcs = [storm[reg] * np.exp(rng.normal(0, 0.3, len(ds))) * np.exp(rng.normal(0, 0.1, len(ds))) for _ in MODELS]
            for i, (split, d) in enumerate(ds):
                obs = float(storm[reg][i] * tf[r] * local[i])
                for mi, m in enumerate(MODELS):
                    rows.append((f"open-meteo-previous-runs:{m}", "liquid", "strict", "mid", obs, float(fcs[mi][i]), lead, split, reg, r,
                                 f"st-{r}", d))
    df = pd.DataFrame(rows, columns=["source_label", "space", "pair_quality", "tier", "obs", "fc_amount", "lead_day", "split", "region",
                                     "resort_id", "station_id", "local_date"])
    if shared:
        base, copies = shared
        src = df[df["resort_id"] == base]
        df = df[~df["resort_id"].isin(copies)]
        for c in copies:
            x = src.copy(); x["resort_id"] = c
            df = pd.concat([df, x])
    if drop:
        r, frac = drop
        k = df["resort_id"] == r
        df = df[~(k & (rng.random(len(df)) < frac))]
    blend = {"version": "synthetic", "weights": {str(l): {m: 1 / 3 for m in MODELS} for l in range(1, 8)},
             "factors": {"ecmwf_ifs025|1|Nowhere": 1.0}, "pooled_factors": {"ecmwf_ifs025|1": 1.0}}
    return df, blend


def write(tmp, df, blend, name="w"):
    import duckdb
    p = os.path.join(tmp, f"{name}.parquet")
    con = duckdb.connect()
    con.register("df", df)
    con.execute(f"COPY (SELECT * FROM df) TO '{p}' (FORMAT parquet)")
    bp = os.path.join(tmp, f"{name}-blend.json")
    json.dump(blend, open(bp, "w"))
    return p, bp


def run_world(tmp, df, blend, name="w"):
    p, bp = write(tmp, df, blend, name)
    out = os.path.join(tmp, name + "-out")
    rep = quiet(ns.main_run, p, bp, GROUPS, out)
    return rep


# ------------------------------------------------------------------ tests
def test_spec_table():
    spec = (REPO / "docs/neighbour-shrinkage-spec-2026-12-01.md").read_text()
    rows = re.findall(r"^\| ((?:CA|CO|UT|WY|CAN|VT)-[A-Z]) \| (.*?) \| (.*?) \|$", spec, re.M)
    want = {n: [m.strip() for m in mem.split(",")] for n, _, mem in rows}
    got = {n: v["members"] for n, v in G["json"]["groups"].items()}
    check("groups json equals the spec table", want == got and len(want) == 16, f"{len(want)} groups, {sum(map(len, want.values()))} members")
    s1 = re.search(r"Single-resort regions \((.*?)\): no group", spec, re.S).group(1)
    check("single-resort list equals the spec", sorted(x.strip() for x in s1.split(",")) == sorted(G["json"]["single_resort"]))
    check("57 resorts accounted for", len(G["member_group"]) + len(G["json"]["single_resort"]) + len(G["json"]["washington"]) == 57)


def test_planted(tmp):
    df, blend = world()
    p, bp = write(tmp, df, blend, "planted")
    cen = quiet(ns.main_census, p, bp, GROUPS, os.path.join(tmp, "pc"))
    check("census: 9 groups active in all four deciding fits", len(cen["active_in_all_deciding_fits"]) == 9, str(cen["active_in_all_deciding_fits"]))
    check("census prints no scores", "CSI" not in quiet.last and "P1" not in quiet.last)
    rep = quiet(ns.main_run, p, bp, GROUPS, os.path.join(tmp, "po"))
    v = rep["verdict"]
    check("planted group effect: PASS-AMOUNT", v["PASS-AMOUNT"] == "PASS-AMOUNT", json.dumps({f: [k for k, x in d.items() if not x] for f, d in v["pass_amount_detail"].items()}))
    check("planted group effect: PASS-PRIOR", v["PASS-PRIOR"] == "PASS-PRIOR", json.dumps(v["pass_prior_detail"]))
    check("b10/b40 reproduction ran", rep["reproduction"]["reproduced"] and rep["reproduction"]["lines_checked"] == 12)
    L = rep["folds"]["A"]["lead_groups"]["1-3"]
    check("planted: c beats a on P1 by a lot", L["arms"]["c"]["p1"] < 0.5 * L["arms"]["a"]["p1"], f"a {L['arms']['a']['p1']:.3f} c {L['arms']['c']['p1']:.3f}")
    check("report json written", os.path.exists(os.path.join(tmp, "po", "neighbour-report.json")))


def test_noise(tmp):
    df, blend = world(mode="noise", seed=2)
    rep = run_world(tmp, df, blend, "noise")
    v = rep["verdict"]
    check("pure noise: PASS-AMOUNT fails", v["PASS-AMOUNT"] == "FAIL", str(v["PASS-AMOUNT"]))
    check("pure noise: PASS-PRIOR fails", v["PASS-PRIOR"] != "PASS-PRIOR", str(v["PASS-PRIOR"]))


def test_wrong_groups(tmp):
    df, blend = world(mode="wrong", seed=3)
    rep = run_world(tmp, df, blend, "wrong")
    check("wrong groups: PASS-PRIOR fails", rep["verdict"]["PASS-PRIOR"] != "PASS-PRIOR", str(rep["verdict"]["PASS-PRIOR"]))


def test_shared_trap(tmp):
    base = ("UT-F", ["alta", "snowbird", "brighton"])
    df1, blend = world(groups=("UT-F", "UT-B", "CO-E", "CO-I", "CA-W", "CA-L"), seed=4, shared=("alta", ["snowbird", "brighton"]))
    for c in ("snowbird", "brighton"):
        df1.loc[df1["resort_id"] == c, "station_id"] = "st-alta"
    # the one-station world: the same data with the two copies removed
    df0 = df1[~df1["resort_id"].isin(["snowbird", "brighton"])]
    p1, b1 = write(tmp, df1, blend, "trap1")
    p0, b0 = write(tmp, df0, blend, "trap0")
    c1 = quiet(ns.main_census, p1, b1, GROUPS, os.path.join(tmp, "t1c"))
    c0 = quiet(ns.main_census, p0, b0, GROUPS, os.path.join(tmp, "t0c"))
    check("shared station: unit count equals the one-station world", len(c1["units"]) == len(c0["units"]), f"{len(c1['units'])} vs {len(c0['units'])}")
    check("shared station: three resorts, one unit, wet days counted once", c1["units"]["st-alta"]["resorts"] == ["alta", "brighton", "snowbird"]
          and c1["units"]["st-alta"]["wet_days"] == c0["units"]["st-alta"]["wet_days"])
    r1 = quiet(ns.main_run, p1, b1, GROUPS, os.path.join(tmp, "t1"))
    r0 = quiet(ns.main_run, p0, b0, GROUPS, os.path.join(tmp, "t0"))
    same = True
    for f in ("A", "B"):
        for lg in ("1-3", "4-7"):
            a, b = r1["folds"][f]["lead_groups"][lg], r0["folds"][f]["lead_groups"][lg]
            same &= a["units_judged"] == b["units_judged"] and all(abs(a["arms"][k]["p1"] - b["arms"][k]["p1"]) < 1e-9 for k in a["arms"])
            same &= all(abs(a["diffs"]["c-a"][k] - b["diffs"]["c-a"][k]) < 1e-9 for k in ("point", "lo90", "hi90"))   # mean of 3 copies differs by 1 ulp
    check("shared station: P1 and c-a identical to the undeduplicated world (not inflated)", same)


def test_nesting():
    rows = []
    rng = np.random.default_rng(5)
    meta = {}
    for i in range(12):
        u = f"u{i}"
        meta[u] = {"region": "R1" if i < 6 else "R2", "group": f"g{i}", "resorts": [u]}
        for d in range(60):
            for lead in range(1, 4):
                rows.append((u, pd.Timestamp("2025-01-01") + pd.Timedelta(days=d), lead, float(rng.gamma(1, 4) * (rng.random() < 0.6)), float(rng.gamma(1, 4)), "train"))
    F = pd.DataFrame(rows, columns=["unit", "local_date", "lead", "obs", "bl", "split"])
    st = ns.unit_stats(F, meta)
    c, b20 = ns.fit_c(st, True), ns.fit_c(st, False)
    check("all groups inactive: c equals b20 exactly", c["f"] == b20["f"] and not any(v["active"] for v in c["groups"].values()))
    # and with groups that would be active, c differs from b20
    meta2 = {u: {**m, "group": "gA" if int(u[1:]) % 6 < 3 else "gB"} for u, m in meta.items()}
    st2 = ns.unit_stats(F, meta2)
    check("active groups: c differs from b20", ns.fit_c(st2, True)["f"] != ns.fit_c(st2, False)["f"])


def test_missing():
    ds = pd.date_range("2025-01-01", periods=10)
    rows = []
    for r, k in (("alta", 1.0), ("snowbird", 3.0), ("brighton", 5.0)):
        for i, d in enumerate(ds):
            if r == "snowbird" and i >= 5:
                continue   # snowbird has no pairs after day 5
            rows.append((r, "Utah", "st-1", d, 1, "train", 2.0, k, 0))
    b = pd.DataFrame(rows, columns=["resort_id", "region", "station_id", "local_date", "lead", "split", "obs", "bl", "week"])
    U, meta = ns.collapse_units(b, G)
    u = U.set_index("local_date")["bl"]
    check("missing member: mean over the present resorts", u[ds[0]] == 3.0 and u[ds[7]] == 3.0, f"{u[ds[0]]} (3 members: 1,3,5), {u[ds[7]]} (2 members: 1,5)")
    check("missing rows are absent, not zero", len(U) == 10 and (U["obs"] == 2.0).all())


def test_cross_group(tmp):
    df, blend = world(groups=("UT-F", "UT-B", "CO-E", "CO-I", "CA-W", "CA-L"), seed=9)
    df.loc[df["resort_id"] == "park-city", "station_id"] = "st-alta"      # alta is UT-F, park-city is UT-B: one station, two groups
    p, bp = write(tmp, df, blend, "cross")
    cen = quiet(ns.main_census, p, bp, GROUPS, os.path.join(tmp, "xc"))
    n_all = sum(len(G["json"]["groups"][g]["members"]) for g in ("UT-F", "UT-B", "CO-E", "CO-I", "CA-W", "CA-L"))
    check("cross-group station: excluded and listed, not scored", list(cen["excluded_cross_group"]) == ["st-alta"] and "st-alta" not in cen["units"]
          and len(cen["units"]) == n_all - 2, f"{len(cen['units'])} units of {n_all} resorts")
    rep = quiet(ns.main_run, p, bp, GROUPS, os.path.join(tmp, "xr"))
    check("cross-group station: the run completes", "verdict" in rep)


def test_reproduction_stops(tmp):
    df, blend = world(groups=("CO-E", "CO-I", "UT-F", "UT-B", "CA-W", "CA-L"), seed=6)
    p, bp = write(tmp, df, blend, "repro")
    b = ns.load_rows(p, bp)
    good = quiet(ns.reproduce_resort_signal, p, bp, b)
    check("b10/b40 reproduce resort_signal.py on synthetic rows", good["reproduced"])
    orig = ns.fit_b_linear
    ns.fit_b_linear = lambda F, meta, K: {u: f * 1.03 for u, f in orig(F, meta, K).items()}
    try:
        quiet(ns.reproduce_resort_signal, p, bp, b)
        stopped = False
    except SystemExit:
        stopped = True
    finally:
        ns.fit_b_linear = orig
    check("a perturbed b10/b40 stops the run", stopped)


def test_fail_loud(tmp):
    df, blend = world(groups=("CO-E", "CO-I", "UT-F"), seed=7, extra=())
    # unknown resort
    x = df[df["resort_id"] == "alta"].copy(); x["resort_id"] = "not-a-resort"; x["station_id"] = "st-zz"
    p, bp = write(tmp, pd.concat([df, x]), blend, "unk")
    try:
        quiet(ns.main_census, p, bp, GROUPS, os.path.join(tmp, "u"))
        ok = False
    except SystemExit:
        ok = "missing from the groups file" in quiet.last
    check("fails loud: pairs resort missing from the groups file", ok)
    # two stations for one resort
    y = df.copy(); y.loc[(y["resort_id"] == "alta") & (y["lead_day"] > 3), "station_id"] = "st-other"
    p, bp = write(tmp, y, blend, "two")
    try:
        quiet(ns.main_census, p, bp, GROUPS, os.path.join(tmp, "u2"))
        ok = False
    except SystemExit:
        ok = "more than one station_id per resort" in quiet.last
    check("fails loud: more than one station per resort", ok)
    # wrong sha
    p, bp = write(tmp, df, blend, "sha")
    os.environ["EXPECT_PAIRS_SHA"] = "0" * 64
    try:
        quiet(ns.main_census, p, bp, GROUPS, os.path.join(tmp, "u3"))
        ok = False
    except SystemExit:
        ok = "WRONG INPUT" in quiet.last
    finally:
        del os.environ["EXPECT_PAIRS_SHA"]
    check("EXPECT_PAIRS_SHA refuses other input", ok)
    # fewer than 3 active groups: stop after the census, nonzero exit, no scoring
    two, bl2 = world(groups=("CO-E", "CO-I"), seed=8)
    p, bp = write(tmp, two, bl2, "two-groups")
    try:
        quiet(ns.main_run, p, bp, GROUPS, os.path.join(tmp, "u4"))
        code = 0
    except SystemExit as e:
        code = e.code
    rep = json.load(open(os.path.join(tmp, "u4", "neighbour-report.json")))
    check("fewer than 3 active groups: stops after the census, exit 2, no scores", code == 2 and "folds" not in rep and rep["verdict"]["PASS-AMOUNT"] == "INSUFFICIENT")
    # group with 1 unit is inactive; a group of 2 units needs both >= 15 wet days
    check("single-unit group is inactive", all(not v["active"] for v in ns.group_factors(
        pd.DataFrame({"so": [10.0], "sb": [10.0], "n": [60], "region": ["R"], "group": ["g"]}, index=["u"]), {"R": 1.0}).values()))


def main():
    only = sys.argv[1:]
    for k in ("EXPECT_PAIRS_SHA", "EXPECT_BLEND_SHA"):   # the workflow sets these for the real inputs; synthetic worlds must not see them
        os.environ.pop(k, None)
    with tempfile.TemporaryDirectory() as tmp:
        for name, fn, args in (("spec", test_spec_table, ()), ("nesting", test_nesting, ()), ("missing", test_missing, ()),
                               ("planted", test_planted, (tmp,)), ("noise", test_noise, (tmp,)), ("wrong", test_wrong_groups, (tmp,)),
                               ("trap", test_shared_trap, (tmp,)), ("cross", test_cross_group, (tmp,)), ("repro", test_reproduction_stops, (tmp,)), ("loud", test_fail_loud, (tmp,))):
            if only and name not in only:
                continue
            print(f"--- {name}", flush=True)
            fn(*args)
    if FAILS:
        print(f"\n{len(FAILS)} FAILED: {FAILS}")
        raise SystemExit(1)
    print("\nall neighbour_shrink tests passed")


if __name__ == "__main__":
    main()
