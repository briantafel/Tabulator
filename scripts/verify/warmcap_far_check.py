#!/usr/bin/env python3
"""Test B: the warm snow-ratio cap at leads 4-6 (forecast.warmCapFar). Report only; one run.

    python3 scripts/verify/warmcap_far_check.py r2 <bucket> <account_id> <outDir>   # CI: reads the archive in place
    python3 scripts/verify/warmcap_far_check.py local <archiveDir> <outDir>

THE GATES ARE IN claude/prereg-snow-line-tests-2026-12-22.md (commit 950e0e2), "Common rules", "Test B" and "Readings of the
design". This file builds them and does not restate or change them. Public sources only; nothing is written to the bucket, the site
or a branch. slr.json and blend.json are read with git show at PINNED, so the checkout needs full history.

Order, fixed: load -> self-check against run 48199013693 (old rule against veto) -> only then the capped arm. A mismatch stops the
run before any score of the capped arm exists.
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "issued"))
import sheet_warm_check as SW  # noqa: E402
import snow_level_check as SL  # noqa: E402
import score  # noqa: E402  (the range rule: interval, widest, block_range, csi_difference)

ROOT = SW.ROOT
PINNED = "b12982f28a4e8eb00815b90b0bb59a38f29d883a"
LEADS = (4, 5, 6)
NBM_LEADS = (1, 4, 5, 6)     # lead 1 only for the SNOTEL day alignment
NBM_WHERE = "hour(issued_at) = 12 AND valid_start < issued_at + INTERVAL 172 HOUR"
WINTERS = {"2024-25": (date(2024, 11, 1), date(2025, 4, 30)), "2025-26": (date(2025, 11, 1), date(2026, 4, 30))}
JUDGED = "2025-26"
THIS_SEASON_FROM = date(2026, 11, 1)
CHUNK = 10                   # resorts read at a time (the runner has died on one big read)
CONF = 0.90
RANGE_RULE = {"independence": {"block_days": 7, "plan_block_days": 3, "beside_block_days": 1, "draws": 1000, "seed": 20261222,
                               "max_undefined_draw_share": 0.01}}
THR = (2.5, 5.0, 10.0, 20.0)
MIN_EVENTS, MIN_DATES, MIN_DISAGREE = 100, 30, 30
WARM_POD_DROP, POD_DROP, CSI10_LOW, CSI20_LOW = 0.05, 0.02, -0.01, -0.02
EPS = 1e-9                   # sums of decimals; a value exactly on a limit is on the limit
SELF_CHECK = {"csi_old": 0.36, "csi_veto": 0.40, "far_old": 0.60, "far_veto": 0.54}
SELF_TOL = 0.02
# Amendment 1: run 48199013693 scored every archived day through 2026-12-08
SELF_THROUGH, SELF_ROWS, SELF_ROWS_TOL = date(2026, 12, 8), 11990, 0.01

# Printed beside every verdict (prereg, "Board cross-check, done before the run").
BOARD_TABLE = """Board cross-check, done before the run. Leads 4-7, boards, winter 2025-26, plain line -> capped; promote-temps run
45107963417 (2026-11-23), which printed the report of verify run 45102422619.

| threshold | events | CSI | frequency bias | 90% range of the gain |
|---|---|---|---|---|
| 10 cm | 1762 | 0.205 -> 0.206 | 0.97 -> 0.75 | -0.009 to +0.010 |
| 15 cm | 991 | 0.189 -> 0.191 | 0.92 -> 0.68 | -0.011 to +0.015 |
| 30 cm | 155 | 0.112 -> 0.138 | 1.57 -> 1.03 | -0.000 to +0.044 |

