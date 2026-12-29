"""The rules of the past-winter wind test (scripts/wind/prereg.json) as pure functions: reading observations into lift
days, forecast values, samples, sample rules, the fit, the floors, the ranges and the verdict. No network, no bucket.
The made-up data of wind_selftest.py and the real run of past_winter.py go through these same functions.

Numbers that the rules file holds as numbers are read from it. Those it holds only as words are the constants below, each
with its words. CHOICES lists what the words leave open and how it was read here; none of it is silent."""
from __future__ import annotations

import bisect
import hashlib
import json
import math
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "issued"))
from score import interval  # noqa: E402  the rules: "Ranges ... As in scripts/issued/score.py"

PREREG = HERE / "prereg.json"
PREREG_SHA256 = "45509d6242b2ad7836f46b746fe64310a577a1a6db83de0bbf7c182e49fad020"
UTC = timezone.utc

PRE_DAYS = 3                    # persistence: days read before a winter's first day
STRETCH_DAYS = 31               # observations are read this far before a winter's first day
CHANNEL_LOOKBACK = timedelta(days=30)   # "no gust row at that station in the 30 days up to and including that time"
UNKNOWN_FROM = {"45": 53.0, "30": 29.0}  # "No gust, mean under 53 km/h: NO EVENT" (29 for the 30 mph line)
ICE = ("zero", "stuck", "direction")
ICE_HOURS = {"zero": 3, "stuck": 3, "direction": 6}
ICE_CALM_KMH = 5.0              # "every mean under 5 km/h"
ICE_GAP = timedelta(hours=2)    # "A gap of over 2 h between reports ends a run"
MIN_VALID_HOURS = 6
MULTIPLIER_LIMITS = (0.5, 3.0)
MISSING, NO_EVENT, EVENT = -1, 0, 1

CHOICES = [
    "The 30-day gust-row look-back includes the instant exactly 30 days earlier and sees only the winter's stretch (from 31 days before it).",
    "min_stations counts the stations that have at least one used row.",
    "Days lost by reason: no report in lift hours; a windy report but under 6 valid hours; under 6 valid hours otherwise. Each ice rule's loss: lift-hour reports it marks, lift hours and lift days valid without any ice rule and not with it.",
    "Storms in counts: the episode rule on one station's own windy dates, and on the pooled dates of only the stations that are in that winter.",
    "Diagnostic 'each station left out': the multiplier is kept, not refitted.",
    "Diagnostic 'forecast against observed gust': per station and lead, the median of forecast value (no multiplier) over the highest lift-hour gust (reports marked by ice and gusts below their own mean left out), judging winters, days with a gust.",
    "Diagnostic 'without the 7-day block that helps most': per floor, the block whose removal lowers the difference most.",
    "The same_calls cut is set by fit.rule alone; fit.limits apply to the fit-winter multiplier only. If no cut exists, that table takes a PASS away and nothing stops.",
    "A rerun of the official run needs both a written reason and the verifier's confirmation as text; the code cannot check the confirmation itself.",
]


class Stop(Exception):
    """A fault the rules say stops the run (not a verdict)."""


class Refused(Exception):
    """A step the rules do not allow yet, or any more."""


# ---------------------------------------------------------------- the rules file
def load_rules(path: Path = PREREG, pin: str = PREREG_SHA256) -> dict:
    if not path.exists():
        raise Refused("the rules file scripts/wind/prereg.json is not here")
    raw = path.read_bytes()
    sha = hashlib.sha256(raw).hexdigest()
    if sha != pin:
        raise Refused(f"rules file sha256 is {sha}, not the pinned {pin}")
    return json.loads(raw)


def check_open(rules: dict) -> None:
    """counts and judge refuse while anything is pending, or a margin or a live-season rule is filled in."""
    items = (rules.get("pending_brian") or {}).get("items")
    if not items or any(i.get("status") not in ("approved", "refused") for i in items):
        raise Refused("pending_brian holds an item that is not approved or refused")
    m = rules.get("margins") or {}
    if m.get("not_worse", 0) is not None or m.get("close", 0) is not None:
        raise Refused("margins are filled in; Brian has approved none")
    if (rules.get("live_season") or {}).get("rules", 0) is not None:
        raise Refused("live_season rules are filled in; they get their own file")


class Winter:
    def __init__(self, name: str, first: date, days: int, role: str):
        self.name, self.first, self.days, self.role = name, first, days, role
        self.last = first + timedelta(days=days - 1)

    def date(self, i: int) -> date:
        return self.first + timedelta(days=i)


