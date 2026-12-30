#!/usr/bin/env python3
"""Scorer of the wind development track (scripts/wind/dev-track.json). Open development, not a test: nothing here is a
verdict, and nothing changes the locked candidate, the app or the forecast.

    python3 scripts/wind/dev_score.py <workDir> past    fit and check on past winters, one region and one winter left out
    python3 scripts/wind/dev_score.py <workDir> week    this winter's new days with the fitted numbers on record

Both run from main only, read forecasts from wind/dev/forecast/ and readings from archive/source=wind-obs/ (`week` also
from wind/dev/obs/, which scripts/archive/wind-dev-obs.js fills), and write only under wind/dev/. EVERY row, forecast or reading, passes dev_guard.allowed() before it is counted, scored or printed, and
lock_check() proves on each run that the guard still refuses the locked stations. No reading is printed.
`past` is skipped when the code, dev-track.json, dev-stations.json and the list of input files are unchanged.
`week` scores a station-day once, with the numbers on record at that run, and never recalculates it.

READINGS OF THE DESIGN (forecasting confirms before the first result is used; also printed with every result):"""
from __future__ import annotations

import bisect
import hashlib
import json
import math
import os
import sys
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "issued"))
sys.path.insert(0, str(HERE.parent / "archive"))
import dev_guard as guard  # noqa: E402
import live_core as live  # noqa: E402
import on_main  # noqa: E402
import past_winter as past  # noqa: E402
import wind_core as c  # noqa: E402
import wind_dev_pull as dp  # noqa: E402

UTC = timezone.utc
LOCKED_M = 1.0348000285775523
LINE, LINE30 = 72.42048, 48.28032
PAST_WINTERS = dp.WINTERS
THIS_FROM = date(2026, 12, 24)
SKI_APART = ("nws:BRW", "nws:EMPUT", "nws:SLIDE")
OBS_MODEL = {"iem": "iem-asos", "hads": "iem-hads", "rwis": "iem-rwis", "nws": "nws"}
CANDIDATES = ("D0", "D0R", "D1", "D2", "D3-3x3", "D3-5x5", "D4", "D5")
ORDINARY, HOURLY = "ordinary", "hourly_peak"
KINDS = (ORDINARY, HOURLY)
TABLES = (ORDINARY, HOURLY, "both")
SHIFT_WINDY = 20            # windy station-days of a kind of reading that its shift needs
WINTER_WINDY, REGION_WINDY = 10, 20
E_WINDY = 20                # windy station-days that step_up (e), this winter, needs before it can hold or fail
BERTHOUD = "iem:K0CO"
DIFFER_SHARE, DIFFER_MIN = 0.02, 5   # readings.two_that_differ: over both, the station-winter is left out
DIFFER_STOP = 0.10          # over this share of the station-winters left out for it: a fault in the archive, stop
FC_DIFFER_STOP = 0.01       # over this share of the station-runs with two forecast rows that differ: stop
SHARES = np.round(np.arange(0.0, 2.001, 0.05), 2)
READINGS = [
    "Station height is USGS ground at its position; exposure is the live test's measure; regions and kinds of place are "
    "dev-track.json's.",
    "Kind of reading: hourly_peak when over half of a station's past gust rows carry period 1h, else ordinary (ski-area "
    "stations have no past rows: ordinary). It stays the same this winter.",
    "This winter's source: the stations of readings.source_this_winter from the Iowa loader's rows (archive and wind/dev/obs/) "
    "and nothing else; all others from the nws feed. Nothing is filled across. A recorded day of a listed station without "
    "its Iowa source is set aside. A mean of 0 without a gust is calm in Iowa rows only; from the nws feed the gust is missing.",
    "Airports (iem:) by the past test's truth rules, this winter too; other ordinary stations by the live test's nws feed "
    "rule; hourly_peak stations by readings.hourly_peak. The 70% rule is applied to the winter, or the season so far.",
    "D1, D2, D4, D5: log of observed over forecast with one starting level per kind of reading, the other numbers shared. "
    "Then one shift per kind of reading (D0R, D1 to D5 alike), each needing 20 windy station-days; without it no value.",
    "D4 takes, at each hour, the larger of the gust and a share (0 to 2 in steps of 0.05) of the free wind at the station's "
    "height (80 m wind and the 850/700/500 mb winds, straight line in height).",
    "Past winters: every table uses the same station-days for all its candidates. 'Without Berthoud' is fitted and scored "
    "without K0CO.",
    "This winter: each candidate is compared with its reference (D0R for D1 to D5, D0 for D0R) on the station-days where "
    "both have a value; D0 is shown on its own days. So the station-days differ between candidates, and only gains on the "
    "same days count.",
    "Step-up (e), this winter: read from the season so far, open stations without BRW, EMPUT and SLIDE, in the table of "
    "both kinds (D0R: ordinary readings, gain on D0). Open under 20 windy station-days or with no range, fails when the "
    "high end of the range is below 0, else holds. Open is not a pass, and holds is not a gain.",
    "Winter and region counts in the step-up rule are read from the table of both kinds, against D0R (D0R against D0, on "
    "ordinary readings).",
    "Two readings of one station and time from one fetch that differ (the source sent the minute twice): the whole report is "
    "dropped as missing and counted; only the direction when only that differs. A station-winter with over 2% (and 5 or more) "
    "of its lift-hour reports dropped so is left out by name; over 10% of the station-winters left out stops the run. Two "
    "forecast rows that differ: the hour is missing, so the day has no value; over 1% of the station-runs stops the run.",
    "A forecast day is the highest of the hours 08:00 to 16:00 local; every hour of it must be there.",
    "NBM is parked (dev-track.json): none is pulled or scored.",
]
__doc__ += "\n" + "\n".join("  - " + r for r in READINGS)


def rules_for(zone: str) -> dict:
    return live.for_zone(live.load_rules(), zone)


def method() -> dict:
    """The block ranges of the live rules."""
    return live.load_rules()


# ---------------------------------------------------------------- readings
def guarded(rows: list[tuple], stations: dict, models: dict[str, str]) -> tuple[list[tuple], int]:
    """rows: (station_id, model, variable, valid_end, period_label, value, fetched_at, run_id). The rows of the asked
    stations and feeds that dev_guard lets through, and how many it refused. Nothing is counted before this."""
    out, refused = [], 0
    for r in rows:
        meta = stations.get(r[0])
        if meta is None or r[1] != models[r[0]]:
            continue
        if not guard.allowed(r[0], meta["lat"], meta["lon"], r[3]):
            refused += 1
            continue
        out.append(r)
    return out, refused


def reading_kinds(rows: list[tuple], stations: dict, models: dict[str, str]) -> dict[str, str]:
    """Each station's one kind of reading, from its past gust rows (one per time and label)."""
    seen: dict[str, dict[str, set]] = {s: {"obs": set(), "1h": set()} for s in stations}
    for sid, _m, variable, end, label, *_ in guarded(rows, stations, models)[0]:
        if variable == "wind_gust_max" and label in seen[sid]:
            seen[sid][label].add(end)
    return {s: HOURLY if len(v["1h"]) > len(v["obs"]) else ORDINARY for s, v in seen.items()}


def open_reports(rows: list[tuple], stations: dict, models: dict[str, str], kinds: dict[str, str]) -> tuple[dict, dict, dict, dict]:
    """-> (station -> reports, counts, station -> times that had only a gust of the other kind, station -> times dropped
    because the readings differ). One value per key, the newest fetch; when that fetch holds two that differ, neither is
    known to be right: a mean or gust drops the whole report (a mean alone could read as calm), a direction only itself. From the history feeds, gust rows of the station's other kind are dropped and counted; the nws feed
    labels every gust obs and is taken as it is."""
    rows, refused = guarded(rows, stations, models)
    n = {"refused by the guard": refused, "gust rows of the other kind dropped": 0}
    seen: dict[tuple, dict] = {}
    other: dict[str, set] = {s: set() for s in stations}
    for sid, model, variable, end, label, value, fetched, run in rows:
        want = "1h" if model != "nws" and variable == "wind_gust_max" and kinds.get(sid) == HOURLY else "obs"
        if label != want:
            if variable == "wind_gust_max" and label in ("obs", "1h"):
                n["gust rows of the other kind dropped"] += 1
                other[sid].add(end)
            continue
        if variable not in c.OBS_VARS or value is None or not math.isfinite(value):
            continue
        at = seen.setdefault((sid, variable, end), {})
        if at.setdefault((fetched, run or ""), value) != value:
            at[(fetched, run or "")] = None   # stays None: a third row differs from it too
    differ: dict[str, set] = {s: set() for s in stations}
    n["directions that differ dropped"] = 0
    by: dict[str, dict] = {s: {} for s in stations}
    for (sid, variable, end), at in seen.items():
        newest = at[max(at)]
        if newest is not None:
            by[sid].setdefault(end, {})[c.OBS_VARS[variable]] = newest
        elif variable == "wind_dir_mean":
            n["directions that differ dropped"] += 1
        else:
            differ[sid].add(end)
    for sid, times in differ.items():
        for t in times:
            by[sid].pop(t, None)
    n["reports that differ dropped"] = sum(map(len, differ.values()))
    reports = {s: [(t, r.get("mean"), r.get("gust"), r.get("dir")) for t, r in sorted(v.items())] for s, v in by.items()}
    return reports, n, other, differ


