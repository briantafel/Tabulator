#!/usr/bin/env python3
"""Daily scorecard: how close the forecast the app ISSUED came to what the stations measured. Writes one small public JSON.

    python3 scripts/scorecard/build.py --pairs pairs.parquet [--temp-pairs temp_pairs.parquet] --out public/scorecard.json
                                       [--repo <full clone>] [--fingerprint <text>] [--today YYYY-MM-DD] [--sample]

For watching, and for choosing what to look into. NOT a gate, NOT tuning data, NOT a look of any pre-registered test.
Public inputs only: our own files from git history, station readings, and public models. Every query on the truth table says
NOT paid, and public/forecast.json (the paid feed) is never opened.

What is scored
  forecast  public/blend-forecast.json (snow, water), public/temps.json (highs, lows), public/projections.json (days 7-10 and the ranges),
            each as it stood on main at 18:00 resort time on day D. Lead day k is the local day D+k: lead 1 = "the evening before".
  truth     the resort's strict mid-mountain station (SNOTEL, or BC snow pillow): water gain, snow depth gain, high and low.
  3-day     snow over D+k .. D+k+2 from one issue, every day present. Listed under k.
  missing   dropped and counted, never zero. A negative amount is missing.

JSON (schema "scorecard-1"). Every share is 0..1; amounts are in cm / mm and, where a person reads them, inches; temperatures in F.
null = cannot be computed. A page can draw all of it without arithmetic.
  sample               true only for made-up data: never show it as real
  generatedAt, season {from, to}, lastScoredDay, inputs {fingerprint}
  windows              season / last30 / last7: {from, to, days}
  headline[]           one tile each: {key, label, unit: share|ratio|F, better: higher|lower|target, target, season, last30, last7 (each {value, low, high, n,
                       events, storms, thin}), moved {last30, last7: {verdict, change, noise}}, trend [{week, to, partial, value, n, events, storms, thin}]}
                       low..high = 90% range. verdict: better | worse | not clearly moved | too few events | too little history
  byLead[]             {metric, label, window, lead, shownInApp, + cell}
  byRegion[]           {region, resorts, metric, label, leads, + cell}
  models               ours and each public model on the same resort-days: {labels, byLead[], groups[], nbm}
  temperature          {available, why, byLead[] {window, lead, what: high|low, missF, biasF, within3F, n}}
  ranges               {items[] {kind, leads, band, target, wet {...}, all {...}}, days7to10[] (cells for the middle number, leads 8 and 9)}
  latest               {day, counts, hits[] (resort ids, closest big calls), misses[] (furthest off, doubtful readings left out), resorts[]}
  weakSpots[]          ranked, from cells that are not thin
  changes[]            dates on which the recipe of the issued forecast changed
  coverage, missing, notes[]
cell = {n, hits, misses, falseAlarms, quiet, catchRate, falseAlarmShare, hitScore, callsPerEvent, volumeRatio, events, storms, thin}
  n rows (resort x day x lead); events = distinct station-days on which it happened (3-day totals: separate,
  non-overlapping 3-day stretches per station, the smallest of the three ways to cut them); storms = runs of such days in one region with no gap
  longer than 2 days, counted per region and added up; thin = under 20 events.
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE.parent / "issued"))
from export_git import Git, number, parse_time  # noqa: E402
from score import EPS, contingency, div, independent_events, index_truth, interval, t_quantile, truth_window  # noqa: E402

SCHEMA = "scorecard-1"
SEASON_START = date(2026, 11, 17)      # first evening with our blend on main
DECISION_HOUR = 18
NETWORKS = ["snotel", "bc-asws"]
THIN = 20                              # events, as scripts/verify/build.py
NEAR, FAR = (1, 2, 3), (4, 5, 6, 7)
# The midpoint forward test (claude/test-plans.json: blend-ens-midpoint-forward) compares our number with the ensemble median at leads 4-7 until 2027-04-14. So the
# ensemble middle is never scored at those leads, and no range split by the size of our call or of the ensemble is given for leads 4-5.
MIDDLE = (8, 9)
SHOWN_TO = 5                           # the app shows the blend on its first six days; days 7-10 are projections
STALE_H = 36                           # src/lib/ours.js and projections.js: an older file is not shown
SENSOR_HALF_CM = 1.27                  # depth is read in whole inches: half a step either side counts as inside
LAPSE = 0.0065                         # C per m, as scripts/verify/build.py
DRAWS, SEED, CONF = 4000, 20270102, 0.90
REGIONS = {"California": "Sierra", "Nevada": "Sierra", "Oregon": "Cascades", "Washington": "Cascades", "Utah": "Utah",
           "Colorado": "Colorado & New Mexico", "New Mexico": "Colorado & New Mexico", "Wyoming": "Northern Rockies",
           "Montana": "Northern Rockies", "Idaho": "Northern Rockies", "Canada": "Canada"}
MODELS = {"ecmwf_ifs025": "ECMWF", "gfs_seamless": "GFS", "gem_seamless": "GEM"}
# key: (label, rows, forecast column, truth column, threshold)
AMOUNTS = {
    "water10": ("10 mm (0.4 in) of water in a day", "daily", "water", "obs_water", 10.0),
    "snow2": ("2.5 cm (1 in) of snow in a day", "daily", "snow", "obs_snow", 2.5),
    "snow15": ("15 cm (6 in) of snow in a day", "daily", "snow", "obs_snow", 15.0),
    "snow3d15": ("15 cm (6 in) of snow in 3 days", "three", "snow", "obs_snow", 15.0),
    "snow3d30": ("30 cm (12 in) of snow in 3 days", "three", "snow", "obs_snow", 30.0),
}


class Refused(SystemExit):
    def __init__(self, msg: str):
        print(f"REFUSED: {msg}", file=sys.stderr)
        super().__init__(2)


# ------------------------------------------------------------------ inputs
class Issued:
    """One published file as main held it at any moment."""

    def __init__(self, git: Git, path: str):
        self.git, self.path, self.docs, self.bad = git, path, {}, set()
        self.commits = git.commits(path)
        if not self.commits:
            raise Refused(f"no commit holds {path}")
        high = datetime.min.replace(tzinfo=timezone.utc)
        self.times = [high := max(high, t) for _, t in self.commits]   # committer times can step back

    def at(self, when: datetime) -> dict | None:
        i = bisect_right(self.times, when)
        if not i:
            return None
        sha = self.commits[i - 1][0]
        if sha not in self.docs:
            try:
                doc = json.loads(self.git.show(sha, self.path) or "")
                ok = isinstance(doc.get("resorts"), dict) and not doc.get("synthetic") and doc.get("generatedAt")
            except (ValueError, AttributeError):
                ok = False
            self.docs[sha] = doc if ok else None
            if not ok:
                self.bad.add(sha)
        return self.docs[sha]


def query(path: Path, sql: str, args: list) -> list[dict]:
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    cur = con.execute(sql, [str(path), *args])
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


STRICT = "NOT paid AND tier = 'mid' AND pair_quality = 'strict' AND local_date >= CAST(? AS DATE)"


def load_truth(pairs: Path, first: date) -> dict:
    """{(resort, day): row}. Station columns only."""
    return index_truth(query(pairs, f"""
      SELECT resort_id, CAST(local_date AS VARCHAR) AS local_date, station_id, truth_source,
             obs_depth_gain_cm AS depth_cm, obs_depth_peak_gain_cm AS peak_cm, obs_swe_gain_mm AS swe_mm
      FROM read_parquet(?) WHERE {STRICT} AND station_id IS NOT NULL
        AND coalesce(obs_depth_gain_cm, obs_depth_peak_gain_cm, obs_swe_gain_mm) IS NOT NULL
      GROUP BY ALL ORDER BY ALL""", [str(first)]))


def load_models(pairs: Path, first: date) -> dict:
    """{model: {(resort, day, lead): mm}} from Open-Meteo's Previous Runs."""
    out: dict = {m: {} for m in MODELS}
    for r in query(pairs, f"""SELECT model, resort_id, local_date AS day, lead_day, avg(fc_amount) AS mm FROM read_parquet(?)
          WHERE {STRICT} AND source = 'open-meteo-previous-runs' AND space = 'liquid' AND lead_day BETWEEN 1 AND 7
            AND fc_amount IS NOT NULL GROUP BY ALL""", [str(first)]):
        if r["model"] in out:
            out[r["model"]][(r["resort_id"], r["day"], r["lead_day"])] = float(r["mm"])
    return out


