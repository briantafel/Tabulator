#!/usr/bin/env python3
"""Score the forecast we ISSUED against the paid benchmark, by the rules fixed in prereg.json.

    python3 scripts/issued/score.py counts --issued <dir> --pairs <pairs.parquet>
    python3 scripts/issued/score.py look --look 1 --issued <dir> --pairs <pairs.parquet> --hourly <archive dir>
                                         --sealed-dir <dir outside the repo> --record s3://<bucket>
                                         [--rerun "YYYY-MM-DD: reason" --confirmed-by "who confirmed the error"]
                                         (or, before the look date, --early "YYYY-MM-DD: reason" and no --record)

<dir>          the folder export_git.py wrote and export_r2.py then added the R2 scrapes to (it holds issued/source=*/...; see SCHEMA.md)
pairs.parquet  from scripts/verify/build.py (private bucket, verify/latest/); station truth, and public water forecasts at a look
archive dir    the bucket's archive/ tree; needs source=snotel and source=bc-asws from 2026-12 on (hourly depth, 06-06 check)

counts  May run any day. Prints how many windows and observed events exist. Forecast amounts are thrown away while the
        file is read, so this command cannot compute a score.
look    Refuses before the look's date in prereg.json, unless --early carries today's date and a reason. An early read is
        marked as such and never gives a verdict. Scores and the verdict go only to --sealed-dir; stdout gets counts.
        An official run is recorded in --record (the private bucket, s3:// only) with a hash of its inputs (ledger.py). A
        later run needs --rerun with the documented error and --confirmed-by; then the latest finished run is the verdict
        and every earlier one is reported beside it. An --early read is never recorded and never official.

Missing is dropped, never zero; a negative amount is missing. Broken or contradictory input stops the run. Exit codes: 0 done, 2 refused or bad input.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import math
import os
import re
import sys
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from statistics import NormalDist
from zoneinfo import ZoneInfo

import numpy as np

import ledger
from r2 import Store

HERE = Path(__file__).resolve().parent
PREREG = HERE / "prereg.json"
RESORTS = HERE.parents[1] / "src" / "data" / "resorts.json"
UTC = timezone.utc
EPS = 1e-9  # sums of decimals: 14.999999999 is 15


class Refused(SystemExit):
    """A rule or a bad input stops the run. Messages must never carry a forecast value or a score."""

    def __init__(self, msg: str):
        print(f"REFUSED: {msg}", file=sys.stderr)
        super().__init__(2)


# ------------------------------------------------------------------ inputs
def load_prereg(path: Path = PREREG) -> tuple[dict, str]:
    raw = path.read_bytes()
    p = json.loads(raw)
    if p["close"]["status"] != "pending" or p["close"]["margin"] is not None:
        raise Refused("prereg.json fills in a CLOSE margin, but this scorer has no CLOSE rule. Write and review it first.")
    for lk in p["looks"]:
        if not set(lk["verdicts"]) <= {"AHEAD", "BEHIND", "UNRESOLVED"}:
            raise Refused(f"look {lk['look']} allows a verdict this scorer cannot give")
        if lk["last_valid_day"] >= lk["date"]:
            raise Refused(f"look {lk['look']} would score days that are not over on its date")
    return p, hashlib.sha256(raw).hexdigest()


def ts(s: str) -> datetime:
    t = datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise Refused("an issued row has a time without a zone")
    return t.astimezone(UTC)


class Issue:
    """One issue of one source: when it became public, its parameter version, and its values per resort."""

    def __init__(self, issued_at: datetime, committed_at: datetime, fetched_at: datetime, version: str | None):
        self.issued_at, self.committed_at, self.fetched_at, self.version = issued_at, committed_at, fetched_at, version
        self.daily: dict = defaultdict(dict)    # (resort, variable) -> {local_date: (value, periods_present)}
        self.periods: dict = defaultdict(dict)  # resort -> {(start, end): snow}
        self.neg_days: dict = defaultdict(set)  # (resort, variable) -> days missing because of a negative amount (rule B2)
        self.neg_periods: dict = defaultdict(set)  # resort -> {(start, end)} of negative snow periods


def check_scrapes(base: Path, source: str) -> None:
    """Rule A6: git alone is never scored. The R2 scrapes must be there, whole, as export_r2.py wrote them."""
    note, rows = base / "scrapes-manifest.json", base / f"source={source}" / "scrapes.ndjson.gz"
    if not note.is_file() or not rows.is_file():
        raise Refused("the R2 scrapes of the benchmark are not in this export; run export_r2.py")
    m = json.loads(note.read_text())
    try:
        with gzip.open(rows, "rb") as fh:
            digest = hashlib.sha256(fh.read()).hexdigest()
    except (OSError, EOFError):
        raise Refused("the R2 scrape file is damaged")
    if m.get("complete") is not True or m.get("sha256") != digest:
        raise Refused("the R2 scrape file is not the complete one export_r2.py wrote")


def before_sample(r: dict, first_day: str, tz: str) -> bool:
    """Rule N1: the row's period ends at or before 00:00 resort-local on the first scored day."""
    d = date.fromisoformat(first_day)
    return ts(r["valid_end"]) <= midnight_utc(d, tz)