def of_winter(reports: list[tuple], winter: c.Winter) -> list[tuple]:
    """The reports a winter's truth can use, with days to spare: reading all five winters for each one is slow."""
    midnight = lambda d: datetime(d.year, d.month, d.day, tzinfo=UTC)
    at = lambda d: bisect.bisect_left(reports, midnight(d), key=lambda r: r[0])
    return reports[at(winter.first - timedelta(days=c.STRETCH_DAYS + 2)):at(winter.last + timedelta(days=3))]


def too_many_differ(reports: list[tuple], differ: set, zone: str, winter: c.Winter) -> bool:
    """Over DIFFER_SHARE of the winter's lift-hour reports, and DIFFER_MIN or more, were dropped because they differ."""
    def lift(times):
        local = (t.astimezone(ZoneInfo(zone)) for t in times)
        return sum(winter.first <= x.date() <= winter.last and c.lift_hour(x) is not None for x in local)

    gone = lift(differ) if differ else 0
    return gone >= DIFFER_MIN and gone > DIFFER_SHARE * (gone + lift(t for t, *_ in reports))


def winters_asked(pool: dict, reports: dict, differ: dict, winters: list) -> list:
    """The station-winters with readings, and those whose every reading was dropped as differing: the latter
    must still count against the stop."""
    return [(s, w) for s in sorted(pool) for w in winters
            if of_winter(reports[s], w) or too_many_differ([], differ[s], pool[s]["zone"], w)]


def say_differ(say, n: dict, differ: dict, out: list[str], asked: int) -> None:
    """Counts and names, no reading. Stops when the station-winters left out are more than DIFFER_STOP of those asked."""
    by = sorted(((len(v), s) for s, v in differ.items() if v), reverse=True)
    say(f"readings that differ in one fetch: {n['reports that differ dropped']} reports at {len(by)} stations dropped as missing"
        + (f" ({', '.join(f'{s} {k}' for k, s in by)})" if by else "")
        + f"; {n['directions that differ dropped']} directions dropped; {len(out)} of {asked} station-winters left out for it"
        + (f" ({', '.join(out)})" if out else ""))
    if len(out) > DIFFER_STOP * asked:
        raise c.Stop(f"readings differ too often: {len(out)} of {asked} station-winters are over {DIFFER_SHARE:.0%} of their "
                     "lift-hour reports. A fault in the archive, not noise: nothing was scored")


def hourly_reports(reports: list[tuple], zone: str, had_other: set = frozenset(), iowa: bool = True) -> list[tuple]:
    """readings.hourly_peak, before the feed rule: a report counts only when its whole hour is inside 08:00 to 16:00 local
    (one ending after 08:00 and before 09:00 is dropped). In the Iowa loader's rows only (iowa), a mean of exactly 0 with no
    gust row is a gust of 0; in the nws feed a gust that is not there is missing."""
    tz, out = ZoneInfo(zone), []
    for t, mean, gust, direction in reports:
        local = t.astimezone(tz)
        if local.hour == 8 and (local.minute or local.second):
            continue
        if iowa and gust is None and mean == 0 and t not in had_other:
            gust = 0.0
        out.append((t, mean, gust, direction))
    return out


def day_truth(sid: str, meta: dict, reports: list[tuple], winter: c.Winter, reading: str = ORDINARY,
              had_other: set = frozenset(), iowa: bool = True) -> dict:
    """The winter's lift days of one station: status at 45 and 30 mph with PRE_DAYS before, highest gust, and whether the
    station-winter is usable (70% good lift days; airports also 10% of reports with a gust)."""
    rules = rules_for(meta["zone"])
    airport = sid.startswith("iem:")   # by the station, not the feed: this winter its reports come from the nws feed
    if reading == HOURLY:
        reports = hourly_reports(reports, meta["zone"], had_other, iowa)
    if not airport:
        reports = live.feed_reports(rules, reports)
    r = c.Read(rules, reports, winter)
    share = float((r.truth[c.PRE_DAYS:] >= 0).sum()) / winter.days
    ok = share >= 0.7 and (not airport or r.gust_share >= 0.1)
    return {"truth": r.truth, "truth30": r.truth30, "gust_max": r.gust_max, "usable": ok}


def arrived(reports: list[tuple], zone_name: str, first: date, last: date, reading: str) -> tuple[int, int, dict, dict]:
    """Counts only: lift-hour reports, those with a gust, and day -> lift hours reporting and reporting with a gust. A gust
    is one that was sent: a calm report without one is not counted as a gust."""
    if reading == HOURLY:
        reports = hourly_reports(reports, zone_name, iowa=False)   # the whole-hour rule only, no gust added
    zone, sent, gusts, hours, gust_hours = ZoneInfo(zone_name), 0, 0, {}, {}
    for t, _mean, gust, _direction in reports:
        local = t.astimezone(zone)
        h = c.lift_hour(local)
        if h is None or not first <= local.date() <= last:
            continue
        sent += 1
        hours.setdefault(local.date(), set()).add(h)
        if gust is not None:
            gusts += 1
            gust_hours.setdefault(local.date(), set()).add(h)
    return sent, gusts, hours, gust_hours


def enough(days: dict) -> int:
    return sum(len(v) >= c.MIN_VALID_HOURS for v in days.values())


def uncounted_line(sid: str, meta: dict, reports: list[tuple], winter: c.Winter, reading: str, truth: dict,
                   unsure: bool) -> str:
    """Why a station is not counted, in counts only (never a reading): how many lift hours arrived, and how many of them
    with a gust. The same reports day_truth reads, before its calm and feed rules."""
    sent, gusts, hours, gust_hours = arrived(reports, meta["zone"], winter.first, winter.last, reading)
    return (f"  {sid} ({reading}): known days {int((truth['truth'][c.PRE_DAYS:] >= 0).sum())} of {winter.days}; lift-hour "
            f"reports {sent}, with a gust {gusts}; days with {c.MIN_VALID_HOURS} or more lift hours reporting {enough(hours)}, "
            f"with a gust {enough(gust_hours)}" + ("; left out, readings differ" if unsure else ""))


# ---------------------------------------------------------------- forecasts
def forecast_index(rows: list[dict], stations: dict) -> tuple[dict, int, int]:
    """-> ((model, station, issued, valid) -> row of the newest fetch, rows refused by the guard, hours dropped). The guard
    is asked about every row first. Two rows of one key and fetch that differ in any value: that hour is dropped, so its
    day has no value. Stops when that touches over FC_DIFFER_STOP of the station-runs."""
    out, refused, differ = {}, 0, set()
    for r in rows:
        meta = stations.get(r["station_id"])
        if meta is None:
            continue
        if not guard.allowed(r["station_id"], meta["lat"], meta["lon"], r["valid_end"]):
            refused += 1
            continue
        key = (r["model"], r["station_id"], r["issued_at"], r["valid_end"])
        old = out.get(key)
        if old is None or r["fetched_at"] > old["fetched_at"]:
            out[key] = r
            differ.discard(key)
        elif old["fetched_at"] == r["fetched_at"] and old != r:
            differ.add(key)
    runs, touched = len({k[:3] for k in out}), len({k[:3] for k in differ})
    if touched > FC_DIFFER_STOP * runs:
        raise c.Stop(f"forecast rows of one key and fetch differ in {touched} of {runs} station-runs: a fault in the pull, "
                     "nothing was scored")
    for key in differ:
        del out[key]
    return out, refused, len(differ)


