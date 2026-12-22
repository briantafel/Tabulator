"""Tests for score.py. Every forecast, station and storm here is made up; no real file is read except the resort list."""
import gzip
import hashlib
import json
import math
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import numpy as np
import pytest

import score as S

UTC = timezone.utc
P, SHA = S.load_prereg()
RESORTS = json.loads(S.RESORTS.read_text())["resorts"]
# one per scoring region, two in Utah sharing a station
IDS = {}
for _r in RESORTS:
    if _r["region"] in P["regions"]:
        IDS.setdefault(P["regions"][_r["region"]], _r)
PICK = list(IDS.values())
FIRST = date(2026, 12, 1)
LOOK1, LOOK2 = datetime(2027, 2, 2, 15, tzinfo=UTC), datetime(2027, 4, 14, 15, tzinfo=UTC)
z = lambda t: t.astimezone(UTC).isoformat().replace("+00:00", "Z")


def local(d, h, tz):
    return datetime(d.year, d.month, d.day, tzinfo=ZoneInfo(tz)).replace(hour=h)


def blend_rows(r, dec, values, hour=18, version="v1"):
    issued = datetime(dec.year, dec.month, dec.day, hour, tzinfo=UTC)
    base = {"source": "tabulator-blend", "paid": False, "tier": "mid", "resort_id": r["id"], "period_label": "daily", "periods_present": None,
            "issued_at": z(issued), "fetched_at": z(issued), "committed_at": z(issued + timedelta(minutes=5)), "params_hash": version}
    out = []
    for k, v in values.items():
        d = dec + timedelta(k)
        t = {"local_date": str(d), "valid_start": z(local(d, 0, r["tz"])), "valid_end": z(local(d + timedelta(1), 0, r["tz"]))}
        out += [{**base, **t, "variable": "snow", "unit": "cm", "value": v}, {**base, **t, "variable": "precip", "unit": "mm", "value": v}]
    return out


def paid_rows(r, dec, values, hour=21, skip=()):
    issued = datetime(dec.year, dec.month, dec.day, hour, 10, tzinfo=UTC)
    base = {"source": "snow-forecast", "paid": True, "tier": "mid", "resort_id": r["id"], "issued_at": z(issued), "fetched_at": z(issued),
            "committed_at": z(issued + timedelta(minutes=5)), "params_hash": None, "variable": "snow", "unit": "cm"}
    out = []
    for k, v in values.items():
        d = dec + timedelta(k)
        have = [n for n in ("am", "pm", "night") if (k, n) not in skip]
        spans = {"am": (local(d, 6, r["tz"]), local(d, 12, r["tz"]), v / 4), "pm": (local(d, 12, r["tz"]), local(d, 18, r["tz"]), v / 4),
                 "night": (local(d, 18, r["tz"]), local(d + timedelta(1), 6, r["tz"]), v / 2)}
        for n in have:
            a, b, x = spans[n]
            out.append({**base, "local_date": str(d), "valid_start": z(a), "valid_end": z(b), "period_label": n, "periods_present": None, "value": x})
        out.append({**base, "local_date": str(d), "valid_start": z(spans[have[0]][0]), "valid_end": z(spans[have[-1]][1]), "period_label": "daily",
                    "periods_present": ",".join(have), "value": sum(spans[n][2] for n in have)})
    return out


def hourly_of(truth):
    """Local 05, 06 and 07 depths whose 06-06 gain equals each day's depth gain."""
    out, tz, by = [], {r["id"]: r["tz"] for r in RESORTS}, {}
    for r in truth:
        by.setdefault((r["resort_id"], r["station_id"]), []).append(r)
    for (rid, st), rows in by.items():
        depth, days = 100.0, sorted(rows, key=lambda r: r["local_date"])
        for q, gain in [(date.fromisoformat(r["local_date"]), r["depth_cm"] or 0) for r in days] + [(date.fromisoformat(days[-1]["local_date"]) + timedelta(1), 0)]:
            out += [[st, z(local(q, h, tz[rid])), depth] for h in (5, 6, 7)]
            depth += gain
    return out


def write(tmp, ours, paid, truth):
    for name, rows in (("tabulator-blend/blend", ours), ("snow-forecast/paid", paid)):
        f = tmp / "exp" / "issued" / f"source={name}.ndjson.gz"
        f.parent.mkdir(parents=True, exist_ok=True)
        with gzip.open(f, "wt") as fh:
            fh.write("".join(json.dumps(x) + "\n" for x in rows))
    add_scrapes(tmp / "exp")
    (tmp / "truth.json").write_text(json.dumps(truth))
    (tmp / "hourly.json").write_text(json.dumps(hourly_of(truth)))
    return ["--issued", str(tmp / "exp"), "--pairs", str(tmp / "truth.json")]


def add_scrapes(exp, rows=()):
    """What export_r2.py leaves behind (A6); empty unless a test adds scrapes."""
    text = "".join(json.dumps(x) + "\n" for x in rows)
    f = exp / "issued" / "source=snow-forecast" / "scrapes.ndjson.gz"
    with gzip.open(f, "wt") as fh:
        fh.write(text)
    (exp / "issued" / "scrapes-manifest.json").write_text(json.dumps({"complete": True, "sha256": hashlib.sha256(text.encode()).hexdigest()}))


