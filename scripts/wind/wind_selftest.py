"""The self-test of scripts/wind/prereg.json (self_test): every exact check and every made-up statistical case, run through
the functions of wind_core.py that the real run uses. Made-up data only. Any failure blocks the official run."""
from __future__ import annotations

import copy
import math
from datetime import date, datetime, timedelta
from statistics import NormalDist

import numpy as np

import wind_core as c

UTC = c.UTC


# ---------------------------------------------------------------- made-up weather (self_test.generator)
def ar1(rng, n: int) -> np.ndarray:
    e = rng.standard_normal(n)
    out = np.empty(n)
    out[0] = e[0]
    for i in range(1, n):
        out[i] = 0.5 * out[i - 1] + math.sqrt(0.75) * e[i]
    return out


def made_up(rules: dict, model: str, r: dict, rng, event_rate: float | None = None) -> c.Data:
    g, line = rules["self_test"]["generator"], rules["event"]["threshold_kmh"]
    days, rate = g["days_per_winter"], g["event_rate"] if event_rate is None else event_rate
    winters = [c.Winter(w.name, w.first, days, w.role) for w in c.winters_of(rules, model)]
    leads = rules["sources"][model]["leads"]
    stations = [f"made-up {i + 1}" for i in range(g["stations"])]
    data = c.Data(model, stations, winters, leads)
    cut, pre = NormalDist().inv_cdf(1 - rate), c.PRE_DAYS
    field = lambda n: (lambda z: [math.sqrt(0.6) * z + math.sqrt(0.4) * ar1(rng, n) for _ in stations])(ar1(rng, n))
    for w in range(len(winters)):
        x = field(days + pre)
        noise = {lead: field(days) for lead in leads}
        for s in range(len(stations)):
            valid = rng.random(days + pre) < g["valid_share"]
            data.truth[s, w] = np.where(valid, (x[s] > cut).astype(np.int8), c.MISSING)
            data.gust_max[s, w] = line * np.exp(0.35 * (x[s][pre:] - cut))
            for li, lead in enumerate(leads):
                q = r[str(lead)]
                y = q * x[s][pre:] + math.sqrt(1 - q * q) * noise[lead][s]
                data.f[s, w, :, li] = line / g["true_multiplier"] * np.exp(0.35 * (y - cut))
    data.truth30 = data.truth.copy()
    return data


def statistical(rules: dict, replicates: int | None = None, only: list[str] | None = None, say=lambda s: None) -> list[dict]:
    """One line per case and shape, with the shares and whether the case's limits hold."""
    st = rules["self_test"]
    g = st["generator"]
    quick = copy.deepcopy(rules)
    quick["independence"]["draws"] = g["draws"]
    out = []
    for ci, case in enumerate(st["statistical_cases"]):
        if only and case["name"] not in only:
            continue
        rare = case["name"] == "too few events"
        shapes = ["hrrr", "nbm"] if rare else ["hrrr" if "HRRR" in case["name"] else "nbm"]
        for model in shapes:
            r = {k: v for k, v in case["r"].items() if int(k) in rules["sources"][model]["leads"]}
            n = replicates or g["replicates"]
            seen = {"PASS": 0, "FAIL": 0, "UNRESOLVED": 0}
            mults, scored = [], 0
            for i in range(n):
                rng = np.random.default_rng([g["seed"], ci, 0 if model == "hrrr" else 1, i])
                res = c.judge_source(quick, made_up(quick, model, r, rng, case.get("event_rate")))
                seen[res["verdict"]] += 1
                if "multiplier" in res:
                    scored += 1
                    mults.append(res["multiplier"])
            share = {k: v / n for k, v in seen.items()}
            mean = float(np.mean(mults)) if mults else None
            ok = limits_hold(case["expect"], share, mean, scored)
            out.append({"case": case["name"], "shape": model, "replicates": n, "expect": case["expect"], "shares": share,
                        "mean_multiplier": mean, "scored": scored, "ok": ok})
            say(f"{case['name']} [{model}]: PASS {share['PASS']:.3f}, FAIL {share['FAIL']:.3f}, UNRESOLVED {share['UNRESOLVED']:.3f}"
                + (f", mean multiplier {mean:.3f}" if mean else "") + f" -> {'ok' if ok else 'FAILED'}")
    return out