Also on record: the 2.5 cm line is wholly below 0 (0.359 -> 0.353, -0.012 to -0.001), which is why the cap was not promoted on
11-22, and warm-window volume went 1.37 -> 0.89. A PASS here therefore never means "better on light snow"."""


def pinned(name: str) -> dict:
    r = subprocess.run(["git", "-C", str(ROOT), "show", f"{PINNED}:public/{name}"], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"cannot read public/{name} at the pinned commit {PINNED[:7]} (a full clone is needed): {r.stderr.strip()[:200]}")
    return json.loads(r.stdout)


def node_json(expr: str):
    """Evaluate an expression against the app's own modules, so there is one list of resorts and ranges."""
    js = (f"import {{ RANGES }} from {json.dumps((ROOT / 'src/lib/outlook.js').as_uri())};"
          f"import {{ nbmLineResorts }} from {json.dumps((ROOT / 'scripts/blend/nbm-line.js').as_uri())};"
          f"console.log(JSON.stringify({expr}))")
    r = subprocess.run(["node", "--input-type=module", "-e", js], capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"node failed: {r.stderr[-300:]}")
    return json.loads(r.stdout)


def season_of(d: date) -> str | None:
    for name, (a, b) in WINTERS.items():
        if a <= d <= b:
            return name
    return "this season" if d >= THIS_SEASON_FROM else None


# ============================================================ arms
def add_base(J: pd.DataFrame, veto_ids) -> pd.DataFrame:
    """Baseline: today's rule at leads 4-6 plus the NBM veto at the veto resorts (a day with no NBM line keeps the 2 C rule)."""
    J = J.copy()
    use = J.resort_id.isin(veto_ids) & J.nbm_line.notna()
    J["base"] = np.where(use, J.cf_veto, J.sheet)
    return J


def add_candidate(J: pd.DataFrame, veto_ids, slr: dict) -> pd.DataFrame:
    """Candidate: the same with the ratio lowered to R(t). Nothing else differs."""
    J = J.copy()
    capped = []
    for r in J.itertuples():
        line = SW.slr_line_for(slr, r.resort_id)
        line = {**line, "warm": {**line["warm"], "promote": {"1-3": True, "4-7": True}}}
        capped.append(SW.r1(SW.snow_from(r.water, r.t, line, r.lead)))
    veto = J.resort_id.isin(veto_ids) & J.nbm_line.notna() & (J.z_fc < J.nbm_line)
    J["cand"] = np.where(veto, 0.0, capped)
    return J


def self_check(J: pd.DataFrame, ids14) -> tuple[bool, dict]:
    """Run 48199013693, pooled leads 4-6: the 14 resorts, every day through SELF_THROUGH, days with an NBM line, old rule against
    veto (amendment 1 of the prereg)."""
    g = J[J.resort_id.isin(ids14) & J.nbm_line.notna() & (J.local_date <= SELF_THROUGH)]
    old, veto = SW.scores(g.sheet, g.obs)["10"], SW.scores(g.cf_veto, g.obs)["10"]
    got = {"csi_old": old["csi"], "csi_veto": veto["csi"], "far_old": old["far"], "far_veto": veto["far"], "n": int(len(g))}
    ok = all(np.isfinite(got[k]) and abs(got[k] - v) <= SELF_TOL + EPS for k, v in SELF_CHECK.items())
    ok = ok and abs(len(g) - SELF_ROWS) <= SELF_ROWS_TOL * SELF_ROWS
    return bool(ok), got


# ============================================================ scoring
def at(f, o, thr) -> dict:
    h, fa, m, n = SW.cont(np.asarray(f, float), np.asarray(o, float), thr)
    nan = float("nan")
    return {"obs_events": h + m, "fc_events": h + fa, "pod": h / (h + m) if h + m else nan,
            # no forecast event = no false alarm (as sheet_warm_check.veto_group)
            "far": fa / (h + fa) if h + fa else 0.0, "csi": h / (h + fa + m) if h + fa + m else nan,
            "freq_bias": (h + fa) / (h + m) if h + m else nan, "brier01": (fa + m) / n if n else nan}


def volume(f, o) -> float:
    s = float(np.sum(o))
    return float(np.sum(f)) / s if s > 0 else float("nan")


