"""What the live-season wind test (scripts/wind/live-prereg.json) adds to the past-winter code in wind_core.py: the hash
check, the dates, the feed rule for the summit stations, the 'always windy' floor and the verdict against three floors.
Pure functions: no network, no bucket. Everything else (ice, valid hours, samples, ranges) is wind_core.py, unchanged.

    python3 scripts/wind/live_core.py odds     the chances in the doc, on made-up weather only (about 4 min)"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from statistics import NormalDist
from zoneinfo import ZoneInfo

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import wind_core as c  # noqa: E402

PREREG = Path(__file__).resolve().parent / "live-prereg.json"
PREREG_SHA256 = "2850e5d9fa709e169832249b9517e1202579883e349f916882e768d4073c20d2"
FLOORS = ("persistence", "random", "always_windy")


def load_rules(path: Path = PREREG, pin: str = PREREG_SHA256) -> dict:
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    if sha != pin:
        raise c.Refused(f"live rules sha256 is {sha}, not the pinned {pin}")
    rules = json.loads(path.read_text())
    if rules["base"]["sha256"] != c.PREREG_SHA256:
        raise c.Refused("the past-winter rules are not the ones the live rules build on")
    return rules


def first_lift_day(rules: dict, on_main: datetime) -> date:
    """on_main: when the rules file reached main (with a time zone)."""
    merged = on_main.astimezone(ZoneInfo("America/Denver")).date()
    return max(date.fromisoformat(rules["window"]["earliest_first_lift_day"]), merged + timedelta(days=2))


def for_zone(rules: dict, zone: str) -> dict:
    """The rules as wind_core.py reads them for the stations of one time zone (it knows one zone per rules file)."""
    return {**rules, "time_zone": zone}


def feed_reports(rules: dict, reports: list[tuple]) -> list[tuple]:
    """truth_feeds.nws: (time, mean, gust, dir) of one summit station -> the reports that say something."""
    line, out = rules["event"]["threshold_kmh"], []
    for t, mean, gust, direction in reports:
        if gust is not None:
            out.append((t, gust if mean is None else mean, gust, direction))
        elif mean is not None and mean > line:
            out.append((t, mean, None, direction))
    return out


def always_windy(rows: dict) -> np.ndarray:
    """extra_floor: the windiest k stations called windy every day, k with the highest CSI (the fewer stations on a tie)."""
    o, s = rows["o"], rows["s"]
    share = sorted(((-o[s == i].mean(), i) for i in set(s.tolist())))
    best, best_csi = np.zeros(len(o), bool), -1.0
    for k in range(1, len(share) + 1):
        f = np.isin(s, [i for _, i in share[:k]])
        got = c.csi(f, o)
        if got is not None and got > best_csi:
            best, best_csi = f, got
    return best


def storms(rows: dict, regions: list[str] | None = None) -> int:
    """episode_rule: all stations together, or inside each region and added up."""
    ev = c.windy_days(rows)
    parts = [[(w, d) for _s, w, d in ev]] if regions is None else [[(w, d) for s, w, d in ev if regions[s] == k] for k in sorted(set(regions))]
    return sum(c.storms(p) for p in parts)


def problems(rules: dict, data: c.Data, rows: dict, n: dict, regions: list[str] | None = None) -> list[str]:
    """sample_rules; regions (one per station) for new_summits only. data.model must not be 'hrrr': that asks the old winter_rule."""
    need, ev = rules["sample_rules"]["min_episodes"], c.windy_days(rows)
    own = {"min_episodes": 0} if regions is None else {"min_episodes": 0, "stations_with_min_events": 0, "max_station_event_share": 1}
    out = c.judge_problems({**rules, "sample_rules": {**rules["sample_rules"], **own}}, data, rows, n)
    have = storms(rows, regions)
    if have < need:
        out.append(f"{have} storms, {need} needed")
    if regions is not None:
        r, count = rules["sample_rules"]["new_summits_instead"], {}
        for s, _w, _d in ev:
            count[regions[s]] = count.get(regions[s], 0) + 1
        good = sum(v >= r["min_events_per_region"] for v in count.values())
        if good < r["regions_with_min_events"]:
            out.append(f"{good} regions have {r['min_events_per_region']} or more windy days, {r['regions_with_min_events']} needed")
        if count and max(count.values()) / sum(count.values()) > r["max_region_event_share"]:
            out.append(f"one region has over {r['max_region_event_share']:.0%} of the windy days")
    return out


def decide(rules: dict, ratio: float | None, against: dict, same: bool, csi: float, always: float) -> tuple[str, list[str]]:
    """The past test's decision on persistence and random; a PASS also needs the CSI above always_windy."""
    verdict, why = c.decide(rules, [], ratio, {k: against[k] for k in ("persistence", "random")}, same)
    if verdict == "PASS" and not csi > always:
        return "UNRESOLVED", ["the CSI is not above always_windy"]
    return verdict, why