LIMITS = {
    "PASS share at most 0.12": lambda s, m, n: s["PASS"] <= 0.12,
    "PASS share at most 0.14": lambda s, m, n: s["PASS"] <= 0.14,
    "PASS share at most 0.02, FAIL share at least 0.9": lambda s, m, n: s["PASS"] <= 0.02 and s["FAIL"] >= 0.9,
    "PASS share at most 0.02, FAIL share at least 0.5": lambda s, m, n: s["PASS"] <= 0.02 and s["FAIL"] >= 0.5,
    "PASS share at least 0.95; mean multiplier 1.5 within 0.1":
        lambda s, m, n: s["PASS"] >= 0.95 and m is not None and abs(m - 1.5) <= 0.1,
    "In both shapes UNRESOLVED every time, and the score function is never called":
        lambda s, m, n: s["UNRESOLVED"] == 1 and n == 0,
}


def limits_hold(expect: str, share: dict, mean: float | None, scored: int) -> bool:
    if expect not in LIMITS:
        raise c.Stop(f"a self-test expectation the code does not know: {expect!r}")
    return bool(LIMITS[expect](share, mean, scored))


# ---------------------------------------------------------------- exact checks, one function per sentence of the rules
def at(rules, day: str, hhmm: str) -> datetime:
    """A local wall-clock time as UTC."""
    d = date.fromisoformat(day)
    h, m, *s = map(int, hhmm.split(":"))
    return datetime(d.year, d.month, d.day, h, m, *s, tzinfo=c.tz(rules)).astimezone(UTC)


def series(start: datetime, hours: float, mean, gust=None, direction=None, every: int = 20) -> list[tuple]:
    """Reports every 20 minutes over a span of `hours`, first to last. mean, gust, direction: values or functions of i."""
    pick = lambda v, i: v(i) if callable(v) else v
    n = int(round(hours * 60 / every)) + 1
    return [(start + timedelta(minutes=every * i), pick(mean, i), pick(gust, i), pick(direction, i)) for i in range(n)]


def marked(reports: list[tuple], rule: str) -> int:
    return len(c.ice_marks(reports)[rule])


def stat(rules, mean, gust=None, lately=True, iced=False) -> str:
    return c.status(mean, gust, iced, lately, rules["event"]["threshold_kmh"], c.UNKNOWN_FROM["45"])


def obs(station, t, variable, value, fetched="2026-12-24T00:00:00", label="obs", model="iem-asos", run="a"):
    return ("wind-obs", "observation", model, station, variable, t, label, value, fetched, run)


def one_day(rules, hours_valid: int, windy: bool) -> int:
    hours = {h: [("no", False)] for h in range(1, hours_valid + 1)}
    if windy:
        hours[1] = [("event", False)]
    return c.day_result(hours)[0]


def x_fit(rules):
    f, o = np.array([10., 20, 30, 40, 50]), np.array([False, False, False, True, True])
    assert math.isclose(c.fit(rules, f, o), 72.42048 / 35)


def x_fit_tie(rules):
    f, o = np.array([10., 30, 30, 30, 50]), np.array([False, False, False, True, True])
    m = c.fit(rules, f, o)
    assert math.isclose(m, 72.42048 / 40) and int(c.calls(rules, f, m).sum()) == 1


def x_random_floor(rules):
    f, o = np.arange(100) < 20, (np.arange(100) >= 10) & (np.arange(100) < 20)
    h, s = c.random_csi(f, o, np.zeros(100, int))
    assert math.isclose(h, 2) and math.isclose(s, 2 / 28)
    f2 = np.concatenate([np.arange(100) < 20, np.zeros(100, bool)])
    o2 = np.concatenate([np.zeros(100, bool), np.arange(100) < 10])
    assert c.random_csi(f2, o2, np.repeat([0, 1], 100))[0] == 0


def x_verdict_calls(rules):
    up = {"low": 0.1, "high": 0.3}
    against = {"persistence": up, "random": up}
    for ratio, want in ((1.51, "UNRESOLVED"), (0.66, "UNRESOLVED"), (1.5, "PASS"), (0.67, "PASS")):
        assert c.decide(rules, [], ratio, against, True)[0] == want, ratio


def x_exact_threshold(rules):
    assert stat(rules, 30, 72.42048) == "no" and stat(rules, 30, 72.43) == "event"


def x_no_gust(rules):
    assert stat(rules, 52.9) == "no" and stat(rules, 53.0) == "unknown" and stat(rules, 73.0) == "event"
    # through the reader: a whole lift day of 52.9 without a gust, after the channel's last gust 29 or 31 days before
    start = at(rules, "2024-12-20", "08:20")
    day = [(start + timedelta(minutes=20 * i), 52.9 - 0.1 * (i % 2), None, None) for i in range(24)]
    for days, want in ((29, c.NO_EVENT), (31, c.MISSING)):
        old = [(day[0][0] - timedelta(days=days), 20.0, 30.0, None)]
        data = c.Read(rules, old + day, c.Winter("x", date(2024, 12, 20), 1, "judge"))
        assert data.truth[c.PRE_DAYS] == want, (days, int(data.truth[c.PRE_DAYS]))
    assert stat(rules, 52.9, lately=False) == "unknown" and stat(rules, 73.0, lately=False) == "event"


