#!/usr/bin/env python3
"""Fast-lane trials on the two old winters, 2024-25 and 2025-26. One small shared scorer.

    python3 scripts/trials/old_winters.py counts <pairs.parquet> <public/blend.json>
    python3 scripts/trials/old_winters.py score  <pairs.parquet> <public/blend.json> <claude/trials.json>

Rules: claude/trials.json (`prerun` on each trial, `old_winter_rules` for all), design: design-trial-track-2026-12-29.md.
Prints only. Writes nothing to the bucket, the repository or the app. Public models and gauges only.

REFUSED IN CODE: winter 2023-24 (held for the replay) and every row of this season (sealed looks). Only valid days from
1 November to 30 April of the two old winters are read from the file, and `refuse` stops the run if any other day,
or a forecast issued outside them, reaches a table.

Both directions: the blend and any setting are fitted on one winter and judged on the other.
Arms, all on the same rows (West without Washington, strict mid stations, water, days 1-3):
  blend       blend.py's own fit(), unchanged, on the other winter (event-model-1 keeps November's comparator, the shipped blend)
  lone-model  one corrected model over 2x the mean of the other two AND blend >= 20 mm -> the middle of the three
  nbm-hrrr    blend >= 20 mm or corrected NBM >= 20 mm -> the blend refitted with NBM (days 1-3) and HRRR (day 1) as members
  event-model-1  event_model.py method 2, unchanged (November's run is reproduced, not repeated: it lacked storm ranges and a luck check)
Equal calls: the blend is re-cut to make exactly as many calls as the trial, days 1-3 together.
"""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "model"))
import blend as B  # noqa: E402
import event_model as EM  # noqa: E402

SNAPSHOT_SHA = "bf3cfa139bf76afc78286b4a47581416b52e647bab6f1205fa1fa9cc44445c3a"  # the pairs file of run 46489374122
WINTERS = {2024: ("2024-11-01", "2025-04-30"), 2025: ("2025-11-01", "2026-04-30")}
OUT_REGIONS = ("Washington", "Vermont", "New York")   # Washington: known truth problem; the Northeast is not the West
OM = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
DAYS = (1, 2, 3)
BIG, HARM, SNOWY = 20.0, 40.0, 2.5
LONE = 2.0
SEED, DRAWS = 20261229, 2000
STORM_WET_MM, STORM_GAP = 10.0, 2     # storm rule: see storms()
NBM_HOUR, HRRR_HOUR = 12, 18          # same-age rule; the later-run reading uses 0 (both), HRRR at 0Z the next UTC day


class Refused(SystemExit):
    pass


def refuse(dates, what: str) -> None:
    """Stop on any valid day outside the two old winters. Never drop quietly: a stray row means the reading is wrong."""
    d = pd.to_datetime(pd.Series(list(dates)))
    ok = np.zeros(len(d), bool)
    for y, (a, b) in WINTERS.items():
        if y not in (2024, 2025):
            raise Refused(f"REFUSED: winter {y}-{y - 1999} is not open to trials (2023-24 is held, this season is sealed)")
        ok |= ((d >= a) & (d <= b)).to_numpy()
    if d.isna().any() or not ok.all():
        raise Refused(f"REFUSED: {what} holds {int((~ok).sum())} rows outside winters 2024-25 and 2025-26")