def score(rules: dict, rows: dict) -> dict:
    """Tables, ranges and verdict of one group whose sample rules are met. The multiplier is given, never fitted."""
    o, m, g = rows["o"], rules["candidate"]["multiplier"], c.groups(rows)
    floors = {"persistence": rows["p"], "random": "random", "always_windy": always_windy(rows)}
    try:
        m_same = c.cut_multiplier(rules, rows["f"], o)
    except c.Stop:
        m_same = None
    out = {"multiplier": m, "tables": {}}
    for name, k in (("as_issued", 1.0), ("frozen", m), ("same_calls", m_same)):
        f = c.calls(rules, rows["f"], k) if k is not None else np.zeros(len(o), bool)
        out["tables"][name] = {**c.table(f, o, rows), "floors": {
            "persistence": c.csi(rows["p"], o), "random": c.random_csi(f, o, g)[1], "always_windy": c.csi(floors["always_windy"], o)}}
    f = c.calls(rules, rows["f"], m)
    out["against"] = {k: c.difference(rules, f, v, rows) for k, v in floors.items()}   # always_windy: printed only
    s, t = out["tables"]["same_calls"], out["tables"]["frozen"]
    same = m_same is not None and all(v is not None and s["CSI"] > v for v in s["floors"].values())
    out["verdict"], out["why"] = decide(rules, t["frequency_bias"], out["against"], same, t["CSI"], t["floors"]["always_windy"])
    return out


def judge(rules: dict, data: c.Data, regions: list[str] | None = None) -> dict:
    """Sample rules first; a short group is UNRESOLVED and not scored."""
    rows, n = c.samples(rules, data, "judge")
    short = problems(rules, data, rows, n, regions)
    base = {"windy": len(c.windy_days(rows)), "station_days": len(rows["o"]),
            "storms": storms(rows, regions)}
    return {**base, "verdict": "UNRESOLVED", "why": [f"sample rule: {x}" for x in short]} if short else {**base, **score(rules, rows)}


# ---------------------------------------------------------------- the odds: made-up weather only
def ar1(rng, n: int, a: float) -> np.ndarray:
    out = rng.standard_normal(n)
    for i in range(1, n):
        out[i] = a * out[i - 1] + math.sqrt(1 - a * a) * out[i]
    return out


def made_up(rules: dict, rng, windy: list[float], ratio: list[float], r: float, region: list[int] | None = None,
            days: tuple = (117, 182), valid: float = 0.96, valid_windy: float = 0.94) -> c.Data:
    """windy: each station's share of windy days; ratio: its calls over windy days; r: forecast skill (0.45 = same as today).
    days: one number per winter. Weather runs on from day to day (0.45) and is shared inside a region (correlation 0.6)."""
    n, line = len(windy), rules["event"]["threshold_kmh"]
    region = region or [0] * n
    winters = [c.Winter(f"made-up {i + 1}", date(2027, 1, 4) if i == 0 else date(2027, 11, 1), d, "judge") for i, d in enumerate(days)]
    data = c.Data("live", [str(i) for i in range(n)], winters, [1])
    inv = NormalDist().inv_cdf

    def field(size):
        shared = [ar1(rng, size, 0.45) for _ in range(max(region) + 1)]
        return [math.sqrt(0.6) * shared[k] + math.sqrt(0.4) * ar1(rng, size, 0.45) for k in region]

    for w, d in enumerate(days):
        x, noise = field(d + c.PRE_DAYS), field(d)
        for s in range(n):
            o = x[s] > inv(1 - windy[s])
            ok = rng.random(d + c.PRE_DAYS) < np.where(o, valid_windy, valid)
            data.truth[s, w, :d + c.PRE_DAYS] = np.where(ok, o.astype(np.int8), c.MISSING)
            y = r * x[s][c.PRE_DAYS:] + math.sqrt(1 - r * r) * noise[s]
            data.f[s, w, :d, 0] = line / rules["candidate"]["multiplier"] * np.exp(0.35 * (y - inv(1 - min(0.95, windy[s] * ratio[s]))))
    return data