def season(tmp, last=date(2027, 1, 31), ours_err=0.0, paid_err=0.0, seed=1, drop_paid=0.0, version=lambda d: "v1"):
    """Made-up storms; each source is right except that with chance *_err it misses a decision day entirely.
    Every amount gets a small drizzle on top, so no forecast ranking ends in a run of exact zeros."""
    rng, drizzle = np.random.default_rng(seed), np.random.default_rng(seed + 100)
    n = (last - FIRST).days + 8
    storm = rng.random((n, len(PICK))) < 0.35
    snow = np.where(storm, rng.integers(12, 30, storm.shape), 0).astype(float)
    truth = [{"resort_id": r["id"], "local_date": str(FIRST + timedelta(i)), "station_id": f"st{j}", "truth_source": "bc-asws" if r["region"] == "Canada" else "snotel",
              "depth_cm": snow[i, j], "peak_cm": None if r["region"] == "Canada" else snow[i, j], "swe_mm": snow[i, j]} for j, r in enumerate(PICK) for i in range((last - FIRST).days + 1)]
    ours, paid = [], []
    for i in range(-1, (last - FIRST).days):
        dec = FIRST + timedelta(i)
        for j, r in enumerate(PICK):
            v = {k: snow[i + k, j] if 0 <= i + k < n else 0.0 for k in range(0, 7)}
            wet = lambda x: x + drizzle.uniform(.01, .2)
            ours += blend_rows(r, dec, {k: wet(x * (rng.random() >= ours_err)) for k, x in v.items()}, version=version(dec))
            if rng.random() >= drop_paid:
                paid += paid_rows(r, dec, {k: wet(x * (rng.random() >= paid_err)) for k, x in v.items()})
    return write(tmp, ours, paid, truth)


def run_look(tmp, args, look=1, now=LOOK1, extra=()):
    if "--early" not in extra:
        extra = [*extra, "--record", str(tmp / "record")]
    assert S.main(["look", "--look", str(look), "--sealed-dir", str(tmp / "sealed"), "--hourly", str(tmp / "hourly.json"), *args, *extra],
                  now=now, local_record=True) == 0
    return json.loads(next((tmp / "sealed").glob("*.json")).read_text())


# ---------------------------------------------------------------- the pre-registration
def test_settled_values_have_not_moved():
    assert P["headline"]["thresholds_cm"] == [15, 30] and P["window"]["days"] == 3 and P["window"]["headline_first_day"] == 1
    assert [(k["date"], k["last_valid_day"], k["confidence"]) for k in P["looks"]] == [("2027-02-02", "2027-01-31", .98), ("2027-04-14", "2027-04-12", .9)]
    assert P["window"]["first_valid_day"] == "2026-12-01" and P["sample_rules"]["min_independent_events"] == 40
    assert P["close"]["status"] == "pending" and P["close"]["margin"] is None


def test_a_filled_in_close_margin_stops_the_scorer(tmp_path):
    q = json.loads(S.PREREG.read_text())
    q["close"].update(status="approved", margin=-0.05)
    (tmp_path / "p.json").write_text(json.dumps(q))
    with pytest.raises(SystemExit):
        S.load_prereg(tmp_path / "p.json")


OK = {"peak truth": .1, "own-window truth": .1, "two-day totals": .1, "water-agreed windows": .1}
UP = {"low": .01, "high": .2, "without_block": [.1, .1]}
DOWN = {"low": -.2, "high": -.01, "without_block": [-.1, .1]}
HI, LO, MID, UNDEF = ({"low": a, "high": b} for a, b in ((.01, .2), (-.2, -.01), (-.1, .1), (None, None)))


def test_no_input_can_produce_close():
    seen = {S.decide(pr, {"low": lo, "high": hi, "without_block": loo}, g, dict.fromkeys(OK, c), m)[0] for pr in ([], ["x"]) for g in (.1, -.1, None)
            for lo, hi in ((.1, .2), (-.01, .02), (-.2, -.1), (None, None)) for loo in ([.1], [-.1]) for c in (.1, -.1, None)
            for m in (HI, LO, MID, UNDEF, None)}
    assert seen == {"AHEAD", "BEHIND", "UNRESOLVED"}


# ---------------------------------------------------------------- refusals
def test_look_refuses_before_its_date_and_writes_nothing(tmp_path, capsys):
    with pytest.raises(SystemExit) as e:   # inputs do not even exist: the date is checked first
        S.main(["look", "--look", "1", "--issued", "nope", "--pairs", "nope", "--hourly", "nope", "--sealed-dir", str(tmp_path / "s")], now=LOOK1 - timedelta(1))
    assert e.value.code == 2 and "opens 2027-02-02" in capsys.readouterr().err and not (tmp_path / "s").exists()


@pytest.mark.parametrize("text", ["2027-01-09: checking the pipeline", "checking the pipeline", "2027-01-10: short", "2027-01-10"])
def test_bad_overrides_are_refused(text):
    with pytest.raises(SystemExit):
        S.check_date(P["looks"][0], datetime(2027, 1, 10, 12, tzinfo=UTC), text)


def test_dated_override_runs_but_gives_no_verdict(tmp_path, capsys):
    res = run_look(tmp_path, season(tmp_path, last=date(2027, 1, 8), paid_err=.6), now=datetime(2027, 1, 10, 12, tzinfo=UTC),
                   extra=["--early", "2027-01-10: checking the pipeline"])
    assert res["verdict"] == "NONE" and {s["verdict"] for s in res["headline"] + res["days_3_to_5"]} == {"NONE"}
    assert "EARLY READ on 2027-01-10" in capsys.readouterr().out


def test_sealed_folder_may_not_be_in_a_git_checkout(tmp_path):
    (tmp_path / ".git").mkdir()
    with pytest.raises(SystemExit):
        S.safe_sealed_dir(tmp_path / "a" / "b")


def test_look_refuses_when_truth_stops_early(tmp_path):
    with pytest.raises(SystemExit):
        run_look(tmp_path, season(tmp_path, last=date(2027, 1, 20)))


# ---------------------------------------------------------------- windows and missing data
R = PICK[0]
FLAT = {k: 6.0 for k in range(0, 7)}