def csi_range(g: pd.DataFrame, thr: float) -> dict:
    """CSI(cand) - CSI(base) with the prereg's range: wider of widened 7-day and plain 3-day date blocks."""
    if g.empty:
        return {"diff": None, "low": None, "high": None}
    day = np.array([d.toordinal() for d in g.local_date])
    o = g.obs.values >= thr
    return score.csi_difference(g.cand.values >= thr, g.base.values >= thr, o, day, CONF, RANGE_RULE)


def measure(g: pd.DataFrame) -> dict:
    """g: resort-day-lead rows with obs, base, cand, stratum."""
    key = ["resort_id", "local_date"]
    warm = g[g.stratum == "warm"]
    events = warm[warm.obs >= 10].drop_duplicates(key)
    differ = g[(g.base >= 10) != (g.cand >= 10)].drop_duplicates(key)
    out = {"rows": int(len(g)), "resort_days": int(len(g.drop_duplicates(key))), "warm_events": int(len(events)),
           "warm_event_dates": int(events.local_date.nunique()), "disagree": int(len(differ)),
           "resorts": sorted(g.resort_id.unique().tolist()),
           "arms": {a: {f"{t:g}": at(g[a], g.obs, t) for t in THR} for a in ("base", "cand")},
           "warm_pod": {a: at(warm[a], warm.obs, 10)["pod"] for a in ("base", "cand")},
           "warm_volume": {a: volume(warm[a], warm.obs) for a in ("base", "cand")},
           "volume_by_stratum": {st: {a: volume(g[g.stratum == st][a], g[g.stratum == st].obs) for a in ("base", "cand")}
                                 for st in ("warm", "cold", "unknown")},
           "csi_range": {f"{t:g}": csi_range(g, t) for t in THR}}
    return out


def verdict(m: dict) -> tuple[str, list[str]]:
    """The prereg's Test B verdict from measure()'s numbers."""
    short = [t for ok, t in ((m["warm_events"] >= MIN_EVENTS, f"{m['warm_events']} warm resort-days at 10 cm (need {MIN_EVENTS})"),
                             (m["warm_event_dates"] >= MIN_DATES, f"on {m['warm_event_dates']} dates (need {MIN_DATES})"),
                             (m["disagree"] >= MIN_DISAGREE, f"{m['disagree']} resort-days where the arms disagree (need {MIN_DISAGREE})"))
             if not ok]
    if short:
        return "NOT ENOUGH DATA", short
    b, c, r10, r20 = m["arms"]["base"]["10"], m["arms"]["cand"]["10"], m["csi_range"]["10"], m["csi_range"]["20"]
    fails = []
    if r10["high"] is not None and r10["high"] < -EPS:
        fails.append("the all-days CSI range at 10 cm is wholly below 0")
    if m["warm_pod"]["base"] - m["warm_pod"]["cand"] > WARM_POD_DROP + EPS:
        fails.append("the warm-day hit rate at 10 cm falls by more than 0.05")
    if b["pod"] - c["pod"] > POD_DROP + EPS:
        fails.append("the all-days hit rate falls by more than 0.02")
    if not c["far"] < b["far"] - EPS:
        fails.append("the all-days false alarm ratio at 10 cm is not lower")
    if fails:
        return "FAIL", fails
    vb, vc = m["warm_volume"]["base"], m["warm_volume"]["cand"]
    closer = bool(np.isfinite(vb) and np.isfinite(vc) and vb > 0 and vc > 0 and abs(math.log(vc)) < abs(math.log(vb)) - EPS)
    missing = [t for ok, t in (
        (c["csi"] >= b["csi"] - EPS, "all-days CSI at 10 cm is lower"),
        (r10["low"] is not None and r10["low"] > CSI10_LOW + EPS, "the low end of the CSI range at 10 cm is not above -0.01"),
        (closer, "the warm-day volume ratio is not closer to 1"),
        (r20["low"] is not None and r20["low"] > CSI20_LOW + EPS, "the low end of the CSI range at 20 cm is not above -0.02")) if not ok]
    return ("UNRESOLVED", missing) if missing else ("PASS", [])


