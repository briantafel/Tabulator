#!/usr/bin/env python3
"""Scheduled refit of blend-v1's correction factors and weights (shadow job). Public data only.

    python3 scripts/model/refit.py <pairs.parquet> <public/blend.json> <outDir> [--first-cut YYYY-MM-DD] [--official-start YYYY-MM-DD]

The same arithmetic as blend.py (region x model x lead factor = sum(obs)/sum(forecast), shrunk toward the pooled
factor with n_wet/(n_wet+40), clamped [0.5, 2]; inverse-MSE weights), with ONE change: the fit window. blend-v1 was
fit on 2024-25; a refit uses the winter before this one (2025-26) plus this season's days up to the refit date.
Plain arithmetic, no LLM. Plan: claude/accuracy-plan-2026-11-22.md section 3.

Every Sunday is a cutoff. A candidate fit through cutoff C only ever scores days AFTER C, so the live record is out of
sample. For each live day D the refit forecast uses the newest candidate with cutoff < D ("as deployed"); blend-v1 is
scored on the same days. Two records:
  walk-forward  days after the first cutoff. Informational: the choice of 2025-26 as the base was made after seeing
                live results through 11-26, so these days flatter the refit a little.
  official      days after --official-start (the first scheduled run). The only record the auto-revert reads.
Scored per region-day-lead on strict mid-tier SNOTEL/BC liquid pairs, Washington excluded (truth problem), as in
bias_diag.py: CSI at 2.5 and 10 mm, volume, false alarms on dry days, and the CSI difference (refit minus v1) with a
90% date-block bootstrap range.

Auto-revert, loudly: once the official record has >= MIN_DAYS scored dates, if the 90% range of the CSI difference at
leads 1-3 is entirely below 0 at 2.5 mm OR at 10 mm, status becomes "reverted" (sticky: delete public/blend-refit.json
to clear it), the files are still written, and the script exits 3 so the Action run goes red.

Split by lead group (Brian, 2026-12-22). blend-refit.json also carries groups["1-3"] and groups["4-7"], each with its own
status, read by its own switch (forecast.blendRefitNear / forecast.blendRefitFar):
  held      GROUPS[..]["hold"] says why this group must not be judged or used yet. Its numbers are still printed.
  reverted  the same rule as above on that group's own official record. Sticky per group.
  ok        neither. "ok" only means not shown worse; it is not a recommendation to switch on.
Leads 4-7 are held: the GFS factors at leads 5-7 were learned from past winters whose Previous Runs GFS held about a third
of the water (branch diag/gfs-lead57), and 2025-26 is this refit's base. To lift the hold, change how those factors are fit,
set hold to None and set "start" to that date: days before it scored a different candidate and do not count.
The top-level status is the old rule, unchanged, for the old all-leads switch forecast.blendRefit.
The job stays weekly (the builder refuses a refit over 10 days old, and the revert check must not wait a month). The REVIEW,
the only time a promotion is considered, is monthly: REVIEW_DAY, written to refit-report.json as next_review.

Resorts in public/blend-factor-overrides.json (2026-12-23) use water factor 1.0 in both blends for forecasts issued from their
issuedFrom date on; earlier days keep the region factors they were issued with (factor_overrides.py). The FIT is unchanged: any
strict pair at those resorts still counts toward the region factor.

Writes <outDir>/blend-refit.json (same shape as blend.json, version blend-v1-refit, plus status and judged) and
<outDir>/refit-report.json. The app reads the candidate only when public/flags.json forecast.blendRefit is "on"
and status is not "reverted" (scripts/blend/build.js).
"""
from __future__ import annotations

import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import factor_overrides as FO  # noqa: E402

SOURCE = "open-meteo-previous-runs"
SHRINK_DAYS = 40
CLAMP = (0.5, 2.0)
WET_MM = 1.0
THRESHOLDS = (2.5, 10.0)
MIN_DAYS = 14
N_BOOT = 1000
SEED = 20261129
FIRST_CUT = date(2026, 11, 8)        # first Sunday with enough live days to fit on
OFFICIAL_START = date(2026, 11, 29)  # first scheduled run; forward days start the day after
JUMP = 0.25                          # a factor that moves this much week to week is flagged
FIT_SPLITS = "'test', 'live'"        # 2025-26 and the current season, up to the cutoff

