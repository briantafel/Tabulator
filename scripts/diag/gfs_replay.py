#!/usr/bin/env python3
"""Replay: what do the blend's GFS factor and weight at leads 5-7 cost or earn THIS season? (2026-12-22, read-only)

    python3 scripts/diag/gfs_replay.py <archiveDir> <outDir>

Why: public/blend.json multiplies GFS water by about 2.0 at leads 5-7 because it was fitted on 2024-25 Previous Runs
rows that are 60-75% short there. This season's rows are not (scripts/diag/gfs_lead57.py, run 51138996346).

Inputs: public only. <archiveDir> holds open-meteo-previous-runs (this season's months), snotel and bc-asws. Pairs are built by
the live scripts/verify/build.py, blended by scripts/model/refit.py's scored_rows. build.py takes each resort's mid height from
Snow-Forecast archive rows; those are not downloaded, so a one-row-per-resort stub carries the same heights from the
committed src/data/sf-elevations.json (no forecast value in it). A real snow-forecast folder in <archiveDir> stops the run.

OPTIONS. Only GFS at leads 5, 6, 7 changes; every other factor and weight is public/blend.json as it stands.
  a  v1     current factors (1.68-2.0) and weights.
  b  f1.2   GFS factor 1.2 in every region, v1 weights kept.
  c  drop   GFS weight 0, so ECMWF and GEM are re-normalised.
Where 1.2 comes from: PRE-DECLARED as the value Brian approved. It has two origins and one is not clean. (1) "GFS about 15% low
at leads 4-7 against observations, to late November" gives 1/0.85 = 1.18, and those days ARE among the scored pairs. (2) A
clean cross-check uses no observation from this season: v1's pooled GFS factor at lead L (2024-25, sound rows) times this
season's GFS water at lead L over its mean at leads 5-7 (run 51138996346, forecasts only: 1.00 0.81 0.79 0.76, then
0.69 0.78 0.69, mean 0.72). L = 1, 2, 3, 4 give 1.21, 1.09, 1.14, 1.07, mean 1.13. So 1.2 is at the top of the clean range.
Hence two extra printouts that NEVER enter the verdict: the same replay with 1.1, and all options on December days only.
v1's GFS weights at leads 5-7 (0.31-0.33) also came from the faulty rows, but they match lead 4's sound 0.315, and nothing
clean exists to refit them on, so b keeps them.

SCORING. Strict mid-tier SNOTEL / BC pillow pairs, water, live season, Washington excluded (its low stations miss rain; same as
refit.py). Thresholds are the scorer's: 2.5, 10, 20 mm. Missing is dropped, never zero; a resort-day-lead where GFS is
the only model is dropped from every option, so all options are judged on identical rows. Volume = sum forecast / sum observed.
90% ranges: whole valid dates resampled together (leads 5-7 of one date stay together), both options on the same draw.

DECISION RULE, written before the first run. Pooled leads 5-7; option X minus a.
  UNREADABLE unless all hold: SNOTEL alignment is end-of-day (Verify's own finding on the full archive); at least 20 dates and 60
    events at >= 10 mm; GFS water at each of leads 5, 6, 7 is at least 0.6 of lead 4 on the same resort-days (the faulty
    winters show 0.28-0.43); and this rebuild reproduces public/refit-report.json's v1 at leads 4-7, walk-forward dates
    (rows within 5%, volume within 0.05, CSI at 2.5 and 10 mm within 0.03).
  Otherwise the first that applies:
  HARMFUL        CSI difference range wholly below 0 at 2.5 or 10 mm.
  MORE BIASED    |ln volume| or |ln frequency bias at 10 mm| grows, range wholly on the worse side.
  BETTER         CSI difference range wholly above 0 at 2.5 or 10 mm.
  SAFER          CSI range stays above -0.03 at both 2.5 and 10 mm, and |ln volume| shrinks, range wholly on the better side.
  UNRESOLVED     none of these.
  Only BETTER or SAFER supports proposing a live change (which still needs Brian's yes). If both b and c qualify, take b, the
  smaller change, unless c minus b has a CSI range wholly above 0 at 2.5 or 10 mm and not wholly below 0 at the other.
  If neither qualifies, this replay gives no reason to change the numbers; the data fault stays proven either way. MORE BIASED would
  mean the 2.0 is covering for dryness elsewhere in the blend, NOT that 2.0 is a right GFS factor.
  20 mm, single leads, the 1.1 line and December are printed for reading only.

WHAT THE SAMPLE CAN AND CANNOT RESOLVE. About 45-50 early-season dates, about 30 resorts, three leads that share the same storms, so
far fewer independent cases than rows. It can show a volume shift of 10-20%. By earlier work (canada_water.py: about 238 events
for 0.05 CSI, about 1,485 for 0.02) it can show a CSI change of roughly 0.05 at 10 mm, not 0.02. It cannot settle 20 mm,
single regions, storm types, mid-winter cold storms or leads 8-10 (which borrow lead 7). Date blocks ignore storms that
last several days, so the ranges are somewhat too narrow; two options at two thresholds also give chance more than one try.
Truth is station water, not slope snow. One season: no result here is a general accuracy claim.
"""
from __future__ import annotations