def old_only(pairs: str, out: str) -> None:
    """Copy only the two winters to a new file, then check the copy. Nothing after this line opens the full file."""
    rng = " OR ".join(f"local_date BETWEEN DATE '{a}' AND DATE '{b}'" for a, b in WINTERS.values())
    con = duckdb.connect()
    con.execute(f"""COPY (SELECT source, source_label, region, resort_id, local_date, lead_day, lead_hours, issue_ts, split,
        space, pair_quality, tier, fc_amount, fc_temp_c, obs FROM read_parquet('{pairs}')
        WHERE ({rng}) AND source IN ('{B.SOURCE}', 'nbm', 'noaa-hrrr') AND space = 'liquid' AND pair_quality = 'strict'
          AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL
          AND region NOT IN {OUT_REGIONS}) TO '{out}' (FORMAT parquet)""")
    days = con.execute(f"SELECT DISTINCT local_date FROM read_parquet('{out}')").df()["local_date"]
    refuse(days, "the trial table")
    iss = con.execute(f"""SELECT DISTINCT CAST(issue_ts + INTERVAL 3 DAY AS DATE) d FROM read_parquet('{out}')
                          WHERE source <> '{B.SOURCE}' AND lead_day BETWEEN 1 AND 3 AND year(issue_ts) >= 2026
                          AND month(issue_ts) > 6""").df()
    if len(iss):
        raise Refused("REFUSED: a forecast issued this season is in the trial table")
    bad = con.execute(f"SELECT DISTINCT split FROM read_parquet('{out}') WHERE split NOT IN ('train', 'test')").fetchall()
    if bad:
        raise Refused(f"REFUSED: rows labelled {bad}")


def winter_of(d) -> np.ndarray:
    d = pd.to_datetime(d)
    return np.where(d.dt.month >= 7, d.dt.year, d.dt.year - 1)


def storms(old: str, share: float, gap: int = STORM_GAP) -> pd.DataFrame:
    """One partition for every trial, from what FELL only. A storm day = a day when at least `share` of the West stations
    measured 10 mm or more. Storm days no more than `gap` days apart are one storm. Every other day joins the nearest storm
    (earlier one on a tie), so each winter is fully cut up."""
    g = duckdb.connect().execute(f"""WITH o AS (SELECT resort_id, local_date, any_value(obs) obs FROM read_parquet('{old}')
          WHERE source = '{B.SOURCE}' AND lead_day = 1 GROUP BY ALL)
        SELECT local_date, avg(CAST(obs >= {STORM_WET_MM} AS INT)) s FROM o GROUP BY 1 ORDER BY 1""").df()
    g["local_date"] = pd.to_datetime(g["local_date"]); g["winter"] = winter_of(g["local_date"])
    out = []
    for w, x in g.groupby("winter"):
        d = x.loc[x.s >= share, "local_date"].sort_values().to_numpy()
        n = np.concatenate([[0], np.cumsum(np.diff(d) > np.timedelta64(gap, "D"))]) if len(d) else np.array([], int)
        if not len(d):
            raise SystemExit(f"no storm days in winter {w}")
        dist = np.abs(x["local_date"].to_numpy()[:, None] - d[None, :])
        out.append(pd.DataFrame({"local_date": x["local_date"].to_numpy(), "winter": w, "storm": n[dist.argmin(1)],
                                 "core": np.isin(x["local_date"].to_numpy(), d)}))
    return pd.concat(out, ignore_index=True)


# ------------------------------------------------------------------------------------------------ arms
def fitted(rows: pd.DataFrame, fit_winter: int) -> pd.DataFrame:
    """blend.py fit() on one winter; corrected amounts, weights and blend for the other. A missing model is dropped."""
    c = duckdb.connect()
    r = rows.copy()
    r["split"] = np.where(r["winter"] == fit_winter, "train", "test")
    r = r[["model", "region", "resort_id", "local_date", "lead", "split", "fc", "obs"]]
    c.register("r", r); c.execute("CREATE TABLE d AS SELECT * FROM r")
    p = B.fit(c)
    w = pd.DataFrame([(int(l), m, v) for l, ws in p["weights"].items() for m, v in ws.items()], columns=["lead", "model", "w"])
    dc = c.execute("SELECT * FROM dc WHERE split = 'test'").df().merge(w, on=["lead", "model"])
    dc["wf"] = dc.w * dc.fcc
    key = ["resort_id", "local_date", "lead"]
    g = dc.groupby(key).agg(obs=("obs", "first"), wf=("wf", "sum"), w=("w", "sum"), region=("region", "first")).reset_index()
    g["blend"] = g.wf / g.w
    pv = dc.pivot(index=key, columns="model", values="fcc").reset_index()
    return g.drop(columns=["wf", "w"]).merge(pv, on=key)