def load_nbm(pairs: Path, first: date, tz: dict) -> dict:
    """{(resort, day, lead): mm}: the newest NBM run started 3 h or more before 18:00 local (it is published about that much later)."""
    best: dict = {}
    for r in query(pairs, f"""SELECT resort_id, local_date AS day, epoch(issue_ts) AS at, avg(fc_amount) AS mm FROM read_parquet(?)
          WHERE {STRICT} AND source = 'nbm' AND space = 'liquid' AND issue_ts IS NOT NULL AND fc_amount IS NOT NULL
          GROUP BY ALL""", [str(first)]):
        if r["resort_id"] not in tz:
            continue
        for lead in range(1, 8):
            if r["at"] <= decision(r["day"] - timedelta(lead), tz[r["resort_id"]]).timestamp() - 3 * 3600:
                k = (r["resort_id"], r["day"], lead)
                if k not in best or best[k][0] < r["at"]:
                    best[k] = (r["at"], float(r["mm"]))
    return {k: v for k, (_, v) in best.items()}


def load_temps(path: Path, first: date) -> dict:
    return {(r["resort_id"], r["day"], r["var"]): (r["station_id"], float(r["st_elev"]), float(r["obs"]))
            for r in query(path, f"""SELECT resort_id, local_date AS day, var, station_id, st_elev, obs FROM read_parquet(?)
              WHERE {STRICT} AND var IN ('hi', 'lo') AND obs IS NOT NULL AND st_elev IS NOT NULL GROUP BY ALL""", [str(first)])}


def decision(d: date, tz: str) -> datetime:
    return datetime(d.year, d.month, d.day, DECISION_HOUR, tzinfo=ZoneInfo(tz)).astimezone(timezone.utc)


def last_full_day(truth: dict) -> date:
    """The newest day on which at least 60% of the usual stations reported water. Late stations must not make a half day look scored."""
    n = Counter(d for (_, d), r in truth.items() if r["swe_mm"] is not None)
    if not n:
        raise Refused("the truth table has no water reading")
    usual = float(np.median(sorted(n.values())[-30:]))
    return max(d for d, c in n.items() if c >= 0.6 * usual)


# ------------------------------------------------------------------ rows: one per resort x day x lead
def band_around(v: float, s: dict) -> dict | None:
    """src/lib/projections.js bandAround: the ensemble's spread moved onto our number."""
    if number(s.get("p50")) is None:
        return None
    out = {}
    for q, pick in (("p10", min), ("p25", min), ("p75", max), ("p90", max)):
        x = number(s.get(q))
        out[q] = v if x is None else pick(max(0.0, round(v + x - s["p50"], 1)), v)
    return out


def fresh(stamp, when: datetime) -> bool:
    return bool(stamp) and when - parse_time(stamp) <= timedelta(hours=STALE_H)


def recipe(doc: dict) -> dict:
    line, far = doc.get("nbmSnowLine") or {}, doc.get("farRules") or {}
    return {"blend version": doc.get("version"), "snow ratio": doc.get("slr"), "refit weights": bool(doc.get("refitCutoff")),
            "NBM snow line": bool(line.get("on")), "NBM snow line, extra regions": ", ".join(line.get("wide") or []) or None,
            "GFS repair at leads 5-7": "gfsLead" in far, "big-day limit at leads 4-7": "bigDay" in far}