def x_gust_below_mean(rules):
    assert stat(rules, 73, 60) == "event" and stat(rules, 60, 55) == "missing"


def x_lift_window(rules):
    for day in ("2024-11-02", "2024-11-03", "2024-11-04", "2025-03-08", "2025-03-09", "2025-03-10",
                "2025-11-01", "2025-11-02", "2025-11-03", "2026-03-07", "2026-03-08", "2026-03-09", "2025-01-15"):
        zone = c.tz(rules)
        got = [c.lift_hour(at(rules, day, t).astimezone(zone)) for t in ("08:00:00", "08:01:00", "16:00:00", "16:01:00")]
        assert got == [None, 1, 8, None], (day, got)


def x_valid_hours(rules):
    assert one_day(rules, 5, True) == c.MISSING and one_day(rules, 6, True) == c.EVENT


def x_ice_zero(rules):
    t = at(rules, "2025-01-10", "09:00")
    assert marked(series(t, 3, 0.0), "zero") == 10 and marked(series(t, 8 / 3, 0.0), "zero") == 0
    assert marked(series(t, 3, 0.0, gust=lambda i: 9.0 if i == 5 else None), "zero") == 0


def x_ice_stuck(rules):
    t = at(rules, "2025-01-10", "09:00")
    turning = lambda i: 10.0 * (i + 1)
    for gust in (None, 40.0):
        assert marked(series(t, 3, 20.0, gust, turning), "stuck") == 10
        assert marked(series(t, 8 / 3, 20.0, gust, turning), "stuck") == 0
    assert marked(series(t, 3, 20.0, lambda i: 41.0 if i == 5 else 40.0), "stuck") == 0
    reps = series(t, 3, 80.0)
    any_ice = set().union(*c.ice_marks(reps).values())
    assert len(any_ice) == 10 and {stat(rules, r[1], iced=r[0] in any_ice) for r in reps} == {"missing"}


def x_ice_direction(rules):
    t = at(rules, "2025-01-10", "06:00")
    mean = lambda i: (1.85, 2.78, 3.7)[i % 3]
    assert marked(series(t, 6, mean, None, 270), "direction") == 19
    assert marked(series(t, 17 / 3, mean, None, 270), "direction") == 0
    assert marked(series(t, 6, lambda i: 5.56 if i == 9 else mean(i), None, 270), "direction") == 0
    assert marked(series(t, 6, mean, None, lambda i: None if i == 9 else 270), "direction") == 0


def x_iced_hour(rules):
    assert c.day_result({h: [("missing", True), ("no", False)] for h in range(1, 9)})[1] == 0
    assert c.day_result({h: [("missing", True), ("event", False)] for h in range(1, 9)})[:2] == (c.EVENT, 8)


def x_gust_channel(rules):
    winter = c.Winter("x", date(2024, 11, 1), 181, "judge")
    for gusts, want in ((99, False), (100, True)):
        start = at(rules, "2024-11-01", "00:00")
        reps = [(start + timedelta(minutes=20 * i), 10.0 + i % 7, 30.0 if i < gusts else None, None) for i in range(1000)]
        data = c.Data("hrrr", ["a"], [winter], [1])
        data.truth[:] = c.NO_EVENT
        data.gust_share[0, 0] = c.Read(rules, reps, winter).gust_share
        assert bool(data.coverage(rules)[1][0, 0]) is want


def x_stored_twice(rules):
    t = at(rules, "2025-01-10", "09:00")
    rows = [obs("iem:KCCU", t, "wind_speed_mean", 10.0, "2026-12-23T00:00:00"), obs("iem:KCCU", t, "wind_speed_mean", 12.0),
            obs("iem:KCCU", t, "wind_gust_max", 30.0), obs("iem:KCCU", t, "wind_gust_max", 30.0)]
    a = c.reports_from_rows(rows, ["iem:KCCU"])
    assert a == c.reports_from_rows(rows[::-1], ["iem:KCCU"]) == {"iem:KCCU": [(t, 12.0, 30.0, None)]}