def first_winter(data: c.Data) -> c.Data:
    out = c.Data(data.model, data.stations, data.winters[:1], data.leads)
    d = out.winters[0].days
    out.truth, out.f = data.truth[:, :1, :d + c.PRE_DAYS], data.f[:, :1, :d]
    return out


COLORADO = ([0.10, 0.10, 0.46, 0.27], [0.89, 0.94, 0.60, 1.44])   # past winters 2023-26: windy share, calls over windy days
PLACES = [0, 0, 0, 0, 1, 1, 2, 2, 2, 2, 3]                        # new_summits, in the order of the rules file
UNEVEN = [0.05, 0.1, 0.2, 0.3, 0.45, 0.1, 0.2, 0.3, 0.05, 0.45, 0.1]
CASES = [   # name, windy shares, calls over windy days, skill, regions
    ("Colorado four, winter and HRRR as in the past", *COLORADO, 0.77, None),
    ("Colorado four, two thirds as windy", [0.67 * v for v in COLORADO[0]], COLORADO[1], 0.77, None),
    ("Colorado four, HRRR clearly weaker (0.65)", *COLORADO, 0.65, None),
    ("Colorado four, HRRR no better than same as today (0.45)", *COLORADO, 0.45, None),
    *[(f"New summits, {w:.0%} windy, HRRR as in Colorado", [w] * 11, [0.94] * 11, 0.77, PLACES) for w in (0.03, 0.05, 0.10, 0.20)],
    ("New summits, uneven (5% to 45%), HRRR as in Colorado", UNEVEN, [0.94] * 11, 0.77, PLACES),
    ("New summits, 20% windy, HRRR calls half too few", [0.20] * 11, [0.5] * 11, 0.77, PLACES),
    ("New summits, 10% windy, HRRR no better than same as today", [0.10] * 11, [1.0] * 11, 0.45, PLACES),
]


def odds(rules: dict, replicates: int = 400, cases: list | None = None, say=print) -> list[dict]:
    """PASS and FAIL at the first look, and by the second for those that went on."""
    quick = copy.deepcopy(rules)
    quick["independence"]["draws"] = 1000
    out = []
    for i, (name, windy, ratio, r, region) in enumerate(cases or CASES):
        names, seen, ev = None if region is None else [str(k) for k in region], {"PASS 1": 0, "FAIL 1": 0, "PASS 2": 0, "FAIL 2": 0}, []
        for j in range(replicates):
            data = made_up(quick, np.random.default_rng([20261229, i, j]), windy, ratio, r, region)
            res = judge(quick, first_winter(data), names)
            ev.append(res["windy"])
            look = 1
            if res["verdict"] == "UNRESOLVED":
                res, look = judge(quick, data, names), 2
            if res["verdict"] != "UNRESOLVED":
                seen[f"{res['verdict']} {look}"] += 1
        x = {k: v / replicates for k, v in seen.items()}
        out.append({"case": name, "windy days at look 1": float(np.median(ev)), "PASS at look 1": round(x["PASS 1"], 3), "FAIL at look 1": round(x["FAIL 1"], 3),
                    "PASS in the end": round(x["PASS 1"] + x["PASS 2"], 3), "FAIL in the end": round(x["FAIL 1"] + x["FAIL 2"], 3)})
        say(json.dumps(out[-1]))
    return out


if __name__ == "__main__":
    if sys.argv[1:] != ["odds"]:
        raise SystemExit("usage: live_core.py odds")
    odds(load_rules())