def one(tmp, ours, paid, truth=None, last=date(2026, 12, 5)):
    truth = truth or [{"resort_id": R["id"], "local_date": str(FIRST + timedelta(i)), "station_id": "a", "truth_source": "snotel", "depth_cm": 6.0, "peak_cm": 6.0, "swe_mm": 6.0} for i in range(5)]
    args = write(tmp, ours, paid, truth)
    iss = S.load_issues(tmp / "exp", P, False)
    return S.build_windows(iss, S.index_truth(S.load_truth(tmp / "truth.json", "2026-12-01")), RESORTS, P, last, 1, 3), args


DEC = FIRST - timedelta(1)


def test_window_is_the_next_three_days_only(tmp_path):
    v = {0: 100.0, 1: 5.0, 2: 6.0, 3: 7.0, 4: 100.0}
    ws, _ = one(tmp_path, blend_rows(R, DEC, v), paid_rows(R, DEC, {k: 8.0 for k in range(7)}))
    w = ws[0]
    assert (w["start"], w["ours"], w["obs"]) == (FIRST, 18.0, 18.0)
    assert w["bench"] == pytest.approx(24.0) and w["bench_own"] == pytest.approx(24.0)


def test_paid_nights_are_split_at_midnight(tmp_path):
    ws, _ = one(tmp_path, blend_rows(R, DEC, FLAT), paid_rows(R, DEC, {0: 8.0, 1: 0.0, 2: 0.0, 3: 8.0}))
    assert ws[0]["bench"] == pytest.approx(2.0 + 6.0) and ws[0]["bench_own"] == pytest.approx(8.0)


@pytest.mark.parametrize("skip", [{(2, "pm")}, {(0, "night")}, {(3, "night")}])
def test_a_missing_paid_period_drops_the_window(tmp_path, skip):
    ws, _ = one(tmp_path, blend_rows(R, DEC, FLAT), paid_rows(R, DEC, FLAT, skip=skip))
    assert ws[0]["bench"] is None


def test_a_missing_day_of_ours_is_missing_not_zero(tmp_path):
    ws, _ = one(tmp_path, blend_rows(R, DEC, {1: 6.0, 3: 6.0}), paid_rows(R, DEC, FLAT))
    assert ws[0]["ours"] is None


def test_a_missing_station_day_removes_every_window_that_needs_it(tmp_path):
    t = [{"resort_id": R["id"], "local_date": str(FIRST + timedelta(i)), "station_id": "a", "truth_source": "snotel",
          "depth_cm": None if i == 2 else 6.0, "peak_cm": 6.0, "swe_mm": 6.0} for i in range(6)]
    ws, _ = one(tmp_path, blend_rows(R, DEC, FLAT), paid_rows(R, DEC, FLAT), t, date(2026, 12, 6))
    assert [w["start"] for w in ws] == [date(2026, 12, 4)]


def test_ours_is_matched_to_the_paid_fetch_and_as_seen_is_the_newest(tmp_path):
    v = lambda x: {k: x for k in FLAT}
    assert R["tz"] == "America/Los_Angeles"
    late = z(datetime(2026, 12, 1, 3, tzinfo=UTC))     # 19:00 local on the decision day: after 18:00
    ours = blend_rows(R, DEC, v(6.0), hour=18) + blend_rows(R, DEC, v(9.0), hour=22)
    ours += [{**r, "issued_at": late, "committed_at": late} for r in blend_rows(R, DEC, v(50.0), hour=23)]
    ws, _ = one(tmp_path, ours, paid_rows(R, DEC, FLAT))
    assert (ws[0]["ours"], ws[0]["ours_seen"]) == (18.0, 27.0)


def test_a_paid_file_over_12_hours_old_is_missing(tmp_path):
    ws, _ = one(tmp_path, blend_rows(R, DEC, FLAT, hour=5), paid_rows(R, DEC, FLAT, hour=6))
    assert ws[0]["bench"] is None and ws[0]["ours"] is None and ws[0]["ours_seen"] == 18.0


def test_window_across_a_clock_change_is_whole(tmp_path):
    d = date(2027, 3, 13)   # clocks change on the 14th
    t = [{"resort_id": R["id"], "local_date": str(d + timedelta(i)), "station_id": "a", "truth_source": "snotel", "depth_cm": 6.0, "peak_cm": 6.0, "swe_mm": 6.0} for i in range(3)]
    ws, _ = one(tmp_path, blend_rows(R, d - timedelta(1), FLAT), paid_rows(R, d - timedelta(1), FLAT), t, date(2027, 3, 15))
    assert ws[0]["bench"] == pytest.approx(18.0) and ws[0]["ours"] == 18.0


def test_water_agreement_marks_depth_the_pillow_did_not_gain():
    w = {"obs": 20.0, "obs_water": 1.0}
    assert not S.water_agrees(w, 15, P) and S.water_agrees(w, 30, P) and not S.water_agrees({**w, "obs_water": None}, 15, P)


def test_own_window_truth_is_06_to_06_and_missing_when_not_measured():
    h = lambda q, hh, v: ("a", local(q, hh, R["tz"]).astimezone(UTC), v)
    nxt = FIRST + timedelta(1)
    full = [h(FIRST, 5, 10.0), h(FIRST, 6, 11.0), h(FIRST, 7, 12.0), h(nxt, 5, 30.0), h(nxt, 6, 31.0)]
    for rows, want in ((full, 19.5), (full[:-1], None)):
        t = {(R["id"], FIRST): {"station_id": "a"}}
        S.own_day_gains(rows, t, RESORTS, P)
        assert t[(R["id"], FIRST)]["own_cm"] == want


