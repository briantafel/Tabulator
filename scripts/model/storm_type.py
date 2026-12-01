#!/usr/bin/env python3
"""Storm type (crest-level flow): label function and the pre-registered stage 1 test.
Spec: docs/storm-type-spec-2026-11-30.md (commit 6ba9f69). Read-only; public data only. Nothing here may be tuned after
outcome data is seen; a change needs a new dated spec.

    python3 scripts/model/storm_type.py stage1 <pairs.parquet> <public/blend.json> <st-1.parquet> <outDir>
    python3 scripts/model/storm_type.py probe-forecast-flow          (Open-Meteo Previous Runs 700 hPa probe, spec 3 step 0)
    python3 scripts/model/storm_type.py stage1 <pairs> <blend.json> <st-1.parquet> <outDir> --flow-source hres <st-1f.parquet>   (addendum F, stage 1F)
    python3 scripts/model/storm_type.py agree <st-1.parquet> <st-1f.parquet> <pairs> <blend.json> <outDir>                       (addendum F agreement)

`label_day()` is the single labelling function: the ERA5 builder (scripts/archive/era5_flow.py) and any live archive
labeller call it, so training and live labels cannot drift apart.

STAGE 1 (spec 2). Rows are exactly event_model.py's rows joined to st-1 labels. Folds A (fit 2024-25, judge 2025-26) and B
(reverse). Per threshold (2.5, 10 mm) x lead group (1-3, 4-7), all fitted on the fit winter only:
  v1 test      M0 = region intercept + region x log1p(blend-v1) + lead one-hot;  M1 = M0 + type + region x type terms.
  residual test (decides)  M0r = a + b logit(p), p = event_model method 2 fit on the fit winter;  M1r = M0r + the same flow terms.
  LS = 1 - LL(M1)/LL(M0) on the judged winter, 90% weekly-block bootstrap (1000 draws, seed 20261130), placebo = labels shifted
  by k weeks (k in +-2..+-8, 14 shifts, cyclic inside the Nov-Apr season of each winter, per resort).
SEPARATES at a threshold: leads 1-3, BOTH folds, residual LS >= +0.010, 90% range wholly above 0, LS above all 14 placebo LS.
INSUFFICIENT: at 10 mm leads 1-3 either winter has < 150 events or < 12 weekly blocks containing an event.
STOP: residual test does not separate at either threshold (no stage 2, no re-run with other sectors/hours/splits/weighted).

Readings of the spec chosen before any real data (the most conservative where it was ambiguous; written in the report):
  * "events" for the 30 / 15 minimum-event rules and the 150-event INSUFFICIENT rule count DISTINCT resort-days (a day seen at
    leads 1, 2, 3 is one event), not resort-day-lead rows. Row counts are printed beside them.
  * Terms the spec calls "unpenalised" (region/amount/lead/a/b) carry a numerical ridge of 0.01 so a region with no fit-winter
    event stays finite; probabilities are clipped to [1e-6, 1-1e-6] before the log-loss.
  * Rows whose region is absent from the fit winter, and rows without an st-1 label (outside Nov-Apr or an ERA5 gap), are dropped
    from M0 and M1 alike, so both are scored on the same rows. > 1 % of in-season rows without a label stops the run.
  * Placebo: the whole storm_type label (class and thermal together) moves; thermal splits are not recomputed.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
import event_model as em  # noqa: E402

SPEC_COMMIT = "6ba9f69"
LABEL_VERSION = "st-1"
THR = (2.5, 10.0)
GROUPS = ((1, 3), (4, 7))
N_BOOT = 1000
SEED = 20261130
MIN_TYPE = 30           # events a type needs in the fit winter to keep its own term
MIN_CELL = 15           # events a region x type cell needs
LAM_TYPE, LAM_CELL, LAM0 = 2.0, 10.0, 1e-2
PLACEBO_K = [k for k in range(-8, 9) if abs(k) >= 2]
LS_MIN = 0.010
INSUFF_EVENTS, INSUFF_WEEKS = 150, 12
LIGHT_MS, STRONG_MS, SHIFT_R = 7.5, 17.5, 0.6
SEASON_MONTHS = (11, 12, 1, 2, 3, 4)
CLASSES = ("LIGHT", "SHIFT", "SSW", "W", "NWN", "EAST")


# ------------------------------------------------------------------------------------------------ labels (st-1)
def direction_class(d: np.ndarray) -> np.ndarray:
    """Spec 1 sector table on D = direction the mean wind blows FROM (0 = north). Boundaries belong to the upper class."""
    d = np.asarray(d, float)
    out = np.full(d.shape, "", dtype=object)
    out[(d >= 157.5) & (d < 247.5)] = "SSW"
    out[(d >= 247.5) & (d < 292.5)] = "W"
    out[(d >= 292.5) | (d < 22.5)] = "NWN"
    out[(d >= 22.5) & (d < 157.5)] = "EAST"
    return out


def label_day(u: np.ndarray, v: np.ndarray, use: np.ndarray | None = None, w: np.ndarray | None = None) -> dict:
    """The single st-1 labelling function. u, v: (N, K) 700 hPa wind components (m/s) at the K instants of each resort-day (NaN =
    absent). `use` (N, K) bool selects the instants that count (the _12h variant: 00/12 UTC only); `w` (N, K) weights each
    instant (the _pw variant: precipitation around it). A row with any counted instant missing is NaN (never imputed).
    Returns arrays: n (instants present of those counted), U, V, S, R, D, cls (object, None when NaN), speed_bin."""
    u, v = np.asarray(u, float), np.asarray(v, float)
    use = np.ones(u.shape, bool) if use is None else np.asarray(use, bool)
    present = np.isfinite(u) & np.isfinite(v)
    n = (present & use).sum(1)
    ok = (n == use.sum(1)) & (use.sum(1) > 0)
    spd = np.hypot(u, v)
    wt = use.astype(float) if w is None else np.where(use, np.nan_to_num(np.asarray(w, float)), 0.0)
    wsum = wt.sum(1)
    if w is not None:
        ok &= wsum >= 0.1                   # no precipitation around the instants: the weighted mean is undefined
    with np.errstate(invalid="ignore", divide="ignore"):
        wn = wt / np.where(wsum > 0, wsum, 1)[:, None]
        U = np.where(ok, np.nansum(np.where(use, u, 0) * wn, 1), np.nan)
        V = np.where(ok, np.nansum(np.where(use, v, 0) * wn, 1), np.nan)
        S = np.where(ok, np.nansum(np.where(use, spd, 0) * wn, 1), np.nan)
        R = np.where(ok & (S > 0), np.hypot(U, V) / np.where(S > 0, S, 1), np.nan)
    D = np.where(ok, (np.degrees(np.arctan2(-U, -V)) + 360.0) % 360.0, np.nan)
    cls = direction_class(np.where(ok, D, 0.0))
    cls[ok & (R < SHIFT_R)] = "SHIFT"                  # rule order: LIGHT, then SHIFT, then the sector
    cls[ok & (S < LIGHT_MS)] = "LIGHT"
    cls[~ok] = None
    sb = np.full(len(u), None, dtype=object)
    sb[ok & (S < LIGHT_MS)] = "LIGHT"
    sb[ok & (S >= LIGHT_MS) & (S < STRONG_MS)] = "MOD"
    sb[ok & (S >= STRONG_MS)] = "STRONG"
    return {"n": n, "U": U, "V": V, "S": S, "R": R, "D": D, "cls": cls, "speed_bin": sb}


def grid_instants(first: str, last: str, tz: str) -> tuple[pd.DatetimeIndex, np.ndarray]:
    """For local dates first..last (inclusive) in `tz`: the dates and a (n, 4) matrix of UTC datetimes of the four synoptic instants
    (00, 06, 12, 18 UTC) in the 24 elapsed hours that start at local midnight, [midnight, midnight + 24 h). On an ordinary day that is the
    local day [00:00, 24:00). Spec reading (written before any data): the spec says both "the instants that fall in the local day" and
    "a DST day still has four instants"; a 23 h spring-forward day holds only three, so the window is the 24 h from local midnight
    (a 23 h day borrows the first hour of the next local day, a 25 h day ends an hour before the next midnight). Always exactly four.
    Built from the nominal grid, not from the data, so an instant missing from the data stays a NaN slot."""
    dates = pd.date_range(first, last, freq="D")
    start = dates.tz_localize(tz, ambiguous=True, nonexistent="shift_forward").tz_convert("UTC").tz_localize(None)
    c = start.ceil("6h")
    times = np.stack([(c + pd.Timedelta(hours=6 * k)).to_numpy(dtype="datetime64[ns]") for k in range(4)], axis=1)
    return dates, times


def storm_type_of(cls, thermal) -> np.ndarray:
    return np.array([None if (c is None or t is None or (isinstance(c, float) and np.isnan(c)) or (isinstance(t, float) and np.isnan(t)))
                     else f"{c}_{t}" for c, t in zip(cls, thermal)], dtype=object)


def thermal_of(t700: np.ndarray, split: np.ndarray) -> np.ndarray:
    """WARM when T700 >= the region's split (ties go to WARM), else COLD; NaN T700 -> None."""
    out = np.where(np.asarray(t700, float) >= np.asarray(split, float), "WARM", "COLD").astype(object)
    out[~np.isfinite(np.asarray(t700, float))] = None
    return out