def lift_instants(day: date, zone: str) -> tuple[datetime, list[datetime]]:
    """The 18z HRRR run of the day before and its hours that fall 08:00 to 16:00 local on the lift day."""
    run = datetime(day.year, day.month, day.day, dp.CYCLE, tzinfo=UTC) - timedelta(days=1)
    tz, out = ZoneInfo(zone), []
    for h in dp.HOURS["hrrr"]:
        local = (run + timedelta(hours=h)).astimezone(tz)
        if local.date() == day and 8 * 3600 <= local.hour * 3600 + local.minute * 60 <= 16 * 3600:
            out.append(run + timedelta(hours=h))
    return run, out


def wind_at(row: dict, height_m: float) -> float:
    """Free wind at a height: the model's 80 m wind at its ground, then the pressure levels above it; flat beyond the ends."""
    ground, low = row["model_ground_m"], row["wind80_kmh"]
    if ground is None or low is None:
        return math.nan
    z, v = [ground + 80.0], [low]
    for p in (850, 700, 500):
        h, s = row[f"height{p}_m"], row[f"wind{p}_kmh"]
        if h is None or s is None:
            return math.nan
        if h > z[-1]:
            z.append(h)
            v.append(s)
    return float(np.interp(height_m, z, v))


def d4_table(g: np.ndarray, w: np.ndarray) -> np.ndarray:
    """The day maximum for every share of SHARES; nan when any hour lacks the gust or the free wind."""
    if not np.isfinite(g).all() or not np.isfinite(w).all():
        return np.full(len(SHARES), np.nan)
    return np.maximum(g[None, :], SHARES[:, None] * w[None, :]).max(axis=1)


def day_forecast(fc: dict, sid: str, meta: dict, day: date) -> dict:
    """What HRRR says about one station and lift day; nan where any hour is missing."""
    height = meta["ground_m"]
    out = {"f": math.nan, "f3": math.nan, "f5": math.nan, "d4": None, "dz": math.nan}
    run, ts = lift_instants(day, meta["zone"])
    got = [fc.get(("hrrr", sid, run, t)) for t in ts]
    if ts and all(r is not None for r in got):
        def top(key):
            vals = [r[key] for r in got]
            return math.nan if any(x is None for x in vals) else max(vals)

        out["f"], out["f3"], out["f5"] = top("gust_kmh"), top("gust_3x3_max_kmh"), top("gust_5x5_max_kmh")
        out["d4"] = d4_table(np.array([math.nan if r["gust_kmh"] is None else r["gust_kmh"] for r in got]),
                             np.array([wind_at(r, height) for r in got]))
        if got[0]["model_ground_m"] is not None:
            out["dz"] = (height - got[0]["model_ground_m"]) / 1000.0
    return out


def rows_of_winter(sid: str, meta: dict, truth: dict, fc: dict, winter: c.Winter, w: int, reading: str) -> list[dict]:
    """One row per lift day with a known status and a known 'same as today'."""
    out = []
    for d in range(winter.days):
        day = winter.date(d)
        o, p = int(truth["truth"][c.PRE_DAYS + d]), int(truth["truth"][c.PRE_DAYS + d - 1])
        if o == c.MISSING or p == c.MISSING:
            continue
        o30, p30 = int(truth["truth30"][c.PRE_DAYS + d]), int(truth["truth30"][c.PRE_DAYS + d - 1])
        g = float(truth["gust_max"][d])
        out.append({"station": sid, "region": meta["region"], "kind": meta["kind"], "reading": reading, "winter": winter.name, "w": w, "d": d,
                    "date": day.isoformat(), "o": o == c.EVENT, "p": p == c.EVENT,
                    "o30": None if o30 == c.MISSING else o30 == c.EVENT,
                    "p30": None if p30 == c.MISSING else p30 == c.EVENT,
                    "obs_gust": g, "exposure": meta["lower_share"], **day_forecast(fc, sid, meta, day)})
    return out


# ---------------------------------------------------------------- candidates
def cut(vals: np.ndarray, o: np.ndarray) -> float:
    """The one shift: the multiplier that makes calls match events at 45 mph (wind_core's fit rule)."""
    return c.cut_multiplier(method_cached(), vals, o)


_method: dict = {}


def method_cached() -> dict:
    if not _method:
        _method.update(method())
    return _method


def d4_value(row: dict, share: float) -> float:
    return math.nan if row["d4"] is None else float(row["d4"][int(np.argmin(np.abs(SHARES - share)))])


def base(cand: str, row: dict, p: dict) -> float:
    """The candidate's value before the shift; nan when an input is missing."""
    if cand in ("D1", "D2"):
        dz = row["dz"]
        if not math.isfinite(dz):
            return math.nan
        dz = min(max(dz, p["dz"][0]), p["dz"][1])   # outside the fitted gaps, held at the nearest one
        return row["f"] * math.exp(p["b"] * dz + p["c"] * row["exposure"])
    if cand == "D5":
        return row["f"] * math.exp(p["places"].get(row["kind"], p["all"]))
    if cand.startswith("D3"):
        return row["f3" if cand == "D3-3x3" else "f5"]
    if cand == "D4":
        return d4_value(row, p["share"])
    return row["f"]


def levels(rows: list[dict]) -> np.ndarray:
    """One column per kind of reading present: the starting level of each in a log fit."""
    have = [k for k in KINDS if any(r["reading"] == k for r in rows)]
    return np.array([[float(r["reading"] == k) for k in have] for r in rows])


def fit_shared(cand: str, train: list[dict]) -> dict:
    """The numbers the two kinds of reading share (D1, D2, D4, D5), from the log of observed over forecast gust."""
    logs = [r for r in train if np.isfinite(r["obs_gust"]) and r["obs_gust"] > 0 and r["f"] > 0]
    if cand in ("D1", "D2"):
        use = [r for r in logs if np.isfinite(r["dz"])]
        if len({r["station"] for r in use}) < 3:
            raise c.Stop(f"{cand}: too few stations to fit")
        lv = levels(use)
        x = np.column_stack([lv, [r["dz"] for r in use]] + ([[r["exposure"] for r in use]] if cand == "D2" else []))
        coef = np.linalg.lstsq(x, np.log([r["obs_gust"] / r["f"] for r in use]), rcond=None)[0][lv.shape[1]:]
        return {"b": float(coef[0]), "c": float(coef[1]) if cand == "D2" else 0.0,
                "dz": [float(min(r["dz"] for r in use)), float(max(r["dz"] for r in use))]}
    if cand == "D4":
        use = [r for r in logs if np.isfinite(d4_value(r, 0.0))]
        if not use:
            raise c.Stop("D4: no rows with a free wind")
        lv, y = levels(use), np.log([r["obs_gust"] for r in use])
        err = []
        for share in SHARES:
            rest = y - np.log([d4_value(r, share) for r in use])
            rest -= lv @ np.linalg.lstsq(lv, rest, rcond=None)[0]
            err.append((float(rest @ rest), float(share)))
        return {"share": min(err)[1]}
    if cand == "D5":
        if not logs:
            raise c.Stop("D5: no rows to fit")
        places = sorted({r["kind"] for r in logs})
        lv = levels(logs)
        x = np.column_stack([lv, [[float(r["kind"] == k) for k in places] for r in logs]])
        coef = np.linalg.lstsq(x, np.log([r["obs_gust"] / r["f"] for r in logs]), rcond=None)[0][lv.shape[1]:]
        by = {k: float(v) for k, v in zip(places, coef)}
        return {"places": by, "all": float(np.mean([by[r["kind"]] for r in logs]))}
    return {}


def fit_one(cand: str, train: list[dict]) -> dict:
    """The numbers of one candidate from past rows: the shared ones, then one shift per kind of reading that has
    SHIFT_WINDY windy station-days. Raises c.Stop when neither kind can have one."""
    if cand == "D0":
        return {"m": {k: LOCKED_M for k in KINDS}}
    p = fit_shared(cand, train)
    p["m"] = {}
    for kind in KINDS:
        use = [r for r in train if r["reading"] == kind]
        vals = np.array([base(cand, r, p) for r in use])
        has = np.isfinite(vals)
        o = np.array([r["o"] for r in use], bool)[has]
        if o.sum() >= SHIFT_WINDY and o.sum() < len(o):
            p["m"][kind] = cut(vals[has], o)
    if not p["m"]:
        raise c.Stop(f"{cand}: no kind of reading has {SHIFT_WINDY} windy station-days for its shift")
    return p