def read_rows(old: str, extra: tuple = ()) -> pd.DataFrame:
    """Long table: one row per model x station x day x lead. extra = (NBM hour, HRRR hour) adds those runs."""
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    q = f"""SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date, lead_day AS lead, fc_amount AS fc, obs
            FROM read_parquet('{old}') WHERE source = '{B.SOURCE}' AND lead_day IN {DAYS}"""
    if extra:
        for src, name, hour, leads in (("nbm", "nbm", extra[0], "(1, 2, 3)"), ("noaa-hrrr", "hrrr", extra[1], "(1, -1)")):
            q += f""" UNION ALL SELECT '{name}', region, resort_id, local_date, lead_day, fc_amount, obs FROM read_parquet('{old}')
                  WHERE source = '{src}' AND lead_day IN {leads} AND hour(issue_ts) = {hour} AND minute(issue_ts) = 0"""
        leak = con.execute(f"""SELECT count(*) FROM read_parquet('{old}') WHERE source IN ('nbm', 'noaa-hrrr') AND lead_day IN {DAYS}
                               AND (lead_hours IS NULL OR lead_hours <= 0)""").fetchone()[0]
        if leak:
            raise SystemExit(f"LEAK: {leak} runs issued after their day began")
    df = con.execute(q).df()
    df = df[df.model.isin(OM + ("nbm", "hrrr"))]
    df["local_date"] = pd.to_datetime(df["local_date"]); df["winter"] = winter_of(df["local_date"])
    key = ["resort_id", "local_date", "lead"]
    if df.duplicated(key + ["model"]).any():
        raise SystemExit("two rows for one model, station, day and lead")
    need = pd.Series(np.where((df.lead == 1), 5, 4) if extra else 3, index=df.index)
    return df[df.groupby(key)["model"].transform("nunique") == need]      # a day with an input missing gets no row in either arm


def arm_lone(rows, fit_winter) -> pd.DataFrame:
    x = fitted(rows, fit_winter)
    m = np.sort(x[list(OM)].to_numpy(), axis=1)
    hit = (m[:, 2] > LONE * (m[:, 0] + m[:, 1]) / 2) & (x.blend.to_numpy() >= BIG)
    x["trial"] = np.where(hit, m[:, 1], x.blend); x["acts"] = hit
    return x


def arm_nbm(rows, fit_winter) -> pd.DataFrame:
    x = fitted(rows[rows.model.isin(OM)], fit_winter)
    y = fitted(rows, fit_winter)
    key = ["resort_id", "local_date", "lead"]
    x = x.merge(y[key + ["blend", "nbm"]].rename(columns={"blend": "joined"}), on=key, validate="1:1")
    hit = (x.blend >= BIG) | (x.nbm >= BIG)
    x["trial"] = np.where(hit, x.joined, x.blend); x["acts"] = hit.to_numpy()
    return x


def arm_event(old: str, blend_json: str) -> dict:
    df = EM.load(old, blend_json)
    refuse(df["local_date"].drop_duplicates(), "the event model table")
    df["winter"] = winter_of(df["local_date"])
    out = {}
    for judge in WINTERS:
        fit, jud = df[df.winter != judge], df[df.winter == judge]
        mdl = EM.fit_event(fit, SNOWY)
        x = jud[jud.lead.isin(DAYS)].copy()
        p, calls = EM.apply_event(x, mdl, SNOWY)
        g = mdl["groups"]["1-3"]["cuts"]
        cut = np.array([g.get(r, g["pooled"]) for r in x.region])
        # put the chance on the blend's own scale, so whole storms can be swapped: same ranking, same calls
        score = np.log(p / (1 - p)) - np.log(cut / (1 - cut))
        rank = np.empty(len(x), int); rank[np.lexsort((score, calls))] = np.arange(len(x))
        x["blend"] = x["bl"]; x["trial"] = np.sort(x["bl"].to_numpy())[rank]
        x["acts"] = calls != (x["bl"].to_numpy() >= SNOWY)
        out[judge] = (x, float(np.sort(x["bl"].to_numpy())[::-1][int(calls.sum()) - 1]))
    return out