def collect(files: dict, truth: dict, temps: dict | None, resorts: list[dict], first: date, last: date) -> dict:
    daily, three, heat, bands, mid = [], [], [], [], []
    missing, changes, seen = Counter(), [], None
    station = {rid for rid, _ in truth}
    negative = set()
    for r in resorts:
        rid = r["id"]
        if rid not in station or r["region"] not in REGIONS:
            continue
        region = REGIONS[r["region"]]
        for i in range((last - first).days):
            d = first + timedelta(i)
            when = decision(d, r["tz"])
            base = {"resort": rid, "region": region}
            doc = files["blend"].at(when)
            entry = (doc or {}).get("resorts", {}).get(rid) or {}
            days = {x["date"]: x for x in entry.get("days") or []}
            # a stale file is still what we had issued, so it is scored; only the range needs the app to have drawn it
            drawn = doc is not None and fresh(doc.get("fetchedAt") or doc["generatedAt"], when)
            pdoc = files["projections"].at(when) or {}
            proj = pdoc.get("resorts", {}).get(rid) or {}
            if not fresh(proj.get("issuedAt") or pdoc.get("generatedAt"), when):
                proj = {}
            pdays = {x["date"]: x for x in proj.get("days") or []}
            use_slr = bool(proj.get("membersSlr")) and all(x.get("snowSlr") for x in pdays.values() if x.get("snow"))

            def amount(day: date, key: str) -> float | None:
                x = days.get(str(day))
                v = number(x.get(key)) if x else None
                if v is not None and v < 0:
                    negative.add((rid, d, day, key))
                    return None
                return v
            for lead in range(1, 10):
                day = d + timedelta(lead)
                if day > last:
                    break
                t = truth.get((rid, day))
                if t is None or t["truth_source"] not in NETWORKS:
                    missing["resort-days x lead without a station reading"] += 1
                    continue
                row = {**base, "station": t["station_id"], "day": day, "lead": lead, "obs_water": t["swe_mm"], "obs_snow": t["depth_cm"],
                       "obs_peak": t["peak_cm"], "water": amount(day, "water"), "snow": amount(day, "snow")}
                if row["water"] is None or row["snow"] is None:
                    missing["resort-days x lead without our forecast"] += 1
                daily.append(row)
                # ranges, as the app draws them
                x = days.get(str(day)) or {}
                if lead <= SHOWN_TO and drawn and row["snow"] is not None:
                    b = x.get("band") or band_around(row["snow"], (proj.get("spread") or {}).get(str(day)) or {})
                    if b:
                        bands.append({**row, "kind": "near", **{q: number(b.get(q)) for q in ("p10", "p25", "p75", "p90")}})
                    e = x.get("ens") or {}
                    if number(e.get("min")) is not None and number(e.get("max")) is not None:
                        bands.append({**row, "kind": "members", "p10": e["min"], "p90": e["max"], "p25": None, "p75": None})
                if lead > SHOWN_TO:
                    s = (pdays.get(str(day)) or {}).get("snowSlr" if use_slr else "snow") or {}
                    if number(s.get("p50")) is not None:
                        bands.append({**row, "kind": "far", **{q: number(s.get(q)) for q in ("p10", "p25", "p75", "p90")}})
                        mid.append({**row, "snow": float(s["p50"])})
                    else:
                        missing["days 7-10 x resort without a projection"] += 1
            for lead in range(1, 8):
                span = [d + timedelta(lead + j) for j in range(3)]
                w = truth_window(truth, rid, span, NETWORKS) if span[-1] <= last else None
                if w is None:
                    continue
                snow = [amount(x, "snow") for x in span]
                three.append({**base, "station": w["station"], "day": span[-1], "start": span[0], "lead": lead, "obs_snow": w["obs"],
                              "obs_peak": w["obs_peak"], "obs_water": w["obs_water"], "snow": None if None in snow else sum(snow)})
            if temps is not None:
                tdoc = files["temps"].at(when) or {}
                tr = tdoc.get("resorts", {}).get(rid) or {}
                for x in tr.get("days") or []:
                    day = date.fromisoformat(x["date"])
                    lead = (day - d).days
                    if not (1 <= lead <= 7 and day <= last):
                        continue
                    for what in ("hi", "lo"):
                        obs, v = temps.get((rid, day, what)), number(x.get(what))
                        if obs and v is not None and number(tr.get("elevation")) is not None:
                            heat.append({**base, "station": obs[0], "day": day, "lead": lead, "what": what,
                                         "err": (v + LAPSE * (tr["elevation"] - obs[1]) - obs[2]) * 1.8})
    missing["negative amounts, treated as missing"] = len(negative)
    for i in range((last - first).days + 1):
        d = first + timedelta(i)
        doc = files["blend"].at(decision(d, "America/Denver"))
        now = recipe(doc) if doc else seen
        if seen is not None and now != seen:
            changes.append({"date": str(d), "what": "; ".join(f"{k}: {seen[k]} to {now[k]}" for k in now if now[k] != seen[k])})
        seen = now
    return {"daily": daily, "three": three, "heat": heat, "bands": bands, "mid": mid, "missing": missing, "changes": changes}


# ------------------------------------------------------------------ arithmetic
def have(rows: list[dict], *keys: str) -> list[dict]:
    return [r for r in rows if all(r[k] is not None for k in keys)]


def storms(rows: list[dict]) -> int:
    """Runs of event days in one region with no gap longer than 2 days, added up over regions."""
    by = defaultdict(set)
    for r in rows:
        by[r["region"]].add(r["day"].toordinal())
    return sum(1 + sum(b - a > 3 for a, b in zip(s, s[1:])) for s in map(sorted, by.values()))