# ------------------------------------------------------------------------------------------------ small stats helpers
def sha256_of(path: str) -> str:
    return em.sha256_of(path)


def ridge_logit(X: np.ndarray, y: np.ndarray, pen: np.ndarray, iters: int = 60) -> np.ndarray:
    """Penalised logistic regression, Newton with backtracking. pen = per-column ridge penalty (plain auditable arithmetic)."""
    w = np.zeros(X.shape[1]); P = np.diag(pen)

    def obj(w_):
        z = np.clip(X @ w_, -30, 30)
        return float(np.sum(np.logaddexp(0, z) - y * z) + 0.5 * w_ @ P @ w_)
    f = obj(w)
    for _ in range(iters):
        p = 1 / (1 + np.exp(-np.clip(X @ w, -30, 30)))
        g = X.T @ (p - y) + P @ w
        H = X.T @ (X * (p * (1 - p))[:, None]) + P + 1e-9 * np.eye(len(w))
        step = np.linalg.solve(H, g)
        a = 1.0
        while a > 1e-4 and obj(w - a * step) > f + 1e-10:
            a /= 2
        w = w - a * step
        f = obj(w)
        if np.abs(a * step).max() < 1e-7:
            break
    return w


def losses(p: np.ndarray, y: np.ndarray) -> np.ndarray:
    p = np.clip(p, 1e-6, 1 - 1e-6)
    return -(y * np.log(p) + (1 - y) * np.log(1 - p))


def prob(X: np.ndarray, w: np.ndarray) -> np.ndarray:
    return 1 / (1 + np.exp(-np.clip(X @ w, -30, 30)))


def day_events(df: pd.DataFrame, t: float, by=None) -> pd.Series:
    """Distinct resort-day events at threshold t, counted by `by` (a column or list of columns) or in total. A resort-day counts once per
    value of `by` it carries at any lead in the group (addendum C4); with one label per resort-day (st-1) this is the plain distinct count."""
    keys = ["resort_id", "local_date"]
    if by is None:
        return pd.Series({"all": len(df[df["obs"] >= t].drop_duplicates(keys))})
    cols = [by] if isinstance(by, str) else list(by)
    e = df[df["obs"] >= t].drop_duplicates(keys + [c for c in cols if c not in keys])
    return e.groupby(by).size()


# ------------------------------------------------------------------------------------------------ the models
def base_design(x: pd.DataFrame, regions: list[str], leads: list[int], kind: str) -> tuple[np.ndarray, np.ndarray]:
    n = len(x)
    if kind == "v1":
        R = len(regions)
        ri = pd.Categorical(x["region"], categories=regions).codes
        X = np.zeros((n, 2 * R + len(leads) - 1))
        r = np.arange(n)
        X[r, ri] = 1.0
        X[r, R + ri] = np.log1p(x["bl"].to_numpy())
        for j, l in enumerate(leads[1:]):
            X[:, 2 * R + j] = (x["lead"].to_numpy() == l)
    else:
        p = np.clip(x["p2"].to_numpy(), 1e-4, 1 - 1e-4)
        X = np.column_stack([np.ones(n), np.log(p / (1 - p))])
    return X, np.full(X.shape[1], LAM0)