def value(cand: str, row: dict, p: dict) -> float:
    m = p["m"].get(row["reading"])
    return math.nan if m is None else base(cand, row, p) * m


def left_out(cand: str, rows: list[dict]) -> tuple[np.ndarray, list[str]]:
    """Every row's value from numbers fitted without its region and without its winter."""
    out, notes, cache, unshifted = np.full(len(rows), np.nan), [], {}, {k: 0 for k in KINDS}
    for i, r in enumerate(rows):
        key = (r["region"], r["winter"])
        if key not in cache:
            train = [t for t in rows if t["region"] != key[0] and t["winter"] != key[1]]
            try:
                cache[key] = fit_one(cand, train)
            except c.Stop as e:
                cache[key] = None
                notes.append(f"{cand}: no fit for {key[0]} {key[1]} left out ({e})")
        if cache[key] is not None:
            out[i] = value(cand, r, cache[key])
            unshifted[r["reading"]] += r["reading"] not in cache[key]["m"]
    notes += [f"{cand}: {n} {k} station-days have no value (their shift lacks {SHIFT_WINDY} windy days)"
              for k, n in unshifted.items() if n]
    return out, notes


# ---------------------------------------------------------------- measures
def arrays(rows: list[dict]) -> dict:
    ids = {s: i for i, s in enumerate(sorted({r["station"] for r in rows}))}
    return {"s": np.array([ids[r["station"]] for r in rows]), "w": np.array([r["w"] for r in rows]),
            "d": np.array([r["d"] for r in rows]), "l": np.ones(len(rows), int),
            "o": np.array([r["o"] for r in rows], bool), "p": np.array([r["p"] for r in rows], bool)}


def scores(f: np.ndarray, o: np.ndarray) -> dict:
    h, miss, fa = int((f & o).sum()), int((~f & o).sum()), int((f & ~o).sum())
    div = lambda a, b: round(a / b, 3) if b else None
    return {"CSI": div(h, h + miss + fa), "POD": div(h, h + miss), "FAR": div(fa, h + fa), "calls_over_events": div(h + fa, h + miss)}


def against(cand: str) -> str:
    """The reference of a candidate's gain by winter and region, and of its weekly line."""
    return "D0" if cand == "D0R" else "D0R"


def measure(cand: str, sub: list[dict], vals: dict[str, np.ndarray], table: str, rules: dict, ranges: bool) -> dict:
    """One candidate on the given station-days; vals holds the others it is compared with there."""
    a, k30 = arrays(sub), np.array([r["o30"] is not None for r in sub])
    o30 = np.array([bool(r["o30"]) for r in sub])
    f = vals[cand] > LINE
    out: dict = {"candidate": cand, "station_days": len(sub), "windy_days": int(a["o"].sum()), "45mph": scores(f, a["o"]),
                 "30mph": scores(vals[cand][k30] > LINE30, o30[k30]), "same_as_today": scores(a["p"], a["o"])}
    others = {"gain_on_same_as_today": a["p"]}
    if cand != "D0R" and "D0R" in vals:
        others["gain_on_D0R"] = vals["D0R"] > LINE
    if cand != "D0" and table == ORDINARY and "D0" in vals:   # D0's number was fitted on ordinary readings only
        others["gain_on_D0"] = vals["D0"] > LINE
    for name, other in others.items():
        mine, theirs = c.csi(f, a["o"]), c.csi(other, a["o"])
        out[name] = {"diff": None if mine is None or theirs is None else round(mine - theirs, 3), "low": None, "high": None}
        if ranges:
            d = c.difference(rules, f, other, a)
            out[name].update({k: (None if d[k] is None else round(float(d[k]), 3)) for k in ("low", "high")})
    ref = against(cand)
    if ref in vals and cand != "D0":
        z = vals[ref] > LINE
        for key, name in (("winter", "by_winter"), ("region", "by_region")):
            parts = {}
            for v in sorted({r[key] for r in sub}):
                m = np.array([r[key] == v for r in sub])
                mine, theirs = c.csi(f[m], a["o"][m]), c.csi(z[m], a["o"][m])
                parts[v] = {"windy_days": int(a["o"][m].sum()),
                            "gain": None if mine is None or theirs is None else round(mine - theirs, 3)}
            out[name] = parts
    out["log_observed_over_forecast"] = spread(sub, vals[cand])
    return out


def tables(rows: list[dict], values: dict[str, np.ndarray], ranges: bool) -> dict:
    """Ordinary readings, hourly peaks and both. A table's station-days are those where every candidate that has any value
    there has one; a candidate with none is named and left out of that table."""
    rules, out = method_cached(), {}
    for table in TABLES:
        mine = np.array([table == "both" or r["reading"] == table for r in rows], bool)
        have = {k: v for k, v in values.items() if (np.isfinite(v) & mine).any()}
        keep = mine.copy()
        for v in have.values():
            keep &= np.isfinite(v)
        sub = [r for r, k in zip(rows, keep) if k]
        t = {"station_days": len(sub), "station_days_in_scope": int(mine.sum()),
             "without_values": sorted(set(values) - set(have)),
             "lacking": {k: int((mine & ~np.isfinite(v)).sum()) for k, v in have.items() if (mine & ~np.isfinite(v)).any()},
             "candidates": {}}
        if sub:
            cut_down = {k: v[keep] for k, v in have.items()}
            t["candidates"] = {k: measure(k, sub, cut_down, table, rules, ranges) for k in cut_down}
        out[table] = t
    return out


def paired_tables(rows: list[dict], values: dict[str, np.ndarray], ranges: bool) -> dict:
    """This winter's tables (dev-track weekly.station_days): each candidate with its reference on the station-days where
    both have a value, D0 on its own days. A candidate without a value takes no day from the others."""
    rules, out = method_cached(), {}
    for table in TABLES:
        mine = np.array([table == "both" or r["reading"] == table for r in rows], bool)
        t = {"station_days_in_scope": int(mine.sum()), "without_values": [], "candidates": {}}
        for cand, v in values.items():
            ref = None if cand == "D0" else against(cand)
            keep = mine & np.isfinite(v)
            if ref:
                keep &= np.isfinite(values[ref]) if ref in values else False
            sub = [r for r, k in zip(rows, keep) if k]
            if not sub:
                t["without_values"].append(cand)
                continue
            vals = {k: values[k][keep] for k in (cand, ref) if k}
            m = measure(cand, sub, vals, table, rules, ranges)
            m["stations"] = len({r["station"] for r in sub})
            if ref:
                m["reference_CSI"] = scores(vals[ref] > LINE, np.array([r["o"] for r in sub], bool))["CSI"]
            t["candidates"][cand] = m
        out[table] = t
    return out


def spread(rows: list[dict], vals: np.ndarray) -> dict:
    """Middle and spread (quartile range) of log(observed gust / forecast), by region, kind and height gap."""
    logs = np.array([math.log(r["obs_gust"] / v) if np.isfinite(r["obs_gust"]) and r["obs_gust"] > 0 and v > 0 else math.nan
                     for r, v in zip(rows, vals)])
    gap = lambda r: ("unknown" if not np.isfinite(r["dz"]) else "model ground over 100 m low" if r["dz"] > 0.1
                     else "model ground over 100 m high" if r["dz"] < -0.1 else "within 100 m")
    out = {}
    for name, key in (("region", lambda r: r["region"]), ("kind", lambda r: r["kind"]), ("height_gap", gap)):
        out[name] = {}
        for v in sorted({key(r) for r in rows}):
            x = logs[np.array([key(r) == v for r in rows])]
            x = x[np.isfinite(x)]
            if len(x):
                q = np.percentile(x, [25, 50, 75])
                out[name][v] = {"days": len(x), "middle": round(float(q[1]), 3), "spread": round(float(q[2] - q[0]), 3)}
    return out


def deciding(cand: str) -> str:
    """The table that decides a candidate's step-up, on past winters and for (e)."""
    return ORDINARY if cand == "D0R" else "both"


