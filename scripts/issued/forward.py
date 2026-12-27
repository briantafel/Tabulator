#!/usr/bin/env python3
"""Forward test: when our blend stands far above the ensemble median at leads 4-7, would the midpoint be better?

    python3 scripts/issued/forward.py check --issued <dir> --archive <dir> --pairs <pairs.parquet> [--rehearse-from YYYY-MM-DD]
    python3 scripts/issued/forward.py look  --issued <dir> --archive <dir> --pairs <pairs.parquet> --out <new file.json>

Rules: forward-prereg.json beside this file, in words in claude/prereg-blend-vs-ensemble-forward-2026-12-24.md.

<dir> issued   what export_git.py wrote (our forecast as published, and the parameter files behind it)
<dir> archive  the bucket's archive/ tree, source=dynamical-ens from the month of the first decision day on
pairs.parquet  from Verify; only station truth is read from it, never a forecast (it also holds paid rows)

check  Any day. Every decision day so far must have our forecast and the full ensemble for every resort, or it names the day and exits 1; so does no case at all once a day is due. Also exits
       1 if the blend's water parameters at leads 4-7 changed and nobody wrote that down. Prints counts, never what fell and never a score.
look   Once, on or after the look date. Refuses if check would fail. Public sources only, so its report may be printed.

Missing is dropped and counted, never zero. Exit codes: 0 done, 1 data missing, 2 refused or bad input.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import sys
from bisect import bisect_right
from collections import defaultdict
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
PREREG = HERE / "forward-prereg.json"
RESORTS = HERE.parents[1] / "src/data/resorts.json"
UTC = timezone.utc


def refuse(msg: str):
    print(f"REFUSED: {msg}", file=sys.stderr)
    raise SystemExit(2)


def ts(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(UTC)


def local(d: date, hour: int, tz: str) -> datetime:
    return datetime.combine(d, time(hour), ZoneInfo(tz)).astimezone(UTC)


# ------------------------------------------------------------------ inputs
def load_blend(root: Path) -> list[dict]:
    """Every issue of ours, oldest first by when it became public. An empty or negative value is missing."""
    f = root / "issued/source=tabulator-blend/blend.ndjson.gz"
    if not f.is_file():
        refuse("our issued forecasts are not there; run export_git.py first")
    issues: dict[str, dict] = {}
    with gzip.open(f, "rt", encoding="utf-8") as fh:
        for line in fh:
            r = json.loads(line)
            if r["source"] != "tabulator-blend" or r["paid"]:
                refuse("a row that is not our own forecast")
            i = issues.setdefault(r["issued_at"], {"issued": ts(r["issued_at"]), "public": ts(r["committed_at"]), "params": r["params_hash"], "mm": {}})
            if r["variable"] != "precip" or r["value"] is None:
                continue
            if r["unit"] != "mm":
                refuse("our water is not in mm")
            if math.isfinite(r["value"]) and r["value"] >= 0:
                i["mm"][(r["resort_id"], date.fromisoformat(r["local_date"]))] = float(r["value"])
    return sorted(issues.values(), key=lambda i: (i["public"], i["issued"]))


def far_key(doc: dict, sample: set[str]) -> str:
    """Hash of everything that sets our water at leads 4-7 for the resorts in the test. Snow-only and leads 1-3 settings are left out."""
    flags = doc["flags.forecast"]
    on = lambda k: flags.get(f"forecast.{k}") in ("on", True)  # noqa: E731
    refit = on("blendRefit") or on("blendRefitFar")
    b = doc.get("blend-refit.json" if refit else "blend.json")
    if b is None:
        refuse("the parameter record lacks the file the blend used at leads 4-7")
    far = {"4", "5", "6", "7"}
    o = doc.get("blend-factor-overrides.json") or {}
    keep = {"refit": refit,
            "weights": {k: v for k, v in b["weights"].items() if k in far},
            "factors": {k: v for k, v in b["factors"].items() if k.split("|")[1] in far},
            "pooled": {k: v for k, v in b["pooled_factors"].items() if k.split("|")[1] in far},
            "floor": {k: b.get("trace_floor_mm", {}).get(k) for k in sorted(far) if b.get("trace_floor_promote", {}).get(k)},
            "one": sorted(sample & set(o.get("waterFactorOne", []))),
            "rules": sorted([sorted(set(r["resorts"]) & sample), r["leads"]] for r in o.get("leadRules", [])
                            if flags.get(r["flag"]) in ("on", True) and set(r["resorts"]) & sample)}
    # farRules (2026-12-25): only what is switched on, so a record from before them, or with them off, keeps its key.
    live = {k: {n: v for n, v in r.items() if n in ("leads", "useLead", "mm")} for k, r in (o.get("farRules") or {}).items() if flags.get(r["flag"]) in ("on", True)}
    if live:
        keep["far"] = live
    return hashlib.sha256(json.dumps(keep, sort_keys=True).encode()).hexdigest()[:16]


def load_truth(pairs: Path, first: date, values: bool) -> dict:
    """(resort, day) -> water gain in mm at the strict mid station; with values False only whether one exists."""
    import duckdb
    rows = duckdb.connect().execute(f"""SELECT resort_id, local_date, {'any_value(obs_swe_gain_mm)' if values else '0.0'}, count(DISTINCT obs_swe_gain_mm)
        FROM read_parquet(?) WHERE tier = 'mid' AND pair_quality = 'strict' AND obs_swe_gain_mm IS NOT NULL AND local_date >= ? GROUP BY ALL""",
                                    [str(pairs), first]).fetchall()
    if any(r[3] != 1 for r in rows):
        refuse("two truth values for one resort-day")
    return {(r[0], r[1]): r[2] for r in rows}


def load_stations(pairs: Path) -> set[str]:
    """Resorts with a strict mid station, whether or not its newest days are in yet."""
    import duckdb
    return {r[0] for r in duckdb.connect().execute("""SELECT DISTINCT resort_id FROM read_parquet(?)
        WHERE tier = 'mid' AND pair_quality = 'strict' AND obs_swe_gain_mm IS NOT NULL""", [str(pairs)]).fetchall()}


def median2(per_model: list[np.ndarray]) -> float:
    """scripts/projections/build_dyn.py pooled_quantiles at 0.5: each model carries half the weight."""
    v = np.concatenate(per_model)
    w = np.concatenate([np.full(len(a), 1.0 / len(a)) for a in per_model])
    o = np.argsort(v)
    v, w = v[o], w[o]
    return float(np.interp(0.5, (np.cumsum(w) - w / 2) / w.sum(), v))


def load_medians(archive: Path, need: set[tuple], p: dict) -> dict:
    """(resort, init, day start, day end) -> median mm. Absent unless every member of both models covers the whole day."""
    import duckdb
    e = p["ensemble"]
    files = [str(f) for f in sorted((archive / f"source={e['source']}").glob("month=*/*.parquet"))]
    if not files:
        refuse("no ensemble files in the archive folder")
    if not need:
        return {}
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("CREATE TABLE need(k INT, resort_id VARCHAR, init TIMESTAMPTZ, ws TIMESTAMPTZ, we TIMESTAMPTZ)")
    keys = sorted(need)
    con.executemany("INSERT INTO need VALUES (?,?,?,?,?)", [(i, *k) for i, k in enumerate(keys)])
    bad = con.execute("""SELECT count(*) FROM read_parquet(?, union_by_name = true, hive_partitioning = false)
                         WHERE variable = 'precip' AND unit IS DISTINCT FROM 'mm'""", [files]).fetchone()[0]
    if bad:
        refuse("ensemble water is not in mm")
    rows = con.execute(f"""
      WITH b AS (SELECT resort_id, model, member, CAST(issued_at AS TIMESTAMPTZ) AS init, CAST(valid_start AS TIMESTAMPTZ) AS vs,
                        CAST(valid_end AS TIMESTAMPTZ) AS ve, arg_max(value, CAST(fetched_at AS TIMESTAMPTZ)) AS v
                 FROM read_parquet(?, union_by_name = true, hive_partitioning = false)
                 WHERE source = '{e['source']}' AND kind = 'forecast' AND variable = 'precip' AND value IS NOT NULL
                   AND model IN ({', '.join(f"'{m}'" for m in e['members'])}) AND CAST(valid_end AS TIMESTAMPTZ) > CAST(valid_start AS TIMESTAMPTZ)
                   AND CAST(issued_at AS TIMESTAMPTZ) IN (SELECT init FROM need) GROUP BY ALL),
      m AS (SELECT n.k, b.model, b.member, sum(b.v * epoch(least(b.ve, n.we) - greatest(b.vs, n.ws)) / epoch(b.ve - b.vs)) AS amt,
                   sum(epoch(least(b.ve, n.we) - greatest(b.vs, n.ws))) AS cov, any_value(epoch(n.we - n.ws)) AS len
            FROM need n JOIN b ON b.resort_id = n.resort_id AND b.init = n.init AND b.vs < n.we AND b.ve > n.ws GROUP BY n.k, b.model, b.member)
      SELECT k, model, list(amt) FROM m WHERE abs(cov - len) < 36 GROUP BY k, model""", [files]).fetchall()
    got: dict = defaultdict(dict)
    for k, model, amts in rows:
        got[k][model] = np.array(amts, float)
    return {keys[k]: median2([ms[m] for m in e["members"]]) for k, ms in got.items()
            if all(len(ms.get(m, ())) == n for m, n in e["members"].items())}


# ------------------------------------------------------------------ cases
def collect(a, p: dict, now: datetime, values: bool) -> dict:
    """One decision per resort and day at 18:00 local: our newest public forecast then, and the ensemble run it could have used."""
    first = date.fromisoformat(a.rehearse_from or p["first_decision_day"])
    last_valid = date.fromisoformat(p["last_valid_day"])
    last = min((now - timedelta(days=1)).date(), last_valid - timedelta(days=min(p["leads"])))
    issues = load_blend(a.issued)
    public = [i["public"] for i in issues]
    truth = load_truth(a.pairs, first, values)
    stations = load_stations(a.pairs)
    resorts = [r for r in json.loads(RESORTS.read_text())["resorts"] if r["region"] in p["regions"]]
    sample = {r["id"] for r in resorts}
    born: dict = {}
    for i in issues:
        for rid, _ in i["mm"]:
            born.setdefault(rid, i["public"])
    known = {(g["day"], g["side"]) for g in p["known_gaps"]}
    hour = int(p["decision_time_local"][:2])
    cases, gaps, need = [], defaultdict(set), set()
    absent = defaultdict(set)
    for r in resorts:
        rid, tz = r["id"], r["tz"]
        for n in range((last - first).days + 1):
            d = first + timedelta(days=n)
            at = local(d, hour, tz)
            if rid not in born or born[rid] > at:
                absent[d].add(rid)   # not in the app yet
                continue
            iss = issues[bisect_right(public, at) - 1]
            if at - iss["public"] > timedelta(hours=p["max_blend_age_h"]):
                gaps[(d, "blend")].add(rid)
                continue
            age = iss["issued"] - timedelta(hours=p["ensemble"]["min_age_h"])
            init = age.replace(hour=0, minute=0, second=0, microsecond=0)
            for lead in p["leads"]:
                v = d + timedelta(days=lead)
                if v > last_valid:
                    continue
                f = iss["mm"].get((rid, v))
                if f is None:
                    gaps[(d, "blend")].add(rid)
                    continue
                k = (rid, init, local(v, 0, tz), local(v + timedelta(days=1), 0, tz))
                need.add(k)
                cases.append({"resort": rid, "day": v, "decision": d, "lead": lead, "blend": f, "key": k, "params": iss["params"]})
    for d, who in absent.items():
        if who == sample:   # one resort can join late; every resort at once means our forecast itself is missing
            gaps[(d, "blend")] |= who
    med = load_medians(a.archive, need, p)
    keys: dict = {}
    for c in cases:
        c["med"] = med.get(c["key"])
        if c["med"] is None:
            gaps[(c["decision"], "ensemble")].add(c["resort"])
        if c["params"] is None:
            refuse("an issue of ours has no parameter record")
        if c["params"] not in keys:
            keys[c["params"]] = far_key(json.loads((a.issued / "issued/params" / f"{c['params']}.json").read_text()), sample)
        c["era"] = keys[c["params"]]
        c["on"] = c["med"] is not None and c["blend"] >= p["trigger"]["blend_min_mm"] and c["blend"] >= p["trigger"]["min_ratio_to_median"] * c["med"]
        c["obs"] = truth.get((c["resort"], c["day"]))
    for d in sorted({c["day"] for c in cases}):
        if (now.date() - d).days >= 5 and not any(day == d for _, day in truth):
            gaps[(d, "truth")].add("every station")
    listed = {e["key"] for e in p["param_eras"]}
    eras = {}
    for c in cases:
        if c["era"] not in listed:
            eras.setdefault(c["era"], c["decision"])
            eras[c["era"]] = min(eras[c["era"]], c["decision"])
    return {"cases": cases, "stations": stations, "new_eras": eras, "first": first, "last": last, "never": sample - set(born),
            "gaps": {k: v for k, v in gaps.items() if (k[0].isoformat(), k[1]) not in known}, "known": len(known)}


def report_check(s: dict, p: dict) -> bool:
    c = [x for x in s["cases"] if x["resort"] in s["stations"]]
    use = [x for x in c if x["on"] and x["obs"] is not None]
    print(f"decision days {s['first']} to {s['last']}: {len(c)} cases at {len({x['resort'] for x in c})} resorts with a station, "
          f"{sum(x['med'] is not None for x in c)} with the full ensemble, {sum(x['obs'] is not None for x in c)} with truth so far")
    print(f"triggered: {sum(x['on'] for x in c)} cases on {len({x['day'] for x in c if x['on']})} dates; with truth {len(use)} cases on "
          f"{len({x['day'] for x in use})} dates; needed {p['look']['min_triggered_dates']} dates by {p['look']['date']}")
    if s["never"]:   # allowed by the rules (a resort joins from its first published forecast), so said but not failed
        print(f"NOTE: no published forecast at all for {len(s['never'])} resort(s), not in the test until the first one: {', '.join(sorted(s['never']))}")
    if not s["cases"]:
        print(f"FAILED: decision days {s['first']} to {s['last']} are due and not one has a case; nothing was checked")
    for (d, side), who in sorted(s["gaps"].items()):
        some = ", ".join(sorted(who)[:4]) + (" ..." if len(who) > 4 else "")
        print(f"FAILED: {side} missing for {d} at {len(who)} resort(s): {some}")
    if any(side == "ensemble" for _, side in s["gaps"]):
        print("FAILED: refill the ensemble with the dynamical-ens workflow (mode backfill, those run dates), then run this again")
    for k, d in s["new_eras"].items():
        print(f"FAILED: the blend's water parameters at leads 4-7 changed on {d} (key {k}) and forward-prereg.json does not list it")
    if s["gaps"]:
        print("FAILED: a day that cannot be recovered goes into known_gaps with its reason; it is dropped, never filled")
    return bool(s["cases"]) and not s["gaps"] and not s["new_eras"]


# ------------------------------------------------------------------ the look
def ranges(days: np.ndarray, fn, cols, k: dict):
    """The wider of the 7-day and 3-day whole-block percentile ranges. fn takes the summed columns. None if a draw has no value too often."""
    best = None
    q = 50 * (1 - k["confidence"])
    for size in k["block_days"]:
        _, inv = np.unique(days // size, return_inverse=True)
        n = inv.max() + 1
        idx = np.random.default_rng(k["seed"]).integers(0, n, (k["draws"], n))
        with np.errstate(all="ignore"):
            x = fn(*[np.bincount(inv, c, n)[idx].sum(1) for c in cols])
        ok = np.isfinite(x)
        if ok.mean() < 0.99:
            return None
        r = np.percentile(x[ok], [q, 100 - q])
        if best is None or r[1] - r[0] > best[1] - best[0]:
            best = r
    return [float(v) for v in best]


def off(f, o):
    """How far forecast / observed is from 1, either way."""
    return np.abs(np.log(f / o))


def judge(cases: list[dict], p: dict) -> dict:
    k = p["look"]
    c = [x for x in cases if x["med"] is not None and x["obs"] is not None]
    on = [x for x in c if x["on"]]
    out = {"cases": len(c), "triggered_cases": len(on), "triggered_dates": len({x["day"] for x in on}),
           "triggered_dates_by_era": {e: len({x["day"] for x in on if x["era"] == e}) for e in sorted({x["era"] for x in on})}}
    if out["triggered_dates"] < k["min_triggered_dates"]:
        return {**out, "verdict": "NOT ENOUGH DATA", "note": "nothing was scored; no change"}
    col = lambda xs, n: np.array([x[n] for x in xs], float)  # noqa: E731
    o, b = col(on, "obs"), col(on, "blend")
    m = (b + col(on, "med")) / 2
    day = np.array([x["day"].toordinal() for x in on])
    change = lambda fm, fb, ob: off(fm, ob) - off(fb, ob)  # noqa: E731
    out["fell_over_blend"], out["fell_over_midpoint"] = float(o.sum() / b.sum()), float(o.sum() / m.sum())
    out["closeness_change"] = float(change(m.sum(), b.sum(), o.sum())) if o.sum() else None
    out["closeness_range"] = ranges(day, change, (m, b, o), k)
    out["mean_miss_mm"] = {"blend": float(np.abs(b - o).mean()), "midpoint": float(np.abs(m - o).mean())}
    O, B = col(c, "obs"), col(c, "blend")
    M = np.where([x["on"] for x in c], (B + col(c, "med")) / 2, B)
    D = np.array([x["day"].toordinal() for x in c])
    t = k["csi_mm"]
    e, fb, fm = O >= t, B >= t, M >= t
    dcsi = lambda hm, nm, hb, nb, ne: hm / (nm + ne - hm) - hb / (nb + ne - hb)  # noqa: E731
    cols = (fm & e, fm, fb & e, fb, e)
    out["csi_change"] = float(dcsi(*[x.sum() for x in cols])) if e.sum() else None
    out["csi_range"] = ranges(D, dcsi, cols, k)
    out["events"], out["event_dates"] = int(e.sum()), len(set(D[e]))
    # The blend that is live at the look must itself have been tested.
    start = max([x["from"] for x in p["param_eras"] if x["material"]], default=p["first_decision_day"])
    late = np.array([x["decision"].isoformat() >= start for x in on])
    out["last_material_era"] = {"from": start, "dates": len(set(day[late]))}
    era_ok = out["last_material_era"]["dates"] >= p["min_dates_last_material_era"] and o[late].sum() > 0 \
        and change(m[late].sum(), b[late].sum(), o[late].sum()) < 0
    tests = {"closer to what fell, 90% range wholly on that side": bool(out["closeness_range"] and out["closeness_range"][1] < 0),
             "20 mm CSI over all days not worse than -0.02": bool(out["csi_range"] and out["csi_range"][0] > k["csi_floor"]),
             "smaller mean miss on triggered days": out["mean_miss_mm"]["midpoint"] < out["mean_miss_mm"]["blend"],
             "holds for the blend live since its last material change": bool(era_ok)}
    out["tests"] = tests
    out["verdict"] = "PASS" if all(tests.values()) else "NO CHANGE"
    return out


def main(argv=None, now: datetime | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("what", choices=["check", "look"])
    ap.add_argument("--issued", type=Path, required=True)
    ap.add_argument("--archive", type=Path, required=True)
    ap.add_argument("--pairs", type=Path, required=True)
    ap.add_argument("--rehearse-from", help="check only: test the plumbing on earlier decision days")
    ap.add_argument("--out", type=Path, help="look only: a new file for the result")
    ap.add_argument("--prereg", type=Path, default=PREREG, help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    now = now or datetime.now(UTC)
    raw = a.prereg.read_bytes()
    p = json.loads(raw)
    if a.what == "look":
        if a.rehearse_from:
            refuse("a look cannot be rehearsed; that would be an early read")
        if now.date() < date.fromisoformat(p["look"]["date"]):
            refuse(f"the look is on {p['look']['date']}, once")
        if a.out is None or a.out.exists():
            refuse("give --out a file that does not exist yet; a look is not overwritten")
    s = collect(a, p, now, values=a.what == "look")
    if a.rehearse_from:
        print("REHEARSAL on days outside the test")
    if s["last"] < s["first"]:
        print("no decision day is complete yet; the first is " + p["first_decision_day"])
        return 0
    ok = report_check(s, p)
    if a.what == "check":
        return 0 if ok else 1
    if not ok:
        refuse("data is missing or a parameter change is not written down; see above")
    held = [x for x in s["cases"] if x["resort"] in s["stations"]]
    share = sum(x["med"] is not None and x["obs"] is not None for x in held) / max(len(held), 1)
    if share < p["look"]["min_share_scored"]:
        refuse(f"only {share:.0%} of cases have both the ensemble and truth; {p['look']['min_share_scored']:.0%} is the floor")
    res = {"id": p["id"], "run_at": now.isoformat(), "prereg_sha256": hashlib.sha256(raw).hexdigest(), "share_scored": share, **judge(held, p)}
    with a.out.open("x") as f:
        json.dump(res, f, indent=1)
    print(json.dumps(res, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
