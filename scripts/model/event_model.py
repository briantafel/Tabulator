#!/usr/bin/env python3
"""Hit-rate fixes, phase A: (1) event-frequency calibration and (2) an event-probability model. Read-only; public data.
Brian 2026-11-29 ("let's do these"). Prints a report and writes <outDir>/event-report.json. Changes nothing in the app.

    python3 scripts/model/event_model.py <pairs.parquet> <public/blend.json> <outDir>

Rows: one per resort x local day x lead 1-7 where ECMWF IFS025, GEM and GFS (open-meteo-previous-runs) are all present,
strict mid-tier SNOTEL/BC liquid pairs, Washington excluded. Truth = obs (SWE gain, mm). Every method is scored on the
same rows. Comparator = blend-v1 (public/blend.json) calling an event when its amount >= threshold.

METHOD 1 (calibration, the gated variant "1a"). For each region x lead, on the FIT winter, find the blend amount tau
whose exceedance count equals the observed event count (frequency bias 1). Stored as log(tau / threshold), shrunk
toward that lead's all-region value by n_events / (n_events + 30). Applied on the other winter: event if blend >= tau.
"1b" (reported, NOT gated, exploratory): tau chosen to maximise CSI on the fit winter, same shrinkage.

METHOD 2 (event probability). L2-regularised logistic regression (lambda = 1 on standardised features, intercept
unpenalised, Newton's method; coefficients printed, so it is plain auditable arithmetic), one model per threshold
and lead group (1-3, 4-7).
Features, all from the FIT winter's statistics only:
  log1p amount of each model; mean and standard deviation of the three log1p amounts; plain mean and max (mm,
  clipped at 60); number of models >= threshold;
  log1p of the largest; the same issue's three-model mean for the day before and after (log1p; a missing neighbour
  is imputed 0 with a missing flag, never treated as a forecast of 0 snow); mean model temperature and max(T, 0) with a
  missing flag; lead (one-hot) and lead x mean-log-amount; region (one-hot) and region x mean-log-amount (so a per-region
  threshold, i.e. method 1, is a special case); per-mountain relative factor (log, from
  the fit winter, shrunk by wet days / (wet days + 40)).
Event if probability >= p*, where p* maximises CSI on the fit winter's own predictions, per region x lead group (1-3, 4-7),
shrunk toward the lead group's all-region p* by n_events / (n_events + 30).
Also scored as a probability: Brier score against the fit winter's region x lead base rate (climatology).

FOLDS. A: fit 2024-25 -> judge 2025-26. B: fit 2025-26 -> judge 2024-25. L (forward): fit both -> judge 2026-27 so far.
Note: blend-v1's factors were fitted on 2024-25, so in fold B the comparator is judged in-sample (flatters v1).

GATE (pre-registered; written and committed before this script ran on real data). Per method (1a and 2), CSI difference
vs blend-v1 with a 90% weekly-block bootstrap range (1000 draws, same rows):
  - in BOTH folds A and B, at leads 1-3: the difference is >= -0.005 at 2.5 mm AND at 10 mm, and the 90% range is
    wholly above 0 at one or both;
  - in both folds, at leads 4-7: the difference is >= -0.010 at both thresholds;
  - in fold L, at leads 1-3: the 90% range is not wholly below 0 at either threshold (too few days to require a win);
  - guards (added after the synthetic noise control passed method 2 by over-calling, before any real-data run):
    frequency bias of the new calls <= 1.5 at leads 1-3 in folds A and B; for method 2, Brier skill vs climatology
    with its 90% range wholly above 0 at leads 1-3, both thresholds, folds A and B.
PASS only if all hold. A PASS is a candidate for a switch, not a ship: it still needs the verifier agent and Brian.

DIAGNOSTICS (added 2026-11-30 after the verifier's caveats; NOT part of the gate, which is unchanged):
  - matched rate: blend-v1 cut at the threshold that makes it call exactly as many events as method 2 on the judged winter
    (per lead group, and the stricter per region x lead group), then CSI of method 2 minus that. This gives v1 the
    judged winter's own call rate, so it is generous to v1: if method 2 still wins, the gain is not just calling more.
  - provenance: sha256 and size of the pairs file and blend.json go in the report; set EXPECT_PAIRS_SHA to refuse any other
    input, so a run can be repeated on identical data (the workflow keeps a copy of the snapshot in R2).
  - block counts: weekly blocks, rows and events behind every range (the 90% ranges are percentile bootstraps over weeks).
  - reliability: do forecast probabilities verify? Per probability bin (observed frequency with a weekly-block 90% range),
    ECE, and the calibration intercept and slope (logistic fit of outcome on logit(p); slope 1 and intercept 0 = calibrated).
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

THR = (2.5, 10.0)
N_BOOT = 1000
SEED = 20261129
CAL_K = 30
RF_K = 40
LAM = 1.0
MODELS = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
GROUPS = ((1, 3), (4, 7))


def load(pairs: str, blend_path: str) -> pd.DataFrame:
    bj = json.load(open(blend_path))
    con = duckdb.connect()
    con.execute(f"""CREATE TABLE d AS SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date,
      lead_day AS lead, split, fc_amount AS fc, fc_temp_c AS tc, obs FROM read_parquet('{pairs}')
      WHERE source_label LIKE 'open-meteo-previous-runs:%' AND space = 'liquid' AND pair_quality = 'strict'
        AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7
        AND split IN ('train', 'test', 'live') AND region <> 'Washington'""")
    for t, cols, rows in (
            ("fac", "model VARCHAR, lead INT, region VARCHAR, f DOUBLE",
             [(k.split('|')[0], int(k.split('|')[1]), k.split('|')[2], v) for k, v in bj["factors"].items()]),
            ("pool", "model VARCHAR, lead INT, f DOUBLE",
             [(k.split('|')[0], int(k.split('|')[1]), v) for k, v in bj["pooled_factors"].items()]),
            ("w", "lead INT, model VARCHAR, w DOUBLE",
             [(int(l), m, v) for l, ws in bj["weights"].items() for m, v in ws.items()])):
        con.execute(f"CREATE TABLE {t}({cols})")
        if rows:
            con.executemany(f"INSERT INTO {t} VALUES ({','.join('?' * len(cols.split(',')))})", rows)
    df = con.execute(f"""
      WITH x AS (SELECT resort_id, region, local_date, lead, split, any_value(obs) obs,
                   max(fc) FILTER (WHERE model = '{MODELS[0]}') ec, max(fc) FILTER (WHERE model = '{MODELS[1]}') gem,
                   max(fc) FILTER (WHERE model = '{MODELS[2]}') gfs, avg(tc) tmean
                 FROM d GROUP BY ALL),
           b AS (SELECT resort_id, local_date, lead, sum(w.w * d.fc * coalesce(fac.f, pool.f, 1.0)) / sum(w.w) AS bl
                 FROM d JOIN w USING (lead, model) LEFT JOIN fac USING (model, lead, region) LEFT JOIN pool USING (model, lead)
                 GROUP BY ALL)
      SELECT x.*, b.bl FROM x JOIN b USING (resort_id, local_date, lead)""").df()
    n0 = len(df)
    df = df.dropna(subset=["ec", "gem", "gfs", "bl"]).copy()
    print(f"rows: {len(df)} with all three models (dropped {n0 - len(df)} with a model missing)")
    df["local_date"] = pd.to_datetime(df["local_date"])
    df["m"] = (df["ec"] + df["gem"] + df["gfs"]) / 3
    key = ["resort_id", "local_date", "lead"]
    for k, name in ((-1, "nb_m1"), (1, "nb_p1")):        # same issue: day d+k is lead+k
        s = df[key + ["m"]].copy()
        s["local_date"] = s["local_date"] - pd.Timedelta(days=k)
        s["lead"] = s["lead"] - k
        df = df.merge(s.rename(columns={"m": name}), on=key, how="left")
    df["week"] = (df["local_date"] - df["local_date"].min()).dt.days // 7
    return df


# ---------------------------------------------------------------- scoring
def csi_parts(f, o, wi, nw):
    h = np.bincount(wi, f & o, nw); fa = np.bincount(wi, f & ~o, nw); mi = np.bincount(wi, ~f & o, nw)
    return h, fa, mi


def compare(x: pd.DataFrame, calls_new: np.ndarray, t: float, rng, base: np.ndarray | None = None) -> dict:
    o = x["obs"].to_numpy() >= t
    base = x["bl"].to_numpy() >= t if base is None else base
    weeks = np.sort(x["week"].unique()); wi = np.searchsorted(weeks, x["week"].to_numpy()); nw = len(weeks)
    W = np.stack([np.bincount(rng.integers(0, nw, nw), minlength=nw) for _ in range(N_BOOT)])
    out = {"rows": int(len(x)), "events": int(o.sum()), "weeks": int(nw)}
    boots = {}
    for name, f in (("v1", base), ("new", calls_new)):
        h, fa, mi = csi_parts(f, o, wi, nw)
        H, FA, M = h.sum(), fa.sum(), mi.sum()
        out[name] = {"csi": round(float(H / max(H + FA + M, 1)), 4), "pod": round(float(H / max(H + M, 1)), 3),
                     "far": round(float(FA / max(H + FA, 1)), 3), "bias": round(float((H + FA) / max(H + M, 1)), 3)}
        boots[name] = (W @ h) / np.maximum(W @ (h + fa + mi), 1)
    dd = boots["new"] - boots["v1"]
    out["diff"] = round(out["new"]["csi"] - out["v1"]["csi"], 4)
    out["lo90"], out["hi90"] = round(float(np.percentile(dd, 5)), 4), round(float(np.percentile(dd, 95)), 4)
    return out


# ---------------------------------------------------------------- method 1
def fit_cal(fit: pd.DataFrame, t: float, csi_opt: bool) -> dict:
    def best_tau(g):
        o = g["obs"].to_numpy() >= t; bl = g["bl"].to_numpy(); ev = int(o.sum())
        if ev == 0:
            return 0.0, 0
        if not csi_opt:
            tau = float(np.quantile(bl, 1 - ev / len(g)))
        else:
            grid = t * np.exp(np.linspace(np.log(0.3), np.log(3), 41))
            sc = [((bl >= c) & o).sum() / max(((bl >= c) | o).sum(), 1) for c in grid]
            tau = float(grid[int(np.argmax(sc))])
        return float(np.log(max(tau, 0.1) / t)), ev
    pooled = {lead: best_tau(g)[0] for lead, g in fit.groupby("lead")}
    cells = {}
    for (region, lead), g in fit.groupby(["region", "lead"]):
        lr, ev = best_tau(g)
        w = ev / (ev + CAL_K)
        cells[(region, int(lead))] = float(t * np.exp(w * lr + (1 - w) * pooled[lead]))
    return {"cells": cells, "pooled": {int(k): float(t * np.exp(v)) for k, v in pooled.items()}}


def apply_cal(x: pd.DataFrame, cal: dict, t: float) -> np.ndarray:
    tau = np.array([cal["cells"].get((r, int(l)), cal["pooled"].get(int(l), t)) for r, l in zip(x["region"], x["lead"])])
    return x["bl"].to_numpy() >= tau


# ---------------------------------------------------------------- method 2
def resort_factor(fit: pd.DataFrame) -> dict:
    g = fit.groupby("resort_id").agg(so=("obs", "sum"), sm=("m", "sum"), region=("region", "first"))
    reg = fit.groupby("region").agg(so=("obs", "sum"), sm=("m", "sum"))
    wet = fit[(fit["lead"] == 1) & (fit["obs"] >= 1)].groupby("resort_id")["local_date"].nunique()
    out = {}
    for r, row in g.iterrows():
        rr = reg.loc[row["region"]]
        if row["sm"] <= 0 or rr["sm"] <= 0 or row["so"] <= 0:
            continue
        rel = np.log((row["so"] / row["sm"]) / (rr["so"] / rr["sm"]))
        n = float(wet.get(r, 0))
        out[r] = float(rel * n / (n + RF_K))
    return out


def features(x: pd.DataFrame, t: float, st: dict | None):
    L = np.log1p(x[["ec", "gem", "gfs"]].to_numpy())
    cols = {"log_ec": L[:, 0], "log_gem": L[:, 1], "log_gfs": L[:, 2], "log_mean": L.mean(1), "log_sd": L.std(1),
            "n_agree": (x[["ec", "gem", "gfs"]].to_numpy() >= t).sum(1).astype(float), "log_max": L.max(1),
            # plain amounts too (clipped at 60 mm): a cut on the plain mean is not linear in log space
            "mean_mm": np.minimum(x[["ec", "gem", "gfs"]].to_numpy().mean(1), 60.0),
            "max_mm": np.minimum(x[["ec", "gem", "gfs"]].to_numpy().max(1), 60.0)}
    for nb in ("nb_m1", "nb_p1"):
        v = x[nb].to_numpy()
        cols[f"log_{nb}"] = np.where(np.isnan(v), 0.0, np.log1p(np.nan_to_num(v)))
        cols[f"miss_{nb}"] = np.isnan(v).astype(float)
    tm = x["tmean"].to_numpy()
    if st is None:
        st = {"t_fill": float(np.nanmean(tm)), "regions": sorted(x["region"].unique()), "rf": None}
    tfill = np.where(np.isnan(tm), st["t_fill"], tm)
    cols["temp"] = tfill; cols["temp_pos"] = np.maximum(tfill, 0); cols["miss_temp"] = np.isnan(tm).astype(float)
    lead = x["lead"].to_numpy()
    for l in range(2, 8):
        cols[f"lead{l}"] = (lead == l).astype(float)
    cols["lead_x_logmean"] = lead * cols["log_mean"]
    for r in st["regions"][1:]:
        isr = (x["region"].to_numpy() == r).astype(float)
        cols[f"reg_{r}"] = isr
        cols[f"reg_{r}_x_logmean"] = isr * cols["log_mean"]   # per-region scaling of the amount (a region threshold)
    cols["resort_rf"] = x["resort_id"].map(st["rf"] or {}).fillna(0.0).to_numpy() if st["rf"] is not None else np.zeros(len(x))
    names = list(cols)
    X = np.column_stack([cols[n] for n in names])
    if "mu" not in st:
        st["mu"], st["sd"] = X.mean(0), np.where(X.std(0) > 0, X.std(0), 1.0)
    Z = (X - st["mu"]) / st["sd"]
    return np.column_stack([np.ones(len(Z)), Z]), names, st


def logistic(X, y, lam=LAM, iters=30):
    w = np.zeros(X.shape[1]); R = np.eye(X.shape[1]) * lam; R[0, 0] = 0
    for _ in range(iters):
        p = 1 / (1 + np.exp(-np.clip(X @ w, -30, 30)))
        g = X.T @ (p - y) + R @ w
        H = X.T @ (X * (p * (1 - p))[:, None]) + R
        step = np.linalg.solve(H, g)
        w -= step
        if np.abs(step).max() < 1e-8:
            break
    return w


def fit_event(fit: pd.DataFrame, t: float) -> dict:
    """One logistic model per lead group (1-3, 4-7): forecast noise grows with lead."""
    out = {"groups": {}, "clim": None}
    y_all = (fit["obs"].to_numpy() >= t).astype(float)
    out["clim"] = fit.assign(e=y_all).groupby(["region", "lead"])["e"].mean().to_dict()
    grid = np.linspace(0.05, 0.95, 91)
    for lo, hi in GROUPS:
        f = fit[(fit["lead"] >= lo) & (fit["lead"] <= hi)]
        st = {"t_fill": float(np.nanmean(f["tmean"])), "regions": sorted(fit["region"].unique()), "rf": resort_factor(fit)}
        X, names, st = features(f, t, st)
        y = (f["obs"].to_numpy() >= t).astype(float)
        w = logistic(X, y)
        p = 1 / (1 + np.exp(-np.clip(X @ w, -30, 30)))
        best = lambda m: float(grid[int(np.argmax([((p[m] >= c) & (y[m] == 1)).sum() / max(((p[m] >= c) | (y[m] == 1)).sum(), 1)
                                                   for c in grid]))])
        reg = f["region"].to_numpy()
        pooled = best(np.ones(len(f), bool))
        cuts = {"pooled": pooled}
        for r in np.unique(reg):
            m = reg == r
            ev = int(y[m].sum())
            sh = ev / (ev + CAL_K)
            cuts[r] = sh * (best(m) if ev else pooled) + (1 - sh) * pooled
        out["groups"][f"{lo}-{hi}"] = {"w": w, "names": names, "st": st, "cuts": cuts}
    return out


def apply_event(x: pd.DataFrame, mdl: dict, t: float):
    p = np.full(len(x), np.nan); calls = np.zeros(len(x), bool)
    lead = x["lead"].to_numpy()
    for lo, hi in GROUPS:
        g = mdl["groups"][f"{lo}-{hi}"]
        m = (lead >= lo) & (lead <= hi)
        if not m.any():
            continue
        X, _, _ = features(x[m], t, g["st"])
        pm = 1 / (1 + np.exp(-np.clip(X @ g["w"], -30, 30)))
        cut = np.array([g["cuts"].get(r, g["cuts"]["pooled"]) for r in x["region"].to_numpy()[m]])
        p[m], calls[m] = pm, pm >= cut
    return p, calls


def brier(x, p, mdl, t, rng) -> dict:
    o = (x["obs"].to_numpy() >= t).astype(float)
    base = np.array([mdl["clim"].get((r, int(l)), o.mean()) for r, l in zip(x["region"], x["lead"])])
    weeks = np.sort(x["week"].unique()); wi = np.searchsorted(weeks, x["week"].to_numpy()); nw = len(weeks)
    a = np.bincount(wi, (p - o) ** 2, nw); b = np.bincount(wi, (base - o) ** 2, nw); n = np.bincount(wi, minlength=nw)
    W = np.stack([np.bincount(rng.integers(0, nw, nw), minlength=nw) for _ in range(N_BOOT)])
    bss = 1 - (W @ a) / np.maximum(W @ b, 1e-12)
    return {"brier": round(float(a.sum() / n.sum()), 4), "brier_clim": round(float(b.sum() / n.sum()), 4),
            "bss": round(float(1 - a.sum() / b.sum()), 3), "bss_lo90": round(float(np.percentile(bss, 5)), 3),
            "bss_hi90": round(float(np.percentile(bss, 95)), 3)}


# ---------------------------------------------------------------- diagnostics (not gated)
def matched_calls(x: pd.DataFrame, calls_new: np.ndarray, by_region: bool) -> np.ndarray:
    """blend-v1 called exactly as often as `calls_new`: the top-k blend amounts in each cell (k = new calls there)."""
    out = np.zeros(len(x), bool)
    bl = x["bl"].to_numpy()
    cells = x["region"].to_numpy() if by_region else np.zeros(len(x), int)
    for c in np.unique(cells):
        idx = np.flatnonzero(cells == c)
        k = int(calls_new[idx].sum())
        if k:
            out[idx[np.argsort(-bl[idx], kind="stable")[:k]]] = True
    return out


REL_EDGES = [0, .05, .1, .2, .3, .4, .5, .6, .7, .8, .9, 1.0001]


def reliability(x: pd.DataFrame, p: np.ndarray, t: float, rng) -> dict:
    o = x["obs"].to_numpy() >= t
    weeks = np.sort(x["week"].unique()); wi = np.searchsorted(weeks, x["week"].to_numpy()); nw = len(weeks)
    W = np.stack([np.bincount(rng.integers(0, nw, nw), minlength=nw) for _ in range(N_BOOT)])
    b = np.digitize(p, REL_EDGES) - 1
    rows = []
    for i in range(len(REL_EDGES) - 1):
        m = b == i
        n = int(m.sum())
        if not n:
            continue
        kc, nc = np.bincount(wi, m & o, nw), np.bincount(wi, m, nw)
        bt = (W @ kc) / np.maximum(W @ nc, 1)
        rows.append({"lo": REL_EDGES[i], "hi": min(REL_EDGES[i + 1], 1.0), "n": n, "mean_p": round(float(p[m].mean()), 3),
                     "obs": round(float(o[m].mean()), 3), "lo90": round(float(np.percentile(bt, 5)), 3),
                     "hi90": round(float(np.percentile(bt, 95)), 3)})
    ece = sum(r["n"] * abs(r["mean_p"] - r["obs"]) for r in rows) / max(len(p), 1)
    lg = np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4)))
    w = logistic(np.column_stack([np.ones(len(lg)), lg]), o.astype(float), lam=1e-6)
    return {"bins": rows, "ece": round(float(ece), 4), "intercept": round(float(w[0]), 3), "slope": round(float(w[1]), 3),
            "rows": int(len(p)), "weeks": int(nw)}


def sha256_of(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------- gate
def gate(res: dict, method: str) -> tuple[bool, list[str]]:
    why = []
    for fold in ("A", "B"):
        r13 = [res[fold][method][f"{t:g}"]["1-3"] for t in THR]
        if not all(c["diff"] >= -0.005 for c in r13):
            why.append(f"fold {fold} leads 1-3: a threshold is worse than -0.005")
        if not any(c["lo90"] > 0 for c in r13):
            why.append(f"fold {fold} leads 1-3: no threshold has its 90% range wholly above 0")
        if any(c["new"]["bias"] > 1.5 for c in r13):
            why.append(f"fold {fold} leads 1-3: frequency bias above 1.5 (a CSI gain bought by over-calling)")
        if method == "2":
            for t in THR:
                b = res[fold]["brier"][f"{t:g}"]["1-3"]
                if not b["bss_lo90"] > 0:
                    why.append(f"fold {fold} leads 1-3 at {t:g} mm: Brier skill vs climatology not wholly above 0")
        r47 = [res[fold][method][f"{t:g}"]["4-7"] for t in THR]
        if not all(c["diff"] >= -0.010 for c in r47):
            why.append(f"fold {fold} leads 4-7: a threshold is worse than -0.010")
    for t in THR:
        c = res["L"][method][f"{t:g}"]["1-3"]
        if c.get("rows") and c["hi90"] < 0:
            why.append(f"fold L leads 1-3 at {t:g} mm: 90% range wholly below 0")
    return not why, why


def main(pairs: str, blend_path: str, out_dir: str) -> int:
    prov = {"pairs_sha256": sha256_of(pairs), "pairs_bytes": os.path.getsize(pairs),
            "blend_sha256": sha256_of(blend_path), "script": "scripts/model/event_model.py"}
    print(f"input: pairs sha256 {prov['pairs_sha256']} ({prov['pairs_bytes']:,} bytes); blend.json sha256 {prov['blend_sha256'][:16]}...")
    want = os.environ.get("EXPECT_PAIRS_SHA", "").strip()
    if want and want != prov["pairs_sha256"]:
        print(f"WRONG INPUT: pairs sha256 {prov['pairs_sha256']} is not the expected {want}")
        return 2
    df = load(pairs, blend_path)
    if df.empty or not {"train", "test"} <= set(df["split"]):
        print("NO DATA: need both the 2024-25 and 2025-26 winters")
        return 2
    rng = np.random.default_rng(SEED)
    folds = {"A": (["train"], "test"), "B": (["test"], "train"), "L": (["train", "test"], "live")}
    res, coefs = {}, {}
    for fold, (fit_s, judge_s) in folds.items():
        fit, jud = df[df["split"].isin(fit_s)], df[df["split"] == judge_s]
        res[fold] = {"1a": {}, "1b": {}, "2": {}, "brier": {}, "matched": {}, "matched_region": {}, "reliability": {}}
        if jud.empty:
            continue
        for t in THR:
            k = f"{t:g}"
            cal_a, cal_b, mdl = fit_cal(fit, t, False), fit_cal(fit, t, True), fit_event(fit, t)
            p, calls2 = apply_event(jud, mdl, t)
            calls = {"1a": apply_cal(jud, cal_a, t), "1b": apply_cal(jud, cal_b, t), "2": calls2}
            for meth in ("1a", "1b", "2"):
                res[fold][meth][k] = {}
                for lo, hi in GROUPS:
                    m = ((jud["lead"] >= lo) & (jud["lead"] <= hi)).to_numpy()
                    res[fold][meth][k][f"{lo}-{hi}"] = compare(jud[m], calls[meth][m], t, rng)
            for tag, byreg in (("matched", False), ("matched_region", True)):
                res[fold][tag][k] = {}
                for lo, hi in GROUPS:
                    m = ((jud["lead"] >= lo) & (jud["lead"] <= hi)).to_numpy()
                    xs = jud[m]
                    res[fold][tag][k][f"{lo}-{hi}"] = compare(xs, calls2[m], t, rng, base=matched_calls(xs, calls2[m], byreg))
            res[fold]["reliability"][k] = {}
            for lo, hi in GROUPS:
                m = ((jud["lead"] >= lo) & (jud["lead"] <= hi)).to_numpy()
                res[fold]["reliability"][k][f"{lo}-{hi}"] = reliability(jud[m], p[m], t, rng)
            res[fold]["brier"][k] = {f"{lo}-{hi}": brier(jud[m := ((jud["lead"] >= lo) & (jud["lead"] <= hi)).to_numpy()], p[m], mdl, t, rng)
                                     for lo, hi in GROUPS}
            res[fold]["2"][k]["cuts"] = {g: {r: round(v, 3) for r, v in d["cuts"].items()} for g, d in mdl["groups"].items()}
            if fold == "A":
                g13 = mdl["groups"]["1-3"]
                coefs[k] = dict(zip(["intercept"] + g13["names"], [round(float(v), 3) for v in g13["w"]]))
                res[fold]["1a"][k]["taus_colorado"] = {l: round(cal_a["cells"].get(("Colorado", l), float("nan")), 2) for l in range(1, 8)}

    print("\nCSI vs blend-v1 (same rows). diff and 90% weekly-block range; POD / FAR / frequency bias of the new calls")
    for fold in ("A", "B", "L"):
        lab = {"A": "fit 2024-25 -> judge 2025-26", "B": "fit 2025-26 -> judge 2024-25", "L": "fit both -> judge 2026-27"}[fold]
        print(f"\nFold {fold} ({lab})")
        for meth, name in (("1a", "1a calibration (gated)"), ("1b", "1b CSI-optimal cut (not gated)"), ("2", "2 event model (gated)")):
            for k in [f"{t:g}" for t in THR]:
                for g in ("1-3", "4-7"):
                    c = res[fold][meth].get(k, {}).get(g)
                    if not c:
                        continue
                    print(f"  {name:31} {k:>4} mm leads {g}: v1 {c['v1']['csi']:.3f} (bias {c['v1']['bias']:.2f}) -> "
                          f"{c['new']['csi']:.3f} (POD {c['new']['pod']:.2f} FAR {c['new']['far']:.2f} bias {c['new']['bias']:.2f})  "
                          f"{c['diff']:+.3f} [{c['lo90']:+.3f} to {c['hi90']:+.3f}]  events {c['events']}")
        for k, gs in res[fold]["brier"].items():
            for g, b in gs.items():
                print(f"  2 as a probability {k:>4} mm leads {g}: Brier {b['brier']:.4f} vs climatology {b['brier_clim']:.4f}, "
                      f"skill {b['bss']:+.3f} [{b['bss_lo90']:+.3f} to {b['bss_hi90']:+.3f}]")
    print("\nMATCHED RATE (diagnostic): blend-v1 given exactly as many calls as method 2 on the judged winter")
    print("  'v1m' = v1 cut to the same number of calls (all regions pooled); 'v1r' = same number in each region. diff = method 2 minus v1m/v1r")
    for fold in ("A", "B", "L"):
        for k in [f"{t:g}" for t in THR]:
            for g in ("1-3", "4-7"):
                a, b = res[fold]["matched"].get(k, {}).get(g), res[fold]["matched_region"].get(k, {}).get(g)
                if not a:
                    continue
                print(f"  fold {fold} {k:>4} mm leads {g}: plain v1 {res[fold]['2'][k][g]['v1']['csi']:.3f}  v1m {a['v1']['csi']:.3f}  v1r {b['v1']['csi']:.3f}  "
                      f"method 2 {a['new']['csi']:.3f} (bias {a['new']['bias']:.2f})  diff vs v1m {a['diff']:+.3f} [{a['lo90']:+.3f} to {a['hi90']:+.3f}]  "
                      f"vs v1r {b['diff']:+.3f} [{b['lo90']:+.3f} to {b['hi90']:+.3f}]")
    print("\nBLOCK COUNTS (weekly blocks behind each 90% range; rows = resort-day-leads; events = observed at the threshold)")
    for fold in ("A", "B", "L"):
        for k in [f"{t:g}" for t in THR]:
            for g in ("1-3", "4-7"):
                c = res[fold]["2"].get(k, {}).get(g)
                if c:
                    print(f"  fold {fold} {k:>4} mm leads {g}: {c['weeks']} weeks, {c['rows']} rows, {c['events']} events")
    print("\nRELIABILITY (do forecast probabilities verify?) calibration slope 1 and intercept 0 = perfect; ECE = mean |predicted - observed|")
    for fold in ("A", "B", "L"):
        for k in [f"{t:g}" for t in THR]:
            for g in ("1-3", "4-7"):
                r = res[fold]["reliability"].get(k, {}).get(g)
                if not r:
                    continue
                mid = [b for b in r["bins"] if b["lo"] >= 0.5 - 1e-9 and b["hi"] <= 0.7 + 1e-9]
                n = sum(b["n"] for b in mid)
                mp = sum(b["mean_p"] * b["n"] for b in mid) / n if n else float("nan")
                ob = sum(b["obs"] * b["n"] for b in mid) / n if n else float("nan")
                print(f"  fold {fold} {k:>4} mm leads {g}: ECE {r['ece']:.3f}, slope {r['slope']:.2f}, intercept {r['intercept']:+.2f}; "
                      f"forecasts of 50-70%: {n} of them, average {mp:.2f}, verified {ob:.2f}")
    for fold in ("A", "B"):
        r = res[fold]["reliability"].get("2.5", {}).get("1-3")
        if r:
            print(f"\n  Reliability detail, fold {fold}, 2.5 mm, leads 1-3 (weekly-block 90% range on the observed frequency):")
            for b in r["bins"]:
                print(f"    forecast {b['lo']:.2f}-{b['hi']:.2f}: n {b['n']:6d}  average forecast {b['mean_p']:.2f}  verified {b['obs']:.2f} [{b['lo90']:.2f} to {b['hi90']:.2f}]")
    print("\nGATE (pre-registered)")
    verdict = {}
    for meth in ("1a", "2"):
        ok, why = gate(res, meth)
        verdict[meth] = {"pass": ok, "reasons": why}
        print(f"  method {meth}: {'PASS' if ok else 'FAIL'}" + ("" if ok else " - " + "; ".join(why)))
    print("\nFold A event-model coefficients, leads 1-3 model (standardised features), 2.5 mm:")
    for n, v in sorted(coefs.get("2.5", {}).items(), key=lambda kv: -abs(kv[1]))[:14]:
        print(f"  {n:16} {v:+.3f}")
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    (out / "event-report.json").write_text(json.dumps({"provenance": prov, "results": res, "gate": verdict, "coefficients_foldA": coefs},
                                                       indent=1, default=lambda o: o if not isinstance(o, tuple) else list(o)) + "\n")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit(__doc__)
    sys.exit(main(*sys.argv[1:]))