def step_up(cand: str, t: dict) -> dict:
    """dev-track step_up (a) to (d), the past-winter half. (e), this winter, is read from the weekly season table and is
    always open here, so past_all alone never steps anything up."""
    ratio_ok = lambda m: 0.67 <= (((m or {}).get("45mph") or {}).get("calls_over_events") or 0) <= 1.5
    above = lambda m, name: m is not None and (m.get(name) or {}).get("low") is not None and m[name]["low"] > 0
    ordinary = t[ORDINARY]["candidates"]
    where = deciding(cand)
    mine = t[where]["candidates"].get(cand)
    winters = [w for w in ((mine or {}).get("by_winter") or {}).values() if w["windy_days"] >= WINTER_WINDY]
    checks = {"better in 4 of 5 winters": len(winters) >= 4 and sum(w["gain"] is not None and w["gain"] > 0 for w in winters) >= 4}
    if cand == "D0R":
        checks["gain on D0 with its range above 0"] = above(ordinary.get(cand), "gain_on_D0")
        checks["calls 0.67 to 1.5 times events"] = ratio_ok(ordinary.get(cand))
    else:
        checks["gain on D0R with its range above 0"] = above(mine, "gain_on_D0R")
        me, d0, d0r = (ordinary.get(k) for k in (cand, "D0", "D0R"))
        csi = lambda m, line="45mph": ((m or {}).get(line) or {}).get("CSI")
        checks["ordinary readings: above D0 and not below D0R"] = None not in (csi(me), csi(d0), csi(d0r)) and \
            csi(me) > csi(d0) and csi(me) >= csi(d0r)
        regions = [r for r in ((mine or {}).get("by_region") or {}).values()
                   if r["windy_days"] >= REGION_WINDY and r["gain"] is not None]
        checks["better in over half of the regions with 20 windy days"] = \
            bool(regions) and sum(r["gain"] > 0 for r in regions) > len(regions) / 2
        ref = t["both"]["candidates"].get("D0R")
        checks["not below D0R at 30 mph"] = None not in (csi(mine, "30mph"), csi(ref, "30mph")) and \
            csi(mine, "30mph") >= csi(ref, "30mph")
        checks["calls 0.67 to 1.5 times events in each kind of reading"] = \
            all(ratio_ok(t[k]["candidates"].get(cand)) for k in KINDS)
    return {**checks, "past_all": all(checks.values()), "this winter (e)": "open"}


def score_past(rows: list[dict], say) -> tuple[dict, dict]:
    """-> (result, fitted numbers on all past rows)."""
    notes, out = [], {}
    for part, some in (("all stations", rows), ("without Berthoud", [r for r in rows if r["station"] != BERTHOUD])):
        values = {}
        for cand in CANDIDATES:
            values[cand], why = left_out(cand, some)
            notes += [f"{part}: {x}" for x in why]
        out[part] = tables(some, values, ranges=True)
    fits = {}
    for cand in CANDIDATES:
        try:
            fits[cand] = fit_one(cand, rows)
        except c.Stop as e:
            notes.append(f"{cand}: no numbers fitted on all past rows ({e})")
    for line in notes:
        say(line)
    steps = {cand: step_up(cand, out["all stations"]) for cand in CANDIDATES if cand != "D0"}
    return {"candidates_tried": len(CANDIDATES) - 1, "tables": out, "step_up": steps, "notes": notes,
            "readings": READINGS}, fits


def gain_text(g: dict | None) -> str:
    return "-" if not g else f"{g['diff']} [{g['low']}, {g['high']}]"


def table_lines(result: dict) -> list[str]:
    out = [f"Candidates tried beside D0: {result['candidates_tried']}. Past winters, every number from rows left out of its fit."]
    for part, ts in result["tables"].items():
        for name, t in ts.items():
            out += ["", f"{part}, {name} readings: {t['station_days']} of {t['station_days_in_scope']} station-days"
                        + (f"; no values at all: {', '.join(t['without_values'])}" if t["without_values"] else "")]
            if not t["candidates"]:
                continue
            out += ["| candidate | windy | CSI | POD | FAR | calls/events | CSI 30 | gain on D0R (90%) | gain on D0 | gain on same as today |",
                    "|---|---:|---:|---:|---:|---:|---:|---|---|---|"]
            for cand, m in t["candidates"].items():
                a = m["45mph"]
                out.append(f"| {cand} | {m['windy_days']} | {a['CSI']} | {a['POD']} | {a['FAR']} | {a['calls_over_events']} | "
                           f"{m['30mph']['CSI']} | {gain_text(m.get('gain_on_D0R'))} | {gain_text(m.get('gain_on_D0'))} | "
                           f"{gain_text(m.get('gain_on_same_as_today'))} |")
    out += [""]
    for cand, s in result["step_up"].items():
        if s["past_all"]:
            out.append(f"step up {cand}: yes on past winters; (e), this winter, still open")
        else:
            failed = [k for k, v in s.items() if not v and k != "past_all"]
            out.append(f"step up {cand}: no ({'; '.join(failed)})")
    return out + [""] + ["- " + r for r in result["readings"]]


def step_input_lines(result: dict, fits: dict) -> list[str]:
    """For the log: every candidate's fitted numbers as fit.json holds them (full precision), and the gains by winter and by
    region that step_up (c) reads. Fitted numbers, gains and counts only, never a reading."""
    out = ["", "Fitted numbers on all past rows, as in fit.json:"]
    out += [f"fit {cand}: {json.dumps(fits[cand], sort_keys=True, default=float) if cand in fits else 'none'}"
            for cand in CANDIDATES]
    out += ["", "Gains by winter and by region that step_up (c) reads (all stations; windy station-days in brackets):"]
    for cand in (k for k in CANDIDATES if k != "D0"):
        where = deciding(cand)
        m = result["tables"]["all stations"][where]["candidates"].get(cand) or {}
        for key in ("winter", "region"):
            parts = "; ".join(f"{k} {'none' if v['gain'] is None else format(v['gain'], '+.3f')} [{v['windy_days']}]"
                              for k, v in (m.get("by_" + key) or {}).items())
            out.append(f"{cand} by {key}, {where} readings, gain on {against(cand)}: {parts or 'none'}")
    return out


# ---------------------------------------------------------------- reading the bucket
def months_between(first: date, last: date) -> list[str]:
    return past.months(first, last)


def read_obs(store, work: Path, winters: list[c.Winter], models: dict[str, str], hashes: dict,
             say=lambda line: None) -> list[tuple]:
    """Reading rows of the asked stations only, month by month (31 days before each winter to the day after it)."""
    ms = sorted({m for w in winters for m in months_between(w.first - timedelta(days=c.STRETCH_DAYS), w.last + timedelta(days=1))})
    rows, began = [], time.monotonic()
    for m in ms:
        keys = [k for k in store.list(f"archive/source=wind-obs/month={m}/") if k.endswith(".parquet")]
        if not keys:
            continue
        hashes.update({k: 1 for k in keys})
        got = reading_rows(store, work, keys, sorted(models))
        rows += got
        say(f"readings {m}: {len(keys)} files, {len(got)} rows, {time.monotonic() - began:.0f} s so far")
    return rows


def reading_rows(store, work: Path, keys: list[str], ids: list[str]) -> list[tuple]:
    files = past.fetch(store, keys, work)
    got = past.query([str(f) for f in files.values()],
                     "station_id, model, variable, epoch(valid_end), period_label, value, epoch(fetched_at), run_id",
                     "source = 'wind-obs' AND kind = 'observation' AND list_contains(?, station_id) AND list_contains(?, variable)",
                     [ids, sorted(c.OBS_VARS)])
    for f in files.values():
        f.unlink()
    return [(r[0], r[1], r[2], datetime.fromtimestamp(r[3], UTC), r[4], r[5], r[6], r[7]) for r in got]


def read_dev_obs(store, work: Path, ids: list[str], hashes: dict) -> list[tuple]:
    """This winter's rows of the Iowa loader for the listed stations (wind/dev/obs/, scripts/archive/wind-dev-obs.js)."""
    keys = [k for k in store.list(f"{dp.PREFIX}obs/month=") if k.endswith(".parquet")]
    if not keys or not ids:
        return []
    hashes.update({k: 1 for k in keys})
    return reading_rows(store, work, keys, ids)