def count_events(wet: list[dict]) -> int:
    """Distinct station-days. 3-day totals overlap, so they are counted on every third start day, smallest of the three
    possible starting days, as rule independence.event_count_rule of the issued-score test."""
    if wet and "start" in wet[0]:
        return independent_events(wet)
    return len({(r["station"], r["day"]) for r in wet})


def arr(rows, key) -> np.ndarray:
    return np.array([r[key] for r in rows], dtype=float)


def cell(rows: list[dict], f: str, o: str, thr: float) -> dict:
    rows = have(rows, f, o)
    x, y = arr(rows, f), arr(rows, o)
    c = contingency(x >= thr - EPS, y >= thr - EPS)
    ev = [r for r in rows if r[o] >= thr - EPS]
    n = count_events(ev)
    return {"n": c["n"], "hits": c["hits"], "misses": c["misses"], "falseAlarms": c["false_alarms"], "quiet": c["correct_negatives"],
            "catchRate": c["pod"], "falseAlarmShare": c["far"], "hitScore": c["csi"], "callsPerEvent": c["freq_bias"],
            "volumeRatio": div(x.sum(), y.sum()), "events": n, "storms": storms(ev), "thin": n < THIN}


def parts(rows: list[dict], f: str, o: str, thr: float, what: str) -> tuple[np.ndarray, np.ndarray]:
    """Every measure is a sum over a sum: (top, bottom) per row."""
    x, y = arr(rows, f), arr(rows, o)
    a, b = x >= thr - EPS, y >= thr - EPS
    return {"hitScore": (a & b, a | b), "catchRate": (a & b, b), "falseAlarmShare": (a & ~b, a), "volumeRatio": (x, y),
            "callsPerEvent": (a, b)}[what]


def days_of(rows) -> np.ndarray:
    return np.array([r["day"].toordinal() for r in rows], dtype=int)