def x_other_rows(rules):
    t = at(rules, "2025-01-10", "09:00")
    base = [obs("iem:KCPW", t, "wind_speed_mean", 10.0)]
    extra = [obs("nws:KCPW", t, "wind_speed_mean", 99.0), obs("rwis:CO057", t, "wind_speed_mean", 99.0, model="iem-rwis"),
             obs("iem:KCPW", t, "wind_gust_max", 99.0, label="1h")]
    assert c.reports_from_rows(base + extra, c.pool(rules)) == c.reports_from_rows(base, c.pool(rules))


def fc_rows(rules, model, station, lift, lead, skip=(), value=40.0, fetched="2026-12-30T00:00:00"):
    run = c.run_of(rules, model, lift, lead)
    return [("station-gust", model, station, run, t, "instant", value, fetched)
            for i, t in enumerate(c.instants(rules, model, lift, lead)) if i not in skip]


def x_instant_absent(rules):
    lift = date(2025, 1, 15)
    for model, n in (("hrrr", 9), ("nbm", 3)):
        assert len(c.instants(rules, model, lift, 1)) == n
        full = c.forecast_index(fc_rows(rules, model, "iem:KCCU", lift, 1), c.pool(rules))
        assert c.day_value(rules, full, model, "iem:KCCU", lift, 1) == 40.0
        holed = c.forecast_index(fc_rows(rules, model, "iem:KCCU", lift, 1, skip=(1,)), c.pool(rules))
        assert math.isnan(c.day_value(rules, holed, model, "iem:KCCU", lift, 1))


def x_scale_and_swap(rules):
    rng = np.random.default_rng(1)
    data = made_up(rules, "hrrr", {"1": 0.95}, rng)
    fit_rows, _ = c.samples(rules, data, "fit")
    try:
        c.fit(rules, fit_rows["f"] * 1000, fit_rows["o"])
    except c.Stop:
        pass
    else:
        raise AssertionError("forecasts times 1000 did not stop the fit")
    rows, _ = c.samples(rules, data, "judge")
    m = c.fit(rules, fit_rows["f"], fit_rows["o"])
    good = c.csi(c.calls(rules, rows["f"], m), rows["o"])
    swapped = copy.copy(data)
    swapped.f = data.f[[1, 0, 2]]
    s_rows, _ = c.samples(rules, swapped, "judge")
    assert c.csi(c.calls(rules, s_rows["f"], m), s_rows["o"]) < good


def x_no_score_on_failed_rule(rules):
    real = c.score_source
    try:
        def boom(*a):
            raise AssertionError("the score function was called")
        c.score_source = boom
        res = c.judge_source(rules, made_up(rules, "nbm", {"1": 0.9, "2": 0.9, "3": 0.9}, np.random.default_rng(2), 0.01))
    finally:
        c.score_source = real
    assert res["verdict"] == "UNRESOLVED" and res["why"]


def x_refusals(rules):
    def refused(change=None, pin=None):
        try:
            if pin:
                c.load_rules(c.PREREG, pin)
            else:
                d = copy.deepcopy(rules)
                change(d)
                c.check_open(d)
        except c.Refused:
            return True
        return False

    assert refused(lambda d: d["pending_brian"]["items"][0].update(status="pending"))
    assert refused(lambda d: d["margins"].update(not_worse=0.05))
    assert refused(lambda d: d["live_season"].update(rules="x"))
    assert refused(pin="0" * 64)


def x_blocks(rules):
    for model in ("hrrr", "nbm"):   # the last day of one judging or fit winter and the first of the next
        winters = c.winters_of(rules, model)
        rows = {"w": np.array([len(winters) - 2, len(winters) - 1]), "d": np.array([winters[-2].days - 1, 0])}
        for days in (3, 7):
            assert len(set(c.block_ids(rows, days).tolist())) == 2
    hrrr = c.winters_of(rules, "hrrr")
    named = {wi.name: i for i, wi in enumerate(hrrr)}
    a, b = named["2023-24"], named["2024-25"]
    assert hrrr[a].date(181) == date(2024, 4, 30) and hrrr[b].date(0) == date(2024, 11, 1)
    for days in (3, 7):
        assert len(set(c.block_ids({"w": np.array([a, b]), "d": np.array([181, 0])}, days).tolist())) == 2
    assert hrrr[a].days == 182 and date(2024, 2, 29) in [hrrr[a].date(i) for i in range(182)]