# ------------------------------------------------------------------------------------------------ scoring
def top(b: np.ndarray, o: np.ndarray, W: np.ndarray, K: np.ndarray) -> np.ndarray:
    """Weighted hits among the K highest amounts. W: draws x rows."""
    i = np.argsort(-b, kind="stable")
    w = W[:, i]; before = np.cumsum(w, 1) - w
    return (np.clip(K[:, None] - before, 0, w) * o[i]).sum(1)


def gains(a, b, o, W, t, own=False) -> np.ndarray:
    """Hit score (CSI) of the trial minus the blend at equal calls. own=True re-cuts the trial to the blend's calls instead."""
    E = W @ o.astype(float)
    if own:
        c = b >= t; K = W @ c.astype(float); hb = W @ (c & o).astype(float); ha = top(a, o, W, K)
    else:
        c = a >= t; K = W @ c.astype(float); ha = W @ (c & o).astype(float); hb = top(b, o, W, K)
    s = lambda h: h / np.maximum(K + E - h, 1e-9)
    return s(ha) - s(hb)


def jack(a, b, o, st, S, t) -> tuple[float, float]:
    """Gain and its storm-to-storm error: leave one storm out."""
    g = gains(a, b, o, np.vstack([np.ones(len(a)), 1.0 - (st[None, :] == np.arange(S)[:, None])]), t)
    return float(g[0]), float(np.sqrt((S - 1) / S * ((g[1:] - g[1:].mean()) ** 2).sum()))