REVIEW_DAY = 8                       # monthly review, day of the month: the newest Tuesday run is then at most a week old
GROUPS = {
    "1-3": {"leads": (1, 3), "start": OFFICIAL_START, "hold": None},
    "4-7": {"leads": (4, 7), "start": OFFICIAL_START,
            "hold": "GFS factors at leads 5-7 are fit on past winters with about a third of the GFS water missing"},
}


def load(con, pairs: Path) -> None:
    con.execute(f"CREATE VIEW p AS SELECT * FROM read_parquet('{pairs}')")
    con.execute(f"""
    CREATE TABLE d AS
    SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date, lead_day AS lead, split,
           fc_amount AS fc, obs
    FROM p WHERE source = '{SOURCE}' AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid'
      AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7 AND split IN ('train', 'test', 'live')""")
    if con.execute("SELECT count(*) FROM d WHERE split = 'live'").fetchone()[0] == 0:
        raise SystemExit("refit: no live rows in the pairs file")


def fit(con, cutoff: date) -> dict:
    """blend.py's rule on 2025-26 plus this season through `cutoff`."""
    where = f"split IN ({FIT_SPLITS}) AND local_date <= DATE '{cutoff}'"
    rows = con.execute(f"""
      WITH r AS (SELECT model, lead, region, sum(obs) so, sum(fc) sf, sum(CAST(obs >= {WET_MM} AS INT)) wet
                 FROM d WHERE {where} GROUP BY ALL),
           a AS (SELECT model, lead, sum(so) / nullif(sum(sf), 0) AS pooled FROM r GROUP BY ALL)
      SELECT r.model, r.lead, r.region, r.wet, r.so / nullif(r.sf, 0), a.pooled FROM r JOIN a USING (model, lead)""").fetchall()
    factors, pooled = {}, {}
    for model, lead, region, wet, raw, pool in rows:
        pool = float(np.clip(pool if pool is not None else 1.0, *CLAMP))
        w = wet / (wet + SHRINK_DAYS)
        f = w * (raw if raw is not None else pool) + (1 - w) * pool
        factors[f"{model}|{lead}|{region}"] = round(float(np.clip(f, *CLAMP)), 3)
        pooled[f"{model}|{lead}"] = round(pool, 3)
    con.execute("CREATE OR REPLACE TABLE fz(model VARCHAR, lead INTEGER, region VARCHAR, f DOUBLE)")
    con.executemany("INSERT INTO fz VALUES (?, ?, ?, ?)",
                    [(k.split("|")[0], int(k.split("|")[1]), k.split("|")[2], v) for k, v in factors.items()])
    con.execute("CREATE OR REPLACE TABLE pz(model VARCHAR, lead INTEGER, f DOUBLE)")
    con.executemany("INSERT INTO pz VALUES (?, ?, ?)", [(k.split("|")[0], int(k.split("|")[1]), v) for k, v in pooled.items()])
    mse = con.execute(f"""
      SELECT d.model, d.lead, avg(power(d.fc * coalesce(fz.f, pz.f, 1.0) - d.obs, 2))
      FROM d LEFT JOIN fz USING (model, lead, region) LEFT JOIN pz USING (model, lead)
      WHERE {where.replace('split', 'd.split').replace('local_date', 'd.local_date')}
        AND (d.obs >= {WET_MM} OR d.fc * coalesce(fz.f, pz.f, 1.0) >= {WET_MM}) GROUP BY ALL""").fetchall()
    weights: dict[str, dict[str, float]] = {}
    for model, lead, m in mse:
        weights.setdefault(str(lead), {})[model] = 1.0 / m
    for lead, ws in weights.items():
        tot = sum(ws.values())
        weights[lead] = {k: round(v / tot, 3) for k, v in sorted(ws.items())}
    return {"factors": factors, "pooled_factors": pooled, "weights": weights}


def sundays(first: date, last_data: date) -> list[date]:
    out, c = [], first
    while c <= last_data:
        out.append(c)
        c += timedelta(days=7)
    return out


def register(con, ver: str, params: dict) -> None:
    con.executemany("INSERT INTO vf VALUES (?, ?, ?, ?, ?)",
                    [(ver, k.split("|")[0], int(k.split("|")[1]), k.split("|")[2], v) for k, v in params["factors"].items()])
    con.executemany("INSERT INTO vp VALUES (?, ?, ?, ?)",
                    [(ver, k.split("|")[0], int(k.split("|")[1]), v) for k, v in params["pooled_factors"].items()])
    con.executemany("INSERT INTO vw VALUES (?, ?, ?, ?)",
                    [(ver, int(l), m, v) for l, ws in params["weights"].items() for m, v in ws.items()])