import copy
import json
import sys
from datetime import date
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "scripts" / "verify"), str(ROOT / "scripts" / "model")]
import build as verify_build  # noqa: E402
import refit  # noqa: E402
from blend import N_BOOT, SEED, THRESHOLDS, csi_counts  # noqa: E402

GFS, LEADS = "gfs_seamless", (5, 6, 7)
FACTOR, FACTOR_SENS = 1.2, 1.1
MIN_DATES, MIN_EVENTS10, MIN_CLIFF, MARGIN = 20, 60, 0.6, -0.03
BEFORE_SEASON = date(2026, 7, 1)   # "cutoff" handed to scored_rows: before every live day, so each day uses the option
DECEMBER = np.datetime64("2026-12-01")
STUB = "source=mid-height-stub"
ALLOWED = {"source=open-meteo-previous-runs", "source=snotel", "source=bc-asws", STUB}


def with_gfs(v1: dict, factor: float | None) -> dict:
    """v1 with the GFS factor replaced at leads 5-7, or (None) GFS given weight 0 there."""
    p = copy.deepcopy(v1)
    for n in LEADS:
        if factor is None:
            p["weights"][str(n)][GFS] = 0.0
            continue
        p["pooled_factors"][f"{GFS}|{n}"] = factor
        for k in p["factors"]:
            if k.startswith(f"{GFS}|{n}|"):
                p["factors"][k] = factor
    return p


def build_pairs(archive: Path, out: Path) -> tuple[Path, str]:
    extra = {p.name for p in archive.glob("source=*")} - ALLOWED
    if extra:
        raise SystemExit(f"refusing to run: {sorted(extra)} is not one of the three public sources this replay may read")
    heights = json.loads((ROOT / "src/data/sf-elevations.json").read_text())
    (archive / STUB).mkdir(exist_ok=True)
    con = duckdb.connect()
    con.execute("CREATE TABLE h(resort_id VARCHAR, elevation_m INTEGER)")
    con.executemany("INSERT INTO h VALUES (?, ?)", list(heights.items()))
    # The label build.py looks for; value is NULL, so no forecast row can come from it.
    con.execute(f"""COPY (SELECT 'snow-forecast' AS source, 'forecast' AS kind, resort_id, 'mid' AS tier, elevation_m,
        'height-only' AS variable, CAST(NULL AS DOUBLE) AS value FROM h) TO '{archive / STUB / 'heights.parquet'}' (FORMAT parquet)""")
    stats = verify_build.build(archive, out, ROOT / "src/data/resorts.json")
    return out / "pairs.parquet", stats["alignment"]["used"]


def rows(con, a: dict, b: dict) -> dict:
    """refit.py's own blend of two parameter sets on the same live resort-day-leads (its columns v1 and rf are A and B)."""
    return refit.scored_rows(con, a, {BEFORE_SEASON: b})