def ranged(top: np.ndarray, bottom: np.ndarray, day: np.ndarray, top2=None, bottom2=None) -> tuple:
    """90% range of sum(top)/sum(bottom) (minus sum(top2)/sum(bottom2)), whole blocks of dates resampled with every resort in them.
    The wider, on each side, of 7-day blocks (widened for their small number) and plain 3-day blocks, as scripts/issued/score.py.
    (None, None) with fewer than four 7-day blocks."""
    top, bottom = np.asarray(top, float), np.asarray(bottom, float)
    pairs = [(top, bottom)] + ([] if top2 is None else [(np.asarray(top2, float), np.asarray(bottom2, float))])
    if not len(day) or any(not b.sum() for _, b in pairs):
        return None, None
    value = lambda s: s[0][0] / s[0][1] - (s[1][0] / s[1][1] if len(s) > 1 else 0.0)
    point = value([(a.sum(), b.sum()) for a, b in pairs])
    ends = []
    for size, widen in ((7, True), (3, False)):
        _, b = np.unique((day - day.min()) // size, return_inverse=True)
        k = int(b.max()) + 1
        if size == 7 and k < 4:
            return None, None
        w = np.random.default_rng(SEED).multinomial(k, np.full(k, 1 / k), DRAWS)
        s = [(w @ np.bincount(b, n, k), w @ np.bincount(b, m, k)) for n, m in pairs]
        ok = np.all([m > 0 for _, m in s], axis=0)
        if not ok.any():
            return None, None
        ends.append(interval(float(point), value([(n[ok], m[ok]) for n, m in s]), 1 - float(ok.mean()), k, CONF, widen,
                             {"independence": {"max_undefined_draw_share": 0.01}}))
    if any(e[0] is None for e in ends):
        return None, None
    return min(e[0] for e in ends), max(e[1] for e in ends)


def moved(top, bottom, day: np.ndarray, start: date, better: str | float, enough: bool, share: bool) -> dict:
    """Is the stretch from `start` on different from everything before it, by more than weeks normally differ?
    Weekly leftovers from the earlier ratio give the week-to-week noise (weeks with more events count more); the change must be
    larger than Student's t at 95% times that noise, with both stretches' own uncertainty in it. Weeks = 7-day blocks back from `start`.
    better: "higher", "lower", or the value to be near."""
    top, bottom = np.asarray(top, float), np.asarray(bottom, float)
    new = day >= start.toordinal()
    if not enough or not bottom[new].sum():
        return {"verdict": "too few events", "change": None, "noise": None}
    week = (start.toordinal() - 1 - day[~new]) // 7
    wk = [(top[~new][week == w].sum(), bottom[~new][week == w].sum()) for w in np.unique(week)]
    wk = np.array([x for x in wk if x[1] > 0])
    if len(wk) < 4:
        return {"verdict": "too little history", "change": None, "noise": None}
    was, now = wk[:, 0].sum() / wk[:, 1].sum(), top[new].sum() / bottom[new].sum()
    noise = ((wk[:, 0] - was * wk[:, 1]) ** 2 / wk[:, 1]).sum() / (len(wk) - 1)
    if share:
        noise = max(noise, was * (1 - was))    # never less than coin-toss noise
    half = t_quantile(0.975, len(wk) - 1) * math.sqrt(noise * (1 / bottom[new].sum() + 1 / wk[:, 1].sum()))
    change = now - was
    if abs(change) <= half:
        verdict = "not clearly moved"
    else:
        gain = abs(now - better) < abs(was - better) if isinstance(better, float) else (change > 0) == (better == "higher")
        verdict = "better" if gain else "worse"
    return {"verdict": verdict, "change": float(change), "noise": float(half)}


# ------------------------------------------------------------------ sections
def since(rows, a: date, b: date | None = None) -> list[dict]:
    return [r for r in rows if r["day"] >= a and (b is None or r["day"] <= b)]


def tile(key: str, label: str, unit: str, better: str | float, rows: list[dict], split, event, windows: dict) -> dict:
    """rows + split(rows) -> (top, bottom) + event(row) -> did it happen (None: every station-day counts, and no storms)."""
    def one(rs: list[dict]) -> dict:
        wet = [r for r in rs if event is None or event(r)]
        ev = count_events(wet)
        top, bottom = split(rs) if rs else (np.zeros(0), np.zeros(0))
        return {"value": div(np.sum(top), np.sum(bottom)), "n": len(rs), "events": ev, "storms": storms(wet) if event else None, "thin": ev < THIN}
    out = {"key": key, "label": label, "unit": unit, "better": "target" if isinstance(better, float) else better,
           "target": better if isinstance(better, float) else None, "moved": {}, "trend": []}
    full = split(rows) if rows else (np.zeros(0), np.zeros(0))
    for w, (a, _) in windows.items():
        rs = since(rows, a)
        low, high = ranged(*split(rs), days_of(rs)) if rs else (None, None)
        low = None if low is None else max(low, 0.0)
        out[w] = {**one(rs), "low": low, "high": None if high is None else min(high, 1.0) if unit == "share" else high}
        if w != "season":
            out["moved"][w] = moved(*full, days_of(rows), a, better, not out[w]["thin"], unit == "share") if rows else \
                {"verdict": "too few events", "change": None, "noise": None}
    first, last = windows["season"]
    monday = first - timedelta(first.weekday())
    while monday <= last:
        end = monday + timedelta(6)
        out["trend"].append({"week": str(monday), "to": str(end), "partial": monday < first or end > last, **one(since(rows, monday, end))})
        monday += timedelta(7)
    return out


def inside(rows: list[dict], lo: str, hi: str, obs: str) -> dict:
    rows = have(rows, lo, hi, obs)
    y, a, b = arr(rows, obs), arr(rows, lo), arr(rows, hi)
    below, above = y < a - SENSOR_HALF_CM, y > b + SENSOR_HALF_CM
    ok = ~below & ~above
    low, high = ranged(ok, np.ones(len(ok)), days_of(rows)) if rows else (None, None)
    n = len(rows)
    return {"n": n, "stationDays": len({(r["station"], r["day"]) for r in rows}), "inside": div(ok.sum(), n),
            "low": None if low is None else max(low, 0.0), "high": None if high is None else min(high, 1.0),
            "fellBelow": div(below.sum(), n), "fellAbove": div(above.sum(), n)}


def ranges(bands: list[dict]) -> list[dict]:
    out = []
    for kind, name, leads, lows in (
            ("near", "1-3 days ahead (the app's days 2-4): the range drawn around our number", NEAR, (("likely", "p25", "p75", 0.5), ("possible", "p10", "p90", 0.8))),
            ("far", "6-9 days ahead (the app's days 7-10): the ensemble range", (6, 7, 8, 9), (("likely", "p25", "p75", 0.5), ("possible", "p10", "p90", 0.8))),
            ("members", "Lowest to highest ensemble member (not drawn)", NEAR, (("extremes", "p10", "p90", 0.98),))):
        rows = [r for r in bands if r["kind"] == kind and r["lead"] in leads]
        for band, lo, hi, target in lows:
            use = have(rows, lo, hi)
            wet = [r for r in use if r["p90"] >= 2.5]
            dry = have([r for r in use if r["p90"] < 2.5], "obs_snow")
            out.append({"kind": kind, "label": name, "leads": list(leads), "band": band, "target": target,
                        "wet": inside(wet, lo, hi, "obs_snow"), "wetAgainstPeakDepth": inside(wet, lo, hi, "obs_peak"),
                        "all": inside(use, lo, hi, "obs_snow"),
                        "dry": {"n": len(dry), "surprises": sum(r["obs_snow"] >= 2.5 for r in dry)}})
    return out


def against_models(daily: list[dict], models: dict, nbm: dict, windows: dict) -> dict:
    def same(extra: dict[str, dict]) -> list[dict]:
        rows = [{**r, **{m: v.get((r["resort"], r["day"], r["lead"])) for m, v in extra.items()}} for r in daily if r["lead"] <= 7]
        return have(rows, "water", "obs_water", *extra)

    def group(rows: list[dict], names: dict, window: str, leads: tuple) -> dict:
        rs = [r for r in since(rows, windows[window][0]) if r["lead"] in leads]
        out = {"window": window, "leads": f"{leads[0]}-{leads[-1]}", "ours": cell(rs, "water", "obs_water", 10.0), "models": []}
        for m, label in names.items():
            c = cell(rs, m, "obs_water", 10.0)
            diff = None if c["hitScore"] is None or out["ours"]["hitScore"] is None else out["ours"]["hitScore"] - c["hitScore"]
            low, high = ranged(*parts(rs, "water", "obs_water", 10.0, "hitScore"), days_of(rs),
                               *parts(rs, m, "obs_water", 10.0, "hitScore")) if rs else (None, None)
            verdict = "too few events" if c["thin"] or low is None else "ours higher" if low > 0 else "ours lower" if high < 0 else "no clear difference"
            out["models"].append({"model": m, "label": label, **c, "oursMinusModel": diff, "low": low, "high": high, "verdict": verdict})
        return out
    trio, one = same(models), same({"nbm": nbm})
    by_lead = []
    for lead in range(1, 8):
        rs = [r for r in trio if r["lead"] == lead]
        by_lead += [{"lead": lead, "model": m, "label": label, **cell(rs, col, "obs_water", 10.0)}
                    for m, label, col in (("ours", "Ours", "water"), *((m, x, m) for m, x in MODELS.items()))]
    return {"measure": AMOUNTS["water10"][0], "labels": {"ours": "Ours", **MODELS, "nbm": "NBM"}, "byLead": by_lead,
            "groups": [group(trio, MODELS, w, g) for w in ("season", "last30") for g in (NEAR, FAR)],
            "nbm": [group(one, {"nbm": "NBM"}, "season", g) for g in (NEAR, FAR)] if one else None}


def weak_spots(daily: list[dict], three: list[dict], top: int = 6) -> list[dict]:
    """Where a region does worse than all regions together, in extra errors. Thin cells and cells under 4 storms are left out."""
    out = []
    for key, groups in (("water10", (("1-3", daily, NEAR), ("4-7", daily, FAR))), ("snow3d15", (("1-3", three, (1,)), ("4-6", three, (4,))))):
        label, _, f, o, thr = AMOUNTS[key]
        for leads, rows, use in groups:
            rs = have([r for r in rows if r["lead"] in use], f, o)
            whole = cell(rs, f, o, thr)
            for region in sorted({r["region"] for r in rs}):
                mine = [r for r in rs if r["region"] == region]
                c = cell(mine, f, o, thr)
                if c["thin"] or c["storms"] < 4:
                    continue
                for kind, wrong, base, rate, usual, what in (
                        ("missed it", c["misses"], c["hits"] + c["misses"], c["catchRate"], whole["catchRate"], "catchRate"),
                        ("false alarm", c["falseAlarms"], c["hits"] + c["falseAlarms"], c["falseAlarmShare"], whole["falseAlarmShare"], "falseAlarmShare")):
                    if rate is None or usual is None:
                        continue
                    bad, norm = (1 - rate, 1 - usual) if kind == "missed it" else (rate, usual)
                    extra = wrong - norm * base
                    low, high = ranged(*parts(mine, f, o, thr, what), days_of(mine))
                    if extra > 0:
                        out.append({"region": region, "leads": leads, "metric": key, "label": label, "type": kind, "rate": bad, "allRegions": norm,
                                    "extraErrors": extra, "events": c["events"], "storms": c["storms"],
                                    "clear": low is not None and not low <= usual <= high})
    out.sort(key=lambda s: (not s["clear"], -s["extraErrors"]))
    return [{"rank": i + 1, **s} for i, s in enumerate(out[:top])]


def latest(daily: list[dict], last: date, names: dict) -> dict:
    rows, counts = [], Counter()
    inch = lambda cm: None if cm is None else cm / 2.54
    for r in have([r for r in daily if r["day"] == last and r["lead"] == 1], "snow", "water"):
        said, fell, rain = r["snow"], r["obs_snow"], r["obs_water"]
        kind = None if fell is None else {(True, True): "hit", (False, True): "miss", (True, False): "false alarm", (False, False): "quiet"}[
            (said >= 2.5 - EPS, fell >= 2.5 - EPS)]
        # depth and water that contradict each other: drifting, a bad sensor, or rain on settling snow
        doubt = fell is not None and rain is not None and ((fell >= 15 and rain < 0.4 * fell - 2.54) or (fell < 2.5 and rain >= 10))
        counts[kind or "no depth reading"] += 1
        rows.append({"resort": r["resort"], "name": names[r["resort"]], "region": r["region"], "saidSnowCm": said, "fellSnowCm": fell, "fellPeakCm": r["obs_peak"],
                     "saidSnowIn": inch(said), "fellSnowIn": inch(fell), "saidWaterMm": r["water"], "fellWaterMm": rain,
                     "missIn": None if fell is None else inch(said - fell), "result": kind, "doubtful": bool(doubt)})
    rows.sort(key=lambda r: (-(r["fellSnowCm"] if r["fellSnowCm"] is not None else -1), r["resort"]))
    good = [r for r in rows if r["result"] and not r["doubtful"]]
    close = [r for r in good if r["result"] == "hit" and abs(r["missIn"]) <= max(2.0, 0.35 * r["fellSnowIn"])]
    return {"day": str(last), "said": str(last - timedelta(1)), "threshold": "2.5 cm (1 in)", "counts": dict(counts),
            "hits": [r["resort"] for r in close[:5]],
            "misses": [r["resort"] for r in sorted(good, key=lambda r: -abs(r["missIn"])) if r not in close and abs(r["missIn"]) >= 2][:5],
            "resorts": rows}


def notes(last: date, temps_ok: bool) -> list[str]:
    return [
        "One partial winter only. It does not show how the forecast does in other winters.",
        "For watching, and for choosing what to look into. Not a gate, not data to tune on, and not a result of any pre-registered test.",
        "Scored as issued: what the app's files said at 18:00 resort time. Lead day 1 is the next day. Nothing is recomputed with today's recipe.",
        "Catch rate: of the days it happened, how many we called. False alarm share: of the days we called, how many did not happen. "
        "Hit score: hits out of hits, misses and false alarms together.",
        "Volume ratio: what we said in total over what was measured. 1 is right, above 1 is too much.",
        "What fell is a station reading near mid-mountain, not the resort's report. Snow is the change in depth from midnight to midnight. New snow "
        "settles and the old pack sinks, so it reads low: our snow looks too high and false alarms look worse than they are. Water does not settle "
        "and is the cleaner check.",
        "Not covered: Vermont, New York, Quebec, Ontario and most of Canada, because no station passes the pairing rule there. Coverage lists every unscored resort.",
        "Events are distinct station-days; for 3-day totals, 3-day stretches at one station that do not overlap. Under 20 is marked thin and should not be read. One storm hits many resorts at once, so storms are the real sample size.",
        "Ranges are 90% and resample whole weeks of dates. The last 7 days never have one. 'Moved' compares a stretch with everything before it and needs "
        "a change larger than weeks normally differ. About 1 tile in 12 to 20 will still say moved by luck.",
        "Public models: same resort-days, water. At every lead their runs can be up to about half a day older or newer than ours, and some start after our issue time. A higher hit score can come from calling more often: read it with calls per event.",
        "Days 7-10 show an ensemble middle and range from another file than days 1-6; they are scored apart. Our blend at leads 6-7 is issued but not shown. "
        "The middle is scored 8 and 9 days ahead only, and the range around our number 1-3 days ahead only: the days between belong to a running test.",
        "Range check: 'likely' should hold what fell 5 times in 10, 'possible' 8 in 10. Read the days with snow in play; dry days land inside by default.",
        "Temperatures are moved to the station's height at 6.5 C per km. " + ("Highs and lows as issued." if temps_ok else "Not available in this run."),
        f"Station data reaches {last}; the check runs about two days behind.",
        "Days count ahead from the evening of issue: 1 day ahead is the next day, which the app calls day 2 that evening."]


def tidy(x):
    if isinstance(x, dict):
        return {k: tidy(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [tidy(v) for v in x]
    if isinstance(x, (float, np.floating)):
        if not math.isfinite(x):
            raise Refused("a number that is not finite reached the output")
        return round(float(x), 3)
    return bool(x) if isinstance(x, np.bool_) else int(x) if isinstance(x, np.integer) else x


def build(repo: Path, pairs: Path, temp_pairs: Path | None, today: date, fingerprint: str = "", sample: bool = False,
          first: date = SEASON_START) -> dict:
    git = Git(repo)
    if git.must("rev-parse", "--is-shallow-repository").strip() != "false":
        raise Refused("this clone is shallow, so most issued forecasts are missing. Use fetch-depth 0.")
    resorts = [r for r in json.loads((repo / "src/data/resorts.json").read_text())["resorts"] if not r.get("archiveOnly")]
    tz, names = {r["id"]: r["tz"] for r in resorts}, {r["id"]: r["name"] for r in resorts}
    start = first + timedelta(1)
    truth = {k: v for k, v in load_truth(pairs, start).items() if k[0] in tz}
    last = last_full_day(truth)
    if (today - last).days > 7:
        raise Refused(f"station truth stops at {last}, {(today - last).days} days ago. Nothing new to say; the last scorecard stays.")
    temps = load_temps(temp_pairs, start) if temp_pairs else None
    files = {"blend": Issued(git, "public/blend-forecast.json"), "projections": Issued(git, "public/projections.json"),
             "temps": Issued(git, "public/temps.json")}
    got = collect(files, truth, temps, resorts, first, last)
    daily, three, heat = got["daily"], got["three"], got["heat"]
    if not have(daily, "water", "obs_water"):
        raise Refused("no resort-day has both our forecast and a station reading")
    bad = sum(len(f.bad) for f in files.values())
    if bad > 0.02 * sum(len(f.docs) for f in files.values()):
        raise Refused(f"{bad} issued files in git history cannot be read")
    back = lambda n: max(start, last - timedelta(n - 1))
    windows = {"season": (start, last), "last30": (back(30), last), "last7": (back(7), last)}

    sets = {"daily": daily, "three": three}
    tiles = []
    for key, label, metric, what, leads, unit, better in (
            ("water_hit_1_3", "Hit score, water, 1-3 days ahead", "water10", "hitScore", NEAR, "share", "higher"),
            ("water_catch_1_3", "Wet days we caught, 1-3 days ahead", "water10", "catchRate", NEAR, "share", "higher"),
            ("water_false_1_3", "Wet calls that were false alarms, 1-3 days ahead", "water10", "falseAlarmShare", NEAR, "share", "lower"),
            ("water_volume_1_3", "Water we said over water that fell, 1-3 days ahead", "water10", "volumeRatio", NEAR, "ratio", 1.0),
            ("water_hit_4_7", "Hit score, water, 4-7 days ahead", "water10", "hitScore", FAR, "share", "higher"),
            ("water_volume_4_7", "Water we said over water that fell, 4-7 days ahead", "water10", "volumeRatio", FAR, "ratio", 1.0),
            ("snow_hit_daily", "Hit score, 2.5 cm (1 in) of snow, 1-3 days ahead", "snow2", "hitScore", NEAR, "share", "higher"),
            ("snow_hit_3day", "Hit score, 15 cm (6 in) over the next 3 days", "snow3d15", "hitScore", (1,), "share", "higher"),
            ("snow_catch_3day", "3-day totals of 15 cm (6 in) or more we caught", "snow3d15", "catchRate", (1,), "share", "higher"),
            ("snow_false_3day", "Calls of 15 cm (6 in) in 3 days that were false alarms", "snow3d15", "falseAlarmShare", (1,), "share", "lower")):
        _, which, f, o, thr = AMOUNTS[metric]
        rows = have([r for r in sets[which] if r["lead"] in leads], f, o)
        tiles.append({**tile(key, label, unit, better, rows, lambda rs, f=f, o=o, thr=thr, what=what: parts(rs, f, o, thr, what),
                             lambda r, o=o, thr=thr: r[o] >= thr - EPS, windows), "measure": AMOUNTS[metric][0], "leads": list(leads)})
    for what, label in (("hi", "high"), ("lo", "low")):
        rows = [r for r in heat if r["what"] == what and r["lead"] in NEAR]
        if rows:
            tiles.append({**tile(f"temp_{label}_1_3", f"Average miss on the {label}, 1-3 days ahead", "F", "lower", rows,
                                 lambda rs: (np.abs(arr(rs, "err")), np.ones(len(rs))), None, windows), "measure": "degrees F", "leads": list(NEAR)})
    for kind, leads, label in (("near", NEAR, "1-3 days ahead"), ("far", (6, 7, 8, 9), "6-9 days ahead")):
        rows = have([r for r in got["bands"] if r["kind"] == kind and r["lead"] in leads and (r["p90"] or 0) >= 2.5], "p10", "p90", "obs_snow")
        if rows:
            tiles.append({**tile(f"range_{kind}", f"Snow that landed inside the 'possible' range, {label}", "share", 0.8, rows,
                                 lambda rs: ((arr(rs, "obs_snow") >= arr(rs, "p10") - SENSOR_HALF_CM) & (arr(rs, "obs_snow") <= arr(rs, "p90") + SENSOR_HALF_CM),
                                             np.ones(len(rs))), None, windows), "measure": "days with snow in play", "leads": list(leads)})

    by_lead = [{"metric": m, "label": label, "window": w, "lead": lead, "shownInApp": lead + (2 if which == "three" else 0) <= SHOWN_TO,
                **cell([r for r in since(sets[which], a) if r["lead"] == lead], f, o, thr)}
               for m, (label, which, f, o, thr) in AMOUNTS.items() for w, (a, _) in windows.items() for lead in range(1, 8)]
    scored = {r["resort"] for r in daily}
    region_of = {r["id"]: REGIONS.get(r["region"], r["region"]) for r in resorts}
    by_region = [{"region": g, "resorts": len({r["resort"] for r in daily if r["region"] == g}), "metric": m, "label": AMOUNTS[m][0], "leads": name,
                  **cell([r for r in sets[AMOUNTS[m][1]] if r["region"] == g and r["lead"] in use], *AMOUNTS[m][2:])}
                 for g in sorted({r["region"] for r in daily})
                 for m, name, use in (("water10", "1-3", NEAR), ("water10", "4-7", FAR), ("snow2", "1-3", NEAR), ("snow3d15", "1-3", (1,)), ("snow3d15", "4-6", (4,)))]
    heat_rows = []
    for w, (a, _) in windows.items():
        for lead in range(1, 8):
            for what, label in (("hi", "high"), ("lo", "low")):
                e = arr([r for r in since(heat, a) if r["lead"] == lead and r["what"] == what], "err")
                heat_rows.append({"window": w, "lead": lead, "what": label, "missF": div(np.abs(e).sum(), len(e)), "biasF": div(e.sum(), len(e)),
                                  "within3F": div((np.abs(e) <= 3 + EPS).sum(), len(e)), "n": len(e)})
    models = load_models(pairs, start)
    near = have([r for r in daily if r["lead"] in NEAR], "obs_snow", "obs_peak")
    return tidy({
        "schema": SCHEMA, "sample": sample,
        **({"sampleNote": "MADE-UP station readings. For laying out the page only. No number here is real."} if sample else {}),
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "season": {"from": str(start), "to": str(last)},
        "lastScoredDay": str(last), "inputs": {"fingerprint": fingerprint},
        "windows": {k: {"from": str(a), "to": str(b), "days": (b - a).days + 1} for k, (a, b) in windows.items()},
        "headline": tiles, "byLead": by_lead, "byRegion": by_region,
        "models": against_models(daily, models, load_nbm(pairs, start, tz), windows),
        "temperature": {"available": bool(heat), "why": None if heat else "no current temperature table from Verify" if temps is None else "no match",
                        "as": "issued (public/temps.json at 18:00 resort time)", "byLead": heat_rows if heat else []},
        "snowTruthCheck": [{"against": name, **cell(near, "snow", o, t)} for t in (2.5, 15.0)
                           for name, o in ((f"depth change, midnight to midnight, {t} cm", "obs_snow"), (f"highest depth of the day, {t} cm", "obs_peak"))],
        "ranges": {"items": ranges(got["bands"]), "days7to10": [
            {"metric": m, "label": AMOUNTS[m][0], "lead": lead, **cell([r for r in got["mid"] if r["lead"] == lead], *AMOUNTS[m][2:])}
            for m in ("snow2", "snow15") for lead in MIDDLE]},
        "latest": latest(daily, last, names), "weakSpots": weak_spots(daily, three), "changes": got["changes"],
        "coverage": {"resortsInApp": len(resorts), "resortsScored": len(scored), "stations": len({r["station"] for r in daily}),
                     "regions": [{"region": g, "scored": sum(region_of[i] == g for i in scored), "inApp": sum(v == g for v in region_of.values()),
                                  "notScored": sorted(names[i] for i, v in region_of.items() if v == g and i not in scored)} for g in sorted(set(region_of.values()))]},
        "missing": {**dict(got["missing"]), "issued files that could not be read": bad},
        "notes": notes(last, bool(heat))})


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--pairs", type=Path, required=True)
    ap.add_argument("--temp-pairs", type=Path)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--repo", type=Path, default=REPO)
    ap.add_argument("--fingerprint", default="")
    ap.add_argument("--today", type=date.fromisoformat, default=None)
    ap.add_argument("--sample", action="store_true", help="mark the output as made-up data")
    a = ap.parse_args(argv)
    out = build(a.repo, a.pairs, a.temp_pairs, a.today or datetime.now(timezone.utc).date(), a.fingerprint, a.sample)
    a.out.write_text(json.dumps(out, separators=(",", ":"), allow_nan=False) + "\n")
    c = out["coverage"]
    print(f"scorecard: days {out['season']['from']} to {out['lastScoredDay']}, {c['resortsScored']} of {c['resortsInApp']} resorts, {c['stations']} stations; "
          f"{a.out.stat().st_size / 1024:.0f} KB")
    for t in out["headline"]:
        s = t["season"]
        fmt = lambda v: "n/a" if v is None else f"{v:.2f}"
        print(f"  {t['label']}: season {fmt(s['value'])} ({fmt(s['low'])} to {fmt(s['high'])}), 30 days {fmt(t['last30']['value'])}, "
              f"7 days {fmt(t['last7']['value'])} [{t['moved']['last7']['verdict']}]")
    for k, v in out["missing"].items():
        print(f"  missing: {k}: {v}")
    if ((a.today or datetime.now(timezone.utc).date()) - date.fromisoformat(out["lastScoredDay"])).days > 4:
        print(f"::warning title=scorecard::station truth stops at {out['lastScoredDay']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