def fetch_columns(store, work: Path) -> dict[str, str]:
    """station -> the source column its gust came from, as the newest fetch that had one says."""
    keys = sorted(k for k in store.list(f"{dp.PREFIX}obs/done/") if k.endswith(".json"))   # names start with the fetch time
    out = {}
    if keys:
        files = past.fetch(store, keys, work / "obs-done")
        for k in keys:
            m = json.loads(files[k].read_text())
            if m.get("column"):
                out[m["station_id"]] = m["column"]
    return out


GOOD_FIRE, BOTH_FROM = 14, date(2026, 12, 1)


def too_few_fire(source: dict, usable: set, old: list[dict]) -> bool:
    """source_this_winter.first_record: no day of a station read from Iowa goes on record until GOOD_FIRE fire-weather
    stations pass the 70% rule in one run. Once such days are on record it no longer holds anything back."""
    fire = [s for s, model in source.items() if model == "iem-hads"]
    return bool(fire) and sum(s in usable for s in fire) < min(GOOD_FIRE, len(fire)) and not any(r["station"] in source for r in old)


def speed_band(gust: float) -> str:
    return "over 45 mph" if gust > LINE else "30 to 45 mph" if gust > LINE30 else "30 mph or less"


def iowa_lines(source: dict, reports: dict, relay: dict, rows: list[tuple], kinds: dict, columns: dict, pool: dict,
               usable: set, now: datetime) -> list[str]:
    """What the design asks of the stations read from Iowa, counts only, never a reading: what arrived since 1 December,
    the column and kind of its gusts, how the nws relay compares at the same station and time, and how many pass."""
    out = ["stations read from Iowa, since 1 December (counts only):"]
    other_kind, bands = [], {b: [0, 0, 0, 0] for b in ("30 mph or less", "30 to 45 mph", "over 45 mph")}
    for sid in sorted(source):
        zone = ZoneInfo(pool[sid]["zone"])
        mine = [r for r in reports.get(sid, []) if r[0].astimezone(zone).date() >= BOTH_FROM]
        _sent, _gusts, hours, gust_hours = arrived(mine, pool[sid]["zone"], BOTH_FROM, now.date(), kinds[sid])
        labels = [r[4] for r in rows if r[0] == sid and r[2] == "wind_gust_max" and r[3].astimezone(zone).date() >= BOTH_FROM]
        peaks = labels.count("1h")
        if labels and (HOURLY if peaks > len(labels) - peaks else ORDINARY) != kinds[sid]:
            other_kind.append(f"{sid} (set {kinds[sid]})")
        age = f"newest {(now - mine[-1][0]).total_seconds() / 3600:.0f} h old" if mine else "NO REPORT"
        out.append(f"  {sid}: {len(mine)} reports, {sum(r[2] is not None for r in mine)} with a gust; days with "
                   f"{c.MIN_VALID_HOURS} or more lift hours {enough(hours)}, with a gust {enough(gust_hours)}; {age}; gust "
                   f"column {columns.get(sid, 'not on record')}")
        theirs = {t: gust for t, mean, gust, _d in relay.get("nws:" + sid.split(":")[1], []) if mean is not None}
        for t, mean, gust, _d in mine:
            if mean is None or gust is None or t not in theirs:
                continue
            b = bands[speed_band(gust)]
            b[0] += 1
            b[1] += theirs[t] is None
            if theirs[t] is not None:
                b[2] += 1
                b[3] += abs(theirs[t] - gust) <= 1.609344
    if other_kind:
        out.append(f"WARNING: gust column of the other kind than the set kind, so its gusts are dropped: {', '.join(other_kind)}")
    out.append("same station and time in both sources, both with a speed, Iowa with a gust, by Iowa's gust:")
    out += [f"  {name}: {n} reports, relay lacks the gust in {lack}; both have it in {both}, within 1 mph in {near}"
            for name, (n, lack, both, near) in bands.items()]
    fire = [s for s, model in source.items() if model == "iem-hads"]
    if fire:
        passed = sum(s in usable for s in fire)
        out.append(f"fire-weather stations passing the 70% rule: {passed} of {len(fire)}")
        if passed < min(GOOD_FIRE, len(fire)):
            out.append(f"WARNING: under {min(GOOD_FIRE, len(fire))} of {len(fire)}. Bring it back to forecasting; do not loosen a rule")
    return out


FC_COLUMNS = ["station_id", "model", "issued_at", "valid_end", "fetched_at", "gust_kmh", "gust_3x3_max_kmh",
              "gust_5x5_max_kmh", "model_ground_m", "wind80_kmh", "wind850_kmh", "wind700_kmh", "wind500_kmh",
              "height850_m", "height700_m", "height500_m"]
FC_TIMES = ("issued_at", "valid_end", "fetched_at")


def read_forecasts(store, work: Path, ids: list[str], hashes: dict, months: list[str] | None = None) -> list[dict]:
    rows = []
    for model in dp.PULLED:
        keys = [k for k in store.list(f"{dp.PREFIX}forecast/model={model}/") if k.endswith(".parquet")
                and (months is None or k.split("/")[-2].split("=")[1] in months)]
        if not keys:
            continue
        hashes.update({k: 1 for k in keys})
        files = past.fetch(store, keys, work)
        cols = ", ".join(f"epoch({k})" if k in FC_TIMES else k for k in FC_COLUMNS)
        for r in past.query([str(f) for f in files.values()], cols, "list_contains(?, station_id)", [ids]):
            x = dict(zip(FC_COLUMNS, r))
            for k in FC_TIMES:
                x[k] = datetime.fromtimestamp(x[k], UTC)
            rows.append(x)
    return rows


def code_hash(inputs: dict) -> str:
    files = [Path(__file__), HERE / "dev_guard.py", HERE / "wind_core.py", HERE / "live_core.py", HERE / "live-prereg.json",
             HERE / "dev-track.json", HERE / "dev-stations.json", HERE.parent / "issued" / "score.py"]
    h = hashlib.sha256()
    for f in files:
        h.update(f.name.encode() + f.read_bytes())
    h.update(json.dumps(sorted(inputs)).encode())
    return h.hexdigest()


def fc_months(winters: list[c.Winter]) -> list[str]:
    """The months of the runs that serve these winters (a run is up to 3 days before its lift day)."""
    return sorted({m for w in winters for m in months_between(w.first - timedelta(days=3), w.last)})


def fc_runs(model: str, winter: c.Winter) -> list[datetime]:
    """The runs that serve a winter: from the day before its first day to the day before its last."""
    d = winter.first - timedelta(days=1)
    return [datetime(x.year, x.month, x.day, dp.CYCLE, tzinfo=UTC)
            for x in (d + timedelta(days=i) for i in range((winter.last - timedelta(days=1) - d).days + 1))]


def pull_coverage(store, work: Path, ids: list[str], winters: list[c.Winter], say) -> None:
    """Says per model and winter how many runs are held, and refuses when any was never pulled. A run the source has no
    file for is on record (wind/dev/gap/) and is not 'never pulled'."""
    short = []
    for model in dp.PULLED:
        have, gaps = dp.held(store, work, model), dp.known_gaps(store, work, model)
        for w in winters:
            asked = fc_runs(model, w)
            lacking = [r for r in asked if dp.missing_stations(have.get(r, {}), model, ids)]
            gone = [r for r in lacking if r in gaps]
            never = [r for r in lacking if r not in gaps]
            say(f"forecast coverage {model} {w.name}: {len(asked) - len(lacking)} of {len(asked)} runs held, "
                f"{len(gone)} with no file at the source, {len(never)} not pulled")
            if never:
                short.append(f"{model} {w.name} ({len(never)} runs, first {never[0]:%Y-%m-%d})")
    if short:
        raise c.Refused(f"the pull is not complete: {'; '.join(short)}. Nothing was scored: dispatch the pull again")


def input_keys(store, winters: list[c.Winter]) -> list[str]:
    ms = {m for w in winters for m in months_between(w.first - timedelta(days=c.STRETCH_DAYS), w.last + timedelta(days=1))}
    obs = [k for m in sorted(ms) for k in store.list(f"archive/source=wind-obs/month={m}/") if k.endswith(".parquet")]
    runs = set(fc_months(winters))
    return obs + [k for k in store.list(f"{dp.PREFIX}forecast/") if k.endswith(".parquet") and k.split("/")[-2].split("=")[1] in runs]


def put_json(store, key: str, body) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / "body.json"
        f.write_text(json.dumps(body, default=float))
        store.put_new(key, f)


def get_json(store, key: str, work: Path):
    return json.loads(store.get(key, work / "json" / key.replace("/", "_")).read_text())


