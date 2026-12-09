#!/usr/bin/env python3
"""NBM snow line in the sheet (flags.json forecast.nbmSnowLine): the reversal scoring, and the reproduction of the counterfactual.

    python3 scripts/verify/nbm_line_check.py review r2 <bucket> <account_id> <outDir>   # THE ONE COMMAND, run on/after day 21
    python3 scripts/verify/nbm_line_check.py review local <archiveDir> <outDir>
    python3 scripts/verify/nbm_line_check.py replay r2 <bucket> <account_id> <outDir>   # the live code on the archived counterfactual days

Public sources only (as scripts/verify/sheet_warm_check.py, which this reuses unchanged: same truth, same strict pairs, same warm
stratum, same 90 % ranges from 7-day date blocks).

REVERSAL RULE (written 2026-12-07 before the switch went live; same text in the PR and claude/state-2026-12-07-nbm-snow-line.md)
  What is scored: every lead-1 resort-day in the Cascades, the Coast Mountains and Tahoe that the live blend issued with snowSrc "nbm"
  (NBM's line was used, not the 2 C fallback), the NEW number (days[].snow) against the SHADOW (days[].snow2c, the number the 2 C rule
  gave on the same day, same file), both against the project's snow truth (SNOTEL / BC pillows, strict pairs) on WARM resort-days
  (observed day-mean at mid >= -1 C), exactly the sheet_warm_check.py method. Same days for both by construction.
  WHEN: after 21 days live AND 12 warm-day storms, whichever is LATER (both must hold). A warm-day storm = a date, pooled over the three
  ranges, with at least one warm lead-1 resort-day where the new number, the shadow or the observed snow is >= 10 cm (4 in).
  REVERT (flip forecast.nbmSnowLine to "off", or revert the commit) if, on that pooled lead-1 warm sample, EITHER
    - the new line's FAR at 4 in is NOT lower than the shadow's, OR
    - the new volume ratio (sum of snow / sum of observed) is WORSE: farther from 1 on the log scale, |ln new| > |ln shadow|, OR
    - (guards added after the Opus review of PR #28, because the warm stratum alone cannot show the veto is harmless elsewhere)
      the ALL-days CSI at 4 in (warm + cold + unknown, lead 1) is lower than the shadow's, OR the cold-stratum POD at 4 in dropped.
  Otherwise KEEP. Before the threshold the verdict is TOO EARLY and nothing is claimed. Per-range numbers, leads 2-3 and the 90 %
  ranges are printed beside the verdict but do not decide it. (Judgment thresholds, fixed before any live day exists.)
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).parent))
import sheet_warm_check as SW  # noqa: E402
import snow_level_check as SL  # noqa: E402

ROOT = SW.ROOT
MIN_DAYS, MIN_STORMS = 21, 12
THR = SW.GATE_THR
SCOPE = {"Cascades": SW.RANGES["Cascades"], "Coast": SW.RANGES["Coast"], "Tahoe": SW.RANGES["Tahoe"]}
RNG_OF = {r: k for k, v in SCOPE.items() for r in v}


# ============================================================ the decision (pure; tested)
def _vol(f, o):
    return float(np.sum(f) / np.sum(o)) if np.sum(o) > 0 else float("nan")


def decide(df: pd.DataFrame, new="new", shadow="shadow", lead: int = 1) -> dict:
    """df: resort-day rows with obs, local_date, lead, stratum, range, new, shadow. Lead-`lead` warm stratum only."""
    g = df[(df.lead == lead) & (df.stratum == "warm") & df.obs.notna() & df[new].notna() & df[shadow].notna()]
    out = {"lead": lead, "n": int(len(g)), "dates": int(g.local_date.nunique())}
    if g.empty:
        out.update(verdict="TOO EARLY", why="no scored warm resort-days yet", storms=0)
        return out
    storm = g[(g.obs >= THR) | (g[new] >= THR) | (g[shadow] >= THR)]
    out["storms"] = int(storm.local_date.nunique())
    sc_new, sc_old = SW.scores(g[new], g.obs), SW.scores(g[shadow], g.obs)
    out["new"] = {"ratio": sc_new["ratio"], "far10": sc_new["10"]["far"], "csi10": sc_new["10"]["csi"], "fc_events": sc_new["10"]["fc_events"]}
    out["shadow"] = {"ratio": sc_old["ratio"], "far10": sc_old["10"]["far"], "csi10": sc_old["10"]["csi"], "fc_events": sc_old["10"]["fc_events"]}
    out["obs_events"] = sc_new["10"]["obs_events"]
    ci = SW.boot(g, {"far_new_minus_shadow": lambda s: SW._far(s[new].values, s.obs.values) - SW._far(s[shadow].values, s.obs.values),
                     "ratio_new": lambda s: SW._ratio(s[new].values, s.obs.values),
                     "ratio_shadow": lambda s: SW._ratio(s[shadow].values, s.obs.values)})
    out["ci90"] = ci
    # No >= 4 in call at all means no false alarm: FAR counts as 0 (nothing to be wrong about), never as missing.
    fn = 0.0 if out["new"]["fc_events"] == 0 else out["new"]["far10"]
    fs = 0.0 if out["shadow"]["fc_events"] == 0 else out["shadow"]["far10"]
    rn, rs = out["new"]["ratio"], out["shadow"]["ratio"]
    far_ok = bool(np.isfinite(fn) and np.isfinite(fs) and fn < fs)
    vol_worse = bool(np.isfinite(rn) and np.isfinite(rs) and rn > 0 and rs > 0 and abs(math.log(rn)) > abs(math.log(rs)))
    out["far_lower"], out["volume_worse"] = far_ok, vol_worse
    # Guards beyond the warm stratum (Opus review of PR #28): the veto must not cost skill on the days it was not designed for.
    a = df[(df.lead == lead) & df.obs.notna() & df[new].notna() & df[shadow].notna()]
    ca, cs = SW.scores(a[new], a.obs), SW.scores(a[shadow], a.obs)
    out["all_days"] = {"n": int(len(a)), "csi10_new": ca["10"]["csi"], "csi10_shadow": cs["10"]["csi"]}
    cold = a[a.stratum == "cold"]
    cc, cco = (SW.scores(cold[new], cold.obs), SW.scores(cold[shadow], cold.obs)) if len(cold) else (None, None)
    out["cold"] = {"n": int(len(cold)), "pod10_new": cc["10"]["pod"] if cc else float("nan"), "pod10_shadow": cco["10"]["pod"] if cco else float("nan")}
    csi_drop = bool(np.isfinite(ca["10"]["csi"]) and np.isfinite(cs["10"]["csi"]) and ca["10"]["csi"] < cs["10"]["csi"] - 1e-12)
    pod_drop = bool(cc and np.isfinite(cc["10"]["pod"]) and np.isfinite(cco["10"]["pod"]) and cc["10"]["pod"] < cco["10"]["pod"] - 1e-12)
    out["all_days_csi_lower"], out["cold_pod_dropped"] = csi_drop, pod_drop
    if out["dates"] < MIN_DAYS or out["storms"] < MIN_STORMS:
        out.update(verdict="TOO EARLY", why=f"{out['dates']} scored dates (need {MIN_DAYS}) and {out['storms']} warm-day storms (need {MIN_STORMS})")
    elif (not far_ok) or vol_worse or csi_drop or pod_drop:
        out.update(verdict="REVERT", why="; ".join(x for x in (
            "warm FAR at 4 in not lower than the shadow's" if not far_ok else "", "warm volume ratio worse than the shadow's" if vol_worse else "",
            "all-days CSI at 4 in lower than the shadow's" if csi_drop else "", "cold-day POD at 4 in dropped" if pod_drop else "") if x))
    else:
        out.update(verdict="KEEP", why="FAR at 4 in lower and volume ratio not worse")
    return out


def decide_report(df: pd.DataFrame, new="new", shadow="shadow") -> tuple[str, dict]:
    pooled = decide(df, new, shadow, 1)
    L = ["## Reversal rule: NBM snow line vs the 2 C shadow, same days (warm stratum, lead 1, pooled Cascades + Coast + Tahoe)", ""]
    f = lambda x: "—" if x is None or (isinstance(x, float) and not np.isfinite(x)) else f"{x:.2f}"  # noqa: E731
    L.append(f"**VERDICT: {pooled['verdict']}**" + (f" — {pooled['why']}" if pooled.get("why") else ""))
    if pooled["n"]:
        L += ["", f"warm resort-days {pooled['n']} on {pooled['dates']} dates; warm-day storms {pooled['storms']}; observed >= 4 in {pooled['obs_events']}", "",
              "| | volume ratio | FAR 4 in | CSI 4 in | sheet >= 4 in |", "|---|---|---|---|---|"]
        for k in ("new", "shadow"):
            v = pooled[k]
            L.append(f"| {'NEW (NBM line)' if k == 'new' else 'SHADOW (2 C)'} | {f(v['ratio'])} | {f(v['far10'])} | {f(v['csi10'])} | {v['fc_events']} |")
        c = pooled["ci90"]["far_new_minus_shadow"]
        L.append(f"\nFAR new - shadow 90 % range [{f(c[0])}, {f(c[1])}]")
    L += ["", "Beside the verdict (does not decide it):", "", "| range / lead | n (dates) | new ratio / FAR / CSI | shadow ratio / FAR / CSI |", "|---|---|---|---|"]
    for rng in list(SCOPE) + ["ALL"]:
        for lead in (1, 2, 3):
            sub = df if rng == "ALL" else df[df.range == rng]
            r = decide(sub, new, shadow, lead)
            if r["n"]:
                L.append(f"| {rng} lead {lead} | {r['n']} ({r['dates']}) | {f(r['new']['ratio'])} / {f(r['new']['far10'])} / {f(r['new']['csi10'])} | "
                         f"{f(r['shadow']['ratio'])} / {f(r['shadow']['far10'])} / {f(r['shadow']['csi10'])} |")
    return "\n".join(L) + "\n", pooled


# ============================================================ live as-issued days (git history of public/blend-forecast.json)
def issued_days(root=ROOT, path="public/blend-forecast.json", since: str | None = None) -> tuple[pd.DataFrame, dict]:
    """Every committed blend-forecast.json that carries meta.nbmSnowLine: for each resort, date and lead the LAST file issued.
    Rows with snowSrc "nbm" are scored; "2c-fallback" days are counted, not scored (new == shadow there by construction)."""
    cols = ["resort_id", "local_date", "lead", "new", "shadow", "src", "line", "fetched_at"]
    args = ["git", "-C", str(root), "log", "--format=%H"] + ([f"--since={since}"] if since else []) + ["--", path]
    try:
        shas = subprocess.run(args, capture_output=True, text=True, check=True).stdout.split()
    except Exception as e:  # noqa: BLE001
        print(f"issued_days: git history not readable ({e})")
        return pd.DataFrame(columns=cols), {"files": 0}
    rows, files = [], 0
    for sha in shas:
        try:
            doc = json.loads(subprocess.run(["git", "-C", str(root), "show", f"{sha}:{path}"], capture_output=True, text=True, check=True).stdout)
        except Exception:  # noqa: BLE001
            continue
        if not doc.get("nbmSnowLine"):
            continue
        files += 1
        fa = doc.get("fetchedAt")
        for rid, r in (doc.get("resorts") or {}).items():
            for d in r.get("days", []):
                if d.get("snowSrc") and d.get("lead") in SW.LEADS and d.get("snow") is not None and d.get("snow2c") is not None:
                    rows.append((rid, pd.Timestamp(d["date"]).date(), int(d["lead"]), float(d["snow"]), float(d["snow2c"]), d["snowSrc"], d.get("nbmLine"), fa))
    df = pd.DataFrame(rows, columns=cols)
    if len(df):
        df = df.sort_values("fetched_at").groupby(["resort_id", "local_date", "lead"]).tail(1).reset_index(drop=True)
    info = {"files": files, "resort_days": int(len(df)), "nbm": int((df.src == "nbm").sum()) if len(df) else 0,
            "fallback": int((df.src == "2c-fallback").sum()) if len(df) else 0}
    return df, info


# ============================================================ truth (the same steps as sheet_warm_check.main, up to the resort-day truth)
def truth(con, base):
    meta = SL.resorts_meta()
    targets = sorted(set(sum(SW.RANGES.values(), ())))
    D = SW.load(con, base, targets)
    mp = D["map"]
    mp_near = mp.sort_values("km").drop_duplicates(["source", "station_id"]).reset_index(drop=True)
    nbm1 = SL.nbm_days(D["nbm"], meta, 1)
    sn = SL.snotel_days(D["snotel"], mp_near, meta, nbm1)
    sn_df = sn[0] if isinstance(sn, tuple) else pd.DataFrame()
    parts = [x for x in (sn_df, SL.bc_days(D["bc"], mp_near, meta), SL.eccc_days(D["eccc"], mp_near, meta)) if len(x)]
    tr = pd.concat(parts, ignore_index=True)
    st = SW.station_amounts(tr, SL.station_tday(D["temps"], mp_near, meta))
    strict = SW.make_pairs(mp, meta, SW.STRICT_KM, SW.STRICT_DZ)
    return SW.resort_truth(st, strict[strict.source.isin(["snotel", "bc-asws"])], meta, "pillow"), D, meta


def review(mode, args, out: Path):
    con, base = SL.connect(mode, args)
    rt, _, _ = truth(con, base)
    iss, info = issued_days()
    lines = [f"as-issued blend files with the NBM line: {info.get('files')}; resort-days {info.get('resort_days', 0)} "
             f"(NBM line used {info.get('nbm', 0)}, 2 C fallback {info.get('fallback', 0)}; fallbacks are not scored)"]
    live = iss[iss.src == "nbm"] if len(iss) else iss
    j = live.merge(rt, on=["resort_id", "local_date"], how="inner") if len(live) else pd.DataFrame()
    if len(j):
        j = j[j.obs.notna()].copy()
        j["range"] = j.resort_id.map(RNG_OF)
        j = j[j.range.notna()]
        j["stratum"] = np.where(j.T_mid_obs.isna(), "unknown", np.where(j.T_mid_obs >= SW.WARM_T, "warm", "cold"))
    else:
        j = pd.DataFrame(columns=["resort_id", "local_date", "lead", "new", "shadow", "obs", "stratum", "range"])
    txt, pooled = decide_report(j)
    out.mkdir(parents=True, exist_ok=True)
    (out / "nbm_line_review.md").write_text("# NBM snow line review\n\n" + "\n".join(f"- {x}" for x in lines) + "\n\n" + txt)
    (out / "nbm_line_review.json").write_text(json.dumps(pooled, indent=1, default=str))
    print("\n".join(lines))
    print(txt)
    return pooled


# ============================================================ replay: the live JS on the archived counterfactual days
def replay(mode, args, out: Path):
    """1. SW.main scores the counterfactual (its own numbers, unchanged).  2. Every archived (resort, day, lead) is run through the LIVE
    scripts/blend/nbm-line.js: its day line from the cycle's raw blocks must equal snow_level_check.nbm_days, and its veto on the
    sheet's number must equal cf_veto.  3. decide() is exercised on the same frame (new = cf_veto, shadow = sheet)."""
    out.mkdir(parents=True, exist_ok=True)
    if (out / "sheet_warm.json").exists() and (out / "resort_days.csv").exists():
        # Scored by a separate process (workflow step "Score the counterfactual"): two runs died in this process right after SW.main
        # ("runner received a shutdown signal", exit 143), so the heavy scoring and the replay no longer share one process.
        res = json.loads((out / "sheet_warm.json").read_text())["results"]
        print("replay: using the counterfactual scored by sheet_warm_check.py in this job")
    else:
        res, sens = SW.main(["x", mode] + args + [str(out)])
        del sens
    rd = pd.read_csv(out / "resort_days.csv", parse_dates=["local_date"])
    rd["local_date"] = rd.local_date.dt.date
    import gc
    gc.collect()    # run 48187606943 was killed ("runner received a shutdown signal") right after SW.main while this reloaded everything: load only NBM
    con, base = SL.connect(mode, args)
    meta = SL.resorts_meta()
    ids = SL.lit(sorted(set(sum(SW.RANGES.values(), ()))))
    nb = con.execute(f"""
      SELECT resort_id, issued_at, variable, valid_start, valid_end, value FROM {SL.src(base, 'nbm')}
      WHERE resort_id IN {ids} AND parser_version = 'nbm-3' AND hour(issued_at) = 12
        AND variable IN ('precip', 'snow_level_min', 'snow_level_max') AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, variable, valid_start ORDER BY fetched_at DESC) = 1""").df()
    D = {"nbm": nb}
    nb["vs"] = pd.to_datetime(nb.valid_start, utc=True)
    nb["iss"] = pd.to_datetime(nb.issued_at, utc=True)
    w = nb.pivot_table(index=["resort_id", "iss", "vs"], columns="variable", values="value", aggfunc="last").reset_index()
    for v in ("precip", "snow_level_min", "snow_level_max"):
        if v not in w:
            w[v] = np.nan
    cycles: dict[str, dict] = {}
    nn = lambda x: None if x is None or not np.isfinite(x) else float(x)  # noqa: E731
    for r in w.itertuples():
        cycles.setdefault(r.resort_id, {}).setdefault(r.iss.strftime("%Y-%m-%dT%H:%M:%SZ"), []).append(
            [r.vs.strftime("%Y-%m-%dT%H:%M:%SZ"), nn(r.precip), nn(r.snow_level_min), nn(r.snow_level_max)])
    tz = {r: m["tz"] for r, m in meta.items()}
    want = []
    for lead in SW.LEADS:
        for r in SL.nbm_days(D["nbm"], meta, lead).itertuples():
            want.append({"resort_id": r.resort_id, "date": str(r.local_date), "lead": lead, "cycle": r.cycle, "py_line": nn(r.nbm_line)})
    cases = [{"resort_id": k["resort_id"], "date": k["date"], "lead": k["lead"], "cycle": pd.Timestamp(k["cycle"]).strftime("%Y-%m-%dT%H:%M:%SZ"), "py_line": k["py_line"]} for k in want]
    sheet = {(r.resort_id, str(r.local_date), int(r.lead)): r for r in rd.itertuples()}
    veto = []
    for c in cases:
        r = sheet.get((c["resort_id"], c["date"], c["lead"]))
        if r is not None and np.isfinite(r.nbm_line):
            veto.append({"resort_id": c["resort_id"], "date": c["date"], "lead": c["lead"], "line": float(r.nbm_line), "mid": float(r.z_fc),
                         "sheet": float(r.sheet), "cf_veto": float(r.cf_veto)})
    payload = {"cycles": {k: v for k, v in cycles.items() if k in tz}, "tz": tz, "cases": cases, "veto": veto}
    (out / "replay_in.json").write_text(json.dumps(payload))
    js = subprocess.run(["node", str(ROOT / "scripts/verify/nbm_line_replay.mjs"), str(out / "replay_in.json")], capture_output=True, text=True)
    if js.returncode:
        raise SystemExit(f"replay: node failed: {js.stderr[-500:]}")
    got = json.loads(js.stdout)
    L = [f"day line: {got['line_cases']} resort-day-leads; JS line differs from python nbm_days on {got['line_mismatch']} (max abs diff {got['line_max_abs']:.6f} m); "
         f"JS has no line where python has one on {got['js_missing']}, JS has a line where python has none on {got['js_extra']}",
         f"veto: {got['veto_cases']} warm-stratum-eligible resort-days with a line; JS snow differs from cf_veto on {got['veto_mismatch']}"]
    if got["line_mismatch"] or got["js_missing"] or got["js_extra"] or got["veto_mismatch"]:
        L.append("REPLAY FAILED: the live code does not reproduce the scored counterfactual")
    else:
        L.append("REPLAY OK: the live code reproduces the scored counterfactual exactly")
    J = rd.copy()
    J = J.rename(columns={"cf_veto": "new", "sheet": "shadow"})
    txt, pooled = decide_report(J)
    tbl = ["| range | lead | days | sheet ratio / FAR4 / CSI4 | CF-veto ratio / FAR4 / CSI4 |", "|---|---|---|---|---|"]
    f2 = SW.f2
    for r in res:
        if r.get("cf_days") and r["lead"] == 1 and r["range"] in SW.WARM_RANGES + ("Wasatch (cold control)", "Colorado (cold control)"):
            s, v = r["cf_sheet_same_days"], r["cf_veto"]
            tbl.append(f"| {r['range']} | 1 | {r['cf_days']} | {f2(s['ratio'])} / {f2(s['10']['far'])} / {f2(s['10']['csi'])} | {f2(v['ratio'])} / {f2(v['10']['far'])} / {f2(v['10']['csi'])} |")
    body = "# Replay\n\n" + "\n".join(f"- {x}" for x in L) + "\n\n" + "\n".join(tbl) + "\n\n" + txt
    (out / "nbm_line_replay.md").write_text(body)
    print(body)
    if "FAILED" in body:
        raise SystemExit(1)


def main(argv):
    if len(argv) < 4 or argv[1] not in ("review", "replay"):
        print(__doc__)
        raise SystemExit(2)
    kind, mode = argv[1], argv[2]
    args = argv[3:5] if mode == "r2" else argv[3:4]
    out = Path(argv[5] if mode == "r2" else argv[4])
    (review if kind == "review" else replay)(mode, args, out)


if __name__ == "__main__":
    main(sys.argv)