def winters_of(rules: dict, model: str) -> list[Winter]:
    out = []
    for role in ("fit", "judge"):
        for w in rules["sources"][model]["winters"][role]:
            first, last = date.fromisoformat(w["first_valid_day"]), date.fromisoformat(w["last_valid_day"])
            if (last - first).days + 1 != w["days"]:
                raise Stop(f"winter {w['winter']}: day count does not fit its dates")
            out.append(Winter(w["winter"], first, w["days"], role))
    return out


def pool(rules: dict) -> list[str]:
    return [s["station_id"] for s in rules["station_pool"]["stations"]]


def tz(rules: dict) -> ZoneInfo:
    return ZoneInfo(rules["time_zone"])


# ---------------------------------------------------------------- observations -> reports
OBS_VARS = {"wind_speed_mean": "mean", "wind_gust_max": "gust", "wind_dir_mean": "dir"}


def reports_from_rows(rows, stations: list[str]) -> dict[str, list[tuple]]:
    """rows: (source, kind, model, station_id, variable, valid_end, period_label, value, fetched_at, run_id).
    -> station -> [(time, mean, gust, dir)] in time order. Only the truth rows of the rules; one value per key, the newest
    fetch; two values for one key and fetch stop the run."""
    seen: dict[tuple, dict] = {}
    for source, kind, model, station, variable, end, label, value, fetched, _run in rows:
        if (source, kind, model, label) != ("wind-obs", "observation", "iem-asos", "obs") or station not in stations:
            continue
        if variable not in OBS_VARS or value is None or not math.isfinite(value):
            continue
        at = seen.setdefault((station, variable, end), {})
        if at.setdefault(fetched, value) != value:
            raise Stop(f"two observation rows with one fetch time differ in value ({station}, {variable}, {end:%Y-%m-%d %H:%M}Z)")
    by: dict[str, dict] = {s: {} for s in stations}
    for (station, variable, end), at in seen.items():
        by[station].setdefault(end, {})[OBS_VARS[variable]] = at[max(at)]
    return {s: [(t, r.get("mean"), r.get("gust"), r.get("dir")) for t, r in sorted(v.items())] for s, v in by.items()}


def ice_marks(reports: list[tuple]) -> dict[str, set]:
    """rule -> the times of the reports in a run of that rule. Runs are over the reports that have a mean."""
    have = [r for r in reports if r[1] is not None]

    def key(rule, r):
        _, mean, gust, direction = r
        if rule == "zero":
            return True if mean == 0 and not (gust or 0) > 0 else None
        if rule == "stuck":
            return (mean, gust) if mean != 0 else None
        return direction if direction is not None and mean < ICE_CALM_KMH else None

    out = {}
    for rule in ICE:
        marked, run, last_key = set(), [], None
        for r in [*have, None]:
            k = key(rule, r) if r is not None else None
            if run and (k is None or k != last_key or r[0] - run[-1] > ICE_GAP):
                if run[-1] - run[0] >= timedelta(hours=ICE_HOURS[rule]):
                    marked.update(run)
                run = []
            if k is not None:
                run.append(r[0])
                last_key = k
        out[rule] = marked
    return out


def status(mean, gust, iced: bool, gust_row_lately: bool, threshold: float, unknown_from: float) -> str:
    """One report: event, no, unknown or missing, checked in the order of the rules."""
    if mean is None or iced:
        return "missing"
    if mean > threshold:
        return "event"
    if gust is not None and gust < mean:
        return "missing"
    if gust is not None:
        return "event" if gust > threshold else "no"
    if not gust_row_lately:
        return "unknown"
    return "no" if mean < unknown_from else "unknown"


def lift_hour(local: datetime) -> int | None:
    """1..8 for 08:00 < local time <= 16:00, else None."""
    s = local.hour * 3600 + local.minute * 60 + local.second - 8 * 3600
    return math.ceil(s / 3600) if 0 < s <= 8 * 3600 else None


def day_result(hours: dict[int, list[tuple[str, bool]]]) -> tuple[int, int, bool]:
    """hours: lift hour -> [(status, marked by an ice rule)]. -> (day status, valid hours, windy but too few hours)."""
    valid, windy = 0, False
    for reports in hours.values():
        states = [s for s, _ in reports]
        if "event" in states:
            valid, windy = valid + 1, True
        elif "no" in states and "unknown" not in states and not any(i for _, i in reports):
            valid += 1
    if valid >= MIN_VALID_HOURS:
        return (EVENT if windy else NO_EVENT), valid, False
    return MISSING, valid, windy