def flow_design(fit: pd.DataFrame, jud: pd.DataFrame, t: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    """Type one-hots (types with >= MIN_TYPE fit-winter events keep their own; the rest pool into OTHER) and region x type cells
    (>= MIN_CELL events in that cell). Everything counted on the FIT winter only."""
    ev = day_events(fit, t, "stype")
    kept = sorted(k for k, c in ev.items() if c >= MIN_TYPE)
    pool = lambda s: s.where(s.isin(kept), "OTHER")  # noqa: E731
    ft, jt = pool(fit["stype"]), pool(jud["stype"])
    cols = kept + (["OTHER"] if (ft == "OTHER").any() else [])
    Xf = np.column_stack([(ft == c).to_numpy(float) for c in cols]) if cols else np.zeros((len(fit), 0))
    Xj = np.column_stack([(jt == c).to_numpy(float) for c in cols]) if cols else np.zeros((len(jud), 0))
    pen = [LAM_TYPE] * len(cols)
    fe = fit.assign(tp=ft.to_numpy())
    cev = day_events(fe, t, ["region", "tp"])
    cells = sorted(k for k, c in cev.items() if c >= MIN_CELL)
    if cells:
        Xf = np.column_stack([Xf] + [((fit["region"] == r) & (ft == c)).to_numpy(float) for r, c in cells])
        Xj = np.column_stack([Xj] + [((jud["region"] == r) & (jt == c)).to_numpy(float) for r, c in cells])
        pen += [LAM_CELL] * len(cells)
    return Xf, Xj, np.array(pen, float), {"kept_types": kept, "pooled_other": bool((ft == "OTHER").any()), "type_terms": len(cols),
                                          "cell_terms": len(cells)}


def run_cell(fit: pd.DataFrame, jud: pd.DataFrame, t: float, leads: list[int], cache: dict | None = None) -> dict:
    """Fit on `fit`, score on `jud`: v1 test and residual test. fit/jud carry region, lead, bl, p2, stype, obs. Returns the
    judged winter's per-row log-loss arrays of all four models."""
    regions = sorted(fit["region"].unique())
    jud = jud[jud["region"].isin(regions)]
    yf, yj = (fit["obs"].to_numpy() >= t).astype(float), (jud["obs"].to_numpy() >= t).astype(float)
    out = {"jud_index": jud.index.to_numpy()}
    Xf_flow, Xj_flow, pen_flow, info = flow_design(fit, jud, t)
    out["info"] = info
    for kind in ("v1", "res"):
        key = (kind, fit.index.values.tobytes().__hash__(), jud.index.values.tobytes().__hash__())
        X0f, pen0 = base_design(fit, regions, leads, kind)
        X0j, _ = base_design(jud, regions, leads, kind)
        if cache is not None and key in cache:
            l0 = cache[key]
        else:
            w0 = ridge_logit(X0f, yf, pen0)
            l0 = losses(prob(X0j, w0), yj)
            if cache is not None:
                cache[key] = l0
        w1 = ridge_logit(np.column_stack([X0f, Xf_flow]), yf, np.concatenate([pen0, pen_flow]))
        l1 = losses(prob(np.column_stack([X0j, Xj_flow]), w1), yj)
        out[kind] = (l0, l1)
    return out


def boot_ls(l0: np.ndarray, l1: np.ndarray, weeks: np.ndarray) -> dict:
    wk = np.sort(np.unique(weeks)); wi = np.searchsorted(wk, weeks); nw = len(wk)
    rng = np.random.default_rng(SEED)
    W = np.stack([np.bincount(rng.integers(0, nw, nw), minlength=nw) for _ in range(N_BOOT)])
    a0, a1 = np.bincount(wi, l0, nw), np.bincount(wi, l1, nw)
    boot = 1 - (W @ a1) / np.maximum(W @ a0, 1e-12)
    return {"ls": round(float(1 - l1.sum() / l0.sum()), 5), "lo90": round(float(np.percentile(boot, 5)), 5),
            "hi90": round(float(np.percentile(boot, 95)), 5), "ll0": round(float(l0.mean()), 5), "ll1": round(float(l1.mean()), 5),
            "weeks": int(nw)}


def ls_point(l0: np.ndarray, l1: np.ndarray) -> float:
    return float(1 - l1.sum() / l0.sum())


# ------------------------------------------------------------------------------------------------ placebo
def shift_labels(lab: pd.DataFrame, k_weeks: int, extra: tuple = ()) -> pd.DataFrame:
    """Each resort's storm_type series moved by k weeks, cyclic inside each winter's Nov-Apr season. Keeps label climatology and
    autocorrelation, breaks the day match. `extra` = further series keys (addendum C4: each (resort, lead) series moves on its own)."""
    out = lab.sort_values(["resort_id", *extra, "local_date"]).reset_index(drop=True)
    ld = pd.to_datetime(out["local_date"])
    out["_w"] = np.where(ld.dt.month >= 7, ld.dt.year, ld.dt.year - 1)
    vals = out["stype"].to_numpy(dtype=object).copy()
    for idx in out.groupby(["resort_id", *extra, "_w"]).indices.values():
        vals[idx] = np.roll(vals[idx], 7 * k_weeks)
    out["stype"] = vals
    return out.drop(columns="_w")


# ------------------------------------------------------------------------------------------------ stage 1
def load_labels(path: str) -> pd.DataFrame:
    import duckdb
    con = duckdb.connect()
    cols = {r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{path}')").fetchall()}
    need = {"resort_id", "local_date", "storm_type"}
    if not need <= cols:
        raise SystemExit(f"flow file lacks columns {sorted(need - cols)}")
    extra = [c for c in ("cls", "thermal", "storm_type_pw", "cls_pw", "label_version", "n_inst") if c in cols]
    d = con.execute(f"SELECT resort_id, CAST(local_date AS DATE) AS local_date, storm_type AS stype{''.join(', ' + c for c in extra)} "
                    f"FROM read_parquet('{path}')").df()
    d["local_date"] = pd.to_datetime(d["local_date"])
    return d


def in_season(d: pd.Series) -> pd.Series:
    return d.dt.month.isin(SEASON_MONTHS)


def describe_v1(rows: pd.DataFrame, col: str, regions: bool) -> list[dict]:
    """POD / FAR / bias of blend-v1 by type (or region x type): reported, not deciding."""
    out = []
    keys = ["region", col] if regions else [col]
    for t in THR:
        for lo, hi in GROUPS:
            x = rows[(rows["lead"] >= lo) & (rows["lead"] <= hi)]
            for k, g in x.groupby(keys):
                o, f = g["obs"].to_numpy() >= t, g["bl"].to_numpy() >= t
                dev = int(g[o].drop_duplicates(["resort_id", "local_date"]).shape[0])
                if regions and dev < MIN_CELL:
                    continue
                h, fa, mi = int((f & o).sum()), int((f & ~o).sum()), int((~f & o).sum())
                out.append({"thr": t, "leads": f"{lo}-{hi}", "key": list(k) if isinstance(k, tuple) else [k], "rows": len(g),
                            "events_rows": int(o.sum()), "events_days": dev, "pod": round(h / max(h + mi, 1), 3),
                            "far": round(fa / max(h + fa, 1), 3), "bias": round((h + fa) / max(h + mi, 1), 3)})
    return out


def stage1(pairs: str, blend: str, flow: str, out_dir: str) -> int:
    t_start = time.time()
    prov = {"pairs_sha256": sha256_of(pairs), "pairs_bytes": os.path.getsize(pairs), "blend_sha256": sha256_of(blend),
            "flow_sha256": sha256_of(flow), "flow_bytes": os.path.getsize(flow), "spec_commit": SPEC_COMMIT, "label_version": LABEL_VERSION,
            "code_commit": os.environ.get("GITHUB_SHA", ""), "script": "scripts/model/storm_type.py stage1"}
    print(f"input: pairs sha256 {prov['pairs_sha256']} ({prov['pairs_bytes']:,} bytes); blend.json sha256 {prov['blend_sha256']}; "
          f"st-1 sha256 {prov['flow_sha256']} ({prov['flow_bytes']:,} bytes); spec commit {SPEC_COMMIT}")
    for env, key, name in (("EXPECT_PAIRS_SHA", "pairs_sha256", "pairs"), ("EXPECT_FLOW_SHA", "flow_sha256", "st-1")):
        want = os.environ.get(env, "").strip()
        if want and want != prov[key]:
            print(f"WRONG INPUT: {name} sha256 {prov[key]} is not the expected {want}")
            return 2
    df = em.load(pairs, blend)
    if df.empty or not {"train", "test"} <= set(df["split"]):
        print("NO DATA: need both the 2024-25 and 2025-26 winters")
        return 2
    df = df[df["split"].isin(["train", "test"])].copy()
    lab = load_labels(flow)
    if lab["stype"].notna().sum() == 0:
        print("NO LABELS: st-1 has no labelled resort-day")
        return 2
    n_all = len(df)
    df = df.merge(lab[["resort_id", "local_date", "stype"] + [c for c in ("cls", "thermal", "storm_type_pw") if c in lab]],
                  on=["resort_id", "local_date"], how="left")
    seas = in_season(df["local_date"])
    unl = seas & df["stype"].isna()
    share = float(unl.sum() / max(seas.sum(), 1))
    print(f"event_model rows (both winters, all three models present): {n_all}; in Nov-Apr: {int(seas.sum())}; "
          f"outside the season (no label, dropped): {int((~seas).sum())}; in season without a label: {int(unl.sum())} ({share:.2%})")
    if share > 0.01:
        print("TOO MANY UNLABELLED ROWS: more than 1% of in-season rows have no st-1 label")
        return 2
    prov["rows"] = {"event_model_rows": n_all, "in_season": int(seas.sum()), "outside_season_dropped": int((~seas).sum()),
                    "in_season_unlabelled": int(unl.sum())}
    labelled = df[df["stype"].notna()].copy()

    sums = labelled.groupby("stype")["resort_id"].size()
    print("type frequency among the scored rows (all rows, leads 1-7): " + ", ".join(f"{k} {v / len(labelled):.1%}" for k, v in sums.sort_values(ascending=False).items()))

    folds = {"A": ("train", "test"), "B": ("test", "train")}
    winter_name = {"train": "2024-25", "test": "2025-26"}
    res: dict = {"A": {}, "B": {}}
    insuff: dict = {}
    # --- sample size per winter (INSUFFICIENT rule): 10 mm, leads 1-3
    for sp in ("train", "test"):
        x = labelled[(labelled["split"] == sp) & (labelled["lead"] <= 3)]
        o = x[x["obs"] >= 10.0]
        insuff[winter_name[sp]] = {"events_days": int(o.drop_duplicates(["resort_id", "local_date"]).shape[0]), "events_rows": int(len(o)),
                                   "weeks_with_event": int(o["week"].nunique())}
    short = [w for w, v in insuff.items() if v["events_days"] < INSUFF_EVENTS or v["weeks_with_event"] < INSUFF_WEEKS]
    print("\nSAMPLE SIZE at 10 mm, leads 1-3 (INSUFFICIENT if either winter has < 150 events or < 12 weekly blocks with an event):")
    for w, v in insuff.items():
        print(f"  {w}: {v['events_days']} distinct resort-day events ({v['events_rows']} resort-day-lead rows), {v['weeks_with_event']} weeks with an event")
    insufficient = bool(short)

    for fold, (fit_s, jud_s) in folds.items():
        full_fit = df[df["split"] == fit_s]                 # event_model's rows (labelled or not): method 2 is fit on all of them
        full_jud = df[df["split"] == jud_s]
        for t in THR:
            mdl = em.fit_event(full_fit.drop(columns=[c for c in ("stype", "cls", "thermal", "storm_type_pw") if c in full_fit]), t)
            pf, _ = em.apply_event(full_fit, mdl, t)
            pj, _ = em.apply_event(full_jud, mdl, t)
            F = full_fit.assign(p2=pf); J = full_jud.assign(p2=pj)
            for lo, hi in GROUPS:
                key = f"{t:g}|{lo}-{hi}"
                leads = sorted(F[(F["lead"] >= lo) & (F["lead"] <= hi)]["lead"].unique().tolist())
                cache: dict = {}
                fitg = F[(F["lead"] >= lo) & (F["lead"] <= hi)]
                judg = J[(J["lead"] >= lo) & (J["lead"] <= hi)]

                def go(lab_fit_j) -> dict:
                    fg = fitg.drop(columns="stype").join(lab_fit_j[0], how="inner")
                    jg = judg.drop(columns="stype").join(lab_fit_j[1], how="inner")
                    fg, jg = fg[fg["stype"].notna()], jg[jg["stype"].notna()]
                    return run_cell(fg, jg, t, leads, cache), jg
                # actual labels
                def labs(l):
                    m = l.set_index(["resort_id", "local_date"])["stype"]
                    return (pd.Series(m.reindex(pd.MultiIndex.from_frame(fitg[["resort_id", "local_date"]])).to_numpy(), index=fitg.index, name="stype").to_frame(),
                            pd.Series(m.reindex(pd.MultiIndex.from_frame(judg[["resort_id", "local_date"]])).to_numpy(), index=judg.index, name="stype").to_frame())
                lab_u = lab[["resort_id", "local_date", "stype"]]
                actual, jg = go(labs(lab_u))
                jx = jg.loc[actual["jud_index"]]
                cellres = {"rows": int(len(jx)), "events_rows": int((jx["obs"] >= t).sum()),
                           "events_days": int(jx[jx["obs"] >= t].drop_duplicates(["resort_id", "local_date"]).shape[0]),
                           "weeks_with_event": int(jx[jx["obs"] >= t]["week"].nunique()), "info": actual["info"]}
                for kind in ("v1", "res"):
                    l0, l1 = actual[kind]
                    cellres[kind] = boot_ls(l0, l1, jx["week"].to_numpy())
                    cellres[kind]["placebo"] = {}
                for k in PLACEBO_K:
                    pb, _ = go(labs(shift_labels(lab_u, k)))
                    for kind in ("v1", "res"):
                        cellres[kind]["placebo"][str(k)] = round(ls_point(*pb[kind]), 5)
                for kind in ("v1", "res"):
                    pv = list(cellres[kind]["placebo"].values())
                    cellres[kind]["placebo_max"] = max(pv); cellres[kind]["placebo_median"] = float(np.median(pv))
                    cellres[kind]["rank"] = 1 + sum(v >= cellres[kind]["ls"] for v in pv)     # 1 = best of 15
                res[fold][key] = cellres
            print(f"  fold {fold} {t:g} mm done ({time.time() - t_start:.0f} s)", flush=True)

    # --- verdicts
    def separates(kind: str, t: float, g: str = "1-3") -> tuple[bool, list[str]]:
        why = []
        for fold in ("A", "B"):
            c = res[fold][f"{t:g}|{g}"][kind]
            if c["ls"] < LS_MIN:
                why.append(f"fold {fold}: LS {c['ls']:+.4f} < +{LS_MIN}")
            if not c["lo90"] > 0:
                why.append(f"fold {fold}: 90% range [{c['lo90']:+.4f}, {c['hi90']:+.4f}] not wholly above 0")
            if not c["ls"] > c["placebo_max"]:
                why.append(f"fold {fold}: LS not above all 14 placebo values (best placebo {c['placebo_max']:+.4f})")
        return not why, why

    print("\nRESULTS: log-loss skill LS = 1 - LL(with flow terms)/LL(without) on the judged winter; 90% weekly-block bootstrap; placebo = labels shifted 2-8 weeks either way")
    for kind, name in (("res", "RESIDUAL test (decides)"), ("v1", "v1 test (reported)")):
        print(f"\n{name}")
        for fold in ("A", "B"):
            lab_f = {"A": "fit 2024-25 -> judge 2025-26", "B": "fit 2025-26 -> judge 2024-25"}[fold]
            for t in THR:
                for lo, hi in GROUPS:
                    c = res[fold][f"{t:g}|{lo}-{hi}"]
                    r = c[kind]
                    print(f"  fold {fold} ({lab_f}) {t:>4g} mm leads {lo}-{hi}: LS {r['ls']:+.4f} [{r['lo90']:+.4f} to {r['hi90']:+.4f}]  "
                          f"LL {r['ll0']:.4f} -> {r['ll1']:.4f}  placebo max {r['placebo_max']:+.4f} median {r['placebo_median']:+.4f}, "
                          f"actual rank {r['rank']} of 15  | events {c['events_days']} days / {c['events_rows']} rows, {c['weeks_with_event']} weeks with an event "
                          f"({r['weeks']} weeks), terms: {c['info']['type_terms']} type, {c['info']['cell_terms']} region x type")
    verdict = {"per_threshold": {}, "v1_per_threshold": {}}
    for t in THR:
        s, why = separates("res", t)
        sv, whyv = separates("v1", t)
        verdict["per_threshold"][f"{t:g}"] = {"separates": s, "why_not": why}
        verdict["v1_per_threshold"][f"{t:g}"] = {"separates": sv, "why_not": whyv}
    verdict["insufficient_10mm"] = insufficient
    verdict["insufficient_detail"] = insuff
    s25, s10 = verdict["per_threshold"]["2.5"]["separates"], verdict["per_threshold"]["10"]["separates"]
    stat25 = "SEPARATES" if s25 else "NO SEPARATION"
    stat10 = "INSUFFICIENT" if insufficient else ("SEPARATES" if s10 else "NO SEPARATION")
    stat10_note = ""
    if insufficient:
        stat10_note = (f" (winters short: {', '.join(short)}; wait for 2026-27 and re-run this spec unchanged with three winters; "
                       f"the residual test {'would have separated' if s10 else 'would not have separated'} at 10 mm but is not decisive)")
    sep10 = s10 and not insufficient
    if not s25 and not sep10:
        overall = "STOP (residual test does not separate at 2.5 mm; 10 mm INSUFFICIENT, not a fail)" if insufficient else "STOP (residual test does not separate at either threshold)"
    else:
        overall = ("STAGE 1 PASSED at " + ("2.5 mm and 10 mm" if s25 and sep10 else "2.5 mm only" if s25 else "10 mm only")
                   + ("; 10 mm INSUFFICIENT, recorded as no evidence" if s25 and insufficient else "")
                   + ("; the 10 mm answer is recorded as 'no evidence'" if s25 and not sep10 and not insufficient else "")
                   + ". Brian decides on stage 2")
    v1_only = [f"{t:g}" for t in THR if verdict["v1_per_threshold"][f"{t:g}"]["separates"] and not verdict["per_threshold"][f"{t:g}"]["separates"]]
    verdict["overall"] = overall
    verdict["v1_separates_but_residual_not"] = v1_only
    print("\nSTAGE 1 VERDICT (spec 2)")
    print(f"  2.5 mm: residual test {stat25}" + ("" if s25 else " - " + "; ".join(verdict["per_threshold"]["2.5"]["why_not"])))
    print(f"  10 mm:  {stat10}" + (stat10_note if insufficient else ("" if s10 else " - " + "; ".join(verdict["per_threshold"]["10"]["why_not"]))))
    if v1_only:
        print(f"  note: the v1 test separates at {', '.join(v1_only)} mm while the residual test does not: the event model already carries the flow information")
    print(f"  OVERALL: {overall}")

    # --- descriptive (not deciding)
    desc = {"v1_by_type": describe_v1(labelled, "stype", False), "v1_by_region_type": describe_v1(labelled, "stype", True)}
    if "storm_type_pw" in labelled and labelled["storm_type_pw"].notna().any():
        desc["v1_by_type_pw"] = describe_v1(labelled[labelled["storm_type_pw"].notna()], "storm_type_pw", False)
        both = labelled[labelled["storm_type_pw"].notna()]
        desc["pw_class_agreement"] = round(float((both["stype"].str.split("_").str[0] == both["storm_type_pw"].str.split("_").str[0]).mean()), 3)
    print("\nDESCRIPTIVE (not deciding): blend-v1 POD / FAR / frequency bias by storm type, both winters pooled, leads 1-3")
    for t in THR:
        print(f"  {t:g} mm:")
        for r in sorted((r for r in desc["v1_by_type"] if r["thr"] == t and r["leads"] == "1-3"), key=lambda r: -r["events_days"]):
            print(f"    {r['key'][0]:12} rows {r['rows']:6d} events {r['events_days']:5d} days ({r['events_rows']:5d} rows)  POD {r['pod']:.2f} FAR {r['far']:.2f} bias {r['bias']:.2f}")
    print("  region x type cells with >= 15 event-days (top 25 by events at 2.5 mm, leads 1-3; the rest in the json):")
    rt = sorted((r for r in desc["v1_by_region_type"] if r["thr"] == 2.5 and r["leads"] == "1-3"), key=lambda r: -r["events_days"])[:25]
    for r in rt:
        print(f"    {r['key'][0]:16} {r['key'][1]:12} events {r['events_days']:5d} days  POD {r['pod']:.2f} FAR {r['far']:.2f} bias {r['bias']:.2f}")
    if "pw_class_agreement" in desc:
        print(f"  precipitation-weighted variant: class agrees with the plain-mean class on {desc['pw_class_agreement']:.1%} of days (descriptive only; cannot rescue a failed gate)")
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    (out / "storm-type-report.json").write_text(json.dumps({"provenance": prov, "results": res, "verdict": verdict, "descriptive": desc},
                                                           indent=1, default=lambda o: o.item() if hasattr(o, "item") else str(o)) + "\n")
    print(f"\nreport written ({time.time() - t_start:.0f} s)")
    return 0


# ------------------------------------------------------------------------------------------------ stage 1F (addendum F)
# Addendum: docs/storm-type-spec-2026-11-30-addendum-forecast-flow.md (commit 6b85c0d). Labels `st-1f` = flow of the ONE ECMWF HRES run chosen by
# hres_flow.flow_run_for(); both folds train and judge on the labels at the row's own lead (C2); thermal split from ERA5 (C3); counting and
# placebo per (resort, lead) series (C4). Decision: PASS-F / FAIL-F / INSUFFICIENT at 10 mm, leads 1-3, residual test, both folds.
# Readings written before any forecast-flow data (the most conservative where the addendum was ambiguous):
#   * `agree` takes blend.json as a fifth argument: "rows the blend forecasts >= 2.5 mm" needs it and the row set is event_model's.
#   * INSUFFICIENT is evaluated first (as in stage 1): when either winter is short the verdict line is INSUFFICIENT and the would-be PASS/FAIL
#     is printed beside it as information.
#   * The regression check re-runs stage1() unchanged on the stage-1 inputs and compares every residual and v1 cell with the numbers printed
#     in run 46502121724 (4 decimals); one difference stops the run (exit 3) before any forecast label is read.
#   * Placebo, bootstrap and event rules are exactly stage 1's; the placebo is run on the st-1f labels only (the ERA5 labels get a point
#     estimate and a bootstrap range on the same rows, no placebo).
ADDENDUM_COMMIT = "6b85c0d"
LABEL_VERSION_F = "st-1f"
REF_RUN = "46502121724"
REF_PAIRS_SHA = "bf3cfa139bf76afc78286b4a47581416b52e647bab6f1205fa1fa9cc44445c3a"
REF_BLEND_SHA = "b1393bcfb161b5c198b9f42e1ed13b700709b2d85c11d8acd6b2fb0ab437947d"
REF_FLOW_SHA = "f4bb6b98941a89b967d2cada4c3f2533c436b403b51b148a9f602e242bba782c"
# run 46502121724 as printed: key "fold|threshold|leads|kind" -> [LS, lo90, hi90, placebo max, rank of 15, event days, event rows]
REF_STAGE1 = {
    "A|2.5|1-3|res": [0.0007, -0.01, 0.0109, 0.0046, 2, 1302, 3906],
    "A|2.5|4-7|res": [0.0201, 0.0023, 0.0375, 0.0037, 1, 1302, 5099],
    "A|10|1-3|res": [0.0164, 0.0016, 0.0312, 0.0055, 1, 559, 1677],
    "A|10|4-7|res": [0.0474, 0.0233, 0.0733, 0.0019, 1, 559, 2187],
    "B|2.5|1-3|res": [0.0015, -0.0045, 0.0081, 0.0097, 3, 1799, 5397],
    "B|2.5|4-7|res": [0.0147, -0.0016, 0.032, 0.0079, 1, 1799, 7196],
    "B|10|1-3|res": [0.0186, 0.0004, 0.0385, 0.0021, 1, 707, 2121],
    "B|10|4-7|res": [0.0543, 0.025, 0.0863, 0.0031, 1, 707, 2828],
    "A|2.5|1-3|v1": [0.029, 0.01, 0.0481, 0.0068, 1, 1302, 3906],
    "A|2.5|4-7|v1": [0.053, 0.0348, 0.0699, 0.0025, 1, 1302, 5099],
    "A|10|1-3|v1": [0.0188, 0.0003, 0.0381, 0.0053, 1, 559, 1677],
    "A|10|4-7|v1": [0.0554, 0.0274, 0.0837, 0.0022, 1, 559, 2187],
    "B|2.5|1-3|v1": [0.0232, 0.0035, 0.0446, 0.0103, 1, 1799, 5397],
    "B|2.5|4-7|v1": [0.0417, 0.0187, 0.0658, 0.0092, 1, 1799, 7196],
    "B|10|1-3|v1": [0.0112, -0.0143, 0.035, -0.0018, 1, 707, 2121],
    "B|10|4-7|v1": [0.0414, 0.0016, 0.0818, -0.0001, 1, 707, 2828],
}
AGREE_CLASSES = CLASSES


def load_label_table(path: str, cols: list[str], lead: bool = False) -> pd.DataFrame:
    import duckdb
    con = duckdb.connect()
    have = {r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{path}')").fetchall()}
    need = {"resort_id", "local_date", "storm_type"} | ({"lead"} if lead else set())
    if not need <= have:
        raise SystemExit(f"{path} lacks columns {sorted(need - have)}")
    pick = [c for c in cols if c in have]
    d = con.execute(f"SELECT resort_id, CAST(local_date AS DATE) AS local_date{', CAST(lead AS INTEGER) AS lead' if lead else ''}, "
                    f"storm_type AS stype{''.join(', ' + c for c in pick)} FROM read_parquet('{path}')").df()
    d["local_date"] = pd.to_datetime(d["local_date"])
    return d


FLOW_COLS = ["cls", "thermal", "U", "V", "S", "D", "t700", "n_inst"]


def circ_err(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return np.abs(((a - b + 180.0) % 360.0) - 180.0)


def agreement_block(x: pd.DataFrame) -> dict:
    """HRES (suffix _f) vs ERA5 (suffix _e) on identical resort-day-lead rows: agreement, kappa, 6 x 6 confusion matrix (rows = ERA5 class,
    columns = HRES class), thermal agreement, RMSE of U and V, mean speed error, mean absolute circular direction error where both S >= 7.5."""
    n = len(x)
    if n == 0:
        return {"rows": 0}
    ce, cf = x["cls_e"].to_numpy(), x["cls_f"].to_numpy()
    conf = pd.crosstab(pd.Categorical(ce, AGREE_CLASSES), pd.Categorical(cf, AGREE_CLASSES), dropna=False).to_numpy()
    po = float((ce == cf).mean())
    pe = float(((conf.sum(1) / n) * (conf.sum(0) / n)).sum())
    both = (x["S_e"] >= LIGHT_MS) & (x["S_f"] >= LIGHT_MS)
    return {"rows": int(n), "agree": round(po, 4), "kappa": round((po - pe) / (1 - pe), 4) if pe < 1 else None,
            "thermal_agree": round(float((x["thermal_e"] == x["thermal_f"]).mean()), 4),
            "rmse_U": round(float(np.sqrt(((x["U_f"] - x["U_e"]) ** 2).mean())), 3), "rmse_V": round(float(np.sqrt(((x["V_f"] - x["V_e"]) ** 2).mean())), 3),
            "mean_speed_err": round(float((x["S_f"] - x["S_e"]).mean()), 3),
            "mean_abs_dir_err_deg": round(float(circ_err(x.loc[both, "D_f"].to_numpy(), x.loc[both, "D_e"].to_numpy()).mean()), 2) if both.any() else None,
            "dir_rows": int(both.sum()), "mean_t700_err_c": round(float((x["t700_f"] - x["t700_e"]).mean()), 3),
            "confusion": conf.tolist()}


def agree(st1: str, st1f: str, pairs: str, blend: str, out_dir: str) -> int:
    """Addendum 4: flow only, no snow outcome is scored. HRES class vs ERA5 class for the same resort-day, per lead 1-7 and per region, on all
    rows, rows the blend forecasts >= 2.5 mm and rows observed >= 10 mm (the last two only select rows)."""
    t0 = time.time()
    prov = {"pairs_sha256": sha256_of(pairs), "blend_sha256": sha256_of(blend), "flow_sha256": sha256_of(st1), "flowf_sha256": sha256_of(st1f),
            "spec_commit": SPEC_COMMIT, "addendum_commit": ADDENDUM_COMMIT, "code_commit": os.environ.get("GITHUB_SHA", "")}
    print("input: " + "; ".join(f"{k} {v}" for k, v in prov.items()))
    for env, key in (("EXPECT_PAIRS_SHA", "pairs_sha256"), ("EXPECT_FLOW_SHA", "flow_sha256"), ("EXPECT_FLOWF_SHA", "flowf_sha256")):
        want = os.environ.get(env, "").strip()
        if want and want != prov[key]:
            print(f"WRONG INPUT: {env} {want} is not {prov[key]}")
            return 2
    df = em.load(pairs, blend)
    df = df[df["split"].isin(["train", "test"])].drop_duplicates(["resort_id", "local_date", "lead"]).copy()
    e = load_label_table(st1, FLOW_COLS).rename(columns={c: f"{c}_e" for c in FLOW_COLS + ["stype"]})
    f = load_label_table(st1f, FLOW_COLS + ["run_fallback", "label_12h", "status"], lead=True).rename(columns={c: f"{c}_f" for c in FLOW_COLS + ["stype", "run_fallback", "label_12h", "status"]})
    x = df.merge(e, on=["resort_id", "local_date"], how="left").merge(f, on=["resort_id", "local_date", "lead"], how="left")
    seas = in_season(x["local_date"])
    ok = seas & x["cls_e"].notna() & x["cls_f"].notna()
    print(f"event_model rows {len(x)}; in season {int(seas.sum())}; with both an st-1 and an st-1f class {int(ok.sum())}; "
          f"in season without both {int((seas & ~ok).sum())} ({(seas & ~ok).sum() / max(seas.sum(), 1):.2%})")
    if (seas & ~ok).sum() / max(seas.sum(), 1) > 0.01:
        print("TOO MANY UNLABELLED ROWS: more than 1% of in-season rows lack an st-1 or st-1f label")
        return 2
    x = x[ok]
    subsets = {"all rows": x, "blend >= 2.5 mm": x[x["bl"] >= 2.5], "observed >= 10 mm": x[x["obs"] >= 10.0]}
    rep: dict = {"provenance": prov, "per_lead": {}, "per_region": {}, "fallback_rows": {}}
    for name, sub in subsets.items():
        rep["per_lead"][name] = {str(l): agreement_block(sub[sub["lead"] == l]) for l in range(1, 8)}
        rep["per_region"][name] = {f"{r}|{lo}-{hi}": agreement_block(sub[(sub["region"] == r) & (sub["lead"] >= lo) & (sub["lead"] <= hi)])
                                   for r in sorted(sub["region"].unique()) for lo, hi in GROUPS}
    for lo, hi in GROUPS:
        g = x[(x["lead"] >= lo) & (x["lead"] <= hi)]
        rep["fallback_rows"][f"{lo}-{hi}"] = {"rows": int(len(g)), "run_fallback": int(g["run_fallback_f"].fillna(False).astype(bool).sum()), "label_12h": int(g["label_12h_f"].fillna(False).astype(bool).sum())}
    print("\nAGREEMENT, HRES (forecast flow) vs ERA5 (analysed flow), same resort-day, flow only (no snow outcome used)")
    print("  class agreement = share of rows with the same one of 6 direction classes; kappa = Cohen's kappa; thermal = WARM/COLD agreement")
    print("  RMSE in m/s; speed err = mean(HRES - ERA5) of the 24 h mean instant speed; dir err = mean abs circular error (deg) where both S >= 7.5 m/s; T700 err = mean(HRES - ERA5) C")
    for name in subsets:
        print(f"\n  {name}:")
        print("    lead   rows  agree  kappa  thermal  RMSE_U  RMSE_V  spd_err  dir_err  T700_err")
        for l in range(1, 8):
            b = rep["per_lead"][name][str(l)]
            if b["rows"]:
                print(f"    {l:4d} {b['rows']:6d}  {b['agree']:.3f}  {b['kappa']:+.3f}  {b['thermal_agree']:.3f}  {b['rmse_U']:6.2f}  {b['rmse_V']:6.2f}  {b['mean_speed_err']:+7.2f}  "
                      f"{b['mean_abs_dir_err_deg'] if b['mean_abs_dir_err_deg'] is not None else float('nan'):7.1f}  {b['mean_t700_err_c']:+8.2f}")
    print("\n  confusion matrices, all rows (rows = ERA5 class, columns = HRES class; order " + " ".join(AGREE_CLASSES) + "), leads 1, 3, 5, 7:")
    for l in (1, 3, 5, 7):
        b = rep["per_lead"]["all rows"][str(l)]
        print(f"    lead {l}:")
        for c, row in zip(AGREE_CLASSES, b["confusion"]):
            print(f"      {c:6} " + " ".join(f"{v:6d}" for v in row))
    print("\n  per region (all rows), agreement / kappa, leads 1-3 and 4-7:")
    for r in sorted(x["region"].unique()):
        a, b = rep["per_region"]["all rows"][f"{r}|1-3"], rep["per_region"]["all rows"][f"{r}|4-7"]
        print(f"    {r:16} 1-3: {a['rows']:6d} rows agree {a.get('agree', float('nan')):.3f} kappa {a.get('kappa') or float('nan'):+.3f}   "
              f"4-7: {b['rows']:6d} rows agree {b.get('agree', float('nan')):.3f} kappa {b.get('kappa') or float('nan'):+.3f}")
    print("\n  fallback rows in the row set (run_fallback = the 12z run 12 h older; label_12h = 00 and 12 UTC instants only): " +
          "; ".join(f"leads {k}: {v['run_fallback']} / {v['label_12h']} of {v['rows']}" for k, v in rep["fallback_rows"].items()))
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    (out / "storm-type-agree.json").write_text(json.dumps(rep, indent=1, default=lambda o: o.item() if hasattr(o, "item") else str(o)) + "\n")
    print(f"\nreport written ({time.time() - t0:.0f} s)")
    return 0


def regression_stage1(pairs: str, blend: str, st1: str, work: Path) -> tuple[bool, list[str], dict]:
    """Re-run stage1() unchanged (output captured) and compare every cell with the numbers printed by run 46502121724."""
    import contextlib
    import io
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = stage1(pairs, blend, st1, str(work))
    if rc != 0:
        return False, [f"stage1() returned {rc}"] + buf.getvalue().splitlines()[-3:], {}
    rep = json.loads((work / "storm-type-report.json").read_text())
    bad, n = [], 0
    for key, ref in REF_STAGE1.items():
        fold, t, g, kind = key.split("|")
        c = rep["results"][fold][f"{t}|{g}"]
        r = c[kind]
        got = [r["ls"], r["lo90"], r["hi90"], r["placebo_max"], r["rank"], c["events_days"], c["events_rows"]]
        for name, a, b in zip(("LS", "lo90", "hi90", "placebo_max", "rank", "event_days", "event_rows"), got, ref):
            n += 1
            if abs(float(a) - float(b)) > 6e-5:
                bad.append(f"{key} {name}: got {a}, run {REF_RUN} printed {b}")
    return not bad, bad, {"values_compared": n, "cells": len(REF_STAGE1)}


def stage1f(pairs: str, blend: str, st1: str, out_dir: str, st1f: str, strict_ref: bool = True) -> int:
    t_start = time.time()
    prov = {"pairs_sha256": sha256_of(pairs), "pairs_bytes": os.path.getsize(pairs), "blend_sha256": sha256_of(blend), "flow_sha256": sha256_of(st1),
            "flowf_sha256": sha256_of(st1f), "flowf_bytes": os.path.getsize(st1f), "spec_commit": SPEC_COMMIT, "addendum_commit": ADDENDUM_COMMIT,
            "label_version": LABEL_VERSION, "label_version_f": LABEL_VERSION_F, "code_commit": os.environ.get("GITHUB_SHA", ""),
            "script": "scripts/model/storm_type.py stage1 --flow-source hres"}
    print(f"input: pairs sha256 {prov['pairs_sha256']} ({prov['pairs_bytes']:,} bytes); blend.json sha256 {prov['blend_sha256']}; st-1 sha256 {prov['flow_sha256']}; "
          f"st-1f sha256 {prov['flowf_sha256']} ({prov['flowf_bytes']:,} bytes); spec commit {SPEC_COMMIT}; addendum commit {ADDENDUM_COMMIT}")
    for env, key, name in (("EXPECT_PAIRS_SHA", "pairs_sha256", "pairs"), ("EXPECT_FLOW_SHA", "flow_sha256", "st-1"), ("EXPECT_FLOWF_SHA", "flowf_sha256", "st-1f")):
        want = os.environ.get(env, "").strip()
        if want and want != prov[key]:
            print(f"WRONG INPUT: {name} sha256 {prov[key]} is not the expected {want}")
            return 2
    out = Path(out_dir); out.mkdir(parents=True, exist_ok=True)
    # --- regression: the ERA5 path must reproduce run 46502121724 exactly, or the run stops
    same = (prov["pairs_sha256"], prov["blend_sha256"], prov["flow_sha256"]) == (REF_PAIRS_SHA, REF_BLEND_SHA, REF_FLOW_SHA)
    if strict_ref and not same:
        print(f"WRONG INPUT: stage 1F must run on the inputs of stage 1 run {REF_RUN} (pairs {REF_PAIRS_SHA[:16]}, blend {REF_BLEND_SHA[:16]}, st-1 {REF_FLOW_SHA[:16]})")
        return 2
    if same:
        ok, bad, how = regression_stage1(pairs, blend, st1, out / "regression")
        if not ok:
            print(f"REGRESSION FAILED: the st-1 path does not reproduce run {REF_RUN}; the run stops.\n  " + "\n  ".join(bad[:20]))
            return 3
        print(f"REGRESSION OK: the st-1 path reproduces run {REF_RUN} exactly ({how['values_compared']} values in {how['cells']} cells: LS, 90% range, placebo max, rank, event counts)")
        prov["regression"] = {"run": REF_RUN, "reproduced": True, **how}
    else:
        print("regression check skipped: inputs are not those of run " + REF_RUN + " (synthetic test)")
        prov["regression"] = {"run": REF_RUN, "reproduced": None, "note": "skipped, inputs differ"}

    df = em.load(pairs, blend)
    if df.empty or not {"train", "test"} <= set(df["split"]):
        print("NO DATA: need both the 2024-25 and 2025-26 winters")
        return 2
    df = df[df["split"].isin(["train", "test"])].copy()
    e = load_label_table(st1, [])
    f = load_label_table(st1f, ["run_fallback", "label_12h", "status"], lead=True)
    if f["stype"].notna().sum() == 0:
        print("NO LABELS: st-1f has no labelled resort-day-lead")
        return 2
    n_all = len(df)
    df = df.merge(e[["resort_id", "local_date", "stype"]].rename(columns={"stype": "stype_e"}), on=["resort_id", "local_date"], how="left") \
           .merge(f[["resort_id", "local_date", "lead", "stype", "run_fallback", "label_12h"]].rename(columns={"stype": "stype_f"}),
                  on=["resort_id", "local_date", "lead"], how="left")
    seas = in_season(df["local_date"])
    inset = df["stype_e"].notna() & df["stype_f"].notna()
    unl = seas & ~inset
    share = float(unl.sum() / max(seas.sum(), 1))
    print(f"event_model rows (both winters, all three models present): {n_all}; in Nov-Apr: {int(seas.sum())}; with both an st-1 and an st-1f label (the 1F row set): "
          f"{int((seas & inset).sum())}; in season without both: {int(unl.sum())} ({share:.2%})")
    if share > 0.01:
        print("TOO MANY UNLABELLED ROWS: more than 1% of in-season rows lack an st-1 or st-1f label")
        return 2
    df["inset"] = inset & seas
    rs = df[df["inset"]]
    fb = {f"{lo}-{hi}": {"rows": int(((rs["lead"] >= lo) & (rs["lead"] <= hi)).sum()),
                         "run_fallback": int(rs[(rs["lead"] >= lo) & (rs["lead"] <= hi)]["run_fallback"].fillna(False).astype(bool).sum()),
                         "label_12h": int(rs[(rs["lead"] >= lo) & (rs["lead"] <= hi)]["label_12h"].fillna(False).astype(bool).sum())} for lo, hi in GROUPS}
    fb_share = (sum(v["run_fallback"] + v["label_12h"] for v in fb.values())) / max(len(rs), 1)
    print(f"fallback rows in the 1F row set: " + "; ".join(f"leads {k}: run_fallback {v['run_fallback']}, label_12h {v['label_12h']} of {v['rows']}" for k, v in fb.items())
          + f" ({fb_share:.2%} of rows)" + ("  WARNING: fallbacks above 2% of rows" if fb_share > 0.02 else ""))
    prov["rows"] = {"event_model_rows": n_all, "in_season": int(seas.sum()), "row_set_1f": int(df["inset"].sum()), "in_season_without_both": int(unl.sum()), "fallbacks": fb}

    winter_name = {"train": "2024-25", "test": "2025-26"}
    insuff = {}
    for sp in ("train", "test"):
        x = df[df["inset"] & (df["split"] == sp) & (df["lead"] <= 3)]
        o = x[x["obs"] >= 10.0]
        insuff[winter_name[sp]] = {"events_days": int(o.drop_duplicates(["resort_id", "local_date"]).shape[0]), "events_rows": int(len(o)),
                                   "weeks_with_event": int(o["week"].nunique())}
    short = [w for w, v in insuff.items() if v["events_days"] < INSUFF_EVENTS or v["weeks_with_event"] < INSUFF_WEEKS]
    print("\nSAMPLE SIZE at 10 mm, leads 1-3, on the 1F row set (INSUFFICIENT if either winter has < 150 distinct event resort-days or < 12 weekly blocks with an event):")
    for w, v in insuff.items():
        print(f"  {w}: {v['events_days']} distinct resort-day events ({v['events_rows']} resort-day-lead rows), {v['weeks_with_event']} weeks with an event")
    insufficient = bool(short)

    lab_e_tab = e.set_index(["resort_id", "local_date"])["stype"]
    lab_f_full = f[["resort_id", "local_date", "lead", "stype"]]
    shifted = {k: shift_labels(lab_f_full, k, extra=("lead",)).set_index(["resort_id", "local_date", "lead"])["stype"] for k in PLACEBO_K}

    def lab_f_of(tab: pd.Series, rows: pd.DataFrame) -> np.ndarray:
        return tab.reindex(pd.MultiIndex.from_frame(rows[["resort_id", "local_date", "lead"]])).to_numpy()

    folds = {"A": ("train", "test"), "B": ("test", "train")}
    res: dict = {"A": {}, "B": {}}
    drop_cols = [c for c in ("stype", "stype_e", "stype_f", "cls", "thermal", "storm_type_pw", "run_fallback", "label_12h", "inset") if c in df]
    for fold, (fit_s, jud_s) in folds.items():
        full_fit, full_jud = df[df["split"] == fit_s], df[df["split"] == jud_s]
        for t in THR:
            mdl = em.fit_event(full_fit.drop(columns=drop_cols), t)
            pf, _ = em.apply_event(full_fit, mdl, t)
            pj, _ = em.apply_event(full_jud, mdl, t)
            F = full_fit.assign(p2=pf); J = full_jud.assign(p2=pj)
            for lo, hi in GROUPS:
                key = f"{t:g}|{lo}-{hi}"
                fitg = F[(F["lead"] >= lo) & (F["lead"] <= hi) & F["inset"]]
                judg = J[(J["lead"] >= lo) & (J["lead"] <= hi) & J["inset"]]
                leads = sorted(fitg["lead"].unique().tolist())
                cache: dict = {}

                def go(fit_lab, jud_lab):
                    fg = fitg.assign(stype=np.asarray(fit_lab, dtype=object)); jg = judg.assign(stype=np.asarray(jud_lab, dtype=object))
                    fg, jg = fg[fg["stype"].notna()], jg[jg["stype"].notna()]
                    return run_cell(fg, jg, t, leads, cache), jg
                actual_f, jg = go(fitg["stype_f"].to_numpy(), judg["stype_f"].to_numpy())
                jx = jg.loc[actual_f["jud_index"]]
                cell = {"rows": int(len(jx)), "events_rows": int((jx["obs"] >= t).sum()),
                        "events_days": int(jx[jx["obs"] >= t].drop_duplicates(["resort_id", "local_date"]).shape[0]),
                        "weeks_with_event": int(jx[jx["obs"] >= t]["week"].nunique()), "info": actual_f["info"]}
                actual_e, jge = go(fitg["stype_e"].to_numpy(), judg["stype_e"].to_numpy())
                actual_pp, jgp = go(fitg["stype_e"].to_numpy(), judg["stype_f"].to_numpy())      # perfect prog: fit on ERA5 labels, judged on forecast labels
                jxe, jxp = jge.loc[actual_e["jud_index"]], jgp.loc[actual_pp["jud_index"]]
                for kind in ("v1", "res"):
                    cell[kind] = boot_ls(*actual_f[kind], jx["week"].to_numpy()); cell[kind]["placebo"] = {}
                    cell[kind + "_era5"] = boot_ls(*actual_e[kind], jxe["week"].to_numpy())
                    cell[kind + "_perfect_prog"] = boot_ls(*actual_pp[kind], jxp["week"].to_numpy())
                    le, lf = cell[kind + "_era5"]["ls"], cell[kind]["ls"]
                    cell[kind]["hindsight_share"] = round(1 - lf / le, 4) if le > 0 else None
                for k in PLACEBO_K:
                    pb, _ = go(lab_f_of(shifted[k], fitg), lab_f_of(shifted[k], judg))
                    for kind in ("v1", "res"):
                        cell[kind]["placebo"][str(k)] = round(ls_point(*pb[kind]), 5)
                for kind in ("v1", "res"):
                    pv = list(cell[kind]["placebo"].values())
                    cell[kind]["placebo_max"] = max(pv); cell[kind]["placebo_median"] = float(np.median(pv))
                    cell[kind]["rank"] = 1 + sum(v >= cell[kind]["ls"] for v in pv)
                res[fold][key] = cell
            print(f"  fold {fold} {t:g} mm done ({time.time() - t_start:.0f} s)", flush=True)

    def passes(kind: str, t: float, g: str = "1-3") -> tuple[bool, list[str]]:
        why = []
        for fold in ("A", "B"):
            c = res[fold][f"{t:g}|{g}"][kind]
            if c["ls"] < LS_MIN:
                why.append(f"fold {fold}: LS {c['ls']:+.4f} < +{LS_MIN}")
            if not c["lo90"] > 0:
                why.append(f"fold {fold}: 90% range [{c['lo90']:+.4f}, {c['hi90']:+.4f}] not wholly above 0")
            if not c["ls"] > c["placebo_max"]:
                why.append(f"fold {fold}: LS not above all 14 placebo values (best placebo {c['placebo_max']:+.4f})")
        return not why, why

    print("\nSTAGE 1F RESULTS: LS = 1 - LL(with st-1f flow terms)/LL(without) on the judged winter; both folds train and judge on forecast labels at the row's own lead; "
          "90% weekly-block bootstrap; placebo = each (resort, lead) label series shifted 2-8 weeks either way")
    for kind, name in (("res", "RESIDUAL test (decides)"), ("v1", "v1 test (reported)")):
        print(f"\n{name}, forecast flow (st-1f)")
        for fold in ("A", "B"):
            lab_f = {"A": "fit 2024-25 -> judge 2025-26", "B": "fit 2025-26 -> judge 2024-25"}[fold]
            for t in THR:
                for lo, hi in GROUPS:
                    c = res[fold][f"{t:g}|{lo}-{hi}"]
                    r = c[kind]
                    print(f"  fold {fold} ({lab_f}) {t:>4g} mm leads {lo}-{hi}: LS {r['ls']:+.4f} [{r['lo90']:+.4f} to {r['hi90']:+.4f}]  "
                          f"LL {r['ll0']:.4f} -> {r['ll1']:.4f}  placebo max {r['placebo_max']:+.4f} median {r['placebo_median']:+.4f}, actual rank {r['rank']} of 15  | "
                          f"events {c['events_days']} days / {c['events_rows']} rows, {c['weeks_with_event']} weeks with an event ({r['weeks']} weeks), "
                          f"terms: {c['info']['type_terms']} type, {c['info']['cell_terms']} region x type")
    print("\nHINDSIGHT DECOMPOSITION on identical rows and code: residual-test LS with ERA5 labels (st-1, same at every lead) vs forecast labels (st-1f); share = 1 - LS_F / LS_ERA5 (when LS_ERA5 > 0)")
    print("  fold thr   leads    LS_ERA5 [90% range]            LS_F [90% range]               hindsight share | perfect-prog (fit ERA5, judge st-1f) LS | v1: ERA5 / F / share")
    for fold in ("A", "B"):
        for t in THR:
            for lo, hi in GROUPS:
                c = res[fold][f"{t:g}|{lo}-{hi}"]
                r, re_, rp, v, ve = c["res"], c["res_era5"], c["res_perfect_prog"], c["v1"], c["v1_era5"]
                hs = r["hindsight_share"]
                hv = v["hindsight_share"]
                print(f"  {fold}  {t:>4g} mm  {lo}-{hi}   {re_['ls']:+.4f} [{re_['lo90']:+.4f} to {re_['hi90']:+.4f}]   {r['ls']:+.4f} [{r['lo90']:+.4f} to {r['hi90']:+.4f}]   "
                      f"{('%.0f%%' % (100 * hs)) if hs is not None else 'n/a (LS_ERA5 <= 0)':>8}   | {rp['ls']:+.4f} [{rp['lo90']:+.4f} to {rp['hi90']:+.4f}] | "
                      f"{ve['ls']:+.4f} / {v['ls']:+.4f} / {('%.0f%%' % (100 * hv)) if hv is not None else 'n/a'}")
    verdict = {"per_threshold": {}, "v1_per_threshold": {}}
    for t in THR:
        s, why = passes("res", t)
        sv, whyv = passes("v1", t)
        verdict["per_threshold"][f"{t:g}"] = {"passes": s, "why_not": why}
        verdict["v1_per_threshold"][f"{t:g}"] = {"passes": sv, "why_not": whyv}
    p10 = verdict["per_threshold"]["10"]["passes"]
    verdict["insufficient_10mm"] = insufficient
    verdict["insufficient_detail"] = insuff
    if insufficient:
        overall = f"INSUFFICIENT (winters short: {', '.join(short)}; re-run unchanged when 2026-27 ends; on the numbers the rule would give {'PASS-F' if p10 else 'FAIL-F'}, not decisive)"
    else:
        overall = "PASS-F" if p10 else "FAIL-F"
    verdict["overall"] = overall
    verdict["note_25mm"] = f"2.5 mm leads 1-3 residual test {'passes' if verdict['per_threshold']['2.5']['passes'] else 'does not pass'} the same bar (reported, cannot open stage 2)"
    print("\nSTAGE 1F VERDICT (addendum 3): residual test, 10 mm, leads 1-3, BOTH folds: LS >= +0.010, 90% range wholly above 0, LS above all 14 placebo values")
    print(f"  10 mm leads 1-3: {overall}" + ("" if p10 else " - " + "; ".join(verdict["per_threshold"]["10"]["why_not"])))
    print(f"  2.5 mm leads 1-3 (reported, not deciding): {'meets' if verdict['per_threshold']['2.5']['passes'] else 'does not meet'} the same bar"
          + ("" if verdict["per_threshold"]["2.5"]["passes"] else " - " + "; ".join(verdict["per_threshold"]["2.5"]["why_not"])))
    for g in ("4-7",):
        for t in THR:
            ok_, why_ = passes("res", t, g)
            print(f"  {t:g} mm leads {g} (reported, not deciding): {'meets' if ok_ else 'does not meet'} the same bar" + ("" if ok_ else " - " + "; ".join(why_)))
    print(f"  OVERALL: {overall}")
    (out / "storm-type-report-1f.json").write_text(json.dumps({"provenance": prov, "results": res, "verdict": verdict}, indent=1,
                                                              default=lambda o: o.item() if hasattr(o, "item") else str(o)) + "\n")
    print(f"\nreport written ({time.time() - t_start:.0f} s)")
    return 0


# ------------------------------------------------------------------------------------------------ forecast-flow probe
def probe_forecast_flow() -> int:
    """Spec 3 step 0: does Open-Meteo Previous Runs serve 700 hPa wind speed / direction / temperature, previous_day1..7, for the
    three models back to 2024-11? Prints only. Network failure = nonzero exit; an HTTP 400 is an answer (not served)."""
    import urllib.error
    import urllib.parse
    import urllib.request
    resorts = json.loads((Path(__file__).resolve().parents[2] / "src/data/resorts.json").read_text())["resorts"]
    alta = next(r for r in resorts if r["id"] == "alta")
    lat, lon = (alta.get("latlon") or alta.get("nws"))
    models = {"ecmwf_ifs025": ["ecmwf_ifs025"], "gfs_seamless": ["gfs_seamless"], "gem_seamless": ["gem_seamless", "cmc_gem_seamless"]}
    stems = ["wind_speed_700hPa", "wind_direction_700hPa", "temperature_700hPa"]
    windows = ["2024-11-01", "2025-02-01", "2025-11-15", "2026-11-15"]
    days = (1, 7)     # one variable per request (the combined days 1-7 request was rejected whole); the extremes of the lead range
    avail: dict = {}
    errors: dict = {}
    net_fail = 0

    def fetch(model_id: str, start: str, var: str) -> tuple[int, dict | str]:
        end = (pd.Timestamp(start) + pd.Timedelta(days=6)).strftime("%Y-%m-%d")
        q = urllib.parse.urlencode({"latitude": lat, "longitude": lon, "hourly": var,
                                    "models": model_id, "start_date": start, "end_date": end, "wind_speed_unit": "ms", "timezone": "UTC"})
        url = f"https://previous-runs-api.open-meteo.com/v1/forecast?{q}"
        for attempt in range(4):
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "storm-type-probe"}), timeout=60) as r:
                    return r.status, json.loads(r.read())
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", "replace")[:600]
                if e.code == 429 and attempt < 3:
                    time.sleep(30 * (attempt + 1)); continue
                return e.code, body
            except Exception as e:  # noqa: BLE001 - loud: counted and reported
                if attempt == 3:
                    return -1, f"{type(e).__name__}: {e}"
                time.sleep(5)
        return -1, "retries exhausted"

    for model, ids in models.items():
        for start in windows:
            for stem in stems:
                for n in days:
                    status, body = 0, ""
                    for mid in ids:
                        status, body = fetch(mid, start, f"{stem}_previous_day{n}")
                        if status == 400 and len(ids) > 1 and "model" in str(body).lower():
                            continue
                        break
                    time.sleep(1.2)
                    if status == -1:
                        net_fail += 1; errors[(model, start, stem, n)] = f"network: {body}"; continue
                    if status != 200:
                        errors[(model, start, stem, n)] = f"HTTP {status}: {str(body)[:230]}"; continue
                    arr = body.get("hourly", {}).get(f"{stem}_previous_day{n}")
                    avail[(model, start, stem, n)] = float(np.mean([x is not None for x in arr])) if arr else 0.0
    print("OPEN-METEO PREVIOUS RUNS: 700 hPa forecast flow, Alta point, 7-day windows; share of hours non-null, previous_day1 and previous_day7, one variable per request")
    ok_all = True
    for model in models:
        for start in windows:
            cells = []
            for s_ in stems:
                for n in days:
                    if (model, start, s_, n) in errors:
                        cells.append(f"{s_}_previous_day{n}: {errors[(model, start, s_, n)]}"); ok_all = False; continue
                    v = avail.get((model, start, s_, n), 0.0)
                    cells.append(f"{s_}_previous_day{n} {v:.2f}")
                    if v < 0.9:
                        ok_all = False
            print(f"  {model:13} {start}: " + "; ".join(cells))
    print("\nControl (not part of the verdict): the same variables as plain current-run hourly series, no previous-day suffix, window 2026-11-15")
    for model, ids in models.items():
        for stem in stems:
            q = urllib.parse.urlencode({"latitude": lat, "longitude": lon, "hourly": stem, "models": ids[0], "start_date": "2026-11-15",
                                        "end_date": "2026-11-17", "wind_speed_unit": "ms", "timezone": "UTC"})
            for attempt in range(3):
                try:
                    with urllib.request.urlopen(urllib.request.Request(f"https://previous-runs-api.open-meteo.com/v1/forecast?{q}",
                                                                       headers={"User-Agent": "storm-type-probe"}), timeout=60) as r:
                        h = json.loads(r.read()).get("hourly", {}).get(stem)
                        print(f"  {model:13} {stem}: HTTP 200, {sum(x is not None for x in h) if h else 0} of {len(h) if h else 0} hours non-null")
                    break
                except urllib.error.HTTPError as e:
                    print(f"  {model:13} {stem}: HTTP {e.code}: {e.read().decode('utf-8', 'replace')[:300]}")
                    break
                except Exception as e:  # noqa: BLE001
                    if attempt == 2:
                        net_fail += 1; print(f"  {model:13} {stem}: network {type(e).__name__}: {e}")
                    else:
                        time.sleep(10)
            time.sleep(1.2)
    if net_fail:
        print(f"PROBE FAILED: {net_fail} requests failed on the network, so the answer is not known")
        return 1
    print("\nPROBE RESULT: version F (judge on forecast flow from previous runs) is " +
          ("AVAILABLE: all three models serve wind speed, direction and temperature at 700 hPa for days 1-7 in every sampled window back to 2024-11-01 (>= 90% of hours)"
           if ok_all else "NOT fully available: see the lines above for which model / window / variable is missing or erroring"))
    return 0


if __name__ == "__main__":
    a = sys.argv
    if len(a) >= 2 and a[1] == "stage1" and len(a) == 6:
        sys.exit(stage1(*a[2:]))
    if len(a) == 9 and a[1] == "stage1" and a[6] == "--flow-source" and a[7] == "hres":
        sys.exit(stage1f(a[2], a[3], a[4], a[5], a[8]))
    if len(a) == 7 and a[1] == "agree":
        sys.exit(agree(*a[2:]))
    if len(a) == 2 and a[1] == "probe-forecast-flow":
        sys.exit(probe_forecast_flow())
    raise SystemExit(__doc__)