def boot(a, b, o, blk, t, rng, own=False) -> tuple[float, float]:
    u, inv = np.unique(blk, return_inverse=True)
    out = []
    for _ in range(DRAWS // 100):
        C = np.stack([np.bincount(rng.integers(0, len(u), len(u)), minlength=len(u)) for _ in range(100)]).astype(float)
        out.append(gains(a, b, o, C[:, inv], t, own))
    return tuple(np.percentile(np.concatenate(out), [5, 95]))


def plain(a, o, t) -> dict:
    f = a >= t; h = int((f & o).sum())
    return {"calls": int(f.sum()), "hits": h, "csi": h / max(int(f.sum() + o.sum()) - h, 1)}


def equal_csi(a, b, o, t) -> tuple[float, float]:
    one = np.ones((1, len(a))); K = (a >= t).sum(); h = int(((a >= t) & o).sum()); hb = float(top(b, o, one, np.array([float(K)]))[0])
    return h / max(K + o.sum() - h, 1), hb / max(K + o.sum() - hb, 1)


def judge_trial(name: str, by_w: dict, thr: dict, obs_t: float, rng) -> dict:
    """by_w: winter -> frame with obs, blend, trial, acts, storm, local_date."""
    r = {"winters": {}, "arrays": {}}
    changed = set(); acted = set()
    for w, x in by_w.items():
        a, b, o, st, t = x.trial.to_numpy(), x.blend.to_numpy(), x.obs.to_numpy() >= obs_t, x.storm.to_numpy(), thr[w]
        S = int(st.max()) + 1
        g, se = jack(a, b, o, st, S, t)
        lo1, hi1 = boot(a, b, o, st, t, rng)
        lo2, hi2 = boot(a, b, o, (x.local_date - x.local_date.min()).dt.days.to_numpy() // 7, t, rng)
        ca, cb = equal_csi(a, b, o, t)
        K = int((a >= t).sum()); bc = np.zeros(len(b), bool); bc[np.argsort(-b, kind="stable")[:K]] = True
        diff = bc != (a >= t)
        changed |= set(x.local_date[diff]); acted |= set(x.local_date[x.acts])
        ro = (gains(a, b, o, np.ones((1, len(a))), t, own=True)[0],) + boot(a, b, o, st, t, rng, own=True) if name != "event-model-1" else None
        r["winters"][w] = {"rows": len(x), "station_days": int(x.drop_duplicates(["resort_id", "local_date"]).shape[0]),
            "stations": int(x.resort_id.nunique()), "storms": S, "storms_acting": int(x[x.acts].storm.nunique()),
            "events": int(o.sum()), "acts_rows": int(x.acts.sum()), "acts_dates": int(x[x.acts].local_date.nunique()),
            "calls": K, "calls_blend_plain": int((b >= obs_t).sum()), "changed_rows": int(diff.sum()),
            "csi_blend": cb, "csi_trial": ca, "gain": g, "lo": min(lo1, lo2), "hi": max(hi1, hi2), "se": se, "storm_range": (lo1, hi1),
            "plain_blend": plain(b, o, obs_t), "plain_trial": plain(a, o, t), "own_cut": ro,
            "by_lead": {l: float(gains(a[m], b[m], o[m], np.ones((1, m.sum())), t)[0]) for l in DAYS for m in [x.lead.to_numpy() == l]}}
        r["arrays"][w] = (a, b, o, st, S, t)
    r["changed_dates"], r["acted_dates"] = len(changed), len(acted)
    v = r["winters"].values()
    r["z"] = sum(q["gain"] for q in v) / max(np.sqrt(sum(q["se"] ** 2 for q in v)), 1e-9)
    h = {"hits_b": 0, "hits_a": 0, "events": 0}; cs = []
    A = np.concatenate([x.trial for x in by_w.values()]); Bb = np.concatenate([x.blend for x in by_w.values()])
    O = np.concatenate([x.obs for x in by_w.values()]) >= HARM
    pa, pb = plain(A, O, HARM), plain(Bb, O, HARM); ea, eb = equal_csi(A, Bb, O, HARM)
    r["harm40"] = {"events": int(O.sum()), "blend": pb, "trial": pa, "equal_calls_gain": round(float(ea - eb), 4),
                   "harm": bool(pa["hits"] < pb["hits"] or ea - eb < -0.01)} if name != "event-model-1" else None
    return r


def luck(res: dict, tried: int, rng) -> dict:
    """Swap trial and blend at random, whole storms at a time, all trials together; the equal-calls cut is redone each draw.
    The best of ALL ideas ever tried: ideas without saved rows count as extra draws from the same luck-only spread."""
    S = {w: max(r["arrays"][w][4] for r in res.values()) for w in WINTERS}
    Z = np.zeros((DRAWS, len(res)))
    for i in range(DRAWS):
        sw = {w: rng.random(S[w]) < 0.5 for w in WINTERS}
        for j, r in enumerate(res.values()):
            g = v = 0.0
            for w, (a, b, o, st, s, t) in r["arrays"].items():
                m = sw[w][st]
                gg, se = jack(np.where(m, b, a), np.where(m, a, b), o, st, s, t)
                g += gg; v += se ** 2
            Z[i, j] = g / max(np.sqrt(v), 1e-9)
    extra = max(tried - len(res), 0)
    best = np.maximum(Z.max(1), rng.choice(Z.ravel(), (DRAWS, extra)).max(1)) if extra else Z.max(1)
    bar = float(np.percentile(best, 90))
    return {"bar": bar, "tried": tried, **{k: {"z": r["z"], "beats_luck": bool(r["z"] > bar), "share_of_luck_beaten": float((best < r["z"]).mean()),
            "alone": float((Z[:, j] < r["z"]).mean())} for j, (k, r) in enumerate(res.items())}}


def verdict(r: dict, l: dict) -> tuple[str, str]:
    w = list(r["winters"].values())
    if all(q["gain"] < 0 for q in w):
        return "killed", "loses in both winters"
    if any(q["hi"] < 0 for q in w):
        return "killed", "range wholly below 0 in one winter"
    if r["changed_dates"] < 10:
        return "killed", "changes calls on fewer than 10 days in two winters"
    miss = []
    if not all(q["gain"] > 0 for q in w): miss.append("does not win in both winters")
    if not any(q["lo"] > 0 for q in w): miss.append("no winter has its range above 0")
    if not l["beats_luck"]: miss.append("does not clear the luck check")
    if r["harm40"] and r["harm40"]["harm"]: miss.append("does harm at 40 mm")
    return ("no sign", "; ".join(miss)) if miss else ("lead", "all old-winter rules met")


# ------------------------------------------------------------------------------------------------ runs
def with_storms(x, st):
    y = x.merge(st[["local_date", "storm"]], on="local_date", how="left", validate="m:1")
    if y.storm.isna().any():
        raise SystemExit("a day has no storm label")
    return y.sort_values(["local_date", "resort_id", "lead"]).reset_index(drop=True)


def build(old, blend_json, st) -> dict:
    lone, big, late = read_rows(old), read_rows(old, (NBM_HOUR, HRRR_HOUR)), read_rows(old, (0, 0))
    ev = arm_event(old, blend_json)
    return {"event-model-1": ({w: with_storms(ev[w][0], st) for w in WINTERS}, {w: ev[w][1] for w in WINTERS}, SNOWY),
            "lone-model": ({w: with_storms(arm_lone(lone, 4049 - w), st) for w in WINTERS}, dict.fromkeys(WINTERS, BIG), BIG),
            "nbm-hrrr": ({w: with_storms(arm_nbm(big, 4049 - w), st) for w in WINTERS}, dict.fromkeys(WINTERS, BIG), BIG),
            "nbm-hrrr-later-run": ({w: with_storms(arm_nbm(late, 4049 - w), st) for w in WINTERS}, dict.fromkeys(WINTERS, BIG), BIG)}


def counts(old: str) -> None:
    """Samples only: what fell, which runs exist. No forecast is set against a gauge here."""
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    print("runs held, by source, UTC hour and lead day (rows, first and last valid day)")
    for r in con.execute(f"""SELECT source, hour(issue_ts), lead_day, count(*), min(local_date), max(local_date), min(lead_hours), max(lead_hours)
              FROM read_parquet('{old}') WHERE source <> '{B.SOURCE}' AND lead_day BETWEEN 1 AND 3 GROUP BY ALL ORDER BY 1, 3, 2""").fetchall():
        print("  ", *r)
    for tag, x in (("ECMWF, GFS, GEM", ()), ("plus NBM 12Z, HRRR 18Z", (NBM_HOUR, HRRR_HOUR)), ("plus NBM and HRRR 0Z", (0, 0))):
        k = read_rows(old, x).drop_duplicates(["resort_id", "local_date", "lead"])
        for (w, l), g in k.groupby(["winter", "lead"]):
            print(f"  {tag} | {w}-{w - 1999} day {l}: rows {len(g)}, stations {g.resort_id.nunique()}, regions {g.region.nunique()}, "
                  f"dates {g.local_date.nunique()}, >=20 mm {int((g.obs >= 20).sum())} on {g[g.obs >= 20].local_date.nunique()} dates, >=40 mm {int((g.obs >= 40).sum())}")
    print("storm rule: storms per winter, longest core in days")
    for gap in (1, 2):
        for share in (.05, .10, .15, .20, .25, .30):
            s = storms(old, share, gap)
            t = [f"{w}: {g.storm.nunique()} storms, longest {int(g[g.core].groupby('storm').local_date.agg(lambda d: (d.max() - d.min()).days + 1).max())}"
                 for w, g in s.groupby("winter")]
            print(f"  share {share:.2f} gap {gap}: " + "; ".join(t))


def score(old: str, blend_json: str, rules: dict) -> dict:
    ow = rules["old_winter_rules"]
    st = storms(old, ow["storm_share"], ow["storm_gap_days"])
    tried = len(ow["ideas_tried"])
    arms = build(old, blend_json, st)
    rng = np.random.default_rng(SEED)
    res = {k: judge_trial(k, by, thr, t, rng) for k, (by, thr, t) in arms.items()}
    judged = {k: r for k, r in res.items() if k != "nbm-hrrr-later-run"}
    l = luck(judged, tried, rng)
    print(f"# Trials on the old winters. Ideas ever tried: {tried}. Luck bar (best of all, 9 in 10): {l['bar']:.2f}\n")
    for k, r in res.items():
        print(f"\n## {k}" + ("" if k in judged else " (reading only: newer runs than the blend had; decides nothing)"))
        for w, q in r["winters"].items():
            print(f"judged {w}-{w - 1999} (fitted on the other): rows {q['rows']}, station-days {q['station_days']}, stations {q['stations']}, storms {q['storms']} "
                  f"(acts in {q['storms_acting']}), events {q['events']}; acts on {q['acts_rows']} rows, {q['acts_dates']} dates; calls {q['calls']} "
                  f"(blend at its own cut {q['calls_blend_plain']}), {q['changed_rows']} calls differ")
            print(f"   equal calls: blend {q['csi_blend']:.4f} -> trial {q['csi_trial']:.4f}: {q['gain']:+.4f} (90% {q['lo']:+.4f} to {q['hi']:+.4f}; storms only "
                  f"{q['storm_range'][0]:+.4f} to {q['storm_range'][1]:+.4f}; error {q['se']:.4f})  by day " + ", ".join(f"{d}: {g:+.4f}" for d, g in q["by_lead"].items()))
            print(f"   own cuts: blend {q['plain_blend']}, trial {q['plain_trial']}")
            if q["own_cut"]:
                print("   reading, trial re-cut to the blend's calls: %+.4f (%+.4f to %+.4f)" % q["own_cut"])
        print(f"both winters: acts on {r['acted_dates']} dates, calls differ on {r['changed_dates']} dates; 40 mm: {r['harm40']}")
        if k in judged:
            word, why = verdict(r, l[k]); r["word"], r["why"] = word, why
            print(f"luck: z {l[k]['z']:.2f} against bar {l['bar']:.2f}; beats the best of {tried} in {l[k]['share_of_luck_beaten']:.1%} of draws (alone {l[k]['alone']:.1%})")
            print(f"VERDICT {k}: {word} ({why})")
    return {"res": res, "luck": l}


def main(argv: list) -> None:
    mode, pairs, blend_json = argv[:3]
    sha = hashlib.sha256(Path(pairs).read_bytes()).hexdigest()
    if sha != SNAPSHOT_SHA:
        raise Refused(f"REFUSED: pairs file {sha[:16]} is not the saved snapshot {SNAPSHOT_SHA[:16]}")
    with tempfile.TemporaryDirectory() as t:
        old = f"{t}/old.parquet"
        old_only(pairs, old)
        if mode == "counts":
            counts(old)
        elif mode == "score":
            rules = json.load(open(argv[3]))
            if not rules.get("old_winter_rules", {}).get("bound"):
                raise Refused("REFUSED: the rules in claude/trials.json are not bound")
            score(old, blend_json, rules)
        else:
            raise SystemExit(__doc__)


if __name__ == "__main__":
    if len(sys.argv) < 4:
        raise SystemExit(__doc__)
    main(sys.argv[1:])