def x_pooled_winters(rules):
    def problems(split):
        data = c.Data("hrrr", ["a", "b", "c"], c.winters_of(rules, "hrrr"), [1])
        data.truth[:], data.f[:] = c.NO_EVENT, 10.0
        judge = [i for i, wi in enumerate(data.winters) if wi.role == "judge"]
        for w, n in zip(judge, split):
            for k in range(n):
                data.truth[k % 3, w, c.PRE_DAYS + 3 * k] = c.EVENT
        rows, counts = c.samples(rules, data, "judge")
        return c.judge_problems(rules, data, rows, counts)

    assert any("winter_rule" in p for p in problems((38, 6, 1)))
    assert not any("winter_rule" in p for p in problems((30, 14, 1)))


def x_short_station(rules):
    data = c.Data("hrrr", ["a", "b"], c.winters_of(rules, "hrrr"), [1])
    data.truth[:], data.f[:] = c.NO_EVENT, 10.0
    data.truth[0, 2, c.PRE_DAYS:c.PRE_DAYS + 80] = c.MISSING
    rows, _ = c.samples(rules, data, "judge")
    assert not ((rows["s"] == 0) & (rows["w"] == 2)).any()
    assert ((rows["s"] == 1) & (rows["w"] == 2)).any() and ((rows["s"] == 0) & (rows["w"] == 3)).any()


def x_forecast_key(rules):
    lift = date(2025, 1, 15)
    a = fc_rows(rules, "hrrr", "iem:KCCU", lift, 1, value=40.0)
    b = fc_rows(rules, "nbm", "iem:KCCU", lift, 1, value=50.0)
    two = fc_rows(rules, "nbm", "iem:KCCU", lift, 2, value=60.0)
    got = c.forecast_index(a + b + two + a, c.pool(rules))
    assert len(got) == len(a) + len(b) + len(two)


def x_held_out(rules):
    t = at(rules, "2025-01-10", "09:00")
    base = [obs("iem:KCCU", t, "wind_speed_mean", 10.0)]
    held = [obs("iem:KMYP", t, "wind_speed_mean", 99.0)]
    stations = c.pool(rules)
    assert "iem:KMYP" not in stations
    assert c.reports_from_rows(base + held, stations) == c.reports_from_rows(base, stations)
    f = fc_rows(rules, "hrrr", "iem:KCCU", date(2025, 1, 15), 1)
    g = fc_rows(rules, "hrrr", "iem:KMYP", date(2025, 1, 15), 1)
    assert c.forecast_index(f + g, stations) == c.forecast_index(f, stations)


def x_counts_words(rules):
    """counts mode output holds no forecast value or score: checked on its real formatter."""
    import re

    import past_winter as p

    winter = c.winters_of(rules, "hrrr")[0]
    t = at(rules, "2021-11-02", "09:00")
    read = c.Read(rules, series(t, 7, 20.0, 77.7), winter)
    text = "\n".join(p.counts_lines(rules, {("iem:KCCU", winter.name): read}, {("hrrr", "iem:KCCU", winter.name, 1): (5, 181)}))
    bad = re.findall(r"\b(hits?|miss(es)?|false alarms?|CSI|POD|FAR)\b|77\.7", text)
    assert text and not bad, bad


EXACT = [x_fit, x_fit_tie, x_random_floor, x_verdict_calls, x_exact_threshold, x_no_gust, x_gust_below_mean, x_lift_window,
         x_valid_hours, x_ice_zero, x_ice_stuck, x_ice_direction, x_iced_hour, x_gust_channel, x_stored_twice, x_other_rows,
         x_instant_absent, x_scale_and_swap, x_no_score_on_failed_rule, x_refusals, x_counts_words, x_blocks,
         x_pooled_winters, x_short_station, x_forecast_key, x_held_out]


def exact(rules: dict, say=lambda s: None) -> list[dict]:
    listed = rules["self_test"]["exact_cases"]
    if len(listed) != len(EXACT):
        raise c.Stop(f"the rules list {len(listed)} exact checks, the code has {len(EXACT)}")
    out = []
    for text, check in zip(listed, EXACT):
        try:
            check(rules)
            ok, why = True, ""
        except Exception as e:  # noqa: BLE001  every check is run and reported; one failure fails the self-test
            ok, why = False, f"{type(e).__name__} {e}"
        out.append({"check": check.__name__, "rule": text, "ok": ok, "why": why})
        say(f"{check.__name__}: {'ok' if ok else 'FAILED ' + why}")
    return out


def run(rules: dict, say=lambda s: None) -> dict:
    """The whole self-test. ok only when every check and every case passes."""
    e = exact(rules, say)
    s = statistical(rules, say=say)
    return {"ok": all(x["ok"] for x in e) and all(x["ok"] for x in s), "exact": e, "statistical": s}