def score(r: dict, leads, since=None) -> dict | None:
    """Absolute scores of A and B, and B minus A with date-block 90% ranges."""
    m = np.isin(r["lead"], leads)
    if since is not None:
        m &= r["local_date"] >= since
    if not m.any():
        return None
    dates, inv = np.unique(r["local_date"][m], return_inverse=True)
    nd = len(dates)
    idx = np.random.default_rng(SEED).integers(0, nd, size=(N_BOOT, nd))
    obs = r["obs"][m]
    out = {"rows": int(m.sum()), "dates": nd, "first": str(dates[0])[:10], "last": str(dates[-1])[:10], "events": {}}

    def both(x):   # whole-sample sum, then the bootstrap sums
        return np.concatenate([[x.sum()], x[idx].sum(1)])

    def rng(x):
        x = x[1:][np.isfinite(x[1:])]
        return (float(np.percentile(x, 5)), float(np.percentile(x, 95))) if len(x) else (float("nan"),) * 2

    s = {}
    with np.errstate(divide="ignore", invalid="ignore"):
        ob = both(np.bincount(inv, obs, nd))
        for k, f in (("A", np.asarray(r["v1"][m], float)), ("B", np.asarray(r["rf"][m], float))):
            s[k, "vol"] = both(np.bincount(inv, f, nd)) / ob
            for t in THRESHOLDS:
                h, fa, mi = (both(x) for x in csi_counts(f >= t, obs >= t, inv, nd))
                s[k, f"csi{t:g}"] = h / (h + fa + mi)
                s[k, f"fb{t:g}"] = (h + fa) / (h + mi)
                s[k, f"pod{t:g}"] = h / (h + mi)
                s[k, f"far{t:g}"] = fa / (h + fa)
                out["events"][f"{t:g}"] = int((h + mi)[0])
        names = [n for k, n in s if k == "A"]
        out["A"] = {n: float(s["A", n][0]) for n in names}
        out["B"] = {n: float(s["B", n][0]) for n in names}
        out["diff"] = {n: (float(s["B", n][0] - s["A", n][0]), *rng(s["B", n] - s["A", n])) for n in names}
        # Bias error = |ln ratio|: 1.25 and 0.80 are equally wrong. Below 0 = B is less biased.
        bias = {n: np.abs(np.log(s["B", n])) - np.abs(np.log(s["A", n])) for n in ("vol", "fb10")}
        out["bias"] = {n: (float(x[0]), *rng(x)) for n, x in bias.items()}
    return out


def verdict(x: dict) -> str:
    csi = [x["diff"][k] for k in ("csi2.5", "csi10")]
    if any(hi < 0 for _, _, hi in csi):
        return "HARMFUL"
    if any(lo > 0 for _, lo, _ in x["bias"].values()):
        return "MORE BIASED"
    if any(lo > 0 for _, lo, _ in csi):
        return "BETTER"
    if all(lo > MARGIN for _, lo, _ in csi) and x["bias"]["vol"][2] < 0:
        return "SAFER"
    return "UNRESOLVED"


def choose(vb: str, vc: str, c_minus_b: dict) -> str:
    ok = {"BETTER", "SAFER"}
    if vb in ok and vc in ok:
        d = [c_minus_b["diff"][k] for k in ("csi2.5", "csi10")]
        return "c" if any(lo > 0 for _, lo, _ in d) and not any(hi < 0 for _, _, hi in d) else "b"
    return "b" if vb in ok else "c" if vc in ok else "none"


