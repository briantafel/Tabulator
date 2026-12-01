#!/usr/bin/env python3
"""Neighbour-shrinkage test: per-mountain amounts from position-in-range groups (ng-1). Read-only; public data only.
Pre-registered: docs/neighbour-shrinkage-spec-2026-12-01.md (spec commit 762ce94). THE SPEC IS LAW; nothing here may be tuned.

    python3 scripts/model/neighbour_shrink.py census <pairs.parquet> <blend.json> <groups.json> <outDir>
    python3 scripts/model/neighbour_shrink.py run    <pairs.parquet> <blend.json> <groups.json> <outDir>

census  prints group membership, station units, wet-day counts and which groups are active. No obs or amount sums, no scores.
run     arms a / b10 / b40 / b20 / c (arm d NOT RUN), folds A and B decide, fold L is descriptive; verdicts PASS-AMOUNT,
        PASS-PRIOR and the separate hit-rate verdict; leave-one-resort-out (LORO) with the wrong-group placebo; guards.
        Writes <outDir>/neighbour-report.json. EXPECT_PAIRS_SHA / EXPECT_BLEND_SHA refuse any other input.

Resolved ambiguities (conservative reading each time; see the report's "ambiguities" list):
  * wet days n_u for arms c and b20 = distinct local dates with obs >= 1 mm among the fit rows of that lead group; for b10 and
    b40 = lead-1 dates (that is what resort_signal.py does and they must reproduce it).
  * a unit's forecast is the mean of the blend amounts of the member resorts present that day (a missing member is dropped,
    never zero); obs is taken once, and a spread between members' obs for the same station-day stops the run.
  * "at least 3 scored units" for LORO eligibility = units of the group with fit rows; the held-out unit must be judged.
  * PASS-PRIOR is required in BOTH lead groups, both folds; PASS-AMOUNT guards (slope) in both lead groups.
"""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import re
import sys
from pathlib import Path

import numpy as np
import pandas as pd

SPEC_COMMIT = "762ce94"
GROUPS_VERSION = "ng-1"
K_U = 20            # resort toward group
K_G = 40            # group toward region (blend-v1 SHRINK_DAYS)
MIN_WET = 15
CLAMP = (0.5, 2.0)
N_BOOT = 1000
SEED = 20261201
THR = (2.5, 10.0)
LEAD_GROUPS = ((1, 3), (4, 7))
VOL_MIN_OBS = 20.0
X_FLOOR = 0.01      # x_u = 0 (a unit with no obs) would be log(0); floored, clamp does the rest
FITS = {"A": (("train",), "test"), "B": (("test",), "train"), "L": (("train", "test"), "live")}
WINTER_NAME = {"train": "2024-25", "test": "2025-26", "live": "2026-27"}
NAMED = ("crested-butte", "aspen-highlands", "alta", "snowbird")
REPO = Path(__file__).resolve().parents[2]


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def die(msg: str):
    print(f"STOP: {msg}", flush=True)
    raise SystemExit(f"neighbour_shrink: {msg}")


# ------------------------------------------------------------------ groups file and resorts.json
def load_groups(path: str, resorts_json: str | None = None) -> dict:
    gj = json.load(open(path))
    if gj.get("version") != GROUPS_VERSION:
        die(f"groups file version {gj.get('version')} is not {GROUPS_VERSION}")
    rj = json.load(open(resorts_json or REPO / "src/data/resorts.json"))["resorts"]
    region_of = {r["id"]: r["region"] for r in rj}
    member_group = {}
    for g, v in gj["groups"].items():
        regs = set()
        for m in v["members"]:
            if m not in region_of:
                die(f"group {g} member {m} is missing from resorts.json")
            if m in member_group:
                die(f"resort {m} is in two groups ({member_group[m]}, {g})")
            member_group[m] = g
            regs.add(region_of[m])
        if len(regs) != 1:
            die(f"group {g} spans several blend-v1 regions {sorted(regs)}; groups must nest inside regions")
    for m in list(gj["single_resort"]) + list(gj["washington"]):
        if m in member_group:
            die(f"{m} is both in a group and in the single-resort/Washington list")
        if m not in region_of:
            die(f"{m} is missing from resorts.json")
    return {"json": gj, "member_group": member_group, "region_of": region_of}


