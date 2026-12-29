"""The self-test of scripts/wind/live-prereg.json: every exact case and the made-up statistical cases. Made-up data only."""
import json
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np
import pytest

import live_core as v
import wind_core as c

RULES = v.load_rules()
UTC, DENVER = timezone.utc, ZoneInfo("America/Denver")
DAY = date(2027, 2, 10)


def rows_of(events: list[int], days: int = 10, gap: int = 1) -> dict:
    """One row per station and day; station i is windy on its first events[i] days (gap apart)."""
    n = len(events)
    d = np.tile(np.arange(days), n)
    s = np.repeat(np.arange(n), days)
    o = np.concatenate([(np.arange(days) % gap == 0) & (np.arange(days) // gap < e) for e in events])
    return {"s": s, "w": np.zeros(n * days, int), "d": d, "l": np.ones(n * days, int), "f": np.zeros(n * days), "o": o, "p": np.zeros(n * days, bool)}


def group(events: list[int], days: int = 117, gap: int = 1) -> c.Data:
    """A group with that many windy days per station, every day valid, a perfect forecast."""
    data = c.Data("live", [str(i) for i in range(len(events))], [c.Winter("made-up", date(2027, 1, 4), days, "judge")], [1])
    o = rows_of(events, days, gap)["o"].reshape(len(events), days)
    data.truth[:] = 0
    data.truth[:, 0, c.PRE_DAYS:] = o
    data.f[:, 0, :, 0] = np.where(o, 100.0, 20.0)
    return data


def lift_day(made: list[tuple]) -> int:
    """made: (hhmm, mean, gust) on DAY, plus calm reports with a gust in the month before -> the day's status."""
    at = lambda d, hhmm: datetime(d.year, d.month, d.day, int(hhmm[:2]), int(hhmm[3:]), tzinfo=DENVER).astimezone(UTC)
    before = [(at(DAY - timedelta(days=2), "12:00"), 10, 20, 90)]
    reports = v.feed_reports(RULES, before + [(at(DAY, t), m, g, 90 + i) for i, (t, m, g) in enumerate(made)])
    read = c.Read(v.for_zone(RULES, "America/Denver"), reports, c.Winter("one", DAY, 1, "judge"))
    return int(read.truth[c.PRE_DAYS])


def hours(n: int, mean, gust) -> list[tuple]:
    return [(f"{8 + h:02d}:30", None if mean is None else mean + h, None if gust is None else gust + h) for h in range(n)]


def test_start():
    for when, first in ((datetime(2026, 12, 30, 12, tzinfo=DENVER), date(2027, 1, 4)), (datetime(2027, 1, 2, 23, 59, tzinfo=DENVER), date(2027, 1, 4)),
                        (datetime(2027, 1, 3, 0, 1, tzinfo=DENVER), date(2027, 1, 5)), (datetime(2027, 1, 20, 6, tzinfo=UTC), date(2027, 1, 21))):
        assert v.first_lift_day(RULES, when) == first


def test_instants():
    for zone in ("America/Denver", "America/Los_Angeles"):
        rules = v.for_zone(RULES, zone)
        for d in (date(2027, 1, 4), date(2027, 3, 13), date(2027, 3, 14), date(2027, 3, 15), date(2027, 4, 30)):
            got = [t.astimezone(ZoneInfo(zone)) for t in c.instants(rules, "hrrr", d, 1)]
            assert [t.hour for t in got] == list(range(8, 17)) and {t.date() for t in got} == {d}
    run = c.run_of(RULES, "hrrr", DAY, 1)
    pacific = c.instants(v.for_zone(RULES, "America/Los_Angeles"), "hrrr", DAY, 1)
    assert [int((t - run).total_seconds() // 3600) for t in pacific] == list(range(22, 31))


def test_feed_gust_only():
    assert lift_day(hours(8, None, 40)) == c.NO_EVENT
    assert lift_day(hours(7, None, 40) + [("15:30", None, 80)]) == c.EVENT


def test_feed_no_gust():
    assert v.feed_reports(RULES, [(datetime(2027, 2, 10, tzinfo=UTC), 40, None, 90)]) == []
    assert lift_day(hours(8, 40, None)) == c.MISSING
    assert lift_day(hours(5, 10, 40) + [("13:30", 73, None)]) == c.EVENT


def test_feed_valid_hours():
    assert lift_day(hours(6, 10, 40)) == c.NO_EVENT
    assert lift_day(hours(5, 10, 40)) == c.MISSING


def test_feed_ice():
    stuck = [(f"{h:02d}:{m:02d}", None, 30) for h in range(9, 12) for m in (0, 30)] + [("12:00", None, 30)]
    rest = [("08:30", None, 41), ("12:30", None, 42), ("13:30", None, 43), ("14:30", None, 44), ("15:30", None, 45)]
    assert lift_day(rest + stuck) == c.MISSING
    assert lift_day(rest + [(t, None, 30 + i) for i, (t, _m, _g) in enumerate(stuck)]) == c.NO_EVENT


def test_always_windy():
    rows = rows_of([5, 2, 0])
    f = v.always_windy(rows)
    assert set(rows["s"][f]) == {0} and c.csi(f, rows["o"]) == pytest.approx(5 / 12)
    assert c.csi(rows["s"] < 2, rows["o"]) == pytest.approx(7 / 20)


def test_multiplier():
    assert c.calls(RULES, np.array([69.98, 69.99]), RULES["candidate"]["multiplier"]).tolist() == [False, True]


def test_verdict():
    up, both = {"low": 0.01, "high": 0.2}, lambda a, b: {"persistence": a, "random": b, "always_windy": {"low": -1, "high": 1}}
    say = lambda ratio, against, csi, always, same=True: v.decide(RULES, ratio, against, same, csi, always)[0]
    assert say(1.0, both(up, up), 0.40, 0.39) == "PASS"
    assert say(1.0, both(up, up), 0.40, 0.40) == "UNRESOLVED"
    assert say(1.51, both(up, up), 0.40, 0.39) == "UNRESOLVED"
    assert say(1.0, both(up, up), 0.40, 0.39, same=False) == "UNRESOLVED"
    assert say(1.0, both({"low": -0.01, "high": 0.2}, up), 0.40, 0.39) == "UNRESOLVED"
    assert say(1.0, both(up, {"low": -0.2, "high": -0.01}), 0.40, 0.39) == "FAIL"


def test_short(monkeypatch):
    assert "tables" in v.judge(RULES, group([20, 20], gap=5))
    called = []
    monkeypatch.setattr(v, "score", lambda *a: called.append(1))
    got = v.judge(RULES, group([20, 19], gap=5))
    assert got["verdict"] == "UNRESOLVED" and not called and any("39 windy" in w for w in got["why"])


def test_regions():
    def short(a, b):
        data = group([a, b], gap=1)
        rows, n = c.samples(RULES, data, "judge")
        return [p for p in v.problems(RULES, data, rows, n, ["one", "two"]) if "region" in p]
    assert short(60, 9) and short(72, 28)
    assert not short(60, 26)


def test_storms():
    rows = rows_of([4, 4], days=20, gap=5)
    assert v.storms(rows, ["one", "two"]) == 8 and v.storms(rows) == 4


def test_hash(tmp_path):
    p = tmp_path / "live-prereg.json"
    p.write_bytes(v.PREREG.read_bytes() + b" ")
    with pytest.raises(c.Refused):
        v.load_rules(p)


def test_statistical():
    by = {x[0]: x for x in v.CASES}
    limits = RULES["self_test"]["statistical_cases"]
    got = v.odds(RULES, 100, [by[x["case"]] for x in limits], say=lambda s: None)
    for x, g in zip(limits, got):
        words = x["expect"].split("PASS by the second look at ")[1].split()
        share = g["PASS in the end"]
        assert share <= float(words[1]) if words[0] == "most" else share >= float(words[1]), (x, g)


def test_every_exact_case_has_a_test():
    names = {"start": test_start, "instants": test_instants, "feed, gust only": test_feed_gust_only, "feed, no gust": test_feed_no_gust,
             "feed, a day": test_feed_valid_hours, "feed, ice": test_feed_ice, "always_windy": test_always_windy, "multiplier": test_multiplier,
             "verdict": test_verdict, "short": test_short, "regions": test_regions, "storms": test_storms, "hash": test_hash}
    assert [x.split(":")[0] for x in RULES["self_test"]["exact_cases"]] == list(names)
    assert json.dumps(RULES)