def load_issues(root: Path, p: dict, presence_only: bool, negatives: Counter | None = None,
                resorts: list[dict] | None = None) -> dict[str, list[Issue]]:
    """Every issue of both sources, oldest first. presence_only keeps the fact that a value exists and drops the value.
    Every issue is registered from its first row, usable or not, so an empty newer file is never skipped over (A2).
    A negative snow or water amount is missing, never set to 0 (B2); so is a daily total built from a negative period.
    `negatives` counts them by (role, variable, "pre_sample" (N1) or "in_sample")."""
    base = root / "issued" if (root / "issued").is_dir() else root
    if p["sources"]["benchmark"].get("r2_scrapes"):
        check_scrapes(base, p["sources"]["benchmark"]["source"])
    out = {}
    negatives = Counter() if negatives is None else negatives
    if resorts is None:
        resorts = json.loads(RESORTS.read_text())["resorts"]
    tz = {r["id"]: r["tz"] for r in resorts}
    for role in ("ours", "benchmark"):
        spec = p["sources"][role]
        files = sorted((base / f"source={spec['source']}").glob("*.ndjson.gz"))
        if not files:
            raise Refused(f"no exported rows for the {role} source; run export_git.py first")
        issues: dict[datetime, Issue] = {}
        bad_days: list[tuple] = []   # (issue, resort, variable, day): removed once every row is read
        usable = 0
        for f in files:
            with gzip.open(f, "rt", encoding="utf-8") as fh:
                for line in fh:
                    if not line.strip():
                        continue
                    r = json.loads(line)
                    if r["source"] != spec["source"] or bool(r["paid"]) != spec["paid"]:
                        raise Refused(f"a row in the {role} file has the wrong source or paid tag")
                    ia, ca = ts(r["issued_at"]), ts(r["committed_at"])
                    iss = issues.get(ia)
                    if iss is None:
                        iss = issues[ia] = Issue(ia, ca, ts(r["fetched_at"]), r.get("params_hash"))
                    if iss.committed_at != ca or iss.version != r.get("params_hash"):
                        raise Refused(f"one {role} issue carries two commit times or two parameter versions")
                    if r["tier"] != "mid" or r["variable"] not in ("snow", "precip"):
                        continue
                    want = {"snow": "cm", "precip": "mm"}[r["variable"]]
                    if r["unit"] != want:
                        raise Refused(f"{role} {r['variable']} is not in {want}")
                    v = r["value"]
                    if v is None or not math.isfinite(v):
                        continue  # missing, not zero
                    daily = r["period_label"] == "daily"
                    if v < 0:
                        rid = r["resort_id"]
                        if rid not in tz:
                            raise Refused(f"a negative {role} amount is for a resort that is not in resorts.json")
                        pre = before_sample(r, p["window"]["first_valid_day"], tz[rid])
                        negatives[(role, r["variable"], "pre_sample" if pre else "in_sample")] += 1
                        day = date.fromisoformat(r["local_date"])
                        bad_days.append((iss, rid, r["variable"], day))
                        if not daily and r["variable"] == "snow":
                            iss.neg_periods[rid].add((ts(r["valid_start"]), ts(r["valid_end"])))
                        continue
                    v = 0.0 if presence_only else float(v)
                    if daily:
                        slot, key = iss.daily[(r["resort_id"], r["variable"])], date.fromisoformat(r["local_date"])
                        val = (v, r.get("periods_present"))
                    elif r["variable"] == "snow":
                        slot, key, val = iss.periods[r["resort_id"]], (ts(r["valid_start"]), ts(r["valid_end"])), v
                    else:
                        continue
                    if key in slot:
                        raise Refused(f"duplicate {role} value for one resort, issue and period")
                    slot[key] = val
                    usable += 1
        for iss, rid, var, day in bad_days:
            iss.daily.get((rid, var), {}).pop(day, None)
            iss.neg_days[(rid, var)].add(day)
        if not usable:
            raise Refused(f"the {role} file holds no snow values")
        out[role] = sorted(issues.values(), key=lambda i: (i.committed_at, i.issued_at))
    return out


def load_truth(pairs: Path, first_day: str) -> list[dict]:
    """Station truth per resort-day. Reads only observation columns: pairs.parquet also holds paid forecasts."""
    if not pairs.exists():
        raise Refused(f"truth file not found: {pairs}")
    if pairs.suffix == ".json":  # small hand-made truth for tests
        return json.loads(pairs.read_text())
    import duckdb
    cur = duckdb.connect().execute("""
      SELECT resort_id, CAST(local_date AS VARCHAR) AS local_date, station_id, truth_source,
             obs_depth_gain_cm AS depth_cm, obs_depth_peak_gain_cm AS peak_cm, obs_swe_gain_mm AS swe_mm
      FROM read_parquet(?) WHERE tier = 'mid' AND pair_quality = 'strict' AND station_id IS NOT NULL AND local_date >= CAST(? AS DATE)
        AND coalesce(obs_depth_gain_cm, obs_depth_peak_gain_cm, obs_swe_gain_mm) IS NOT NULL
      GROUP BY ALL ORDER BY ALL""", [str(pairs), first_day])
    cols = [c[0] for c in cur.description]
    return [dict(zip(cols, r)) for r in cur.fetchall()]


def index_truth(rows: list[dict]) -> dict:
    t: dict = {}
    for r in rows:
        k = (r["resort_id"], date.fromisoformat(r["local_date"]))
        if k in t:
            raise Refused("two truth rows for one resort-day")
        for c in ("depth_cm", "peak_cm", "swe_mm"):
            v = r[c]
            r[c] = None if v is None or not math.isfinite(v) else float(v)
            if r[c] is not None and r[c] < 0:
                raise Refused("negative station gain; build.py floors these at zero")
        t[k] = r
    if not t:
        raise Refused("no station truth on or after the first valid day")
    return t


def load_public_water(pairs: Path, p: dict) -> list[tuple]:
    """(model label, lead, resort, date, mm) for the public water comparison. The source is fixed in prereg.json: never paid."""
    if pairs.suffix == ".json":
        return []
    import duckdb
    d = p["diagnostics"]["daily_water"]
    return duckdb.connect().execute("""
      SELECT source_label, lead_day, resort_id, local_date, avg(fc_amount) FROM read_parquet(?)
      WHERE source = ? AND NOT paid AND space = 'liquid' AND tier = 'mid' AND pair_quality = 'strict' AND local_date >= CAST(? AS DATE)
        AND lead_day BETWEEN ? AND ? AND fc_amount IS NOT NULL GROUP BY ALL ORDER BY ALL""",
        [str(pairs), d["public_source"], p["window"]["first_valid_day"], min(d["public_leads"]), max(d["public_leads"])]).fetchall()


def load_hourly(src: Path, first_day: str) -> list[tuple]:
    """(station, UTC time, depth cm): hourly station depth from the archive, newest fetch of each reading."""
    if src.suffix == ".json":  # tests
        return [(s, ts(t), v) for s, t, v in json.loads(src.read_text())]
    files = [str(f) for n in ("snotel", "bc-asws") for f in sorted(src.glob(f"source={n}/month=*/*.parquet"))
             if f.parent.name[len("month="):] >= first_day[:7]]
    if not files:
        raise Refused(f"no station files under {src}")
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    bad = con.execute("""SELECT count(*) FROM read_parquet(?, union_by_name = true, hive_partitioning = false)
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable = 'snow_depth' AND unit IS DISTINCT FROM 'cm'""", [files]).fetchone()[0]
    if bad:
        raise Refused("hourly snow depth is not in cm")
    return [(s, datetime.fromtimestamp(e, UTC), v) for s, e, v in con.execute("""
      SELECT station_id, epoch(valid_start), value FROM read_parquet(?, union_by_name = true, hive_partitioning = false)
      WHERE kind = 'observation' AND period_label = 'hourly' AND variable = 'snow_depth' AND value IS NOT NULL
      QUALIFY row_number() OVER (PARTITION BY station_id, valid_start ORDER BY fetched_at DESC) = 1""", [files]).fetchall()]