# ============================================================ run
def load_days(con, base, meta, params, slr) -> tuple[pd.DataFrame, list[str], dict]:
    ids = sorted(r for r, m in meta.items() if m["mid_m"])
    parts, log, aligns = [], [], {}
    missing = {"no mid height": sorted(set(meta) - set(ids)), "no forecast": [], "no strict pillow pair": []}
    for i in range(0, len(ids), CHUNK):
        chunk = ids[i:i + CHUNK]
        J, lg, info = SW.joined_days(con, base, chunk, meta, params, slr, LEADS, NBM_LEADS, NBM_WHERE)
        log += [f"resorts {i + 1}-{i + len(chunk)}: {x}" for x in lg]
        missing["no forecast"] += sorted(set(chunk) - set(info["resorts_forecast"]))
        missing["no strict pillow pair"] += sorted(set(info["resorts_forecast"]) - set(info["resorts_pairs"]))
        if info["alignment"]:
            aligns[i] = info["alignment"]
        if J is not None and len(J):
            parts.append(J)
    if len(set(aligns.values())) > 1:
        raise SystemExit(f"the SNOTEL day alignment differs between resort groups ({aligns}): stopping, the truth would be mixed")
    if not parts:
        raise SystemExit("no resort-days with a forecast and truth: check the archive reads")
    return pd.concat(parts, ignore_index=True), log, missing


def fmt(x, nd=3):
    return "—" if x is None or (isinstance(x, float) and not np.isfinite(x)) else (f"{x:.{nd}f}" if isinstance(x, float) else str(x))


def section(title: str, m: dict) -> list[str]:
    L = ["", f"## {title}", "", f"rows (resort-day-leads) {m['rows']}; distinct resort-days {m['resort_days']}; resorts {len(m['resorts'])}; "
         f"warm resort-days observed >= 10 cm {m['warm_events']} on {m['warm_event_dates']} dates; disagreements at 10 cm {m['disagree']}", "",
         "| threshold | observed events | CSI base -> capped [90% of the gain] | hit rate | false alarm ratio | frequency bias | Brier 0/1 |",
         "|---|---|---|---|---|---|---|"]
    for t in THR:
        k = f"{t:g}"
        b, c, r = m["arms"]["base"][k], m["arms"]["cand"][k], m["csi_range"][k]
        L.append(f"| {k} cm | {b['obs_events']} | {fmt(b['csi'])} -> {fmt(c['csi'])} [{fmt(r['low'])}, {fmt(r['high'])}] | "
                 + " | ".join(f"{fmt(b[x])} -> {fmt(c[x])}" for x in ("pod", "far", "freq_bias", "brier01")) + " |")
    L += ["", f"warm-day hit rate at 10 cm: {fmt(m['warm_pod']['base'])} -> {fmt(m['warm_pod']['cand'])}; volume ratio by stratum: "
          + "; ".join(f"{st} {fmt(v['base'], 2)} -> {fmt(v['cand'], 2)}" for st, v in m["volume_by_stratum"].items())]
    return L