def scored_rows(con, v1: dict, versions: dict[date, dict], since: dict[str, date] | None = None, far=None):
    """One row per resort-day-lead of live days that have a candidate in force: obs, v1 blend, refit blend.
    since (factor_overrides.load): those resorts get water factor 1.0 in BOTH blends for issues from that date on, as build.js does.
    far (factor_overrides.load_far): the farRules, in both blends too, for issues inside their live periods."""
    FO.register(con, since or {}, far)
    for t, cols in (("vf", "ver VARCHAR, model VARCHAR, lead INTEGER, region VARCHAR, f DOUBLE"),
                    ("vp", "ver VARCHAR, model VARCHAR, lead INTEGER, f DOUBLE"),
                    ("vw", "ver VARCHAR, lead INTEGER, model VARCHAR, w DOUBLE")):
        con.execute(f"CREATE OR REPLACE TABLE {t}({cols})")
    register(con, "v1", v1)
    con.execute("CREATE OR REPLACE TABLE useV(local_date DATE, ver VARCHAR)")
    cuts = sorted(versions)
    for c in cuts:
        register(con, c.isoformat(), versions[c])
    days = [r[0] for r in con.execute("SELECT DISTINCT local_date FROM d WHERE split = 'live'").fetchall()]
    con.executemany("INSERT INTO useV VALUES (?, ?)",
                    [(day, max(c for c in cuts if c < day).isoformat()) for day in days if any(c < day for c in cuts)])
    return con.execute(f"""
      SELECT d.local_date, d.lead, any_value(d.obs) AS obs,
             {FO.water('w1.w', 'coalesce(one.f, f1.f, p1.f, 1.0)')} AS v1,
             {FO.water('w2.w', 'coalesce(one.f, f2.f, p2.f, 1.0)')} AS rf
      FROM d JOIN useV u ON u.local_date = d.local_date
      {FO.JOIN_LEAD}
      JOIN vw w1 ON w1.ver = 'v1' AND w1.lead = d.lead AND w1.model = d.model
      LEFT JOIN vf f1 ON f1.ver = 'v1' AND f1.lead = {FO.LEAD} AND f1.model = d.model AND f1.region = d.region
      LEFT JOIN vp p1 ON p1.ver = 'v1' AND p1.lead = {FO.LEAD} AND p1.model = d.model
      JOIN vw w2 ON w2.ver = u.ver AND w2.lead = d.lead AND w2.model = d.model
      LEFT JOIN vf f2 ON f2.ver = u.ver AND f2.lead = {FO.LEAD} AND f2.model = d.model AND f2.region = d.region
      LEFT JOIN vp p2 ON p2.ver = u.ver AND p2.lead = {FO.LEAD} AND p2.model = d.model
      {FO.JOIN_ONE}
      WHERE d.split = 'live' AND d.region <> 'Washington'
      GROUP BY d.resort_id, d.local_date, d.lead""").fetchnumpy()


def compare(r, lo: int, hi: int, since: date) -> dict:
    """v1 vs refit on leads lo..hi, days on/after `since`: per threshold CSI, difference and 90% date-block range."""
    m = (r["lead"] >= lo) & (r["lead"] <= hi) & (r["local_date"] >= np.datetime64(since))
    out = {"leads": f"{lo}-{hi}", "rows": int(m.sum()), "days": 0}
    if m.sum() == 0:
        return out
    dates, inv = np.unique(r["local_date"][m], return_inverse=True)
    nd = len(dates)
    out["days"] = int(nd)
    obs, v1, rf = r["obs"][m], r["v1"][m], r["rf"][m]
    rng = np.random.default_rng(SEED)
    idx = rng.integers(0, nd, size=(N_BOOT, nd))
    out["volume_v1"] = round(float(v1.sum() / max(obs.sum(), 1e-9)), 3)
    out["volume_refit"] = round(float(rf.sum() / max(obs.sum(), 1e-9)), 3)
    dry = obs < WET_MM
    out["dry_false_alarms_v1"] = int((dry & (v1 >= 2.5)).sum())
    out["dry_false_alarms_refit"] = int((dry & (rf >= 2.5)).sum())
    for thr in THRESHOLDS:
        o = obs >= thr
        counts = {}
        for name, f in (("v1", v1 >= thr), ("refit", rf >= thr)):
            h = np.bincount(inv, (f & o).astype(int), nd)
            fa = np.bincount(inv, (f & ~o).astype(int), nd)
            mi = np.bincount(inv, (~f & o).astype(int), nd)
            csi = h.sum() / max(h.sum() + fa.sum() + mi.sum(), 1)
            boot = h[idx].sum(1) / np.maximum(h[idx].sum(1) + fa[idx].sum(1) + mi[idx].sum(1), 1)
            counts[name] = (csi, boot)
        d = counts["refit"][1] - counts["v1"][1]
        out[f"csi{thr:g}"] = {"v1": round(float(counts["v1"][0]), 3), "refit": round(float(counts["refit"][0]), 3),
                              "diff": round(float(counts["refit"][0] - counts["v1"][0]), 3),
                              "lo90": round(float(np.percentile(d, 5)), 3), "hi90": round(float(np.percentile(d, 95)), 3),
                              "events": int(o.sum())}
    return out