def past_winters() -> list[c.Winter]:
    return [c.Winter(n, date(int(n[:4]), 11, 1), (date(int(n[:4]) + 1, 4, 30) - date(int(n[:4]), 11, 1)).days + 1, "fit")
            for n in PAST_WINTERS]


def run_past(store, work: Path, say, stations: dict, stamp: str, ignore_record: bool = False) -> dict | None:
    pool = {s: m for s, m in stations.items() if m["pool"] == "past"}
    models = {s: OBS_MODEL[s.split(":")[0]] for s in pool}
    winters = past_winters()
    tag = code_hash({k: 1 for k in input_keys(store, winters)})
    if not ignore_record and any(k.endswith(f"-{tag[:16]}/result.json") for k in store.list(f"{dp.PREFIX}score/")):
        say(f"past winters: already scored with this code, these files and these rules ({tag[:16]}); skipped")
        return None
    pull_coverage(store, work, sorted(pool), winters, say)
    hashes: dict = {}
    fc, refused_fc, fc_differ = forecast_index(read_forecasts(store, work, sorted(pool), hashes, fc_months(winters)), pool)
    if not fc:
        raise c.Refused("no forecasts are held under wind/dev/forecast/: run the pull first")
    say(f"forecasts read: {len(fc)} station-hours; {fc_differ} dropped because two rows of one fetch differ")
    raw = read_obs(store, work, winters, models, hashes, say)
    kinds = reading_kinds(raw, pool, models)
    reports, n, other, differ = open_reports(raw, pool, models, kinds)
    del raw   # millions of rows
    say(f"kinds of reading: {sum(k == HOURLY for k in kinds.values())} hourly_peak, "
        f"{sum(k == ORDINARY for k in kinds.values())} ordinary")
    lacking = sorted(s for s in pool if not reports[s])
    if lacking:
        say(f"MISSING: no readings at all for {', '.join(lacking)}")
    asked = winters_asked(pool, reports, differ, winters)
    unsure = [f"{s} {w.name}" for s, w in asked if too_many_differ(of_winter(reports[s], w), differ[s], pool[s]["zone"], w)]
    say_differ(say, n, differ, unsure, len(asked))
    rows, dropped = [], []
    for sid, meta in sorted(pool.items()):
        for w, winter in enumerate(winters):
            if f"{sid} {winter.name}" in unsure:
                continue
            truth = day_truth(sid, meta, of_winter(reports[sid], winter), winter, kinds[sid], other[sid])
            if truth["usable"]:
                rows += rows_of_winter(sid, meta, truth, fc, winter, w, kinds[sid])
            else:
                dropped.append(f"{sid} {winter.name}")
    say(f"past winters: {len(rows)} station-days at {len({r['station'] for r in rows})} stations; {len(dropped)} station-winters "
        f"under the 70% or gust rule; guard refused {refused_fc} forecast rows and {n['refused by the guard']} readings; "
        f"{n['gust rows of the other kind dropped']} gust rows of the other kind dropped")
    if not rows:
        raise c.Refused("no station-day is usable")
    for w in winters:
        mine = [r for r in rows if r["winter"] == w.name]
        say(f"forecast coverage {w.name}: {sum(math.isfinite(r['f']) for r in mine)} of {len(mine)} station-days with HRRR")
    result, fits = score_past(rows, say)
    out = f"{dp.PREFIX}score/past-{stamp}-{tag[:16]}/"
    put_json(store, out + "fit.json", {"hash": tag, "at": stamp, "fits": fits, "reading_kinds": kinds})
    put_json(store, out + "result.json", {"hash": tag, "at": stamp, "stations_left_out": dropped,
                                    "left_out_readings_differ": unsure, "readings_counts": n,
                                    "reports_that_differ": {s: len(v) for s, v in differ.items() if v},
                                    "forecast_hours_that_differ": fc_differ, **result})
    for line in table_lines(result) + step_input_lines(result, fits):
        say(line)
    return result


# ---------------------------------------------------------------- the weekly score of this winter
def latest_fit(store, work: Path) -> tuple[str, dict]:
    keys = sorted(k for k in store.list(f"{dp.PREFIX}score/past-") if k.endswith("/fit.json"))
    if not keys:
        raise c.Refused("no fitted numbers on record: the past-winter score comes first")
    return keys[-1], get_json(store, keys[-1], work)


def e_state(cand: str, m: dict | None) -> str:
    """step_up (e) from the candidate's line of the deciding table of the season so far: open, holds or fails."""
    g = (m or {}).get("gain_on_" + against(cand)) or {}
    if m is None or m["windy_days"] < E_WINDY or g.get("low") is None or g.get("high") is None:
        return "open"
    return "fails" if g["high"] < 0 else "holds"


def week_line(cand: str, m: dict, decides: bool = False) -> str:
    """decides: this line is from the deciding table of the season so far, so it also says the state of (e)."""
    g = m.get("gain_on_" + against(cand)) or {}
    if g.get("low") is not None and g["low"] > 0:
        line = f"better than {against(cand)}"
    elif g.get("high") is not None and g["high"] < 0:
        line = f"worse than {against(cand)}"
    else:
        line = "no difference shown"
    return line + (f"; (e) {e_state(cand, m)}" if decides else "")


def candidate_line(cand: str, m: dict, verdict: bool, decides: bool) -> str:
    csi, today = m["45mph"]["CSI"], m["same_as_today"]["CSI"]
    line = f"    {cand}: {m['stations']} stations, {m['station_days']} station-days, {m['windy_days']} windy; CSI {csi}"
    if cand == "D0":
        return line + f" on its own days (same as today {today})"
    ref = against(cand)
    line += f", {ref} {m['reference_CSI']} on the same days (same as today {today})"
    g = m.get("gain_on_" + ref)
    if g is None:
        return line + f"; no gain: {ref}'s number was fitted on ordinary readings only"
    if not verdict:
        return line + f"; gain on {ref} {g['diff']}"
    return line + f"; gain on {ref} {gain_text(g)}: {week_line(cand, m, decides)}"


def report_rows(title: str, rows: list[dict], say, verdict: bool, names: tuple = TABLES, decides: bool = False) -> None:
    """One block of the weekly report. verdict: the season's better / worse / no difference shown. decides: this block
    also carries the state of step_up (e)."""
    say(f"{title}: {len(rows)} station-days, {sum(r['o'] for r in rows)} windy")
    if not rows:
        if decides:
            say("  (e) open for every candidate: no station-day")
        return
    cands = [k for k in CANDIDATES if any(k in r["values"] for r in rows)]
    values = {k: np.array([math.nan if r["values"].get(k) is None else r["values"][k] for r in rows]) for k in cands}
    for name, t in paired_tables(rows, values, ranges=verdict).items():
        if name not in names:
            continue
        say(f"  {name} readings, {t['station_days_in_scope']} station-days")
        for cand in cands:
            here = decides and cand != "D0" and name == deciding(cand)
            if cand in t["candidates"]:
                say(candidate_line(cand, t["candidates"][cand], verdict, here))
            else:
                need = cand if cand == "D0" else f"both {cand} and {against(cand)}"
                say(f"    {cand}: no station-day with {need}" + ("; (e) open" if here else ""))


def d3_lines(rows: list[dict], fits: dict) -> list[str]:
    """The stations where D3 has no value on any day of the season, with a warning for one that dev-track.json
    (lock.cells_not_stored) does not name. A kind of reading without a D3 shift says nothing about the cells."""
    named = json.loads((HERE / "dev-track.json").read_text())["lock"]["cells_not_stored"]
    out = []
    for cand in (k for k in CANDIDATES if k.startswith("D3") and k in fits):
        seen: dict[str, bool] = {}
        for r in rows:
            if r["reading"] in fits[cand]["m"]:
                seen[r["station"]] = seen.get(r["station"], False) or r["values"].get(cand) is not None
        lacking = sorted(s for s, has in seen.items() if not has)
        out.append(f"{cand} has no value all season at: {', '.join(lacking) if lacking else 'no station'}")
        new = [s for s in lacking if s not in named["no_" + cand]]
        if new:
            out.append(f"WARNING: {cand} has no value all season at {', '.join(new)}, not named in "
                       "dev-track.json lock.cells_not_stored")
    return out