def own_day_gains(hourly: list[tuple], truth: dict, resorts: list[dict], p: dict) -> None:
    """Adds own_cm to each truth row: depth at 06:00 next day minus 06:00 that day, floored at 0. None when not measured."""
    at: dict = {}
    for s, t, v in hourly:
        at[(s, t)] = v
    tz = {r["id"]: ZoneInfo(r["tz"]) for r in resorts}

    def six(s: str, rid: str, d: date) -> float | None:
        mid = datetime(d.year, d.month, d.day, 6, tzinfo=tz[rid]).astimezone(UTC)
        got = [at[k] for k in ((s, mid + timedelta(hours=h)) for h in (-1, 0, 1)) if k in at]
        return float(np.median(got)) if len(got) >= 2 else None
    for (rid, d), r in truth.items():
        a, b = (six(r["station_id"], rid, x) for x in (d, d + timedelta(1))) if rid in tz else (None, None)
        g = None if a is None or b is None else b - a
        r["own_cm"] = None if g is None or g > p["truth"]["max_gain_cm"] else max(g, 0.0)


# ------------------------------------------------------------------ windows
def days_of(first: date, n: int) -> list[date]:
    return [first + timedelta(i) for i in range(n)]


def midnight_utc(d: date, tz: str) -> datetime:
    return datetime(d.year, d.month, d.day, tzinfo=ZoneInfo(tz)).astimezone(UTC)


def newest(issues: list[Issue], cutoff: datetime) -> Issue | None:
    """The newest issue public at the cutoff."""
    k = bisect_right(issues, cutoff, key=lambda i: i.committed_at)
    return issues[k - 1] if k else None


def daily_sum(iss: Issue | None, resort: str, var: str, days: list[date], need_periods: bool = False) -> float | None:
    if iss is None:
        return None
    got = iss.daily.get((resort, var), {})
    total = 0.0
    for d in days:
        if d not in got:
            return None
        v, present = got[d]
        if need_periods and set((present or "").split(",")) != {"am", "pm", "night"}:
            return None
        total += v
    return total


def cut_sum(iss: Issue | None, resort: str, start: datetime, end: datetime) -> float | None:
    """Period amounts cut to [start, end) pro rata by hours. None unless the periods cover every hour exactly once."""
    if iss is None:
        return None
    total, at = 0.0, start
    for (a, b), v in sorted(iss.periods.get(resort, {}).items()):
        lo, hi = max(a, start), min(b, end)
        if hi <= lo:
            continue
        if lo != at:
            return None  # a hole or an overlap
        total += v * ((hi - lo) / (b - a))
        at = hi
    return total if at == end else None


def negative_day(iss: Issue | None, resort: str, days: list[date]) -> bool:
    return iss is not None and any(d in iss.neg_days.get((resort, "snow"), ()) for d in days)


def negative_period(iss: Issue | None, resort: str, start: datetime, end: datetime) -> bool:
    return iss is not None and any(a < end and b > start for a, b in iss.neg_periods.get(resort, ()))


def truth_window(truth: dict, resort: str, days: list[date], networks: list[str]) -> dict | None:
    """Window sums. None when a day lacks the primary truth or the paired station changes; other truths are None on their own."""
    rows = [truth.get((resort, d)) for d in days]
    if any(r is None or r["truth_source"] not in networks or r["depth_cm"] is None for r in rows) or len({r["station_id"] for r in rows}) != 1:
        return None
    full = lambda c: None if any(r.get(c) is None for r in rows) else sum(r[c] for r in rows)
    return {"station": rows[0]["station_id"], "obs": full("depth_cm"), "obs_peak": full("peak_cm"),
            "obs_own": full("own_cm"), "obs_water": full("swe_mm")}


def water_agrees(w: dict, thr: float, p: dict) -> bool:
    """False when depth reaches the threshold but the pillow gained too little water for that, or was not measured."""
    a = p["truth"]["water_agreement"]
    return w["obs"] < thr - EPS or (w["obs_water"] is not None
                                    and w["obs_water"] >= a["min_water_mm_per_snow_cm"] * thr - a["sensor_step_mm"] - EPS)


def build_windows(issues: dict, truth: dict, resorts: list[dict], p: dict, last_valid: date, first_day: int, n: int) -> list[dict]:
    """One row per resort and decision date with complete primary truth. Forecast values are None where missing.
    ours = matched to the benchmark's fetch time; ours_seen = newest at the decision time."""
    ic = p["issue_choice"]
    hh, mm = map(int, ic["decision_time_local"].split(":"))
    start0 = date.fromisoformat(p["window"]["first_valid_day"])
    covered = {k[0] for k in truth}
    out = []
    for r in resorts:
        if r["id"] not in covered:
            continue
        if r["region"] not in p["regions"]:
            raise Refused(f"no scoring region for {r['region']}")
        for i in range((last_valid - start0).days - n + 2):
            first = start0 + timedelta(i)
            days = days_of(first, n)
            obs = truth_window(truth, r["id"], days, p["truth"]["networks"])
            if obs is None:
                continue
            dec = first - timedelta(first_day)
            cutoff = datetime(dec.year, dec.month, dec.day, hh, mm, tzinfo=ZoneInfo(r["tz"])).astimezone(UTC)
            seen, bench = newest(issues["ours"], cutoff), newest(issues["benchmark"], cutoff)
            if bench and cutoff - bench.fetched_at > timedelta(hours=ic["max_benchmark_age_h"]):
                bench = None
            ours = newest(issues["ours"], bench.fetched_at) if bench else None
            span = (midnight_utc(first, r["tz"]), midnight_utc(first + timedelta(n), r["tz"]))
            out.append({"resort": r["id"], "region": p["regions"][r["region"]], "start": first, "day": (first - start0).days,
                        "period": ("from " if str(dec) >= p["window"]["before_after"] else "before ") + p["window"]["before_after"], **obs, "version": ours.version if ours else None,
                        "ours": daily_sum(ours, r["id"], "snow", days), "ours_seen": daily_sum(seen, r["id"], "snow", days),
                        "ours_water": daily_sum(seen, r["id"], "precip", days),
                        "bench": cut_sum(bench, r["id"], *span),
                        "bench_own": daily_sum(bench, r["id"], "snow", days, need_periods=True),
                        "neg_ours": negative_day(ours if bench else seen, r["id"], days), "neg_bench": negative_period(bench, r["id"], *span)})
    return out


def having(ws: list[dict], *keys: str) -> list[dict]:
    return [w for w in ws if all(w[k] is not None for k in keys)]


# ------------------------------------------------------------------ counting
def independent_events(events: list[dict]) -> int:
    phases = [{(w["station"], w["start"]) for w in events if w["start"].toordinal() % 3 == k} for k in range(3)]
    return min(len(s) for s in phases)