# ------------------------------------------------------------------ rows (resort_signal.py's filter and blend, plus station_id)
def load_rows(pairs: str, blend_path: str) -> pd.DataFrame:
    import duckdb
    bj = json.load(open(blend_path))
    con = duckdb.connect()
    con.execute(f"""CREATE TABLE d AS SELECT split_part(source_label, ':', 2) AS model, region, resort_id, station_id, local_date,
      lead_day AS lead, split, fc_amount AS fc, obs FROM read_parquet('{pairs}')
      WHERE source_label LIKE 'open-meteo-previous-runs:%' AND space = 'liquid' AND pair_quality = 'strict'
        AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7
        AND split IN ('train', 'test', 'live') AND region <> 'Washington'""")
    nnull = con.execute("SELECT count(*) FROM d WHERE station_id IS NULL OR station_id = ''").fetchone()[0]
    if nnull:
        die(f"{nnull} strict pair rows have no station_id")
    bad = con.execute("SELECT resort_id, count(DISTINCT station_id) FROM d GROUP BY resort_id HAVING count(DISTINCT station_id) > 1").fetchall()
    if bad:
        die(f"more than one station_id per resort in the snapshot: {bad}")
    con.execute("CREATE TABLE fac(model VARCHAR, lead INT, region VARCHAR, f DOUBLE)")
    con.executemany("INSERT INTO fac VALUES (?,?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), k.split('|')[2], v)
                                                        for k, v in bj["factors"].items()])
    con.execute("CREATE TABLE pool(model VARCHAR, lead INT, f DOUBLE)")
    con.executemany("INSERT INTO pool VALUES (?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), v) for k, v in bj["pooled_factors"].items()])
    con.execute("CREATE TABLE w(lead INT, model VARCHAR, w DOUBLE)")
    con.executemany("INSERT INTO w VALUES (?,?,?)", [(int(l), m, v) for l, ws in bj["weights"].items() for m, v in ws.items()])
    b = con.execute("""SELECT resort_id, region, any_value(station_id) AS station_id, local_date, lead, split, any_value(obs) obs,
      sum(w.w * d.fc * coalesce(fac.f, pool.f, 1.0)) / sum(w.w) AS bl
      FROM d JOIN w USING (lead, model) LEFT JOIN fac USING (model, lead, region) LEFT JOIN pool USING (model, lead)
      GROUP BY resort_id, region, local_date, lead, split""").df()
    b["local_date"] = pd.to_datetime(b["local_date"])
    b["week"] = (b["local_date"] - b["local_date"].min()).dt.days // 7   # as resort_signal.py (whole-table minimum)
    return b


def collapse_units(b: pd.DataFrame, G: dict) -> tuple[pd.DataFrame, dict]:
    """Resort rows -> station-unit rows (single-resort regions dropped). Returns (U, meta); meta[unit] = members, region, group."""
    gj = G["json"]
    known = set(G["member_group"]) | set(gj["single_resort"]) | set(gj["washington"])
    miss = sorted(set(b["resort_id"]) - known)
    if miss:
        die(f"pairs resorts missing from the groups file: {miss}")
    drop = set(gj["single_resort"]) | set(gj["washington"])
    b = b[~b["resort_id"].isin(drop)].copy()
    b["group"] = b["resort_id"].map(G["member_group"])
    bad = b.groupby("station_id")["region"].nunique()
    if (bad > 1).any():
        die(f"station(s) {list(bad[bad > 1].index)} are shared by resorts in different regions; a unit must sit in one region")
    # A station shared by resorts of DIFFERENT groups cannot say anything about one group's position (the spec has no rule for it).
    # Conservative reading: the unit is excluded from estimation and scoring and listed in the census (not zeroed, not assigned).
    ngrp = b.groupby("station_id")["group"].nunique()
    cross = {u: sorted(g["resort_id"].unique()) for u, g in b[b["station_id"].isin(ngrp[ngrp > 1].index)].groupby("station_id")}
    cross_groups = {u: sorted(set(b[b["station_id"] == u]["group"])) for u in cross}
    b = b[~b["station_id"].isin(cross)].copy()
    collapse_units.excluded = {u: {"resorts": cross[u], "groups": cross_groups[u]} for u in cross}
    for r, g in b.groupby("resort_id")["group"].first().items():
        if G["region_of"][r] != b.loc[b["resort_id"] == r, "region"].iloc[0]:
            die(f"resort {r}: region in pairs differs from resorts.json")
    gb = b.groupby(["station_id", "local_date", "lead"], sort=False)
    U = gb.agg(obs=("obs", "mean"), obs_min=("obs", "min"), obs_max=("obs", "max"), bl=("bl", "mean"), split=("split", "first"),
               region=("region", "first"), group=("group", "first"), week=("week", "first"), n_members=("resort_id", "size")).reset_index()
    spread = float((U["obs_max"] - U["obs_min"]).max()) if len(U) else 0.0
    if spread > 1e-6:
        die(f"members of one station disagree on obs for the same day (max spread {spread:.4f} mm); the obs must be taken once")
    U = U.drop(columns=["obs_min", "obs_max"]).rename(columns={"station_id": "unit"})
    meta = {}
    for u, g in b.groupby("station_id"):
        meta[u] = {"resorts": sorted(g["resort_id"].unique()), "region": g["region"].iloc[0], "group": g["group"].iloc[0]}
    return U, meta


# ------------------------------------------------------------------ estimator
def unit_stats(F: pd.DataFrame, meta: dict) -> pd.DataFrame:
    """Per unit over fit rows F: so, sb, n (wet dates, any lead in F), n1 (wet dates at lead 1)."""
    g = F.groupby("unit")
    st = pd.DataFrame({"so": g["obs"].sum(), "sb": g["bl"].sum()})
    wet = F[F["obs"] >= 1.0]
    st["n"] = wet.groupby("unit")["local_date"].nunique().reindex(st.index).fillna(0).astype(int)
    st["n1"] = wet[wet["lead"] == 1].groupby("unit")["local_date"].nunique().reindex(st.index).fillna(0).astype(int)
    st["region"] = [meta[u]["region"] for u in st.index]
    st["group"] = [meta[u]["group"] for u in st.index]
    return st


def _logx(num: float, den: float, rho: float) -> float:
    return float(np.log(max((num / den) / rho, X_FLOOR)))


def region_rho(st: pd.DataFrame) -> dict:
    out = {}
    for r, g in st.groupby("region"):
        if g["sb"].sum() <= 0 or g["so"].sum() <= 0:
            die(f"region {r} has no usable obs or blend volume in the fit rows")
        out[r] = g["so"].sum() / g["sb"].sum()
    return out


def group_factors(st: pd.DataFrame, rho: dict, use_groups: bool = True) -> dict:
    """group -> {'active', 'n', 'log_f'}. Inactive (or use_groups False): log_f = 0."""
    out = {}
    for gname, g in st.groupby("group"):
        gg = g[g["sb"] > 0]
        active = bool(use_groups and len(gg) >= 2 and (gg["n"] >= MIN_WET).sum() >= 2)
        n_g = int(gg["n"].sum())
        lf = 0.0
        if active:
            x_g = _logx(gg["so"].sum(), gg["sb"].sum(), rho[gg["region"].iloc[0]])
            lf = x_g * n_g / (n_g + K_G)
        out[gname] = {"active": active, "n": n_g, "units": int(len(gg)), "log_f": float(lf)}
    return out


def fit_c(st: pd.DataFrame, use_groups: bool = True) -> dict:
    """Arm c (use_groups) or arm b20 (not). Returns {'f': unit->f_u, 'fg': group->f_g, 'groups': info, 'x': unit->x_u}."""
    st = st[st["sb"] > 0]
    rho = region_rho(st)
    gf = group_factors(st, rho, use_groups)
    f, x = {}, {}
    for u, r in st.iterrows():
        xu = _logx(r["so"], r["sb"], rho[r["region"]])
        wu = r["n"] / (r["n"] + K_U)
        lf = wu * xu + (1 - wu) * gf[r["group"]]["log_f"]
        f[u] = float(np.clip(np.exp(lf), *CLAMP))
        x[u] = float(np.exp(xu))
    return {"f": f, "x": x, "groups": gf, "fg": {g: float(np.exp(v["log_f"])) for g, v in gf.items()}, "rho": rho}


def fit_b_linear(F: pd.DataFrame, meta: dict, K: int) -> dict:
    """Arms b10 / b40 exactly as resort_signal.py: leads 1-7 pooled, rel factor vs region, w = n_lead1/(n_lead1+K), linear toward 1."""
    st = unit_stats(F, meta)
    st = st[st["sb"] > 0]
    reg = {r: g["so"].sum() / max(g["sb"].sum(), 1e-9) for r, g in unit_stats(F, meta).groupby("region")}
    out = {}
    for u, r in st.iterrows():
        rel = r["so"] / r["sb"] / reg[r["region"]]
        w = r["n1"] / (r["n1"] + K)
        out[u] = float(np.clip(1 + w * (rel - 1), *CLAMP))
    return out


# ------------------------------------------------------------------ scoring helpers
def mat(vec, ucode, wcode, nu, nw):
    return np.bincount(ucode * nw + wcode, weights=vec, minlength=nu * nw).reshape(nu, nw)


def p1_draws(SO: np.ndarray, SA: np.ndarray, W: np.ndarray, keep: np.ndarray | None = None) -> np.ndarray:
    """P1 for each row of W (draws x weeks): median over units with so > VOL_MIN_OBS of |log(sum amount / sum obs)|."""
    so = SO @ W.T
    sa = SA @ W.T
    ok = so > VOL_MIN_OBS
    if keep is not None:
        ok &= keep[:, None]
    with np.errstate(divide="ignore", invalid="ignore"):
        e = np.where(ok, np.abs(np.log(np.where(sa > 0, sa, np.nan) / np.where(so > 0, so, np.nan))), np.nan)
    e = np.where(ok & (sa <= 0), np.inf, e)
    with np.errstate(all="ignore"):
        return np.nanmedian(e, axis=0)


def p1_unit_errors(so: np.ndarray, sa: np.ndarray) -> np.ndarray:
    with np.errstate(divide="ignore", invalid="ignore"):
        e = np.abs(np.log(sa / so))
    return np.where(sa > 0, e, np.inf)


def boot_weights(nw: int, rng) -> np.ndarray:
    return np.stack([np.bincount(rng.integers(0, nw, nw), minlength=nw) for _ in range(N_BOOT)])


def rng_make(fold: str, lg: int, purpose: int):
    return np.random.default_rng([SEED, ord(fold), lg, purpose])


def pct(a, q):
    return float(np.nanpercentile(a, q))


def hit_parts(f, o, wc, nw):
    h = np.bincount(wc, f & o, nw)
    fa = np.bincount(wc, f & ~o, nw)
    mi = np.bincount(wc, ~f & o, nw)
    return h, fa, mi


def hit_row(h, fa, mi) -> dict:
    H, FA, M = h.sum(), fa.sum(), mi.sum()
    return {"csi": float(H / max(H + FA + M, 1)), "pod": float(H / max(H + M, 1)), "far": float(FA / max(H + FA, 1)),
            "bias": float((H + FA) / max(H + M, 1))}


# ------------------------------------------------------------------ one fold, one lead group
def arm_f_maps(Ffit: pd.DataFrame, lg: tuple, meta: dict) -> dict:
    """f maps (unit -> f) for arms b10, b40 (leads 1-7), b20 and c (this lead group), plus c's detail."""
    Fl = Ffit[(Ffit["lead"] >= lg[0]) & (Ffit["lead"] <= lg[1])]
    st = unit_stats(Fl, meta)
    c = fit_c(st, True)
    b20 = fit_c(st, False)
    return {"a": {}, "b10": fit_b_linear(Ffit, meta, 10), "b40": fit_b_linear(Ffit, meta, 40), "b20": b20["f"], "c": c["f"],
            "_c": c, "_b20": b20, "_stats": st}


def score_fold(Ffit: pd.DataFrame, J: pd.DataFrame, meta: dict, fold: str) -> dict:
    out = {"fold": fold, "judged_rows": int(len(J)), "lead_groups": {}}
    for li, lg in enumerate(LEAD_GROUPS):
        lgname = f"{lg[0]}-{lg[1]}"
        Jl = J[(J["lead"] >= lg[0]) & (J["lead"] <= lg[1])]
        maps = arm_f_maps(Ffit, lg, meta)
        units = sorted(Jl["unit"].unique())
        uc = {u: i for i, u in enumerate(units)}
        ucode = Jl["unit"].map(uc).to_numpy()
        weeks = np.sort(Jl["week"].unique())
        wcode = np.searchsorted(weeks, Jl["week"].to_numpy())
        nu, nw = len(units), len(weeks)
        obs, bl = Jl["obs"].to_numpy(), Jl["bl"].to_numpy()
        fvec = {a: Jl["unit"].map(maps[a]).fillna(1.0).to_numpy() if maps[a] else np.ones(len(Jl)) for a in ("a", "b10", "b40", "b20", "c")}
        SO = mat(obs, ucode, wcode, nu, nw)
        SA = {a: mat(bl * fvec[a], ucode, wcode, nu, nw) for a in fvec}
        W = boot_weights(nw, rng_make(fold, li, 1))
        full = np.ones((1, nw))
        res = {"units_judged": nu, "rows": int(len(Jl)), "weeks": int(nw), "arms": {}, "diffs": {}}
        draws = {a: p1_draws(SO, SA[a], W) for a in SA}
        so_u = SO.sum(1)
        scored = so_u > VOL_MIN_OBS
        res["units_scored_p1"] = int(scored.sum())
        for a in SA:
            sa_u = SA[a].sum(1)
            ratio = np.where(scored, sa_u / np.where(so_u > 0, so_u, np.nan), np.nan)
            p2 = float(np.mean((ratio[scored] >= 1 / 1.2) & (ratio[scored] <= 1.2))) if scored.any() else float("nan")
            fu = np.array([maps[a].get(u, 1.0) for u in units])
            sb_u = SA["a"].sum(1)
            slope = float("nan")
            if scored.sum() >= 3 and np.std(np.log(fu[scored])) > 0:
                slope = float(np.polyfit(np.log(fu[scored]), np.log(so_u[scored] / sb_u[scored]), 1)[0])
            res["arms"][a] = {"p1": float(p1_draws(SO, SA[a], full)[0]), "p2": p2, "slope": slope}
        for x, y in (("c", "a"), ("c", "b20"), ("b20", "a"), ("b10", "a"), ("b40", "a")):
            d = draws[x] - draws[y]
            res["diffs"][f"{x}-{y}"] = {"point": res["arms"][x]["p1"] - res["arms"][y]["p1"], "lo90": pct(d, 5), "hi90": pct(d, 95)}
        # jackknife: leave out each region (judged units), c - a on P1
        reg_of = np.array([meta[u]["region"] for u in units])
        jk = {}
        for r in sorted(set(reg_of)):
            keep = reg_of != r
            jk[r] = float(p1_draws(SO, SA["c"], full, keep)[0] - p1_draws(SO, SA["a"], full, keep)[0])
        res["jackknife_c_minus_a"] = jk
        # hit rates (unit-day-lead rows), c vs a with weekly-block range
        wc_rows = wcode
        res["hit"] = {}
        for t in THR:
            o = obs >= t
            parts = {a: hit_parts(bl * fvec[a] >= t, o, wc_rows, nw) for a in fvec}
            row = {"events": int(o.sum()), "rows": int(len(o)), "weeks": int(nw), "arms": {a: hit_row(*parts[a]) for a in parts}, "diffs": {}}
            for x, y in (("c", "a"), ("c", "b20")):
                cx = (W @ parts[x][0]) / np.maximum(W @ (parts[x][0] + parts[x][1] + parts[x][2]), 1)
                cy = (W @ parts[y][0]) / np.maximum(W @ (parts[y][0] + parts[y][1] + parts[y][2]), 1)
                dd = cx - cy
                row["diffs"][f"{x}-{y}"] = {"point": row["arms"][x]["csi"] - row["arms"][y]["csi"], "lo90": pct(dd, 5), "hi90": pct(dd, 95)}
            res["hit"][f"{t:g}"] = row
        # who moved: f_u versus its group and its region
        cdet = maps["_c"]
        moved = []
        for u, fu in cdet["f"].items():
            g = meta[u]["group"]
            fg = cdet["fg"][g]
            moved.append({"unit": u, "group": g, "region": meta[u]["region"], "n": int(maps["_stats"].loc[u, "n"]), "f_u": fu, "f_g": fg,
                          "f_b20": maps["_b20"]["f"][u], "from_group": bool(abs(np.log(fu / fg)) > np.log(1.1)),
                          "from_region": bool(abs(np.log(fu)) > np.log(1.1))})
        res["moved_from_group"] = int(sum(m["from_group"] for m in moved))
        res["moved_from_region"] = int(sum(m["from_region"] for m in moved))
        res["fit_units"] = moved
        res["groups"] = {g: {k: (round(v, 4) if isinstance(v, float) else v) for k, v in info.items()} for g, info in cdet["groups"].items()}
        res["groups_active"] = int(sum(1 for v in cdet["groups"].values() if v["active"]))
        res["loro"] = loro(Ffit, Jl, lg, meta, fold, li, maps["_stats"], cdet)
        out["lead_groups"][lgname] = res
    return out


# ------------------------------------------------------------------ leave-one-resort(unit)-out and the wrong-group placebo
def loro(Ffit: pd.DataFrame, Jl: pd.DataFrame, lg: tuple, meta: dict, fold: str, li: int, st: pd.DataFrame, cdet: dict) -> dict:
    st = st[st["sb"] > 0]
    gsize = st.groupby("group").size()
    elig = [u for u in st.index if cdet["groups"][st.loc[u, "group"]]["active"] and gsize[st.loc[u, "group"]] >= 3]
    jsum = Jl.groupby("unit").agg(so=("obs", "sum"), sb=("bl", "sum"))
    elig = [u for u in elig if u in jsum.index and jsum.loc[u, "so"] > VOL_MIN_OBS]
    res = {"eligible_units": len(elig), "active_groups_in_fit": int(sum(1 for v in cdet["groups"].values() if v["active"])), "units": []}
    if not elig:
        return res
    rows = []
    for u in elig:
        sm = st.drop(index=u)
        rho = region_rho(sm)
        gf = group_factors(sm, rho, True)
        g_u, r_u = st.loc[u, "group"], st.loc[u, "region"]
        f_c = float(np.clip(np.exp(gf[g_u]["log_f"]), *CLAMP)) if g_u in gf else 1.0
        # placebo: the other active group(s) in the same region, volume-weighted (their units pooled, same shrinkage)
        others = [g for g, v in gf.items() if g != g_u and v["active"] and sm[sm["group"] == g]["region"].iloc[0] == r_u]
        f_pl = None
        if others:
            sp = sm[sm["group"].isin(others)]
            n_p = int(sp["n"].sum())
            lf = _logx(sp["so"].sum(), sp["sb"].sum(), rho[r_u]) * n_p / (n_p + K_G)
            f_pl = float(np.clip(np.exp(lf), *CLAMP))
        rows.append((u, f_c, f_pl, jsum.loc[u, "so"], jsum.loc[u, "sb"]))
    us = [r[0] for r in rows]
    so = np.array([r[3] for r in rows]); sb = np.array([r[4] for r in rows])
    fc = np.array([r[1] for r in rows]); fpl = np.array([np.nan if r[2] is None else r[2] for r in rows])
    e_a = p1_unit_errors(so, sb)
    e_c = p1_unit_errors(so, sb * fc)
    e_pl = np.where(np.isnan(fpl), np.nan, p1_unit_errors(so, sb * np.nan_to_num(fpl, nan=1.0)))
    rng = rng_make(fold, li, 2)
    n = len(us)
    idx = rng.integers(0, n, (N_BOOT, n))
    d_ca = np.median(e_c[idx], axis=1) - np.median(e_a[idx], axis=1)
    res.update({"p1_a": float(np.median(e_a)), "p1_c": float(np.median(e_c)), "c_minus_a": {"point": float(np.median(e_c) - np.median(e_a)),
                "lo90": pct(d_ca, 5), "hi90": pct(d_ca, 95)}, "share_improved": float(np.mean(e_c < e_a)), "units_bootstrap_draws": N_BOOT})
    has = ~np.isnan(fpl)
    res["placebo_units"] = int(has.sum())
    if has.any():
        res["p1_c_on_placebo_units"] = float(np.median(e_c[has]))
        res["p1_placebo"] = float(np.median(e_pl[has]))
        res["p1_a_on_placebo_units"] = float(np.median(e_a[has]))
        res["c_better_than_placebo"] = bool(np.median(e_c[has]) < np.median(e_pl[has]))
    else:
        res["c_better_than_placebo"] = None
    # weekly-block range of the same difference (descriptive; the binding sample is the held-out units)
    ui = {u: i for i, u in enumerate(us)}
    J = Jl[Jl["unit"].isin(ui)]
    weeks = np.sort(J["week"].unique())
    wcode = np.searchsorted(weeks, J["week"].to_numpy())
    uc = J["unit"].map(ui).to_numpy()
    SO = mat(J["obs"].to_numpy(), uc, wcode, n, len(weeks)); SB = mat(J["bl"].to_numpy(), uc, wcode, n, len(weeks))
    Wb = boot_weights(len(weeks), rng_make(fold, li, 3))
    dw = p1_draws(SO, SB * fc[:, None], Wb) - p1_draws(SO, SB, Wb)
    res["c_minus_a_weekly_block"] = {"lo90": pct(dw, 5), "hi90": pct(dw, 95), "weeks": int(len(weeks))}
    res["units"] = [{"unit": u, "f_c_loro": round(float(f), 3), "f_placebo": (None if p is None else round(float(p), 3)), "err_a": round(float(ea), 3),
                     "err_c": round(float(ec), 3)} for (u, f, p, _, _), ea, ec in zip(rows, e_a, e_c)]
    return res


# ------------------------------------------------------------------ verdicts
def verdicts(rep: dict) -> dict:
    v = {"pass_amount_detail": {}, "pass_prior_detail": {}, "hit_detail": {}}
    amount_ok, prior_ok, prior_insuff, hit_ok = True, True, False, True
    for fold in ("A", "B"):
        fr = rep["folds"][fold]
        L1, L2 = fr["lead_groups"]["1-3"], fr["lead_groups"]["4-7"]
        d = {}
        d["c-a leads 1-3 range below 0"] = L1["diffs"]["c-a"]["hi90"] < 0
        d["c-a leads 4-7 point below 0"] = L2["diffs"]["c-a"]["point"] < 0
        for lgn, L in (("1-3", L1), ("4-7", L2)):
            dd = L["diffs"]["c-b20"]
            d[f"c-b20 {lgn} point <= +0.005"] = dd["point"] <= 0.005
            d[f"c-b20 {lgn} range not wholly above 0"] = not (dd["lo90"] > 0)
            d[f"slope {lgn} > 0"] = bool(L["arms"]["c"]["slope"] > 0)
        d["P2 c >= a leads 1-3"] = L1["arms"]["c"]["p2"] >= L1["arms"]["a"]["p2"]
        for t in ("2.5", "10"):
            d[f"freq bias c <= 1.5 leads 1-3 at {t} mm"] = L1["hit"][t]["arms"]["c"]["bias"] <= 1.5
        d["jackknife c-a leads 1-3 below 0 for every region"] = all(x < 0 for x in L1["jackknife_c_minus_a"].values()) and len(L1["jackknife_c_minus_a"]) > 0
        v["pass_amount_detail"][fold] = d
        amount_ok &= all(d.values())
        # prior
        p = {}
        act = min(L1["loro"]["active_groups_in_fit"], L2["loro"]["active_groups_in_fit"])
        elg = min(L1["loro"]["eligible_units"], L2["loro"]["eligible_units"])
        p["active groups (min over lead groups)"] = act
        p["LORO-eligible units (min over lead groups)"] = elg
        if act < 4 or elg < 10:
            prior_insuff = True
        else:
            for lgn, L in (("1-3", L1), ("4-7", L2)):
                lo = L["loro"]
                p[f"{lgn} LORO c-a unit-bootstrap range below 0"] = lo["c_minus_a"]["hi90"] < 0
                p[f"{lgn} >= 60% of held-out units improved"] = lo["share_improved"] >= 0.6
                p[f"{lgn} c better than wrong-group placebo"] = bool(lo["c_better_than_placebo"]) if lo["c_better_than_placebo"] is not None else False
        v["pass_prior_detail"][fold] = p
        prior_ok &= all(x for k, x in p.items() if isinstance(x, bool))
        # hit rate
        h = {}
        for lgn, L, lim in (("1-3", L1, -0.005), ("4-7", L2, -0.010)):
            for t in ("2.5", "10"):
                dd = L["hit"][t]["diffs"]["c-a"]
                h[f"{lgn} {t} mm c-a >= {lim}"] = dd["point"] >= lim
                h[f"{lgn} {t} mm range not wholly below 0"] = not (dd["hi90"] < 0)
        v["hit_detail"][fold] = h
        hit_ok &= all(h.values())
    v["PASS-AMOUNT"] = "PASS-AMOUNT" if amount_ok else "FAIL"
    v["PASS-PRIOR"] = "INSUFFICIENT" if prior_insuff else ("PASS-PRIOR" if prior_ok else "FAIL")
    v["hit_rate"] = "NON-INFERIOR" if hit_ok else "NOT-NON-INFERIOR"
    return v


# ------------------------------------------------------------------ census
def census(b: pd.DataFrame, U: pd.DataFrame, meta: dict, G: dict) -> dict:
    gj = G["json"]
    cen = {"groups": {}, "units": {}, "excluded_cross_group": getattr(collapse_units, "excluded", {}), "resorts_without_pairs": [], "single_or_washington": sorted(set(gj["single_resort"]) | set(gj["washington"]))}
    have = set(b["resort_id"])
    wetU = U[U["obs"] >= 1.0]
    for u, m in meta.items():
        cen["units"][u] = {"resorts": m["resorts"], "region": m["region"], "group": m["group"], "wet_days": {}, "rows": {}}
        for s in ("train", "test", "live"):
            cen["units"][u]["wet_days"][s] = int(wetU[(wetU["unit"] == u) & (wetU["split"] == s)]["local_date"].nunique())
            cen["units"][u]["rows"][s] = int(((U["unit"] == u) & (U["split"] == s)).sum())
    fits = {}
    for fold, (fit_s, _) in FITS.items():
        for lg in LEAD_GROUPS:
            F = U[U["split"].isin(fit_s) & (U["lead"] >= lg[0]) & (U["lead"] <= lg[1])]
            n = wetU[wetU["split"].isin(fit_s) & (wetU["lead"] >= lg[0]) & (wetU["lead"] <= lg[1])].groupby("unit")["local_date"].nunique()
            fits[(fold, lg)] = {u: int(n.get(u, 0)) for u in meta if u in set(F["unit"])}
    for g, v in gj["groups"].items():
        units = sorted({u for u, m in meta.items() if m["group"] == g})
        missing = [r for r in v["members"] if r not in have]
        info = {"members": v["members"], "units": units, "resorts_without_strict_pairs": missing, "status": {}, "n_g": {}}
        cen["resorts_without_pairs"] += missing
        for (fold, lg), wets in fits.items():
            gw = [wets[u] for u in units if u in wets]
            active = len(gw) >= 2 and sum(1 for x in gw if x >= MIN_WET) >= 2
            info["status"][f"{fold} {lg[0]}-{lg[1]}"] = bool(active)
            info["n_g"][f"{fold} {lg[0]}-{lg[1]}"] = int(sum(gw))
        cen["groups"][g] = info
    deciding = [f"{f} {lg[0]}-{lg[1]}" for f in ("A", "B") for lg in LEAD_GROUPS]
    cen["active_in_all_deciding_fits"] = sorted(g for g, i in cen["groups"].items() if all(i["status"][k] for k in deciding))
    cen["active_by_fit"] = {k: sorted(g for g, i in cen["groups"].items() if i["status"][k]) for k in [f"{f} {lg[0]}-{lg[1]}" for f in FITS for lg in LEAD_GROUPS]}
    return cen


def print_census(cen: dict):
    print("\n=== CENSUS (ng-1): groups, station units, wet days (distinct local dates with obs >= 1 mm, any lead). No scores. ===")
    print(f"fold fits: A = fit 2024-25; B = fit 2025-26; L = fit both. Active group = >= 2 scored units each with >= {MIN_WET} wet days in the fit rows.")
    for g, i in cen["groups"].items():
        print(f"\n[{g}] members: {', '.join(i['members'])}")
        if i["resorts_without_strict_pairs"]:
            print(f"   no strict pairs: {', '.join(i['resorts_without_strict_pairs'])}")
        for u in i["units"]:
            c = cen["units"][u]
            w = c["wet_days"]
            print(f"   unit {u:22} resorts {'+'.join(c['resorts']):34} wet 2024-25 {w['train']:3d}  2025-26 {w['test']:3d}  2026-27 {w['live']:3d}")
        st = "  ".join(f"{k}:{'ACTIVE' if v else 'inactive'}(n_g={i['n_g'][k]})" for k, v in i["status"].items())
        print("   " + st)
    sh = {u: c for u, c in cen["units"].items() if len(c["resorts"]) > 1}
    print(f"\nshared-station units (counted once): {len(sh)}")
    for u, c in sh.items():
        print(f"   {u}: {' + '.join(c['resorts'])}")
    ex = cen["excluded_cross_group"]
    print(f"\nEXCLUDED station units shared across groups (no spec rule; conservative: not estimated, not scored): {len(ex)}")
    for u, e in ex.items():
        print(f"   {u}: {' + '.join(e['resorts'])} (groups {', '.join(e['groups'])})")
    print(f"\nscored station units: {len(cen['units'])}; resorts with strict pairs: {sum(len(c['resorts']) for c in cen['units'].values())}")
    print(f"single-resort regions / Washington (excluded): {', '.join(cen['single_or_washington'])}")
    print(f"resorts in groups without strict pairs: {len(cen['resorts_without_pairs'])}: {', '.join(sorted(cen['resorts_without_pairs']))}")
    for k, v in cen["active_by_fit"].items():
        print(f"active groups, fit {k}: {len(v)}: {', '.join(v)}")
    print(f"ACTIVE IN ALL FOUR DECIDING FITS (A,B x leads 1-3,4-7): {len(cen['active_in_all_deciding_fits'])}: {', '.join(cen['active_in_all_deciding_fits'])}")


# ------------------------------------------------------------------ b10 / b40 reproduction of resort_signal.py
def _signal_lines(text: str) -> dict:
    out = {}
    for line in text.splitlines():
        m = re.match(r"\s+fit (\w+)\s+-> (\w+)\s+K=(\d+)\s+leads (\d)-(\d):(.*)", line)
        if not m:
            continue
        key = (m.group(1), m.group(2), int(m.group(3)), f"{m.group(4)}-{m.group(5)}")
        body = m.group(6)
        csi = re.findall(r"CSI([\d.]+) ([\d.]+)->([\d.]+) \(([+-][\d.]+),", body)
        ve = re.search(r"volume error \(median \|log\|\) ([\d.]+)->([\d.]+)", body)
        out[key] = {"csi": csi, "ve": ve.groups() if ve else None}
    return out


def reproduce_resort_signal(pairs: str, blend_path: str, b: pd.DataFrame) -> dict:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import resort_signal
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        resort_signal.main(pairs, blend_path)
    ref = _signal_lines(buf.getvalue())
    if len(ref) != 12:
        die(f"could not parse resort_signal.py's section 3 ({len(ref)} of 12 lines)")
    R = b[b["region"] != "Washington"].rename(columns={"resort_id": "unit"}).copy()
    meta = {u: {"region": g["region"].iloc[0], "group": "x"} for u, g in R.groupby("unit")}
    checked, bad = 0, []
    for (fs, as_, K, lgn), want in ref.items():
        F = R[R["split"] == fs]
        f = fit_b_linear(F, meta, K)
        lg = tuple(int(x) for x in lgn.split("-"))
        x = R[(R["split"] == as_) & (R["lead"] >= lg[0]) & (R["lead"] <= lg[1])]
        got_csi = []
        for t in THR:
            o = x["obs"].to_numpy() >= t
            vals = []
            for amt in (x["bl"].to_numpy(), x["bl"].to_numpy() * x["unit"].map(f).fillna(1.0).to_numpy()):
                fl = amt >= t
                h = (fl & o).sum(); fa = (fl & ~o).sum(); mi = (~fl & o).sum()
                vals.append(h / max(h + fa + mi, 1))
            got_csi.append((f"{vals[0]:.3f}", f"{vals[1]:.3f}", f"{vals[1] - vals[0]:+.3f}"))
        ve = []
        for amt in (x["bl"], x["bl"] * x["unit"].map(f).fillna(1.0)):
            g = pd.DataFrame({"so": x["obs"], "sb": amt, "u": x["unit"]}).groupby("u").sum()
            g = g[g["so"] > 20]
            ve.append(float(np.median(np.abs(np.log(g["sb"] / g["so"])))))
        got_ve = (f"{ve[0]:.3f}", f"{ve[1]:.3f}")
        want_csi = [(a, b2, c) for _, a, b2, c in want["csi"]]
        if got_csi != want_csi or got_ve != tuple(want["ve"]):
            bad.append({"key": [fs, as_, K, lgn], "resort_signal": {"csi": want_csi, "ve": list(want["ve"])}, "mine": {"csi": got_csi, "ve": list(got_ve)}})
        checked += 1
    if bad:
        print(json.dumps(bad, indent=1))
        die(f"arms b10/b40 do NOT reproduce resort_signal.py ({len(bad)} of {checked} lines differ)")
    return {"reproduced": True, "lines_checked": checked, "sample": {"|".join(map(str, k)): v for k, v in list(ref.items())[:12]}}


# ------------------------------------------------------------------ driver
def provenance(pairs, blend, groups) -> dict:
    prov = {"pairs_sha256": sha256_of(pairs), "pairs_bytes": os.path.getsize(pairs), "blend_sha256": sha256_of(blend),
            "groups_sha256": sha256_of(groups), "spec_commit": SPEC_COMMIT, "groups_version": GROUPS_VERSION,
            "code_commit": os.environ.get("GITHUB_SHA", "local")}
    print(f"input: pairs sha256 {prov['pairs_sha256']} ({prov['pairs_bytes']:,} bytes); blend.json sha256 {prov['blend_sha256']}; "
          f"groups sha256 {prov['groups_sha256']}; spec commit {SPEC_COMMIT}; code commit {prov['code_commit']}")
    for env, key, name in (("EXPECT_PAIRS_SHA", "pairs_sha256", "pairs"), ("EXPECT_BLEND_SHA", "blend_sha256", "blend")):
        want = os.environ.get(env, "").strip()
        if want and want != prov[key]:
            die(f"WRONG INPUT: {name} sha256 {prov[key]} is not the expected {want}")
    return prov


def prepare(pairs, blend, groups):
    G = load_groups(groups)
    b = load_rows(pairs, blend)
    print(f"rows: {len(b)} resort-day-leads; by winter {b.groupby('split').size().to_dict()}")
    U, meta = collapse_units(b, G)
    print(f"unit rows: {len(U)} station-unit-day-leads, {len(meta)} units")
    return G, b, U, meta


def main_census(pairs, blend, groups, out):
    prov = provenance(pairs, blend, groups)
    G, b, U, meta = prepare(pairs, blend, groups)
    cen = census(b, U, meta, G)
    print_census(cen)
    Path(out).mkdir(parents=True, exist_ok=True)
    (Path(out) / "neighbour-census.json").write_text(json.dumps({"provenance": prov, "census": cen}, indent=1, default=str))
    return cen


def main_run(pairs, blend, groups, out):
    prov = provenance(pairs, blend, groups)
    G, b, U, meta = prepare(pairs, blend, groups)
    cen = census(b, U, meta, G)
    print_census(cen)
    Path(out).mkdir(parents=True, exist_ok=True)
    if len(cen["active_in_all_deciding_fits"]) < 3:
        rep = {"provenance": prov, "census": cen, "verdict": {"PASS-AMOUNT": "INSUFFICIENT", "PASS-PRIOR": "INSUFFICIENT", "hit_rate": "NOT RUN"},
               "note": "fewer than 3 active groups: arm c is nearly b20; run stops after the census (spec section 5)"}
        (Path(out) / "neighbour-report.json").write_text(json.dumps(rep, indent=1, default=str))
        print("\nFEWER THAN 3 ACTIVE GROUPS: INSUFFICIENT. Stopping after the census, no scoring (spec section 5).")
        raise SystemExit(2)
    repro = reproduce_resort_signal(pairs, blend, b)
    print(f"\nb10/b40 reproduce resort_signal.py: {repro['lines_checked']} lines identical at 3 decimals")
    rep = {"provenance": prov, "census": cen, "reproduction": repro, "arms": ["a", "b10", "b40", "b20", "c"], "arm_d": "NOT RUN (no DEM feature table)",
           "folds": {}, "ambiguities": [
               "n_u for c and b20 = distinct wet dates among the fit rows of the lead group; for b10/b40 = lead-1 wet dates (resort_signal.py)",
               "unit forecast = mean of the present member resorts' blend amounts (missing member dropped, never zero)",
               "x_u floored at 0.01 before log (a unit with zero obs); f_u then clamped to [0.5, 2.0]",
               "'at least 3 scored units' (LORO) = units of the group with fit rows; held-out unit must have judged obs > 20 mm",
               "group active status re-evaluated after the held-out unit is removed (inactive -> f_g = 1)",
               "placebo = other active groups of the same region pooled (volume-weighted, same shrink K=40); units with no other active group are left out of the placebo comparison",
               "PASS-PRIOR requires every condition in both lead groups; slope guard in both lead groups; INSUFFICIENT counts use the smaller of the two lead groups",
               "PASS-AMOUNT has no INSUFFICIENT outcome in the spec beyond < 3 active groups; the sample sizes are reported"]}
    for fold, (fit_s, judge_s) in FITS.items():
        Ffit = U[U["split"].isin(fit_s)]
        J = U[U["split"] == judge_s]
        if J.empty or Ffit.empty:
            rep["folds"][fold] = {"note": "no rows"}
            continue
        J = J.copy()
        J["week"] = (J["local_date"] - J["local_date"].min()).dt.days // 7
        rep["folds"][fold] = score_fold(Ffit, J, meta, fold)
    rep["verdict"] = verdicts(rep)
    print_report(rep, meta)
    (Path(out) / "neighbour-report.json").write_text(json.dumps(rep, indent=1, default=str))
    return rep


def fmt_d(d):
    return f"{d['point']:+.3f} [{d['lo90']:+.3f}, {d['hi90']:+.3f}]"


def print_report(rep: dict, meta: dict):
    print("\n=== RESULTS (P1 = median over units of |log(sum amount / sum obs)|; ranges are 90% weekly-block bootstrap, 1000 draws, seed 20261201) ===")
    for fold, fr in rep["folds"].items():
        if "lead_groups" not in fr:
            print(f"fold {fold}: no rows")
            continue
        tag = {"A": "fit 2024-25, judge 2025-26 (DECIDES)", "B": "fit 2025-26, judge 2024-25 (DECIDES; a is in-sample)", "L": "fit both, judge 2026-27 so far (DESCRIPTIVE)"}[fold]
        print(f"\n--- fold {fold}: {tag}")
        for lgn, L in fr["lead_groups"].items():
            print(f" leads {lgn}: units judged {L['units_judged']} (scored for P1 {L['units_scored_p1']}), rows {L['rows']}, weeks {L['weeks']}, active groups {L['groups_active']}")
            print("   P1   " + "  ".join(f"{a}:{L['arms'][a]['p1']:.3f}" for a in ("a", "b10", "b40", "b20", "c")))
            print("   P2   " + "  ".join(f"{a}:{L['arms'][a]['p2']:.2f}" for a in ("a", "b10", "b40", "b20", "c")) + "   slope " +
                  "  ".join(f"{a}:{L['arms'][a]['slope']:+.2f}" for a in ("b20", "c")))
            for k, d in L["diffs"].items():
                print(f"   P1 {k:8} {fmt_d(d)}")
            print(f"   jackknife c-a by region (P1): " + ", ".join(f"{r} {v:+.3f}" for r, v in L["jackknife_c_minus_a"].items()))
            print(f"   moved > 10% from group: {L['moved_from_group']}; from region: {L['moved_from_region']} (of {len(L['fit_units'])} fitted units)")
            for t, h in L["hit"].items():
                print(f"   hit {t:>4} mm (rows {h['rows']}, events {h['events']}): " + "  ".join(
                    f"{a} CSI {h['arms'][a]['csi']:.3f} POD {h['arms'][a]['pod']:.3f} FAR {h['arms'][a]['far']:.3f} bias {h['arms'][a]['bias']:.2f}" for a in ("a", "b20", "c")) +
                    f" | c-a CSI {fmt_d(h['diffs']['c-a'])}  c-b20 CSI {fmt_d(h['diffs']['c-b20'])}")
            lo = L["loro"]
            if lo["eligible_units"]:
                print(f"   LORO: eligible {lo['eligible_units']} units; P1 a {lo['p1_a']:.3f} c {lo['p1_c']:.3f}; c-a unit-bootstrap {fmt_d(lo['c_minus_a'])}; "
                      f"weekly-block [{lo['c_minus_a_weekly_block']['lo90']:+.3f}, {lo['c_minus_a_weekly_block']['hi90']:+.3f}]; improved {lo['share_improved']:.0%}; "
                      f"placebo units {lo['placebo_units']}" + (f", P1 c {lo['p1_c_on_placebo_units']:.3f} vs placebo {lo['p1_placebo']:.3f} (a {lo['p1_a_on_placebo_units']:.3f})"
                                                              if lo.get("placebo_units") else ""))
            else:
                print("   LORO: no eligible units")
        L1 = fr["lead_groups"]["1-3"]
        print("   per-unit f (leads 1-3): unit region group n f_u(c) f_g f_b20")
        for m in sorted(L1["fit_units"], key=lambda m: (m["region"], m["group"], m["unit"])):
            tag2 = "  <-- " + "+".join(meta[m["unit"]]["resorts"]) if any(r in NAMED for r in meta[m["unit"]]["resorts"]) else ""
            print(f"     {m['unit']:20} {m['region']:11} {m['group']:6} n{m['n']:3d} {m['f_u']:.3f} {m['f_g']:.3f} {m['f_b20']:.3f}{tag2}")
    v = rep["verdict"]
    print("\n=== VERDICTS ===")
    for k in ("PASS-AMOUNT", "PASS-PRIOR", "hit_rate"):
        print(f"{k}: {v[k]}")
    for name in ("pass_amount_detail", "pass_prior_detail", "hit_detail"):
        for fold, d in v[name].items():
            fails = [k for k, x in d.items() if x is False]
            print(f"  {name} fold {fold}: " + ("all conditions hold" if not fails and name != "pass_prior_detail" else
                  ("failed: " + "; ".join(fails) if fails else "; ".join(f"{k}={x}" for k, x in d.items() if not isinstance(x, bool)) + " (all booleans hold)")))


def main(argv):
    if len(argv) != 6 or argv[1] not in ("census", "run"):
        raise SystemExit(__doc__)
    _, cmd, pairs, blend, groups, out = argv
    (main_census if cmd == "census" else main_run)(pairs, blend, groups, out)


if __name__ == "__main__":
    main(sys.argv)