def reproduces(r: dict, report: dict) -> tuple[bool, str]:
    """Does this rebuild give the v1 scores the weekly refit published from Verify's own table? Same dates, leads 4-7."""
    want = report["walk_forward"]["leads_4_7"]
    start = np.datetime64(report["cutoffs"][0]) + 1
    days = np.unique(r["local_date"][r["local_date"] >= start])[:want["days"]]
    m = np.isin(r["local_date"], days)
    got = refit.compare({k: v[m] for k, v in r.items()}, 4, 7, start.astype(object)) if len(days) else {"rows": 0}
    if not got["rows"]:
        return False, "no rows on the published dates"
    ok = (got["days"] == want["days"] and abs(got["rows"] / want["rows"] - 1) <= 0.05
          and abs(got["volume_v1"] - want["volume_v1"]) <= 0.05
          and all(abs(got[f"csi{t}"]["v1"] - want[f"csi{t}"]["v1"]) <= 0.03 for t in ("2.5", "10")))
    show = lambda x: f"{x['days']} dates, {x['rows']} rows, volume {x['volume_v1']}, CSI {x['csi2.5']['v1']} / {x['csi10']['v1']}"
    return ok, f"here {show(got)}; published {show(want)}"


def cliff(con) -> dict[int, float]:
    """GFS water at leads 5-7 over lead 4, on resort-days that have all four."""
    q = con.execute(f"""WITH g AS (SELECT resort_id, local_date, lead, fc FROM d
          WHERE split = 'live' AND model = '{GFS}' AND lead BETWEEN 4 AND 7),
        k AS (SELECT resort_id, local_date FROM g GROUP BY ALL HAVING count(DISTINCT lead) = 4)
        SELECT lead, sum(fc) FROM g JOIN k USING (resort_id, local_date) GROUP BY lead""").fetchall()
    w = dict(q)
    return {n: w[n] / w[4] if w.get(4) else 0.0 for n in LEADS if n in w}


def rngtxt(t, p=3):
    return f"{t[0]:+.{p}f} ({t[1]:+.{p}f} to {t[2]:+.{p}f})"


def show(title: str, results: list[tuple[str, dict]]) -> None:
    x = results[0][1]
    print(f"\n### {title}\n{x['dates']} dates ({x['first']} to {x['last']}), {x['rows']} rows, events at 2.5 / 10 / 20 mm: "
          + " / ".join(str(v) for v in x["events"].values()) + "\n")
    print("| option | volume | " + " | ".join(f"{m} {t:g}" for t in THRESHOLDS for m in ("CSI", "freq bias", "POD", "FAR")) + " |")
    print("|" + "---|" * (2 + 4 * len(THRESHOLDS)))
    for name, s in [("a v1", x["A"])] + [(n, y["B"]) for n, y in results if "minus" not in n]:
        print(f"| {name} | {s['vol']:.2f} | " + " | ".join(f"{s[m + format(t, 'g')]:.{p}f}" for t in THRESHOLDS
              for m, p in (("csi", 3), ("fb", 2), ("pod", 2), ("far", 2))) + " |")
    print("\n| paired difference (90% range) | volume | " + " | ".join(f"{m} {t:g}" for t in THRESHOLDS for m in ("CSI", "freq bias")) + " |")
    print("|" + "---|" * (2 + 2 * len(THRESHOLDS)))
    for name, y in results:
        d = y["diff"]
        print(f"| {name if 'minus' in name else name + ' minus a'} | {rngtxt(d['vol'], 2)} | " + " | ".join(
              rngtxt(d[m + format(t, "g")], p) for t in THRESHOLDS for m, p in (("csi", 3), ("fb", 2))) + " |")