def decide(official: dict, previous_status: str | None, leads: str = "1-3") -> tuple[str, str]:
    """Pure rule. 'reverted' is sticky; otherwise revert when the official range is wholly below 0 at either threshold."""
    if previous_status == "reverted":
        return "reverted", "stays reverted until public/blend-refit.json is deleted"
    if official.get("days", 0) < MIN_DAYS:
        return "ok", f"{official.get('days', 0)} of {MIN_DAYS} official forward days scored; nothing to judge yet"
    for thr in THRESHOLDS:
        c = official.get(f"csi{thr:g}")
        if c and c["hi90"] < 0:
            return "reverted", (f"official CSI at {thr:g} mm, leads {leads}: refit minus v1 {c['diff']:+.3f}, "
                                f"90% range {c['lo90']:+.3f} to {c['hi90']:+.3f}, all below 0")
    return "ok", f"{official['days']} official forward days; no range wholly below 0"


def decide_group(name: str, official: dict, prev: dict | None, hold: str | None) -> tuple[str, str]:
    """One lead group's own gate: held beats everything, else decide() on that group's own record and own history."""
    if hold:
        return "held", hold
    before = ((prev or {}).get("groups") or {}).get(name, {}).get("status")
    if before is None and name == "1-3":
        before = (prev or {}).get("status")      # a file from before the split: its one status was the leads 1-3 rule
    return decide(official, before, name)


def next_review(today: date) -> date:
    """The next monthly review on or after `today`."""
    if today.day <= REVIEW_DAY:
        return today.replace(day=REVIEW_DAY)
    return (today.replace(day=1) + timedelta(days=32)).replace(day=REVIEW_DAY)