def main(argv):
    mode = argv[1]
    con, base = SL.connect(mode, argv[2:4] if mode == "r2" else argv[2:3])
    out = Path(argv[4] if mode == "r2" else argv[3])
    out.mkdir(parents=True, exist_ok=True)
    params, slr = pinned("blend.json"), pinned("slr.json")
    warm = slr.get("warm") or {}
    if len(warm.get("t") or []) < 2 or (warm.get("promote") or {}).get("4-7"):
        raise SystemExit("the pinned slr.json has no warm table, or already caps 4-7: the arms would not be what the prereg says")
    meta = SL.resorts_meta()
    names = node_json("{ veto: nbmLineResorts(), ranges: RANGES }")
    veto_ids = set(names["veto"])
    ids14 = set(sum((SW.RANGES[r] for r in SW.AS_RANGES), ()))
    J, log, missing = load_days(con, base, meta, params, slr)
    ok, got = self_check(J, ids14)
    line = (f"self-check (14 resorts, every day through {SELF_THROUGH}, leads 4-6, old rule -> veto, {got['n']} rows, expected "
            f"{SELF_ROWS}): CSI {fmt(got['csi_old'], 2)} -> "
            f"{fmt(got['csi_veto'], 2)} (expected 0.36 -> 0.40), FAR {fmt(got['far_old'], 2)} -> {fmt(got['far_veto'], 2)} "
            f"(expected 0.60 -> 0.54): {'REPRODUCED' if ok else 'MISMATCH'}")
    print(line, flush=True)
    if not ok:
        # old rule and veto only (nothing of the capped arm), so a second miss can be diagnosed
        g = J[J.resort_id.isin(ids14) & J.nbm_line.notna() & (J.local_date <= SELF_THROUGH)]
        for name, x in g.groupby(g.local_date.map(season_of).fillna("other")):
            old, veto = SW.scores(x.sheet, x.obs)["10"], SW.scores(x.cf_veto, x.obs)["10"]
            print(f"  {name}: {len(x)} rows, CSI {fmt(old['csi'])} -> {fmt(veto['csi'])}, FAR {fmt(old['far'])} -> {fmt(veto['far'])}")
        print("\n".join(f"  {x}" for x in log), flush=True)
        raise SystemExit("self-check against run 48199013693 failed: stopping before the capped arm is computed")
    J = add_candidate(add_base(J, veto_ids), veto_ids, slr)
    J["season"] = J.local_date.map(season_of)
    judged = J[J.season == JUDGED]
    m = measure(judged)
    v, why = verdict(m)
    sections = {"Judged: winter 2025-26, leads 4-6 pooled": m}
    for label, sub in (("Lead 4 alone (printed, never gated)", judged[judged.lead == 4]),
                       ("Leads 5-6 alone (printed, never gated; see reading 4 of the prereg)", judged[judged.lead >= 5])):
        sections[label] = measure(sub)
    for label, pick in (("the Cascades", lambda x: x["range"] == "the Cascades"), ("the Coast Mountains", lambda x: x["range"] == "the Coast Mountains"),
                        ("Tahoe", lambda x: x.get("sub") == "Tahoe")):
        sections[f"{label} alone (not gated)"] = measure(judged[judged.resort_id.isin([r for r, x in names["ranges"].items() if pick(x)])])
    sections["This season (beside, not gated)"] = measure(J[J.season == "this season"])
    L = ["# Test B: warm cap at leads 4-6", "", f"Generated {datetime.now(timezone.utc):%Y-%m-%d %H:%MZ}. Gates: "
         f"claude/prereg-snow-line-tests-2026-12-22.md (commit 950e0e2). Inputs pinned at {PINNED[:7]}. Public sources only.", "",
         f"**VERDICT: {v}**" + (f" ({'; '.join(why)})" if why else ""), "", BOARD_TABLE, "", "## Inputs", "", f"- {line}"]
    L += [f"- {k}: {', '.join(x) or 'none'}" for k, x in missing.items()] + [f"- {x}" for x in log]
    for title, sm in sections.items():
        L += section(title, sm)
    txt = "\n".join(L) + "\n"
    if any(p in txt.lower() for p in SL.PAID):
        raise SystemExit("report names a paid source; refusing to write it")
    (out / "warmcap_far.md").write_text(txt)
    (out / "warmcap_far.json").write_text(json.dumps({"verdict": v, "why": why, "self_check": got, "sections": sections,
                                                      "missing": missing}, indent=1, default=str))
    print(txt, flush=True)
    return v


if __name__ == "__main__":
    main(sys.argv)