class Read:
    """One station and one winter, from the reports of its stretch."""

    def __init__(self, rules: dict, reports: list[tuple], winter: Winter):
        zone = tz(rules)
        lines = {"45": rules["event"]["threshold_kmh"], "30": rules["diagnostic_threshold"]["threshold_kmh"]}
        start, end = winter.first - timedelta(days=STRETCH_DAYS), winter.last
        stretch = []
        for r in reports:
            local = r[0].astimezone(zone)
            if start <= local.date() <= end:
                stretch.append((r, local))
        marks = ice_marks([r for r, _ in stretch])
        any_ice = set().union(*marks.values())
        gusts = [r[0] for r, _ in stretch if r[2] is not None]
        def lately(t):
            i = bisect.bisect_right(gusts, t)
            return i > 0 and t - gusts[i - 1] <= CHANNEL_LOOKBACK

        days: dict[date, list[tuple]] = {}
        with_mean = with_gust = 0
        for (t, mean, gust, _d), local in stretch:
            if winter.first <= local.date() <= end and mean is not None:
                with_mean += 1
                with_gust += gust is not None
            h = lift_hour(local)
            if h is not None:
                days.setdefault(local.date(), []).append((h, t, mean, gust, lately(t)))
        self.reports_with_mean, self.gust_reports = with_mean, with_gust
        self.gust_share = with_gust / with_mean if with_mean else 0.0

        def result(d: date, line: str, iced: set):
            hours: dict[int, list] = {}
            for h, t, mean, gust, late in days.get(d, []):
                hours.setdefault(h, []).append((status(mean, gust, t in iced, late, lines[line], UNKNOWN_FROM[line]), t in iced))
            return day_result(hours)

        span = [winter.first + timedelta(days=i) for i in range(-PRE_DAYS, winter.days)]
        full = [result(d, "45", any_ice) for d in span]
        self.truth = np.array([r[0] for r in full], np.int8)                  # PRE_DAYS + winter.days
        self.truth30 = np.array([result(d, "30", any_ice)[0] for d in span], np.int8)
        own = span[PRE_DAYS:]
        self.gust_max = np.array([max((g for _h, t, mean, g, _l in days.get(d, []) if g is not None and t not in any_ice
                                        and not (mean is not None and g < mean)), default=np.nan) for d in own])   # diagnostic
        lost = {"no report in lift hours": 0, "windy report but under 6 valid hours": 0, "under 6 valid hours": 0}
        for d, (state, _v, windy_short) in zip(own, full[PRE_DAYS:]):
            if state == MISSING:
                lost["no report in lift hours" if d not in days else
                     "windy report but under 6 valid hours" if windy_short else "under 6 valid hours"] += 1
        self.lost = lost
        clean = [result(d, "45", set()) for d in own]
        self.ice = {}
        for name, iced in [*marks.items(), ("all three", any_ice)]:
            got = [result(d, "45", iced) for d in own]
            self.ice[name] = {
                "reports": sum(t in iced for d in own for _h, t, *_ in days.get(d, [])),
                "station-hours": sum(max(0, a[1] - b[1]) for a, b in zip(clean, got)),
                "lift days": sum(a[0] != MISSING and b[0] == MISSING for a, b in zip(clean, got))}


# ---------------------------------------------------------------- forecasts
def instants(rules: dict, model: str, lift: date, lead: int) -> list[datetime]:
    """The instants of the run of (lift - lead) that fall 08:00 <= local <= 16:00 on the lift day; the full set or stop."""
    src, zone = rules["sources"][model], tz(rules)
    run = datetime(lift.year, lift.month, lift.day, src["cycle_utc"], tzinfo=UTC) - timedelta(days=lead)
    out = []
    for h in src["forecast_hours"]:
        local = (run + timedelta(hours=h)).astimezone(zone)
        if local.date() == lift and 8 * 3600 <= local.hour * 3600 + local.minute * 60 <= 16 * 3600:
            out.append(run + timedelta(hours=h))
    if len(out) != src["instants_per_day"]:
        raise Stop(f"{model} lead {lead} {lift}: {len(out)} instants in the window, the rules say {src['instants_per_day']}")
    return out


def run_of(rules: dict, model: str, lift: date, lead: int) -> datetime:
    c = rules["sources"][model]["cycle_utc"]
    return datetime(lift.year, lift.month, lift.day, c, tzinfo=UTC) - timedelta(days=lead)