def sample(ws: list[dict], thr: float, p: dict) -> dict:
    """Counts at one threshold, from truth and presence only."""
    bd = p["independence"]["block_days"]
    ready, paired = having(ws, "ours_seen"), having(ws, "ours", "bench")
    hit = lambda rows: [w for w in rows if w["obs"] >= thr - EPS]
    ev, ev_ready = hit(paired), hit(ready)
    reg = Counter(w["region"] for w in ev)
    theirs = [w for w in ws if w["bench"] is not None]
    ev_theirs = hit(theirs)
    lost = {role: [w for w in ws if w[f"neg_{key}"]] for role, key in (("ours", "ours"), ("benchmark", "bench"))}
    last = max(paired, key=lambda w: w["start"])["version"] if paired else None
    return {"windows_with_truth": len(ws), "with_ours": len(ready), "paired": len(paired),
            "partner_share": len(paired) / len(ready) if ready else 0.0,
            "partner_share_events": len(ev) / len(ev_ready) if ev_ready else 0.0,
            "with_benchmark": len(theirs),
            "our_share": len(paired) / len(theirs) if theirs else 0.0,
            "our_share_events": len(ev) / len(ev_theirs) if ev_theirs else 0.0,
            "neither_forecast": len([w for w in ws if w["ours_seen"] is None and w["bench"] is None]),
            "lost_to_negatives": {k: len(v) for k, v in lost.items()},
            "event_windows_lost_to_negatives": {k: len(hit(v)) for k, v in lost.items()},
            "event_windows": len(ev), "independent_events": independent_events(ev),
            "blocks": len({w["day"] // bd for w in paired}), "event_blocks": len({w["day"] // bd for w in ev}),
            "event_regions": len(reg), "top_region_share": max(reg.values()) / len(ev) if ev else 0.0,
            "versions": len({w["version"] for w in paired}),
            "independent_events_latest_version": independent_events([w for w in ev if w["version"] == last])}


def unmet(s: dict, p: dict) -> list[str]:
    r, m = p["sample_rules"], p["missing_data"]
    checks = [(s["independent_events"] >= r["min_independent_events"], "too few independent events"),
              (s["event_blocks"] >= r["min_event_blocks"], "events in too few date blocks"),
              (s["event_regions"] >= r["min_event_regions"], "events in too few regions"),
              (s["top_region_share"] <= r["max_region_event_share"], "one region holds too many events"),
              (s["partner_share"] >= m["min_partner_share"], "benchmark missing from too many windows"),
              (s["partner_share_events"] >= m["min_partner_share"], "benchmark missing from too many event windows"),
              (s["our_share"] >= m["min_our_share"], "our forecast missing from too many windows"),
              (s["our_share_events"] >= m["min_our_share"], "our forecast missing from too many event windows")]
    checks += [(n <= m["max_negative_window_share"] * s["windows_with_truth"], f"negative amounts in the {role} file remove too many windows")
               for role, n in s["lost_to_negatives"].items()]
    return [msg for ok, msg in checks if not ok]


# ------------------------------------------------------------------ scoring
def div(a: float, b: float) -> float | None:
    return float(a) / float(b) if b else None


def contingency(f: np.ndarray, o: np.ndarray) -> dict:
    h, m, fa = int((f & o).sum()), int((~f & o).sum()), int((f & ~o).sum())
    return {"n": len(o), "hits": h, "misses": m, "false_alarms": fa, "correct_negatives": int((~f & ~o).sum()),
            "csi": div(h, h + m + fa), "pod": div(h, h + m), "far": div(fa, h + fa), "freq_bias": div(h + fa, h + m),
            "brier": div(m + fa, len(o))}


def t_quantile(q: float, df: int) -> float:
    """Student t quantile by bisection on the exact density (Simpson). Slow and plain; called a few times."""
    c = math.exp(math.lgamma((df + 1) / 2) - math.lgamma(df / 2)) / math.sqrt(df * math.pi)

    def cdf(x: float) -> float:
        g = np.linspace(0, x, 4001)
        y = c * (1 + g * g / df) ** (-(df + 1) / 2)
        return 0.5 + float((y[0] + y[-1] + 4 * y[1:-1:2].sum() + 2 * y[2:-1:2].sum()) * (g[1] - g[0]) / 3)
    lo, hi = 0.0, 700.0
    for _ in range(80):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if cdf(mid) < q else (lo, mid)
    return hi


def interval(pt: float, diffs: np.ndarray, undefined: float, k: int, conf: float, widened: bool, p: dict) -> tuple:
    """(low, high) from the defined bootstrap differences, or (None, None) when too many draws are undefined."""
    if undefined > p["independence"]["max_undefined_draw_share"]:
        return None, None
    a = (1 - conf) / 2
    lo, hi = np.quantile(diffs, [a, 1 - a])
    x = t_quantile(1 - a, k - 1) / NormalDist().inv_cdf(1 - a) * math.sqrt(k / (k - 1)) if widened else 1.0
    return float(pt + (lo - pt) * x), float(pt + (hi - pt) * x)


def block_range(ours: np.ndarray, bench: np.ndarray, o: np.ndarray, block: np.ndarray, conf: float, widened: bool, p: dict) -> dict:
    """CSI(ours) - CSI(bench) with one block-bootstrap range, and the difference with each block left out."""
    ind = p["independence"]
    _, b = np.unique(block, return_inverse=True)
    k = int(b.max()) + 1 if len(b) else 0
    hits = [np.bincount(b, f & o, k) for f in (ours, bench)]
    used = [np.bincount(b, f | o, k) for f in (ours, bench)]
    if k < 2 or not used[0].sum() or not used[1].sum():
        return {"diff": None, "low": None, "high": None, "blocks": k, "without_block": []}
    pt = float(hits[0].sum() / used[0].sum() - hits[1].sum() / used[1].sum())
    w = np.random.default_rng(ind["seed"]).multinomial(k, np.full(k, 1 / k), ind["draws"])   # times each block is drawn
    num, den = [w @ h for h in hits], [w @ u for u in used]
    ok = (den[0] > 0) & (den[1] > 0)
    low, high = interval(pt, num[0][ok] / den[0][ok] - num[1][ok] / den[1][ok], 1 - ok.mean(), k, conf, widened, p)
    out = {"diff": pt, "low": low, "high": high, "blocks": k}
    loo = []
    for j in range(k):
        n0, n1 = used[0].sum() - used[0][j], used[1].sum() - used[1][j]
        loo.append(float((hits[0].sum() - hits[0][j]) / n0 - (hits[1].sum() - hits[1][j]) / n1) if n0 and n1 else 0.0)
    out["without_block"] = loo
    return out


def csi_difference(ours: np.ndarray, bench: np.ndarray, o: np.ndarray, day: np.ndarray, conf: float, p: dict) -> dict:
    """The range that decides: the wider, on each side, of 7-day widened and 3-day plain blocks. 1-day shown beside."""
    return widest(lambda n, widened: block_range(ours, bench, o, day // n, conf, widened, p), p)


def widest(run, p: dict) -> dict:
    ind = p["independence"]
    main, plan, one = run(ind["block_days"], True), run(ind["plan_block_days"], False), run(ind["beside_block_days"], False)
    ok = main["low"] is not None and plan["low"] is not None
    return {**main, "low": min(main["low"], plan["low"]) if ok else None, "high": max(main["high"], plan["high"]) if ok else None,
            "three_day_blocks": [plan["low"], plan["high"]], "one_day_blocks": [one["low"], one["high"]]}


def matched_draws(f: np.ndarray, o: np.ndarray, b: np.ndarray, w: np.ndarray) -> np.ndarray:
    """Rule A1, one source: bias-matched CSI once per row of w (times each block is drawn). nan where undefined.
    E = observed events in the draw. The E largest forecasts are called events; windows tied at the cut share the
    remaining calls equally. Matched CSI = H / (2E - H). Undefined when E is 0 or the cut falls at a forecast of 0."""
    k = w.shape[1]
    levels, g = np.unique(-np.round(f, 6), return_inverse=True)   # ascending -f, so the largest forecast first
    cell, size = g * k + b, len(levels) * k
    count = np.bincount(cell, minlength=size).reshape(-1, k).astype(float)
    event = np.bincount(cell, o.astype(float), size).reshape(-1, k)
    out = np.full(len(w), np.nan)
    for a in range(0, len(w), 500):
        part = w[a:a + 500].astype(float)
        n, ev = part @ count.T, part @ event.T
        cn, cev = n.cumsum(1), ev.cumsum(1)
        e = cev[:, -1]
        cut = (cn >= e[:, None]).argmax(1)
        row = np.arange(len(part))
        ok = (e > 0) & (-levels[cut] > 0)
        nc, evc = n[row, cut][ok], ev[row, cut][ok]
        hits = cev[row, cut][ok] - evc + (e[ok] - (cn[row, cut][ok] - nc)) * evc / nc
        out[a:a + 500][ok] = hits / (2 * e[ok] - hits)
    return out


def matched_range(ours: np.ndarray, bench: np.ndarray, o: np.ndarray, block: np.ndarray, conf: float, widened: bool, p: dict) -> dict:
    """Matched CSI(ours) - matched CSI(bench), with the same blocks, seed, draws and widening as block_range."""
    ind = p["independence"]
    _, b = np.unique(block, return_inverse=True)
    k = int(b.max()) + 1 if len(b) else 0
    out = {"ours": None, "bench": None, "diff": None, "low": None, "high": None, "blocks": k}
    if not len(o):
        return out
    for name, f in (("ours", ours), ("bench", bench)):
        v = matched_draws(f, o, b, np.ones((1, k)))[0]
        out[name] = None if np.isnan(v) else float(v)
    if k < 2 or out["ours"] is None or out["bench"] is None:
        return out
    out["diff"] = out["ours"] - out["bench"]
    w = np.random.default_rng(ind["seed"]).multinomial(k, np.full(k, 1 / k), ind["draws"])
    diffs = matched_draws(ours, o, b, w) - matched_draws(bench, o, b, w)
    ok = ~np.isnan(diffs)
    out["low"], out["high"] = interval(out["diff"], diffs[ok], 1 - ok.mean(), k, conf, widened, p)
    return out


def arr(rows: list[dict], key: str) -> np.ndarray:
    return np.array([w[key] for w in rows], dtype=float)


def score_pair(rows: list[dict], thr: float, ours="ours", bench="bench", obs="obs", obs_bench=None) -> dict:
    """Both contingency tables on the same rows. obs_bench: the benchmark's own truth, when it differs."""
    rows = having(rows, ours, bench, obs, obs_bench or obs)
    out = {}
    for name, f, o in (("ours", ours, obs), ("bench", bench, obs_bench or obs)):
        x, y = arr(rows, f), arr(rows, o)
        out[name] = {**contingency(x >= thr - EPS, y >= thr - EPS), "volume_ratio": div(x.sum(), y.sum())}
    a, b = out["ours"]["csi"], out["bench"]["csi"]
    return {**out, "diff": None if a is None or b is None else a - b}


def range_of(rows: list[dict], thr: float, conf: float, p: dict) -> dict:
    rows = having(rows, "ours", "bench")
    return csi_difference(*(arr(rows, k) >= thr - EPS for k in ("ours", "bench", "obs")), np.array([w["day"] for w in rows], dtype=int), conf, p)


def matched_of(rows: list[dict], thr: float, conf: float, p: dict) -> dict:
    rows = having(rows, "ours", "bench")
    ours, bench, o = arr(rows, "ours"), arr(rows, "bench"), arr(rows, "obs") >= thr - EPS
    day = np.array([w["day"] for w in rows], dtype=int)
    return widest(lambda n, widened: matched_range(ours, bench, o, day // n, conf, widened, p), p)


def decide(problems: list[str], d: dict, guard_high: float | None, checks: dict[str, float | None],
           matched: dict | None) -> tuple[str, list[str]]:
    """AHEAD, BEHIND or UNRESOLVED. There is no CLOSE: its margin is pending Brian's ruling. checks: CSI difference per check.
    matched: the bias-matched range (A1). None leaves that check out, only to ask what the verdict would be without it."""
    raw = d["low"] is not None
    side = "ahead" if raw and d["low"] > 0 else "behind" if raw and d["high"] < 0 else None
    bias = []
    if side and matched is not None:
        holds = matched["low"] is not None and (matched["low"] > 0 if side == "ahead" else matched["high"] < 0)
        if not holds:
            bias = [f"raw score {side}; may be bias, not skill"]
    if problems:
        return "UNRESOLVED", problems + bias
    if not raw:
        return "UNRESOLVED", ["the range could not be computed"]
    if side is None:
        return "UNRESOLVED", ["the range includes 0"]
    if side == "behind":
        ok = checks["peak truth"] is not None and checks["peak truth"] < 0
        why = bias + ([] if ok else ["does not hold with peak truth"])
        return ("UNRESOLVED", why) if why else ("BEHIND", [])
    why = bias + [f"does not hold with {k}" for k, v in checks.items() if v is None or v <= 0]
    if guard_high is None or guard_high < 0:
        why.append("worse at 2.5 cm, or not measurable there")
    if min(d["without_block"]) <= 0:
        why.append("rests on one date block")
    return ("UNRESOLVED", why) if why else ("AHEAD", [])


def overall(by_thr: dict[str, str], without_bias_check: dict[str, str], p: dict) -> str:
    main = by_thr[str(p["headline"]["primary_threshold_cm"])]
    return "UNRESOLVED" if main == "AHEAD" and "BEHIND" in without_bias_check.values() else main


def score_threshold(ws: list[dict], two: list[dict], guard: dict, thr: float, conf: float, p: dict) -> dict:
    use = having(ws, "ours", "bench")
    s, d = sample(ws, thr, p), range_of(use, thr, conf, p)
    checks = {"peak truth": score_pair(use, thr, obs="obs_peak"),
              "own-window truth": score_pair(use, thr, bench="bench_own", obs_bench="obs_own"),
              "two-day totals": score_pair(two, thr),
              "water-agreed windows": score_pair([w for w in use if water_agrees(w, thr, p)], thr)}
    matched = matched_of(use, thr, conf, p)
    problems, diffs = unmet(s, p), {k: v["diff"] for k, v in checks.items()}
    verdict, why = decide(problems, d, guard["high"], diffs, matched)
    unmatched = decide(problems, d, guard["high"], diffs, None)[0]
    split = lambda key: {str(k): score_pair([w for w in use if w[key] == k], thr) for k in sorted({w[key] for w in use}, key=str)}
    return {"threshold_cm": thr, "confidence": conf, "sample": s, "matched": score_pair(use, thr),
            "as_seen": score_pair(use, thr, ours="ours_seen"), "csi_ours_minus_benchmark": d, "bias_matched": matched, "checks": checks,
            "verdict": verdict, "verdict_without_bias_check": unmatched,
            "why": why, "by_region": split("region"), "by_version": split("version"), "before_after": split("period")}


def daily_snow(by_lead: dict[int, list[dict]], p: dict) -> list[dict]:
    """Daily snow by lead: head to head where the benchmark reaches, ours alone (as seen) at every lead."""
    spec, out = p["diagnostics"]["daily_snow"], []
    for lead in spec["leads"]:
        alone = having(by_lead[lead], "ours_seen")
        x, y = arr(alone, "ours_seen"), arr(alone, "obs")
        for thr in spec["thresholds_cm"]:
            out.append({"lead": lead, "threshold": thr, "shown": lead <= 5,
                        "alone": {**contingency(x >= thr - EPS, y >= thr - EPS), "volume_ratio": div(x.sum(), y.sum())},
                        "head_to_head": score_pair(by_lead[lead], thr) if lead in spec["head_to_head_leads"] else None})
    return out


def daily_water(by_lead: dict[int, list[dict]], public: list[tuple], p: dict) -> list[dict]:
    """Our daily water against the pillow, alone and beside each public model on the same resort-days. No paid source."""
    spec, out = p["diagnostics"]["daily_water"], []
    models: dict = defaultdict(dict)
    for label, lead, rid, d, v in public:
        models[(label, lead)][(rid, d)] = v
    for lead in spec["leads"]:
        rows = having(by_lead[lead], "ours_water", "obs_water")
        x, y = arr(rows, "ours_water"), arr(rows, "obs_water")
        for thr in spec["thresholds_mm"]:
            beside = {}
            for (label, ld), vals in sorted(models.items()):
                if ld == lead:
                    both = [{**w, "model": vals.get((w["resort"], w["start"]))} for w in rows]
                    beside[label] = score_pair(both, thr, ours="ours_water", bench="model", obs="obs_water")
            out.append({"lead": lead, "threshold": thr, "shown": lead <= 5, "public": beside,
                        "alone": {**contingency(x >= thr - EPS, y >= thr - EPS), "volume_ratio": div(x.sum(), y.sum())}})
    return out


# ------------------------------------------------------------------ gates and output
def check_date(look: dict, now: datetime, early: str | None) -> dict | None:
    """None for an official look; the early-read record when an override is used; otherwise refuse."""
    today = now.astimezone(UTC).date().isoformat()
    if today >= look["date"]:
        if early:
            raise Refused("--early is only for a read before the look date; this look is open")
        return None
    if not early:
        raise Refused(f"look {look['look']} opens {look['date']}; today is {today}. Scores stay unread until then.")
    return dated_reason("--early", early, today)


def dated_reason(flag: str, text: str, today: str) -> dict:
    m = re.fullmatch(r"(\d{4}-\d{2}-\d{2}):\s*(\S.{9,})", text.strip())
    if not m or m[1] != today:
        raise Refused(f'{flag} needs today\'s UTC date and a reason: {flag} "YYYY-MM-DD: reason" (10 characters or more)')
    return {"date": m[1], "reason": m[2]}


def open_record(a, now: datetime, early: dict | None, local_record: bool) -> tuple:
    """(store, earlier official runs, rerun reason) for an official run; (None, [], None) for an early read. Refuses first."""
    if early:
        if a.rerun or a.record or a.confirmed_by:
            raise Refused("an early read is never official: give it no --record, --rerun or --confirmed-by")
        return None, [], None
    if not a.record:
        raise Refused("an official look needs --record, the private bucket where the look is recorded")
    if not a.record.startswith("s3://"):
        if not local_record:   # set only by a test calling main(); no flag or variable turns it on
            raise Refused("--record must be the private bucket, s3://<bucket>: a folder of your own would not hold the look")
        safe_sealed_dir(Path(a.record))
    confirmed = (a.confirmed_by or "").strip()
    if bool(a.rerun) != bool(confirmed):
        raise Refused("a rerun needs both --rerun (what was wrong) and --confirmed-by (who confirmed the error before this run)")
    if confirmed and len(confirmed) < 10:
        raise Refused("--confirmed-by must say who confirmed the error (10 characters or more)")
    store = Store(a.record)
    prior = ledger.runs(store, a.look)
    rerun = dated_reason("--rerun", a.rerun, now.astimezone(UTC).date().isoformat()) if a.rerun else None
    if rerun:
        rerun["confirmed_by"] = confirmed
    if prior and not rerun:
        raise Refused(f"look {a.look} already had its official run ({prior[0]['started_at'][:10]}). A rerun is only for a documented "
                      'error: --rerun "YYYY-MM-DD: what was wrong" --confirmed-by "who confirmed it"')
    if rerun and not prior:
        raise Refused(f"look {a.look} has no official run to rerun")
    return store, prior, rerun


def safe_sealed_dir(d: Path) -> Path:
    d = d.resolve()
    for q in (d, *d.parents):
        if (q / ".git").exists():
            raise Refused("--sealed-dir is inside a git checkout; sealed results must not be able to reach the public repo")
    d.mkdir(parents=True, exist_ok=True)
    return d


def inputs_hash(root: Path, pairs: Path, hourly: list[tuple], extra: tuple[bytes, ...] = ()) -> str:
    """What was scored. The export files are hashed unzipped: gzip stamps the time of writing into the file."""
    h = hashlib.sha256()
    for f in [*sorted(root.rglob("*.ndjson.gz")), pairs]:
        h.update((f.relative_to(root).as_posix() if f.is_relative_to(root) and f != pairs else f.name).encode())
        with (gzip.open(f, "rb") if f.suffix == ".gz" else f.open("rb")) as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
    for s, t, v in sorted(hourly):
        h.update(f"{s}|{t.timestamp()}|{v}".encode())
    for b in extra:
        h.update(b)
    return h.hexdigest()


COLS = ("csi", "pod", "far", "freq_bias", "volume_ratio", "brier")


def markdown(res: dict) -> str:
    f = lambda v: "n/a" if v is None else f"{v:.2f}"
    cells = lambda c: " | ".join(f(c[x]) for x in COLS)
    head = "EARLY READ, NO VERDICT" if res["early"] else f"Look {res['look']}: {res['verdict']}"
    out = [f"# {head} (PRIVATE)", "", f"{res['claim_scope']} Rules: prereg.json {res['prereg_sha256'][:12]}.", "",
           *official_lines(res),
           f"Daily 2.5 cm guard, leads 1-3: CSI difference {f(res['guard']['diff'])}, range {f(res['guard']['low'])} to {f(res['guard']['high'])}.", ""]
    for s in res["headline"]:
        d, n = s["csi_ours_minus_benchmark"], s["sample"]
        out += [f"## 3-day snow >= {s['threshold_cm']} cm: {s['verdict']}" + (f" ({'; '.join(s['why'])})" if s["why"] else ""), "",
                f"CSI ours minus benchmark {f(d['diff'])}, {s['confidence']:.0%} range {f(d['low'])} to {f(d['high'])} "
                f"(1-day blocks: {f(d['one_day_blocks'][0])} to {f(d['one_day_blocks'][1])}). "
                f"{n['independent_events']} independent events in {n['event_blocks']} blocks, {n['paired']} windows; "
                f"{n['independent_events_latest_version']} events on the latest version.", "",
                f"Bias-matched CSI: ours {f(s['bias_matched']['ours'])}, benchmark {f(s['bias_matched']['bench'])}, difference "
                f"{f(s['bias_matched']['diff'])}, range {f(s['bias_matched']['low'])} to {f(s['bias_matched']['high'])}.", "",
                "| | CSI | POD | FAR | freq bias | volume | Brier (0/1) |", "|---|---|---|---|---|---|---|"]
        for name, t in (("matched", s["matched"]), ("as seen", s["as_seen"]), *s["checks"].items(),
                        *((f"{k}", v) for g in ("by_region", "before_after", "by_version") for k, v in s[g].items())):
            out += [f"| ours, {name} | {cells(t['ours'])} |", f"| benchmark, {name} | {cells(t['bench'])} |"]
        out.append("")
    for title, key in (("Daily snow (cm)", "daily_snow"), ("Daily water (mm)", "daily_water")):
        out += [f"## Diagnostic: {title}, ours alone", "", "| lead | at least | n | CSI | POD | FAR | freq bias | volume | Brier (0/1) |",
                "|---|---|---|---|---|---|---|---|---|"]
        out += [f"| {w['lead']}{'' if w['shown'] else ' (issued, not shown)'} | {w['threshold']} | {w['alone']['n']} | {cells(w['alone'])} |" for w in res[key]]
        out.append("")
    return "\n".join(out) + "\nHead-to-head by lead, public water models and days 3-5 are in the JSON.\n"


def official_lines(res: dict) -> list[str]:
    """The run that counts, then every earlier one with its verdict, newest first."""
    o = res.get("official")
    if not o:
        return []
    because = lambda r: f" Rerun because: {r['reason']} (confirmed by: {r['confirmed_by']})." if r else ""
    out = [f"Official run {o['run']} of this look, the one that counts: {o['current_verdict']}. Inputs {res['inputs_sha256'][:12]}."
           + because(o["rerun"])]
    out += [f"Earlier run {r['run']} ({r['started_at'][:10]}), replaced: {r['verdict'] or 'did not finish, no result'}; inputs "
            f"{r['inputs_sha256'][:12]}; rules {r['prereg_sha256'][:12]}." + because(r["rerun"]) for r in reversed(o["earlier_runs"])]
    return [x for line in out for x in (line, "")]


def negatives_line(neg: Counter, p: dict) -> str:
    pre = {role: sum(neg[(role, v, "pre_sample")] for v in ("snow", "precip")) for role in ("ours", "benchmark")}
    return (f"Negative amounts before the sample (ended by local midnight on {p['window']['first_valid_day']}; missing, none scored): "
            f"{pre['ours']} ours, {pre['benchmark']} benchmark.\n"
            "Negative amounts in the sample (missing): "
            + "; ".join(f"{role} {neg[(role, 'snow', 'in_sample')]} snow, {neg[(role, 'precip', 'in_sample')]} water"
                        for role in ("ours", "benchmark")) + ".")


def public_counts(ws: list[dict], p: dict, title: str) -> str:
    out = [title, "Counts only. No score has been computed or printed here."]
    for thr in p["headline"]["thresholds_cm"]:
        s = sample(ws, thr, p)
        out.append(f"3-day snow >= {thr} cm: {s['windows_with_truth']} windows with station truth, {s['with_ours']} with our forecast, "
                   f"{s['paired']} paired ({s['partner_share']:.0%}; {s['partner_share_events']:.0%} of event windows), "
                   f"{s['independent_events']} independent events in {s['event_blocks']} blocks and {s['event_regions']} regions, "
                   f"{s['versions']} forecast versions ({s['independent_events_latest_version']} events on the latest).")
        lost, ev_lost = s["lost_to_negatives"], s["event_windows_lost_to_negatives"]
        out.append(f"  Our forecast is in {s['paired']} of {s['with_benchmark']} windows that have truth and a benchmark "
                   f"({s['our_share']:.0%}; {s['our_share_events']:.0%} of event windows). Neither forecast: {s['neither_forecast']} windows. "
                   f"Lost to negative amounts: ours {lost['ours']} windows ({ev_lost['ours']} event), "
                   f"benchmark {lost['benchmark']} ({ev_lost['benchmark']} event).")
        miss = unmet(s, p)
        out.append("  Sample rules met." if not miss else "  Not enough yet: " + "; ".join(miss) + ".")
    return "\n".join(out)


def main(argv: list[str] | None = None, now: datetime | None = None, prereg: Path = PREREG, resorts: Path = RESORTS,
         local_record: bool = False) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("counts", "look"):
        q = sub.add_parser(name)
        q.add_argument("--issued", type=Path, required=True)
        q.add_argument("--pairs", type=Path, required=True)
        if name == "look":
            q.add_argument("--look", type=int, required=True)
            q.add_argument("--sealed-dir", type=Path, required=True)
            q.add_argument("--hourly", type=Path, required=True)
            q.add_argument("--early")
            q.add_argument("--record")
            q.add_argument("--rerun")
            q.add_argument("--confirmed-by")
    a = ap.parse_args(argv)
    now = now or datetime.now(UTC)
    p, sha = load_prereg(prereg)
    rs = json.loads(resorts.read_text())["resorts"]
    first, n = p["window"]["headline_first_day"], p["window"]["days"]
    neg: Counter = Counter()

    if a.cmd == "counts":
        issues = load_issues(a.issued, p, presence_only=True, negatives=neg, resorts=rs)
        truth = index_truth(load_truth(a.pairs, p["window"]["first_valid_day"]))
        last = min(max(d for _, d in truth), date.fromisoformat(p["looks"][-1]["last_valid_day"]))
        ws = build_windows(issues, truth, rs, p, last, first, n)
        print(public_counts(ws, p, f"Issued-forecast sample through {last} (prereg {sha[:12]})"))
        print(negatives_line(neg, p))
        new = sum(n for k, n in neg.items() if k[2] == "in_sample")
        if new:
            print(f"::warning title=issued score::{new} negative forecast amounts in the sample; see the count by source and variable")
        for role in ("ours", "benchmark"):
            age = (now - issues[role][-1].committed_at).total_seconds() / 3600
            if age > 48:
                print(f"::warning title=issued score::newest {role} issue is {age:.0f} h old")
        lag = (now.astimezone(UTC).date() - max(d for _, d in truth)).days
        if lag > 4:
            print(f"::warning title=issued score::newest station truth is {lag} days old")
        if not having(ws, "ours", "bench"):
            raise Refused("no window has our forecast, the benchmark and station truth together; something upstream is broken")
        return 0

    look = next((x for x in p["looks"] if x["look"] == a.look), None)
    if look is None:
        raise Refused(f"no look {a.look} in prereg.json")
    early = check_date(look, now, a.early)      # before any forecast is read
    store, prior, rerun = open_record(a, now, early, local_record)   # an unexplained second run stops here, before any forecast is read
    sealed = safe_sealed_dir(a.sealed_dir)
    truth = index_truth(load_truth(a.pairs, p["window"]["first_valid_day"]))
    last, latest = date.fromisoformat(look["last_valid_day"]), max(d for _, d in truth)
    if latest < last:
        if not early:
            raise Refused(f"station truth stops at {latest}, before this look's last day {last}")
        last = latest
    issues = load_issues(a.issued, p, presence_only=False, negatives=neg, resorts=rs)
    ws = build_windows(issues, truth, rs, p, last, first, n)
    if not having(ws, "ours", "bench"):
        raise Refused("no paired windows to score")
    hourly = load_hourly(a.hourly, p["window"]["first_valid_day"])
    own_day_gains(hourly, truth, rs, p)
    ws = build_windows(issues, truth, rs, p, last, first, n)     # again, now with the 06-06 truth
    digest = inputs_hash(a.issued, a.pairs, hourly, (sha.encode(), resorts.read_bytes()))
    run = prior[-1]["run"] + 1 if prior else 1
    if store:   # the slot is taken before any score exists, so a run cannot be looked at and then forgotten
        ledger.write(store, a.look, run, "claim.json", json.dumps({"started_at": now.isoformat(), "inputs_sha256": digest,
                     "prereg_sha256": sha, "code_commit": os.environ.get("GITHUB_SHA"), "rerun": rerun}))
    make = lambda f, k: build_windows(issues, truth, rs, p, last, f, k)
    by_lead = {k: make(k, 1) for k in p["diagnostics"]["daily_snow"]["leads"]}
    g, conf = p["headline"]["guard"], look["confidence"]
    guard = range_of([w for k in g["leads"] for w in by_lead[k]], g["threshold_cm"], conf, p)
    t2, lf = p["two_day_check"], p["window"]["later_first_day"]
    head = [score_threshold(ws, make(t2["first_day"], t2["days"]), guard, t, conf, p) for t in p["headline"]["thresholds_cm"]]
    later = [score_threshold(make(lf, n), make(lf, t2["days"]), guard, t, conf, p) for t in p["headline"]["thresholds_cm"]]
    for s in later + (head if early else []):
        s["verdict"], s["why"] = "NONE", ["early read" if early else "diagnostic window, never a verdict"]
        s["verdict_without_bias_check"] = "NONE"
    res = {"look": a.look, "early": early, "scored_at": now.isoformat(), "last_valid_day": str(last), "prereg_sha256": sha,
           "inputs_sha256": digest, "claim_scope": p["claim_scope"], "close": "pending, not evaluated",
           "negative_amounts": {f"{role} {var} {when}": n for (role, var, when), n in sorted(neg.items())},
           "verdict": "NONE" if early else overall(*({str(s["threshold_cm"]): s[k] for s in head}
                                                     for k in ("verdict", "verdict_without_bias_check")), p),
           "headline": head, "guard": guard, "days_3_to_5": later, "daily_snow": daily_snow(by_lead, p),
           "daily_water": daily_water(by_lead, load_public_water(a.pairs, p), p)}
    stem = f"issued-look{a.look}" + (f"-early-{early['date']}" if early else f"-run{run}") + f"-{digest[:8]}"
    if store:
        res["official"] = {"run": run, "rerun": rerun, "earlier_runs": prior,
                           "current_verdict": ledger.current_verdict([r["verdict"] for r in prior if r["verdict"]] + [res["verdict"]])}
        ledger.write(store, a.look, run, "result.json", json.dumps({"verdict": res["verdict"],
                     "inputs_sha256": digest}))
    reports = {f"{stem}.json": json.dumps(res, indent=1) + "\n", f"{stem}.md": markdown(res)}
    for name, text in reports.items():
        (sealed / name).write_text(text)
        if store:
            ledger.write(store, a.look, run, name, text)
    print(public_counts(ws, p, f"Look {a.look} scored through {last} (prereg {sha[:12]})").replace(
        "Counts only. No score has been computed or printed here.", "Counts only. Scores are in the sealed folder."))
    print(negatives_line(neg, p))
    if early:
        print(f"EARLY READ on {early['date']}: no verdict. Add it to prereg.json amendments: {early['reason']}")
    print("Sealed report written.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