def run_week(store, work: Path, say, stations: dict, now: datetime, stamp: str) -> None:
    """A station-day is put on record only with its HRRR value; one without waits for a later run. Everything that can
    refuse the run is checked before anything is written."""
    listed = dp.source_this_winter()
    locked = sorted(s for s in listed if s in stations and not guard.allowed(s, stations[s]["lat"], stations[s]["lon"], now))
    if locked:
        raise c.Stop(f"source_this_winter lists stations the guard refuses: {', '.join(locked)}. Nothing was read")
    pool = dp.open_stations(stations, now)
    source = {s: m for s, m in listed.items() if s in pool}
    ids = {s: s if s in source else "nws:" + s.split(":")[1] for s in pool}
    last = now.date() - timedelta(days=2)   # its readings are in
    old = [r for k in sorted(store.list(f"{dp.PREFIX}week/")) if k.endswith("/rows.json") for r in get_json(store, k, work)]
    aside = [r for r in old if r["station"] in listed and r.get("source") != listed[r["station"]]]
    old = [r for r in old if r["station"] not in listed or r.get("source") == listed[r["station"]]]
    done = {(r["station"], r["date"]) for r in old}
    say(f"set aside: {len(aside)} recorded station-days of stations read from Iowa that were recorded without that source; "
        "not counted, not scored, not treated as done")
    if last < THIS_FROM:
        say("this winter: no day to score yet")
        return
    winter = c.Winter("2026-27", THIS_FROM, (last - THIS_FROM).days + 1, "fit")
    fit_key, fit = latest_fit(store, work)
    fits = fit["fits"]
    by_obs = {ids[s]: m for s, m in pool.items()}
    kinds = {ids[s]: fit["reading_kinds"].get(s, ORDINARY) for s in pool}   # set from past rows, kept this winter
    hashes: dict = {}
    feed = {ids[s]: source.get(s, "nws") for s in pool}
    # the relay's rows of a listed station are read for the counts that compare the sources, and for nothing else
    relay = {"nws:" + s.split(":")[1]: pool[s] for s in source}
    raw = read_obs(store, work, [winter], {**feed, **{o: "nws" for o in relay}}, hashes)
    raw += read_dev_obs(store, work, sorted(source), hashes)
    reports, n, other, differ = open_reports(raw, by_obs, feed, kinds)
    unsure = [o for o, m in by_obs.items() if too_many_differ(reports[o], differ[o], m["zone"], winter)]
    say_differ(say, n, differ, unsure, len(by_obs))
    fc, refused, fc_differ = forecast_index(read_forecasts(store, work, sorted(pool), hashes,
                                                months_between(THIS_FROM - timedelta(days=3), last)), pool)
    reported = sorted(s for s in pool if any(t.date() >= now.date() - timedelta(days=8) for t, *_ in reports[ids[s]]))
    missing = sorted(s for s in pool if not any(k[1] == s for k in fc))
    if missing:
        raise c.Refused(f"no HRRR forecast is held this winter for {len(missing)} open stations (first {missing[0]}): "
                        "pull the week first. Nothing was written")
    if len(reported) < len(pool) / 2:
        raise c.Refused(f"under half the open stations reported ({len(reported)} of {len(pool)}). Nothing was written")
    new, usable, waiting, why = [], set(), 0, []
    for sid, meta in sorted(pool.items()):
        o = ids[sid]
        # the station's own id decides the airport rules; the feed id is what its reports are under
        truth = day_truth(sid, meta, reports[o], winter, kinds[o], other[o], iowa=sid in source)
        if truth["usable"] and o not in unsure:   # the 70% rule (and, at airports, the gust share) on the season so far
            usable.add(sid)
        else:
            why.append(uncounted_line(sid, meta, reports[o], winter, kinds[o], truth, o in unsure))
        for r in rows_of_winter(sid, meta, truth, fc, winter, 0, kinds[o]):
            if (sid, r["date"]) in done:
                continue
            if not math.isfinite(r["f"]):
                waiting += 1
                continue
            calls = {cand: value(cand, r, fits[cand]) for cand in CANDIDATES if cand in fits}
            keep = {k: r[k] for k in ("station", "region", "kind", "reading", "winter", "w", "d", "date", "o", "p", "o30",
                                      "p30", "obs_gust", "dz")}
            keep["source"] = source.get(sid, "nws")
            keep["values"] = {k: (v if math.isfinite(v) else None) for k, v in calls.items()}
            new.append(keep)
    if too_few_fire(source, usable, old):   # before anything is recorded or scored
        kept = [r for r in new if r["station"] not in source]
        say(f"HELD BACK: too few fire-weather stations pass, so {len(new) - len(kept)} station-days of stations read from Iowa are "
            "not recorded and not scored; the counts below say why")
        new = kept
    say(f"forecasts read: {len(fc)} station-hours; {fc_differ} dropped because two rows of one fetch differ")
    say(f"this winter: {len(reported)} of {len(pool)} open stations reported in the last 8 days; guard refused {refused} forecast "
        f"rows and {n['refused by the guard']} readings; {len(new)} new station-days; fitted numbers {fit_key}")
    if waiting:
        say(f"this winter: {waiting} station-days have readings but not their full HRRR day; not recorded, tried again next run")
    everything = old + new
    if new:
        put_json(store, f"{dp.PREFIX}week/{stamp}/rows.json", new)
    else:
        say("this winter: no new day this week")
    silent = sorted(s for s in source if s not in reported)
    if silent:
        say(f"WARNING: no report from Iowa in the last 8 days, days wait for a later run: {', '.join(silent)}")
    if source:
        relayed = open_reports(raw, relay, {o: "nws" for o in relay}, {})[0]
        for line in iowa_lines(source, reports, relayed, guarded(raw, by_obs, feed)[0], {s: kinds[ids[s]] for s in source},
                               fetch_columns(store, work), pool, usable, now):
            say(line)
    out = sorted(set(pool) - usable)
    if out:
        say(f"not counted so far (under 70% good lift days, an airport's gust share, or readings that differ): {', '.join(out)}")
        for line in why:
            say(line)
    for line in d3_lines(everything, fits):
        say(line)
    for heading, rows, verdict in (("new days", new, False), ("season so far", everything, True)):
        rows = [r for r in rows if r["station"] in usable]
        report_rows(f"{heading}, open stations", [r for r in rows if r["station"] not in SKI_APART], say, verdict,
                    decides=verdict)
        report_rows(f"{heading}, BRW, EMPUT, SLIDE (position check failed; apart)",
                    [r for r in rows if r["station"] in SKI_APART], say, verdict, names=("both",))
    check_kinds({s: kinds[ids[s]] for s in pool}, everything, usable, say)


def check_kinds(kinds: dict[str, str], rows: list[dict], usable: set, say) -> None:
    """A whole kind of reading with no counted station-day is a fault, not a quiet week: the run goes red, after what it
    could score has been recorded and printed."""
    empty = []
    for kind in KINDS:
        asked = [s for s, k in kinds.items() if k == kind]
        if asked and not any(r["reading"] == kind and r["station"] in usable for r in rows):
            empty.append(f"{kind} ({len(asked)} open stations)")
    if not empty:
        return
    message = (f"no counted station-day at all for {' and '.join(empty)}. The tables above leave that kind out; the "
               "counts under 'not counted so far' show what arrived")
    say("WARNING: " + message)
    raise c.Refused(message)


def main(a: list[str]) -> int:
    if len(a) != 2 or a[1] not in ("past", "week"):
        raise SystemExit("usage: dev_score.py <workDir> past|week")
    work = Path(a[0])
    work.mkdir(parents=True, exist_ok=True)
    lines = []

    def say(line):
        lines.append(line)
        print(line, flush=True)

    now = datetime.now(UTC)
    say(f"lock check: the guard refuses all {dp.lock_check(now)} locked stations")
    if why := on_main.problem():
        raise SystemExit(f"REFUSED: {why}")
    if not os.environ.get("R2_BUCKET"):
        raise SystemExit("REFUSED: no bucket (R2_BUCKET)")
    store = dp.DevStore(f"s3://{os.environ['R2_BUCKET']}")
    stamp = now.strftime("%Y%m%dT%H%M%SZ")
    try:
        if a[1] == "past":
            run_past(store, work, say, dp.stations(), stamp)
        else:
            run_week(store, work, say, dp.stations(), now, stamp)
    finally:
        dp.report(lines)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