def forecast_index(rows, stations: list[str]) -> dict[tuple, float]:
    """rows: (source, model, station_id, issued_at, valid_end, period_label, value, fetched_at). One row per forecast key
    (rules: forecast_key), newest fetch; two values for one key and fetch stop the run."""
    seen: dict[tuple, dict] = {}
    for source, model, station, issued, end, label, value, fetched in rows:
        if source != "station-gust" or label != "instant" or station not in stations:
            continue
        if value is None or not math.isfinite(value):
            raise Stop("a station-gust row has no usable value")
        at = seen.setdefault((source, model, station, issued, end, label), {})
        if at.setdefault(fetched, value) != value:
            raise Stop(f"two forecast rows with one key and fetch time differ in value ({model}, {station}, {issued:%Y-%m-%d %H}Z)")
    return {(m, s, i, e): at[max(at)] for (_src, m, s, i, e, _l), at in seen.items()}


def day_value(rules: dict, fc: dict, model: str, station: str, lift: date, lead: int) -> float:
    """The highest of the expected instants; nan when any is absent. Never filled from anything else."""
    issued = run_of(rules, model, lift, lead)
    got = [fc.get((model, station, issued, t)) for t in instants(rules, model, lift, lead)]
    return float("nan") if any(v is None for v in got) else max(got)


# ---------------------------------------------------------------- one source's data, as arrays
class Data:
    """truth[s,w,PRE_DAYS+d], f[s,w,d,l], gust_share[s,w]. winters and leads name the axes."""

    def __init__(self, model: str, stations: list[str], winters: list[Winter], leads: list[int]):
        self.model, self.stations, self.winters, self.leads = model, stations, winters, leads
        n, m, d = len(stations), len(winters), max(w.days for w in winters)
        self.truth = np.full((n, m, PRE_DAYS + d), MISSING, np.int8)
        self.truth30 = np.full((n, m, PRE_DAYS + d), MISSING, np.int8)
        self.f = np.full((n, m, d, len(leads)), np.nan)
        self.gust_share = np.ones((n, m))
        self.gust_max = np.full((n, m, d), np.nan)

    def coverage(self, rules: dict) -> tuple[np.ndarray, np.ndarray]:
        """(valid lift days, qualified) per station and winter: station_rule and gust_channel_rule."""
        r = rules["sample_rules"]
        valid = np.array([[int((self.truth[s, w, PRE_DAYS:PRE_DAYS + wi.days] >= 0).sum()) for w, wi in enumerate(self.winters)]
                          for s in range(len(self.stations))])
        days = np.array([w.days for w in self.winters])
        return valid, (valid / days >= r["min_station_truth_share"]) & (self.gust_share >= r["min_gust_report_share"])


KEYS = ("s", "w", "d", "l", "f", "o", "p")


def samples(rules: dict, data: Data, role: str, truth: np.ndarray | None = None) -> tuple[dict, dict]:
    """The used rows of a role's winters: station, winter, day, lead, forecast, observed, persistence. And the counts."""
    truth = data.truth if truth is None else truth
    _, ok = data.coverage(rules)
    cols = {k: [] for k in KEYS}
    n = {"station out of the winter": 0, "no truth": 0, "no persistence": 0, "no forecast": 0,
         "paired": 0, "paired_events": 0, "paired_forecast": 0, "paired_events_forecast": 0}
    for w, wi in enumerate(data.winters):
        if wi.role != role:
            continue
        d = np.arange(wi.days)
        for s in range(len(data.stations)):
            obs = truth[s, w, PRE_DAYS:PRE_DAYS + wi.days]
            for li, lead in enumerate(data.leads):
                if not ok[s, w]:
                    n["station out of the winter"] += wi.days
                    continue
                pers, f = truth[s, w, PRE_DAYS - lead + d], data.f[s, w, :wi.days, li]
                t, p, has = obs >= 0, pers >= 0, np.isfinite(f)
                n["no truth"] += int((~t).sum())
                n["no persistence"] += int((t & ~p).sum())
                n["no forecast"] += int((t & p & ~has).sum())
                both = t & p
                n["paired"] += int(both.sum())
                n["paired_forecast"] += int((both & has).sum())
                n["paired_events"] += int((both & (obs == EVENT)).sum())
                n["paired_events_forecast"] += int((both & has & (obs == EVENT)).sum())
                u = both & has
                for k, v in (("s", np.full(u.sum(), s)), ("w", np.full(u.sum(), w)), ("d", d[u]), ("l", np.full(u.sum(), lead)),
                             ("f", f[u]), ("o", obs[u] == EVENT), ("p", pers[u] == EVENT)):
                    cols[k].append(v)
    kinds = {"f": float, "o": bool, "p": bool}
    rows = {k: (np.concatenate(v) if v else np.empty(0)).astype(kinds.get(k, int)) for k, v in cols.items()}
    return rows, n