def judge(pairs: Path, align: str, v1: dict, report: dict) -> dict:
    con = duckdb.connect()
    refit.load(con, pairs)
    b, c = with_gfs(v1, FACTOR), with_gfs(v1, None)
    same, detail = reproduces(rows(con, v1, v1), report)   # before the GFS-only rows go: the published table kept them
    gone = con.execute(f"""SELECT count(*) FROM (SELECT 1 FROM d WHERE split = 'live' AND lead IN {LEADS}
        GROUP BY resort_id, local_date, lead HAVING bool_and(model = '{GFS}'))""").fetchone()[0]
    con.execute(f"""DELETE FROM d WHERE split = 'live' AND lead IN {LEADS} AND (resort_id, local_date, lead) IN
        (SELECT (resort_id, local_date, lead) FROM d WHERE split = 'live' GROUP BY resort_id, local_date, lead HAVING bool_and(model = '{GFS}'))""")
    cl = cliff(con)
    ab, ac, bc = rows(con, v1, b), rows(con, v1, c), rows(con, b, c)
    for r in (ab, ac):   # only leads 5-7 may move
        keep = ~np.isin(r["lead"], LEADS)
        if not np.allclose(r["v1"][keep], r["rf"][keep], rtol=0, atol=1e-9):
            raise SystemExit("an option moved a lead outside 5-7")
    pooled = [("b f1.2", score(ab, LEADS)), ("c drop", score(ac, LEADS)), ("c minus b", score(bc, LEADS))]
    if pooled[0][1] is None:
        raise SystemExit("no scored rows at leads 5-7")
    x = pooled[0][1]
    checks = [("SNOTEL alignment end-of-day", align == "end", align),
              (f"at least {MIN_DATES} dates", x["dates"] >= MIN_DATES, str(x["dates"])),
              (f"at least {MIN_EVENTS10} events at 10 mm", x["events"]["10"] >= MIN_EVENTS10, str(x["events"]["10"])),
              ("GFS leads 5-7 not short against lead 4", len(cl) == 3 and min(cl.values()) >= MIN_CLIFF,
               ", ".join(f"lead {n} {v:.2f}" for n, v in sorted(cl.items()))),
              ("v1 reproduces public/refit-report.json", same, detail)]
    print("## GFS leads 5-7 replay, this season, water at strict mid pairs, Washington excluded\n\n| check | ok | value |\n|---|---|---|")
    for n, ok, v in checks:
        print(f"| {n} | {'yes' if ok else 'NO'} | {v} |")
    print(f"\nDropped because GFS was the only model: {gone} resort-day-leads.")
    show("Pooled leads 5-7 (the verdict)", pooled)
    print("\nChange in |ln ratio| (below 0 = less biased): " + "; ".join(
        f"{n}: volume {rngtxt(y['bias']['vol'])}, frequency at 10 mm {rngtxt(y['bias']['fb10'])}" for n, y in pooled[:2]))
    for n in LEADS:
        part = [("b f1.2", score(ab, [n])), ("c drop", score(ac, [n])), ("c minus b", score(bc, [n]))]
        if part[0][1]:
            show(f"Lead {n} (reading only)", part)
    dec = [("b f1.2", score(ab, LEADS, DECEMBER)), ("c drop", score(ac, LEADS, DECEMBER))]
    if dec[0][1]:
        show("December days only, leads 5-7 (reading only; after the days behind the 15% figure)", dec)
    show(f"GFS factor {FACTOR_SENS} instead of {FACTOR}, leads 5-7 (reading only)",
         [(f"b' f{FACTOR_SENS}", score(rows(con, v1, with_gfs(v1, FACTOR_SENS)), LEADS))])
    half = {k: (x["diff"][k][2] - x["diff"][k][1]) / 2 for k in ("csi2.5", "csi10", "csi20")}
    print("\nHalf-width of b minus a: " + ", ".join(f"{k} {v:.3f}" for k, v in half.items()) + ". A smaller true change cannot be seen here.")
    readable = all(ok for _, ok, _ in checks)
    res = {"b": verdict(pooled[0][1]), "c": verdict(pooled[1][1])} if readable else {"b": "UNREADABLE", "c": "UNREADABLE"}
    res["choice"] = choose(res["b"], res["c"], pooled[2][1])
    print(f"\nVERDICT b (factor {FACTOR}): {res['b']}\nVERDICT c (GFS dropped): {res['c']}\nSUPPORTED OPTION: {res['choice']}")
    return res


def main(archive: Path, out: Path) -> dict:
    pairs, align = build_pairs(archive, out)
    return judge(pairs, align, json.loads((ROOT / "public/blend.json").read_text()),
                 json.loads((ROOT / "public/refit-report.json").read_text()))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(Path(sys.argv[1]), Path(sys.argv[2]))