def test_wrong_tag_unit_or_duplicate_stops(tmp_path):
    good = blend_rows(R, DEC, FLAT)
    for bad in ([{**good[0], "paid": True}], [{**good[0], "unit": "in"}], [good[0], good[0]]):
        with pytest.raises(SystemExit):
            one(tmp_path, bad, paid_rows(R, DEC, FLAT))


def negative_on(day, make):
    """One made-up issue of 2026-11-17 with -0.1 on the given day only."""
    dec = date(2026, 11, 17)
    k = (day - dec).days
    return make(R, dec, {k - 1: 2.0, k: -0.1, k + 1: 2.0})


@pytest.mark.parametrize("presence_only", [True, False])
def test_a_negative_before_the_sample_is_missing_not_zero_and_is_counted(tmp_path, presence_only):
    write(tmp_path, negative_on(date(2026, 11, 19), blend_rows) + blend_rows(R, DEC, FLAT), paid_rows(R, DEC, FLAT), [])
    neg = S.Counter()
    old = S.load_issues(tmp_path / "exp", P, presence_only, neg)["ours"][0]
    assert neg == {("ours", "snow", "pre_sample"): 1, ("ours", "precip", "pre_sample"): 1}
    for var in ("snow", "precip"):
        assert set(old.daily[(R["id"], var)]) == {date(2026, 11, 18), date(2026, 11, 20)}   # absent, not 0; its neighbours stay
    assert S.daily_sum(old, R["id"], "snow", [date(2026, 11, 18), date(2026, 11, 19)]) is None


@pytest.mark.parametrize("tz", ["America/Los_Angeles", "America/Denver"])
def test_pre_sample_is_keyed_to_the_resorts_local_midnight(tz):
    midnight = local(FIRST, 0, tz)
    assert S.before_sample({"valid_end": z(midnight)}, "2026-12-01", tz)
    assert not S.before_sample({"valid_end": z(midnight + timedelta(seconds=1))}, "2026-12-01", tz)
    assert midnight.astimezone(UTC).hour >= 7   # the old UTC cut would have called it in the sample


@pytest.mark.parametrize("make,day,role", [(blend_rows, FIRST, "ours"), (blend_rows, FIRST + timedelta(5), "ours"),
                                           (paid_rows, FIRST, "benchmark"), (paid_rows, FIRST - timedelta(1), "benchmark")])
def test_a_negative_in_the_sample_is_missing_and_counted_and_does_not_stop(tmp_path, make, day, role):
    """The benchmark's 11-30 night runs to 06:00 on 12-01, so it is in the sample while its am and pm are not."""
    bad = negative_on(day, make)
    ours, paid = (bad, paid_rows(R, DEC, FLAT)) if make is blend_rows else (blend_rows(R, DEC, FLAT), bad)
    write(tmp_path, ours, paid, [])
    neg = S.Counter()
    iss = S.load_issues(tmp_path / "exp", P, False, neg)[role][0]
    assert neg[(role, "snow", "in_sample")] >= 1
    assert day not in iss.daily[(R["id"], "snow")] and day in iss.neg_days[(R["id"], "snow")]
    if role == "benchmark":
        assert neg[(role, "snow", "pre_sample")] == (2 if day < FIRST else 0)
        assert S.cut_sum(iss, R["id"], local(day, 18, R["tz"]), local(day, 23, R["tz"])) is None


def test_a_negative_paid_period_removes_its_daily_total(tmp_path):
    rows = paid_rows(R, DEC, FLAT)
    d = str(FIRST + timedelta(1))
    rows = [{**r, "value": -1.0} if r["local_date"] == d and r["period_label"] == "pm" else r for r in rows]
    ws, _ = one(tmp_path, blend_rows(R, DEC, FLAT), rows)
    w = ws[0]
    assert (w["bench"], w["bench_own"], w["neg_bench"], w["neg_ours"]) == (None, None, True, False) and w["ours"] == 18.0


def test_a_negative_of_ours_is_never_filled_from_an_older_issue(tmp_path):
    ours = blend_rows(R, DEC, FLAT, hour=17) + blend_rows(R, DEC, {**FLAT, 2: -1.0}, hour=18)
    ws, _ = one(tmp_path, ours, paid_rows(R, DEC, FLAT))
    assert (ws[0]["ours"], ws[0]["ours_seen"], ws[0]["neg_ours"]) == (None, None, True)


def test_our_negative_is_counted_even_with_no_fresh_benchmark(tmp_path):
    """Both sources' negatives are counted the same way whether or not the other has a forecast."""
    ws, _ = one(tmp_path, blend_rows(R, DEC, {**FLAT, 2: -1.0}), paid_rows(R, DEC - timedelta(10), FLAT))
    assert ws and (ws[0]["neg_ours"], ws[0]["neg_bench"], ws[0]["bench"]) == (True, False, None)


@pytest.mark.parametrize("presence_only", [True, False])
@pytest.mark.parametrize("empty", ["no value", "other tier", "marker"])
def test_an_empty_newer_file_is_not_replaced_by_an_older_one(tmp_path, presence_only, empty):
    newer = blend_rows(R, DEC, FLAT, hour=19)
    newer = {"no value": [{**r, "value": None} for r in newer], "other tier": [{**r, "tier": "top"} for r in newer],
             "marker": [{**newer[0], "tier": None, "resort_id": None, "variable": "issue_without_values", "value": None}]}[empty]
    write(tmp_path, blend_rows(R, DEC, FLAT, hour=18) + newer, paid_rows(R, DEC, FLAT), [])
    iss = S.load_issues(tmp_path / "exp", P, presence_only)
    assert len(iss["ours"]) == 2
    chosen = S.newest(iss["ours"], datetime(DEC.year, DEC.month, DEC.day, 23, tzinfo=UTC))
    assert S.daily_sum(chosen, R["id"], "snow", [FIRST]) is None