def take(rows: dict, mask: np.ndarray) -> dict:
    return {k: v[mask] for k, v in rows.items()}


# ---------------------------------------------------------------- sample rules
def windy_days(rows: dict) -> list[tuple[int, int, int]]:
    """Distinct (station, winter, day) with an event: the rules' 'event'. Leads never multiply it."""
    o = rows["o"]
    return sorted(set(zip(rows["s"][o].tolist(), rows["w"][o].tolist(), rows["d"][o].tolist())))


def storms(dates: list[tuple[int, int]]) -> int:
    """(winter, day) with an event. A new storm when 2 or more dates without one lie between; none crosses winters."""
    n, last = 0, None
    for w, d in sorted(set(dates)):
        if last is None or w != last[0] or d - last[1] - 1 >= 2:
            n += 1
        last = (w, d)
    return n


def fit_problems(rules: dict, rows: dict) -> list[str]:
    r, out = rules["sample_rules"], []
    stations, events = len(set(rows["s"].tolist())), len(windy_days(rows))
    if stations < r["min_stations"]:
        out.append(f"fit winters: {stations} stations, {r['min_stations']} needed")
    if events < r["min_events"]:
        out.append(f"fit winters: {events} windy station-days, {r['min_events']} needed ({r['min_events'] - events} short)")
    return out