def run(pairs: Path, v1_path: Path, out: Path, first_cut: date = FIRST_CUT, official_start: date = OFFICIAL_START,
        groups: dict = GROUPS, since: dict[str, date] | None = None, far=None) -> int:
    v1 = json.loads(v1_path.read_text())
    con = duckdb.connect()
    load(con, pairs)
    last = con.execute("SELECT max(local_date) FROM d WHERE split = 'live'").fetchone()[0]
    cuts = sundays(first_cut, last)
    if not cuts:
        raise SystemExit(f"refit: no Sunday cutoff on or before the last live day ({last})")
    versions = {c: fit(con, c) for c in cuts}
    r = scored_rows(con, v1, versions, since, far)
    walk = {"leads_1_3": compare(r, 1, 3, first_cut + timedelta(days=1)), "leads_4_7": compare(r, 4, 7, first_cut + timedelta(days=1))}
    official = {"leads_1_3": compare(r, 1, 3, official_start + timedelta(days=1)), "leads_4_7": compare(r, 4, 7, official_start + timedelta(days=1))}
    out.mkdir(parents=True, exist_ok=True)
    cand_path = out / "blend-refit.json"
    prev = json.loads(cand_path.read_text()) if cand_path.exists() else None
    status, reason = decide(official["leads_1_3"], prev.get("status") if prev else None)
    gates = {}
    for name, g in groups.items():
        start = max(official_start, g["start"])
        rec = compare(r, *g["leads"], start + timedelta(days=1))
        s, why = decide_group(name, rec, prev, g["hold"])
        gates[name] = {"status": s, "reason": why, "official_after": start.isoformat(), "days": rec["days"]}
    cutoff = cuts[-1]
    cand = versions[cutoff]
    moved_v1 = sorted((k, v1["factors"].get(k), v) for k, v in cand["factors"].items()
                      if k in v1["factors"] and abs(v - v1["factors"][k]) > 0.3)
    moved_prev = sorted((k, prev["factors"][k], v) for k, v in cand["factors"].items()
                        if prev and k in prev.get("factors", {}) and prev.get("cutoff") != cutoff.isoformat() and abs(v - prev["factors"][k]) > JUMP)
    doc = {"version": "blend-v1-refit", "status": status, "reason": reason, "groups": gates, "cutoff": cutoff.isoformat(),
           "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
           "fitted_on": f"2025-26 + 2026-27 through {cutoff}, leads 1-7, strict SNOTEL/BC pairs, mid tier, liquid",
           "factor_rule": f"region factor shrunk to pooled with n_wet/(n_wet+{SHRINK_DAYS}), clamped {list(CLAMP)}",
           "weights": cand["weights"], "factors": cand["factors"], "pooled_factors": cand["pooled_factors"],
           "best_single_on_train": v1.get("best_single_on_train", {}),
           "trace_floor_mm": v1.get("trace_floor_mm", {}), "trace_floor_promote": v1.get("trace_floor_promote", {}),
           "judged": {"official": official, "walk_forward": walk}}
    cand_path.write_text(json.dumps(doc, indent=1) + "\n")
    (out / "refit-report.json").write_text(json.dumps(
        {"generatedAt": doc["generatedAt"], "cutoffs": [c.isoformat() for c in cuts], "status": status, "reason": reason,
         "groups": gates, "next_review": next_review(datetime.now(timezone.utc).date()).isoformat(),
         "official": official, "walk_forward": walk,
         "water_factor_one_issued_from": {i: d.isoformat() for i, d in (since or {}).items() if isinstance(d, date)},
         "water_factor_rules": FO.note(since or {}) + (f"; {FO.note_far(far)}" if far else ""),
         "factors_moved_over_0.3_vs_v1": len(moved_v1), "factors_jumped_since_last_refit": moved_prev}, indent=1) + "\n")
    print(f"refit: cutoffs {', '.join(c.isoformat() for c in cuts)}; candidate cutoff {cutoff}; status {status}: {reason}")
    for name, g in gates.items():
        print(f"  gate leads {name}: {g['status']}: {g['reason']}")
    for name, rec in (("walk-forward (informational)", walk), ("official", official)):
        for g in ("leads_1_3", "leads_4_7"):
            x = rec[g]
            if not x.get("days"):
                print(f"  {name} {x['leads']}: no scored days yet")
                continue
            line = f"  {name} {x['leads']}: {x['days']} days, {x['rows']} rows, volume v1 {x['volume_v1']} / refit {x['volume_refit']}, dry FA {x['dry_false_alarms_v1']} / {x['dry_false_alarms_refit']}"
            for thr in THRESHOLDS:
                c = x[f"csi{thr:g}"]
                line += f"; CSI {thr:g} mm {c['v1']} -> {c['refit']} ({c['diff']:+.3f}, 90% {c['lo90']:+.3f} to {c['hi90']:+.3f}, {c['events']} events)"
            print(line)
    print(f"  factors more than 0.3 from v1: {len(moved_v1)} of {len(cand['factors'])}")
    if moved_prev:
        print(f"::warning title=refit: factors jumped::{len(moved_prev)} factors moved more than {JUMP} since the last refit, e.g. {moved_prev[:3]}")
    newly = [n for n, g in gates.items() if g["status"] == "reverted"
             and decide_group(n, {"days": 0}, prev, None)[0] != "reverted"]
    for n in newly:
        print(f"::error title=refit reverted, leads {n}::{gates[n]['reason']}")
    if status == "reverted" and not (prev and prev.get("status") == "reverted"):
        print(f"::error title=refit reverted::{reason}")
        return 3
    return 3 if newly else 0


if __name__ == "__main__":
    args = sys.argv[1:]
    opts = {}
    for flag, key in (("--first-cut", "first_cut"), ("--official-start", "official_start")):
        if flag in args:
            i = args.index(flag)
            opts[key] = date.fromisoformat(args[i + 1])
            del args[i:i + 2]
    if len(args) != 3:
        raise SystemExit(__doc__)
    shipped = FO.load()
    FO.check_shipped(shipped)
    far = FO.load_far()
    FO.check_far(far)
    sys.exit(run(Path(args[0]), Path(args[1]), Path(args[2]), since=shipped, far=far, **opts))