def test_counts_says_how_many_negatives_it_left_out_and_warns(tmp_path, capsys):
    args = season(tmp_path, last=date(2026, 12, 20))
    f = tmp_path / "exp" / "issued" / "source=tabulator-blend/blend.ndjson.gz"
    with gzip.open(f, "at") as fh:
        fh.write("".join(json.dumps(x) + "\n" for x in negative_on(date(2026, 11, 19), blend_rows)))
    now = datetime(2026, 12, 22, 12, tzinfo=UTC)
    assert S.main(["counts", *args], now=now) == 0
    out = capsys.readouterr().out
    assert "none scored): 2 ours, 0 benchmark" in out and "negative forecast amounts in the sample" not in out
    with gzip.open(f, "at") as fh:   # one in the sample, in an issue no window chooses
        fh.write("".join(json.dumps(x) + "\n" for x in blend_rows(R, date(2026, 12, 2), {1: -1.0}, hour=3)))
    assert S.main(["counts", *args], now=now) == 0
    out = capsys.readouterr().out
    assert "ours 1 snow, 1 water; benchmark 0 snow, 0 water" in out and "::warning title=issued score::2 negative" in out


# ---------------------------------------------------------------- A4 and B2 floors
def windows(n, ours_gone=0, bench_gone=0, neg_ours=0, neg_bench=0, obs=20.0):
    w = [{"ours": 1.0, "ours_seen": 1.0, "bench": 1.0, "obs": obs, "station": f"s{i}", "start": FIRST + timedelta(i % 60), "day": i % 60,
          "region": ("a", "b", "c")[i % 3], "version": "v", "neg_ours": False, "neg_bench": False} for i in range(n)]
    for i in range(ours_gone):
        w[i].update(ours=None, ours_seen=None)
    for i in range(bench_gone):
        w[-1 - i].update(bench=None, ours=None)
    for i in range(neg_ours):
        w[i].update(ours=None, neg_ours=True)
    for i in range(neg_bench):
        w[i].update(bench=None, neg_bench=True)
    return w


OURS_MSG = ["our forecast missing from too many windows", "our forecast missing from too many event windows"]


def test_our_own_80_percent_floor():
    assert S.unmet(S.sample(windows(600, ours_gone=120), 15, P), P) == []
    assert S.unmet(S.sample(windows(600, ours_gone=121), 15, P), P) == OURS_MSG


def test_our_floor_among_events_only():
    w = windows(600) + windows(200, obs=0.0)
    for x in w[:121]:
        x.update(ours=None, ours_seen=None)
    s = S.sample(w, 15, P)
    assert s["our_share"] > .8 and S.unmet(s, P) == OURS_MSG[1:]


def test_neither_forecast_is_counted_and_is_not_our_gap():
    w = windows(600)
    for x in w[:7]:
        x.update(ours=None, ours_seen=None, bench=None)
    s = S.sample(w, 15, P)
    assert s["neither_forecast"] == 7 and s["our_share"] == 1.0 and s["with_benchmark"] == 593


@pytest.mark.parametrize("key,role", [("neg_ours", "ours"), ("neg_bench", "benchmark")])
def test_negatives_over_half_a_percent_of_windows_cost_the_verdict(key, role):
    at, over = (S.sample(windows(600, **{key: k}), 15, P) for k in (3, 4))
    assert at["lost_to_negatives"][role] == 3 and at["event_windows_lost_to_negatives"][role] == 3
    assert S.unmet(at, P) == []
    assert S.unmet(over, P) == [f"negative amounts in the {role} file remove too many windows"]


# ---------------------------------------------------------------- A1 bias-matched CSI
def matched(f, o, w=None):
    f, o = np.array(f, float), np.array(o, bool)
    v = S.matched_draws(f, o, np.zeros(len(f), int), np.ones((1, 1)) if w is None else w)[0]
    return None if np.isnan(v) else float(v)


def test_matched_csi_calls_the_e_largest():
    assert matched([9, 8, 2, 1], [1, 1, 0, 0]) == 1.0
    assert matched([9, 8, 2, 1], [1, 0, 1, 0]) == pytest.approx(1 / 3)
    assert matched([90, 80, 20, 10], [1, 0, 1, 0]) == matched([9, 8, 2, 1], [1, 0, 1, 0])   # lean does not matter


def test_windows_tied_at_the_cut_share_the_remaining_calls():
    # E = 2: the 9 takes one call, three windows at 5 share the other; one of them was an event, so H = 1 + 1/3
    h = 1 + 1 / 3
    assert matched([9, 5, 5, 5, 1], [1, 1, 0, 0, 0]) == pytest.approx(h / (4 - h))
    assert matched([9, 5, 4.9999999999, 5, 1], [1, 1, 0, 0, 0]) == pytest.approx(h / (4 - h))
    assert matched([5, 5, 5, 5], [1, 1, 0, 0]) == pytest.approx(1 / 3)


def test_matched_csi_is_undefined_at_a_cut_of_0_or_without_events():
    assert matched([9, 0, 0, 0], [1, 1, 0, 0]) is None
    assert matched([9, 8, 0, 0], [1, 1, 0, 0]) == 1.0     # exactly E positive forecasts: the cut is above 0
    assert matched([9, 8, 2, 1], [0, 0, 0, 0]) is None