def judge_problems(rules: dict, data: Data, rows: dict, n: dict) -> list[str]:
    r, out = rules["sample_rules"], []
    ev = windy_days(rows)
    events = len(ev)
    per = [sum(e[0] == s for e in ev) for s in range(len(data.stations))]
    checks = [
        (len(set(rows["s"].tolist())), r["min_stations"], "stations"),
        (events, r["min_events"], "windy station-days"),
        (sum(p >= r["min_events_per_station"] for p in per), r["stations_with_min_events"],
         f"stations with {r['min_events_per_station']} or more windy days"),
        (storms([(w, d) for _, w, d in ev]), r["min_episodes"], "storms"),
        (len({(w, d // rules["independence"]["block_days"]) for _, w, d in ev}), r["min_event_blocks"], "7-day blocks with a windy day"),
    ]
    out += [f"judging winters: {have} {what}, {need} needed ({need - have} short)" for have, need, what in checks if have < need]
    if events and max(per) / events > r["max_station_event_share"]:
        out.append(f"judging winters: one station has {max(per)} of {events} windy station-days, over {r['max_station_event_share']:.0%}")
    for have, of, what in ((n["paired_forecast"], n["paired"], "rows"), (n["paired_events_forecast"], n["paired_events"], "windy rows")):
        if not of or have / of < r["min_forecast_share"]:
            out.append(f"judging winters: the forecast is there for {have} of {of} {what}, {r['min_forecast_share']:.0%} needed")
    if data.model == "hrrr":
        good = sum(sum(e[1] == w for e in ev) >= r["min_events_per_winter"]
                   for w, wi in enumerate(data.winters) if wi.role == "judge")
        if good < r["winters_with_min_events"]:
            out.append(f"winter_rule: {good} judging winters have {r['min_events_per_winter']} or more windy days, "
                       f"{r['winters_with_min_events']} needed")
    return out


# ---------------------------------------------------------------- fit, tables, floors
def cut_multiplier(rules: dict, f: np.ndarray, o: np.ndarray) -> float:
    """fit.rule alone: the multiplier that puts the cut where calls are nearest the events."""
    threshold = rules["event"]["threshold_kmh"]
    e, s = int(o.sum()), np.sort(f)[::-1]
    if not 0 < e < len(s):
        raise Stop(f"the fit needs windy rows and calm ones ({e} of {len(s)})")
    if s[e - 1] != s[e]:
        u = (s[e - 1] + s[e]) / 2
    else:
        cuts = [(i, (s[i - 1] + s[i]) / 2) for i in range(1, len(s)) if s[i - 1] != s[i]]
        if not cuts:
            raise Stop("every forecast value of the fit is the same: no cut")
        u = min(cuts, key=lambda c: (abs(c[0] - e), c[0]))[1]
    return float(threshold / u if u > 0 else math.inf)


def fit(rules: dict, f: np.ndarray, o: np.ndarray) -> float:
    """The fit winters' multiplier: the cut, held to fit.limits."""
    m = cut_multiplier(rules, f, o)
    if not MULTIPLIER_LIMITS[0] <= m <= MULTIPLIER_LIMITS[1]:
        raise Stop(f"multiplier outside {MULTIPLIER_LIMITS[0]} to {MULTIPLIER_LIMITS[1]}: a probable unit or grid fault")
    return float(m)


def calls(rules: dict, f: np.ndarray, m: float, line: str = "event") -> np.ndarray:
    return f * m > rules["event" if line == "event" else "diagnostic_threshold"]["threshold_kmh"]


def csi(f: np.ndarray, o: np.ndarray) -> float | None:
    used = int((f | o).sum())
    return int((f & o).sum()) / used if used else None


def table(f: np.ndarray, o: np.ndarray, rows: dict) -> dict:
    h, mi, fa = int((f & o).sum()), int((~f & o).sum()), int((f & ~o).sum())
    n, e, c = len(f), int(o.sum()), int(f.sum())
    div = lambda a, b: a / b if b else None
    return {"hits": h, "misses": mi, "false_alarms": fa, "rows": n, "calls": c, "windy_rows": e, "distinct_events": len(windy_days(rows)),
            "CSI": csi(f, o), "POD": div(h, e), "misses_per_100_windy": None if not e else 100 * mi / e, "FAR": div(fa, c),
            "frequency_bias": div(c, e), "Brier": div(mi + fa, n)}


def groups(rows: dict) -> np.ndarray:
    """One number per (station, winter, lead) present."""
    _, g = np.unique(np.stack([rows["s"], rows["w"], rows["l"]], axis=1), axis=0, return_inverse=True)
    return g.reshape(-1)


def random_csi(f: np.ndarray, o: np.ndarray, g: np.ndarray) -> tuple[float, float | None]:
    """(expected hits, CSI) of chance with the source's own number of calls, within station, winter and lead."""
    k = int(g.max()) + 1 if len(g) else 0
    c, e, n = np.bincount(g, f, k), np.bincount(g, o, k), np.bincount(g, minlength=k)
    h = float((c[n > 0] * e[n > 0] / n[n > 0]).sum())
    den = f.sum() + o.sum() - h
    return h, (h / float(den) if den else None)


# ---------------------------------------------------------------- ranges
def block_ids(rows: dict, days: int) -> np.ndarray:
    """A block number per row, by lift date counted from each winter's first day; no block crosses winters."""
    _, b = np.unique(np.stack([rows["w"], rows["d"] // days], axis=1), axis=0, return_inverse=True)
    return b.reshape(-1)


def block_range(rules: dict, f: np.ndarray, other, rows: dict, days: int, widened: bool) -> dict:
    """CSI(f) - CSI(floor) over resampled blocks. other: a boolean array (persistence or a second source) or "random"."""
    ind, o = rules["independence"], rows["o"]
    b = block_ids(rows, days)
    k = int(b.max()) + 1 if len(b) else 0
    none = {"diff": None, "low": None, "high": None, "blocks": k}
    g = groups(rows)
    mine = csi(f, o)
    theirs = random_csi(f, o, g)[1] if isinstance(other, str) else csi(other, o)
    if k < 2 or mine is None or theirs is None:
        return none
    w = np.random.default_rng(ind["seed"]).multinomial(k, np.full(k, 1 / k), ind["draws"])   # times each block is drawn
    per = lambda x: np.bincount(b, x, k)
    num, den, events = w @ per(f & o), w @ per(f | o), w @ per(o)
    ok = (events > 0) & (den > 0)
    if isinstance(other, str):
        ng = int(g.max()) + 1
        cell = lambda x: w @ np.bincount(b * ng + g, x, k * ng).reshape(k, ng)
        c, e, n = cell(f), cell(o), cell(np.ones(len(o)))
        hr = np.where(n > 0, c * e / np.where(n > 0, n, 1), 0).sum(axis=1)
        den2, num2 = w @ per(f) + events - hr, hr
    else:
        num2, den2 = w @ per(other & o), w @ per(other | o)
    ok &= den2 > 0
    if not ok.any():
        return none
    pt = mine - theirs
    diffs = num[ok] / den[ok] - num2[ok] / den2[ok]
    low, high = interval(pt, diffs, 1 - ok.mean(), k, ind["confidence"], widened, rules)
    return {"diff": pt, "low": low, "high": high, "blocks": k}


def difference(rules: dict, f: np.ndarray, other, rows: dict) -> dict:
    """The wider on each side of the widened 7-day range and the plain 3-day range."""
    ind = rules["independence"]
    main = block_range(rules, f, other, rows, ind["block_days"], True)
    plan = block_range(rules, f, other, rows, ind["plan_block_days"], False)
    ok = main["low"] is not None and plan["low"] is not None
    return {**main, "low": min(main["low"], plan["low"]) if ok else None, "high": max(main["high"], plan["high"]) if ok else None,
            "seven_day": [main["low"], main["high"]], "three_day": [plan["low"], plan["high"]]}


def without_best_block(rules: dict, f: np.ndarray, other, rows: dict) -> float | None:
    """The difference without the one 7-day block whose removal lowers it most."""
    b, out = block_ids(rows, rules["independence"]["block_days"]), []
    for j in range(int(b.max()) + 1 if len(b) else 0):
        keep = b != j
        part, g = take(rows, keep), groups(take(rows, keep))
        mine = csi(f[keep], part["o"])
        theirs = random_csi(f[keep], part["o"], g)[1] if isinstance(other, str) else csi(other[keep], part["o"])
        if mine is not None and theirs is not None:
            out.append(mine - theirs)
    return min(out) if out else None


# ---------------------------------------------------------------- verdict
def decide(rules: dict, problems: list[str], ratio: float | None, against: dict, same_above: bool) -> tuple[str, list[str]]:
    """against: {"persistence": {low, high}, "random": {low, high}}."""
    if problems:
        return "UNRESOLVED", [f"sample rule: {p}" for p in problems]
    if any(r["low"] is None or r["high"] is None for r in against.values()):
        return "UNRESOLVED", ["no range: too many draws without an event, or too few blocks"]
    c = rules["sample_rules"]["calls_ratio"]
    calls_ok = ratio is not None and c["min"] - 1e-9 <= ratio <= c["max"] + 1e-9
    short = [f"the low end against {k} is not above 0" for k, r in against.items() if not r["low"] > 0]
    if not same_above:
        short.append("with calls matched to events the CSI is not above both floors")
    if calls_ok and not short:
        return "PASS", []
    worse = [f"the high end against {k} is below 0" for k, r in against.items() if r["high"] < 0]
    if worse:
        return "FAIL", worse
    if not calls_ok:
        only = [] if short else ["only the calls limit fails: the multiplier did not carry from the fit winters to the judging winters"]
        short = [f"calls are {ratio:.2f} times the windy rows, allowed {c['min']} to {c['max']}", *only, *short]
    return "UNRESOLVED", short


def score_source(rules: dict, data: Data, fit_rows: dict, rows: dict) -> dict:
    """Everything that decides, for one source whose sample rules are met."""
    m = fit(rules, fit_rows["f"], fit_rows["o"])
    out = {"multiplier": m, "tables": {}}
    try:   # the judging rows' own cut: no limits, and it never stops the run
        m_same = cut_multiplier(rules, rows["f"], rows["o"])
    except Stop:
        m_same = None
    g = groups(rows)
    for name, k in (("as_issued", 1.0), ("fitted", m), ("same_calls", m_same)):
        f = calls(rules, rows["f"], k) if k is not None else np.zeros(len(rows["o"]), bool)   # no cut: no calls
        hits, rnd = random_csi(f, rows["o"], g)
        out["tables"][name] = {**table(f, rows["o"], rows), "persistence_CSI": csi(rows["p"], rows["o"]), "random_CSI": rnd,
                               "random_expected_hits": hits}
    out["tables"]["same_calls"]["multiplier"] = m_same
    f = calls(rules, rows["f"], m)
    out["against"] = {"persistence": difference(rules, f, rows["p"], rows), "random": difference(rules, f, "random", rows)}
    s = out["tables"]["same_calls"]
    same = m_same is not None and s["CSI"] is not None and all(s[k] is not None and s["CSI"] > s[k] for k in ("persistence_CSI", "random_CSI"))
    ratio = out["tables"]["fitted"]["frequency_bias"]
    out["verdict"], out["why"] = decide(rules, [], ratio, out["against"], same)
    return out


def judge_source(rules: dict, data: Data) -> dict:
    """Sample rules first; the score function is not called when one fails."""
    fit_rows, fit_n = samples(rules, data, "fit")
    rows, n = samples(rules, data, "judge")
    problems = fit_problems(rules, fit_rows) + judge_problems(rules, data, rows, n)
    base = {"model": data.model, "sample": {"used_rows": len(rows["o"]), "windy_station_days": len(windy_days(rows)),
                                            "storms": storms([(w, d) for _, w, d in windy_days(rows)]), "counts": n,
                                            "fit_counts": fit_n}}
    if problems:
        verdict, why = decide(rules, problems, None, {}, False)
        return {**base, "verdict": verdict, "why": why}
    return {**base, **score_source(rules, data, fit_rows, rows)}


# ---------------------------------------------------------------- diagnostics (decide nothing)
def diagnostics(rules: dict, data: Data, m: float) -> dict:
    rows, _ = samples(rules, data, "judge")
    f = calls(rules, rows["f"], m)

    def one(part_mask):
        part = take(rows, part_mask)
        ff = f[part_mask]
        ev = windy_days(part)
        _, rnd = random_csi(ff, part["o"], groups(part)) if len(ff) else (0, None)
        return {**table(ff, part["o"], part), "persistence_CSI": csi(part["p"], part["o"]), "random_CSI": rnd,
                "station_days": len(set(zip(part["s"].tolist(), part["w"].tolist(), part["d"].tolist()))),
                "windy_days": len(ev), "storms": storms([(w, d) for _, w, d in ev])}

    out = {}
    judge = [(w, wi) for w, wi in enumerate(data.winters) if wi.role == "judge"]
    if len(judge) > 1:
        out["each judging winter"] = {wi.name: one(rows["w"] == w) for w, wi in judge}
    if len(data.leads) > 1:
        out["each lead"] = {str(x): one(rows["l"] == x) for x in data.leads}
    alone = {}
    for s, name in enumerate(data.stations):
        t = one(rows["s"] == s)
        if t["windy_days"] < 10:
            t = {k: t[k] for k in ("rows", "station_days", "windy_days", "storms")}
        alone[name] = t
    out["each station"] = alone
    out["each station left out"] = {name: one(rows["s"] != s) for s, name in enumerate(data.stations)}
    out["without the block that helps most"] = {
        "persistence": without_best_block(rules, f, rows["p"], rows), "random": without_best_block(rules, f, "random", rows)}
    month = np.array([data.winters[w].date(d).month for w, d in zip(rows["w"].tolist(), rows["d"].tolist())])
    out["halves"] = {"November to January": one(np.isin(month, (11, 12, 1))), "February to April": one(np.isin(month, (2, 3, 4)))}
    r30, _ = samples(rules, data, "judge", data.truth30)
    f30 = calls(rules, r30["f"], m, "diagnostic")
    out["30 mph"] = {**table(f30, r30["o"], r30), "persistence_CSI": csi(r30["p"], r30["o"]),
                     "random_CSI": random_csi(f30, r30["o"], groups(r30))[1] if len(f30) else None}
    ratios = {}
    for s, name in enumerate(data.stations):
        for li, lead in enumerate(data.leads):
            got = []
            for w, wi in judge:
                a, b = data.f[s, w, :wi.days, li], data.gust_max[s, w, :wi.days]
                ok = np.isfinite(a) & np.isfinite(b) & (b > 0)
                got += (a[ok] / b[ok]).tolist()
            ratios[f"{name} lead {lead}"] = {"median": float(np.median(got)) if got else None, "days": len(got)}
    out["forecast against observed gust"] = ratios
    return out


def between_sources(rules: dict, a: Data, ma: float, b: Data, mb: float) -> dict | None:
    """HRRR minus NBM at lead 1 in the judging winter both have, on rows both have. No winner is named."""
    ra, rb = samples(rules, a, "judge")[0], samples(rules, b, "judge")[0]

    def keyed(data, rows):
        return {(int(s), data.winters[w].name, int(d)): i
                for i, (s, w, d, lead) in enumerate(zip(rows["s"], rows["w"], rows["d"], rows["l"])) if lead == 1}

    ia, ib = keyed(a, ra), keyed(b, rb)
    both = sorted(set(ia) & set(ib))
    if not both:
        return None
    pa, pb = np.array([ia[k] for k in both]), np.array([ib[k] for k in both])
    rows = take(ra, pa)
    fa, fb = calls(rules, rows["f"], ma), calls(rules, rb["f"][pb], mb)
    return {"rows": len(both), **difference(rules, fa, fb, rows)}