def test_weights_equal_repeating_the_windows():
    rng = np.random.default_rng(2)
    f, o, b = np.round(rng.random(60) * 5), rng.random(60) < .3, np.repeat(np.arange(6), 10)
    w = rng.multinomial(6, np.full(6, 1 / 6), 50)
    got = S.matched_draws(f, o, b, w)
    for row, v in zip(w, got):
        i = np.repeat(np.arange(60), row[b])
        order = np.sort(f[i])[::-1]
        e = int(o[i].sum())
        cut = order[e - 1]
        above, tied = f[i] > cut, f[i] == cut
        h = (o[i] & above).sum() + (e - above.sum()) * (o[i] & tied).sum() / tied.sum()
        assert (np.isnan(v) if cut <= 0 else v == pytest.approx(h / (2 * e - h)))


def test_matched_range_recomputes_in_every_draw_and_obeys_the_undefined_limit():
    day = np.repeat(np.arange(70), 10)
    o = np.zeros(700, bool)
    o[::4] = True
    f = np.where(o, 20.0, 1.0)
    d = S.matched_of([{"ours": a, "bench": b, "obs": float(c) * 20, "day": int(x)} for a, b, c, x in zip(f, f * 3, o, day)], 15, .9, P)
    assert (d["ours"], d["bench"], d["diff"], d["low"], d["high"]) == (1.0, 1.0, 0.0, 0.0, 0.0)
    rare = np.zeros(700, bool)
    rare[:5] = True          # one block holds every event: about a third of the draws have E = 0
    d = S.matched_range(f, f, rare, day // 7, .9, True, P)
    assert d["diff"] == 0.0 and d["low"] is None


@pytest.mark.parametrize("m", [MID, LO, UNDEF])
def test_ahead_needs_the_matched_range_above_0(m):
    v, why = S.decide([], UP, .01, OK, m)
    assert v == "UNRESOLVED" and why == ["raw score ahead; may be bias, not skill"]


@pytest.mark.parametrize("m", [MID, HI, UNDEF])
def test_behind_needs_the_matched_range_below_0(m):
    peak = {**OK, "peak truth": -.1}
    assert S.decide([], DOWN, .1, peak, LO) == ("BEHIND", [])
    assert S.decide([], DOWN, .1, peak, m) == ("UNRESOLVED", ["raw score behind; may be bias, not skill"])


def test_the_matched_range_alone_never_makes_a_verdict():
    d = {"low": -.1, "high": .1, "without_block": [.1]}
    assert S.decide([], d, .1, OK, HI) == ("UNRESOLVED", ["the range includes 0"])
    assert S.decide(["x"], UP, .1, OK, MID) == ("UNRESOLVED", ["x", "raw score ahead; may be bias, not skill"])


def test_a_drier_lean_wins_raw_but_not_matched():
    """Invented: both sources rank the windows identically, the benchmark reads half as much again."""
    rng = np.random.default_rng(4)
    ws = [{"obs": float(x), "ours": float(x), "bench": float(x) * 1.6, "day": i // 10} for i, x in enumerate(rng.gamma(1.5, 6, 800))]
    raw, m = S.range_of(ws, 15, .9, P), S.matched_of(ws, 15, .9, P)
    assert raw["low"] > 0 and m["low"] == m["high"] == 0.0
    assert S.decide([], raw, .1, OK, m)[0] == "UNRESOLVED"


def test_both_results_are_in_the_sealed_report(tmp_path):
    res = run_look(tmp_path, season(tmp_path, paid_err=.6))
    s = res["headline"][0]
    assert s["bias_matched"]["low"] > 0 and s["csi_ours_minus_benchmark"]["low"] > 0 and s["verdict_without_bias_check"] == "AHEAD"
    assert "Bias-matched CSI: ours" in next((tmp_path / "sealed").glob("*.md")).read_text()


# ---------------------------------------------------------------- independence
def test_overlapping_windows_and_shared_stations_count_once():
    ev = [{"station": s, "start": FIRST + timedelta(i)} for i in range(9) for s in ("a", "a", "b")]
    assert S.independent_events(ev) == 6   # 9 start days are 3 separate windows, at 2 stations


def test_t_quantile_matches_tables():
    assert S.t_quantile(.95, 18) == pytest.approx(1.734, abs=.001) and S.t_quantile(.99, 8) == pytest.approx(2.896, abs=.001)


def test_range_is_reproducible_and_treats_a_block_as_one_unit():
    rng = np.random.default_rng(3)
    o = rng.random(700) < .4
    f, g = o ^ (rng.random(700) < .1), o ^ (rng.random(700) < .1)
    b = np.repeat(np.arange(70), 10)
    d = S.csi_difference(f, g, o, b, .9, P)
    assert d == S.csi_difference(f, g, o, b, .9, P)
    twice = S.csi_difference(*(np.tile(x, 2) for x in (f, g, o, b)), .9, P)   # copying every row adds no information
    assert (twice["low"], twice["high"]) == pytest.approx((d["low"], d["high"]))
    assert d["low"] < d["diff"] < d["high"]


# ---------------------------------------------------------------- verdicts, end to end
def test_clear_lead_is_ahead_and_its_mirror_is_behind(tmp_path):
    res = run_look(tmp_path / "a", season(tmp_path / "a", paid_err=.6))
    assert res["verdict"] == "AHEAD" and res["headline"][0]["matched"]["ours"]["csi"] == 1.0
    assert run_look(tmp_path / "b", season(tmp_path / "b", ours_err=.6))["verdict"] == "BEHIND"


def test_equal_sources_are_unresolved(tmp_path):
    assert run_look(tmp_path, season(tmp_path, ours_err=.3, paid_err=.3))["verdict"] == "UNRESOLVED"


def test_a_benchmark_missing_too_often_is_unresolved_even_with_a_clear_lead(tmp_path):
    s = run_look(tmp_path, season(tmp_path, paid_err=.6, drop_paid=.35))["headline"][0]
    assert s["verdict"] == "UNRESOLVED" and "benchmark missing from too many windows" in s["why"]


def test_versions_are_pooled_and_shown_apart(tmp_path):
    s = run_look(tmp_path, season(tmp_path, paid_err=.6, version=lambda d: "v2" if d > date(2027, 1, 26) else "v1"))["headline"][0]
    assert s["verdict"] == "AHEAD" and set(s["by_version"]) == {"v1", "v2"} and s["sample"]["independent_events_latest_version"] < 40
    assert set(s["before_after"]) == {"before 2026-12-12", "from 2026-12-12"} and "British Columbia" in s["by_region"]


@pytest.mark.parametrize("name", list(OK))
@pytest.mark.parametrize("value", [-.01, 0, None])
def test_ahead_needs_every_check(name, value):
    assert S.decide([], UP, .01, OK, HI) == ("AHEAD", [])
    assert S.decide([], UP, .01, {**OK, name: value}, HI)[0] == "UNRESOLVED"


def test_ahead_needs_the_light_snow_guard_and_more_than_one_block():
    assert S.decide([], UP, -.001, OK, HI)[0] == S.decide([], UP, None, OK, HI)[0] == "UNRESOLVED"
    assert S.decide([], {**UP, "without_block": [.1, -.01]}, .01, OK, HI)[0] == "UNRESOLVED"


def test_behind_needs_only_the_peak_truth_to_agree():
    assert S.decide([], DOWN, .1, {**OK, "peak truth": -.1}, LO) == ("BEHIND", [])
    assert S.decide([], DOWN, .1, OK, LO)[0] == "UNRESOLVED"


def test_range_is_never_narrower_than_the_plans_three_day_blocks():
    rng = np.random.default_rng(5)
    for _ in range(5):
        o, day = rng.random(900) < .3, np.repeat(np.arange(60), 15)
        d = S.csi_difference(o ^ (rng.random(900) < .1), o ^ (rng.random(900) < .1), o, day, .9, P)
        assert d["low"] <= d["three_day_blocks"][0] and d["high"] >= d["three_day_blocks"][1]


def test_30_cm_can_block_a_win_but_not_hide_a_loss():
    both = lambda a, b, raw30=None: S.overall({"15": a, "30": b}, {"15": a, "30": raw30 or b}, P)
    assert both("AHEAD", "BEHIND") == "UNRESOLVED"
    assert both("AHEAD", "UNRESOLVED", raw30="BEHIND") == "UNRESOLVED"   # 30 cm BEHIND but for the bias check
    assert both("AHEAD", "UNRESOLVED") == "AHEAD"
    assert both("UNRESOLVED", "AHEAD") == "UNRESOLVED"
    assert both("BEHIND", "AHEAD") == "BEHIND"


def test_second_look_and_water_table(tmp_path):
    res = run_look(tmp_path, season(tmp_path, last=date(2027, 4, 12), paid_err=.6), look=2, now=LOOK2)
    assert res["verdict"] == "AHEAD" and res["headline"][0]["confidence"] == .9 and res["close"] == "pending, not evaluated"
    w = res["daily_water"]
    assert [x["lead"] for x in w[::3]] == list(range(1, 11)) and w[1]["alone"]["csi"] == 1.0 and w[1]["alone"]["brier"] == 0.0
    assert w[-1]["alone"]["n"] == 0 and w[-1]["alone"]["csi"] is None     # these fixtures stop at day 6: no rows, not a score of 0
    s = {(x["lead"], x["threshold"]): x for x in res["daily_snow"]}
    assert s[(5, 15)]["head_to_head"] and s[(6, 15)]["head_to_head"] is None and not s[(6, 15)]["shown"]


def test_public_water_models_are_judged_on_the_same_resort_days():
    w = lambda r, v: {"resort": r, "start": FIRST, "ours_water": v, "obs_water": 12.0}
    by = {k: [w("x", 12.0), w("y", 0.0)] if k == 1 else [] for k in range(1, 11)}
    a = next(x for x in S.daily_water(by, [("m", 1, "x", FIRST, 0.0)], P) if x["lead"] == 1 and x["threshold"] == 10)
    assert a["alone"]["n"] == 2 and a["public"]["m"]["ours"]["n"] == 1 and a["public"]["m"]["diff"] == 1.0


# ---------------------------------------------------------------- what the public log can show
def test_counts_mode_never_holds_a_forecast_value(tmp_path, capsys):
    args = season(tmp_path, last=date(2026, 12, 20), paid_err=.6)
    iss = S.load_issues(tmp_path / "exp", P, presence_only=True)
    assert {v[0] for i in iss["ours"] + iss["benchmark"] for d in i.daily.values() for v in d.values()} == {0.0}
    assert {v for i in iss["benchmark"] for d in i.periods.values() for v in d.values()} == {0.0}
    assert S.main(["counts", *args], now=datetime(2026, 12, 22, 12, tzinfo=UTC)) == 0
    assert "Not enough yet" in capsys.readouterr().out


def test_public_output_is_the_same_whoever_is_ahead(tmp_path, capsys):
    texts = []
    for name, kw in (("a", {"paid_err": .6}), ("b", {"ours_err": .6})):
        run_look(tmp_path / name, season(tmp_path / name, **kw))
        texts.append(capsys.readouterr().out)
    assert texts[0] == texts[1]
    assert not any(w in texts[0] for w in ("AHEAD", "BEHIND", "UNRESOLVED", "CSI"))


def test_counts_fails_loudly_when_nothing_pairs(tmp_path):
    with pytest.raises(SystemExit):
        S.main(["counts", *season(tmp_path, last=date(2026, 12, 12), drop_paid=1.0)], now=datetime(2026, 12, 14, tzinfo=UTC))


def test_parquet_truth_reads_only_strict_mid_station_columns(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    f = tmp_path / "pairs.parquet"
    duckdb.connect().execute(f"""COPY (SELECT * FROM (VALUES
      ('x', DATE '2026-12-02', 'a', 'snotel', 6.0, 5.0, 4.0, 'mid', 'strict', 99.0), ('x', DATE '2026-12-02', 'a', 'snotel', 6.0, 5.0, 4.0, 'mid', 'strict', 1.0),
      ('y', DATE '2026-12-02', 'a', 'snotel', 6.0, 5.0, 4.0, 'mid', 'loose', 1.0), ('x', DATE '2026-11-30', 'a', 'snotel', 6.0, 5.0, 4.0, 'mid', 'strict', 1.0))
      t(resort_id, local_date, station_id, truth_source, obs_depth_gain_cm, obs_depth_peak_gain_cm, obs_swe_gain_mm, tier, pair_quality, fc_amount)) TO '{f}' (FORMAT parquet)""")
    assert S.load_truth(f, "2026-12-01") == [{"resort_id": "x", "local_date": "2026-12-02", "station_id": "a", "truth_source": "snotel", "depth_cm": 6.0, "peak_cm": 5.0, "swe_mm": 4.0}]


def test_numbers_are_finite_or_null(tmp_path):
    json.dumps(run_look(tmp_path, season(tmp_path, paid_err=.6)), allow_nan=False)
    assert S.div(1, 0) is None and math.isclose(S.div(1, 4), .25)


def test_reads_what_the_exporter_writes(tmp_path):
    """Contract with export_git.py, through a made-up repository."""
    import export_git as ex
    from test_export_git import commit, git
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    commit(repo, {"src/data/resorts.json": {"resorts": [{"id": R["id"], "tz": R["tz"]}]}, "public/blend.json": {"w": 1},
                  "public/slr.json": {"a": 11}, "public/flags.json": {"forecast.x": "on"}}, "2026-11-30T09:00:00Z")
    day = lambda k: str(DEC + timedelta(k))
    commit(repo, {"public/blend-forecast.json": {"generatedAt": "2026-11-30T18:30:00Z", "fetchedAt": "2026-11-30T18:00:00Z", "version": "blend-v1",
           "refitCutoff": None, "bands": None, "modelRuns": {}, "resorts": {R["id"]: {"days": [
               {"date": day(k), "lead": k, "water": 5.0, "snow": 6.0, "t": -5, "models": 3} for k in range(8)]}}}}, "2026-11-30T18:35:00Z")
    commit(repo, {"public/forecast.json": {"generatedAt": "2026-11-30T21:10:00Z", "source": "snow-forecast.com", "tier": "mid", "resorts": [
        {"id": R["id"], "slugs": ["A"], "elevation": {"mid": 2500}, "days": [{"date": day(k), "snow": 8, "tempMax": 0, "tempMin": -5, "windMax": 10,
         "periods": [{"name": "am", "snow": 2}, {"name": "pm", "snow": 2}, {"name": "night", "snow": 4}]} for k in range(6)]}]}}, "2026-11-30T21:15:00Z")
    ex.export(repo, tmp_path / "exp")
    add_scrapes(tmp_path / "exp")
    iss = S.load_issues(tmp_path / "exp", P, False)
    t = [{"resort_id": R["id"], "local_date": day(k), "station_id": "a", "truth_source": "snotel", "depth_cm": 6.0, "peak_cm": 6.0, "swe_mm": 6.0} for k in (1, 2, 3)]
    w, = S.build_windows(iss, S.index_truth(t), RESORTS, P, date(2026, 12, 3), 1, 3)
    assert (w["ours"], w["ours_water"], w["bench"], w["bench_own"]) == (18.0, 15.0, 24.0, 24.0) and w["version"]


def test_hourly_reader_keeps_the_newest_fetch_and_checks_units(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    f = tmp_path / "source=snotel" / "month=2026-12" / "a.parquet"
    f.parent.mkdir(parents=True)

    def put(unit):
        duckdb.connect().execute(f"""COPY (SELECT 'a' AS station_id, 'observation' AS kind, 'hourly' AS period_label, 'snow_depth' AS variable, '{unit}' AS unit,
          TIMESTAMPTZ '2026-12-02 13:00:00+00' AS valid_start, v AS value, TIMESTAMPTZ '2026-12-02 14:00:00+00' + to_hours(v) AS fetched_at
          FROM (VALUES (1), (2)) x(v)) TO '{f}' (FORMAT parquet)""")
    put("cm")
    assert S.load_hourly(tmp_path, "2026-12-01") == [("a", datetime(2026, 12, 2, 13, tzinfo=UTC), 2.0)]
    put("in")
    with pytest.raises(SystemExit):
        S.load_hourly(tmp_path, "2026-12-01")


def test_public_water_reader_never_returns_a_paid_row(tmp_path):
    duckdb = pytest.importorskip("duckdb")
    f = tmp_path / "pairs.parquet"
    duckdb.connect().execute(f"""COPY (SELECT *, 'liquid' AS space, 'mid' AS tier, 'strict' AS pair_quality, 1 AS lead_day, 'x' AS resort_id, DATE '2026-12-02' AS local_date
      FROM (VALUES ('open-meteo-previous-runs', false, 'open-meteo-previous-runs:gfs', 3.0), ('snow-forecast', true, 'snow-forecast', 9.0),
                   ('open-meteo-previous-runs', true, 'mislabelled', 9.0)) t(source, paid, source_label, fc_amount)) TO '{f}' (FORMAT parquet)""")
    assert S.load_public_water(f, P) == [("open-meteo-previous-runs:gfs", 1, "x", date(2026, 12, 2), 3.0)]
