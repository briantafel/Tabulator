"""The past-winter wind test's reader, records and refusals, on a made-up archive in a folder. No network, no real data."""
from __future__ import annotations

import json
from datetime import datetime, timedelta

import duckdb
import numpy as np
import pytest

import wind_core as c
import past_winter as p
import wind_selftest as s

RULES = c.load_rules()
SHA = c.PREREG_SHA256
PASSES = lambda rules: {"ok": True, "exact": [], "statistical": []}


@pytest.fixture(autouse=True)
def on_main_branch(monkeypatch):
    """As if dispatched from main; the check itself is tested in test_on_main.py."""
    monkeypatch.setattr(p.on_main, "problem", lambda: None)


@pytest.mark.parametrize("run", [p.counts, p.judge])
def test_counts_and_judge_refuse_off_main_before_touching_the_bucket(monkeypatch, tmp_path, run):
    monkeypatch.setattr(p.on_main, "problem", lambda: "not on main")

    class NoBucket:
        def __getattr__(self, name):
            pytest.fail(f"bucket {name} before refusing")

    with pytest.raises(c.Refused, match="not on main"):
        run(NoBucket(), tmp_path, lambda x: None)


def test_ready_lists_names_only_and_says_which_month_is_missing():
    lacking = f"{p.TRUTH_PREFIX}2021-10-KC99.json"
    every = list(p.truth_keys(RULES).values())
    assert len(every) == 4 * (len(p.truth_months(RULES)) + len(p.may_months(RULES)))
    assert "2021-10" in p.truth_months(RULES) and f"{p.TRUTH_PREFIX}2025-05-K0CO.json" in every  # look-back month and May

    class NamesOnly:
        def __init__(self, keys):
            self.keys = keys

        def list(self, prefix):
            return [k for k in self.keys if k.startswith(prefix)]

        def __getattr__(self, name):
            pytest.fail(f"ready used bucket {name}")

    said: list[str] = []
    assert p.ready(NamesOnly(every), said.append) == [] and "iem:KC99 2021-10: present" in said
    said.clear()
    assert p.ready(NamesOnly([k for k in every if k != lacking]), said.append) == ["iem:KC99 2021-10"]
    assert "iem:KC99 2021-10: missing" in said and sum(x.endswith(": present") for x in said) == len(every) - 1
    may = f"{p.TRUTH_PREFIX}2022-05-KCCU.json"
    assert p.ready(NamesOnly([k for k in every if k != may]), said.append) == ["iem:KCCU 2022-05"]


def test_every_exact_check_of_the_rules():
    out = s.exact(RULES)
    assert len(out) == len(RULES["self_test"]["exact_cases"]) and [x for x in out if not x["ok"]] == []


def test_the_statistical_cases_in_short():
    """A smoke run of the two clear cases; the full 300-replicate run is the workflow's self-test and judge's first step."""
    out = s.statistical(RULES, replicates=12, only=["strong, HRRR shape", "no skill, HRRR shape", "too few events"])
    assert len(out) == 4 and all(x["ok"] for x in out), out


def test_an_expectation_the_code_does_not_know_stops():
    with pytest.raises(c.Stop):
        s.limits_hold("PASS share at most 0.5", {}, None, 0)


def test_the_verdict_needs_every_condition():
    up, down, none = {"low": 0.1, "high": 0.3}, {"low": -0.3, "high": -0.1}, {"low": None, "high": None}
    d = lambda a, b, ratio=1.0, same=True, bad=(): c.decide(RULES, list(bad), ratio, {"persistence": a, "random": b}, same)
    assert d(up, up)[0] == "PASS"
    assert d(up, up, same=False)[0] == "UNRESOLVED" and d(up, {"low": 0.0, "high": 0.2})[0] == "UNRESOLVED"
    assert d(up, down)[0] == "FAIL" and d(up, none)[0] == "UNRESOLVED" and d(down, none)[0] == "UNRESOLVED"
    assert d(up, up, bad=["short"])[0] == "UNRESOLVED"
    assert "only the calls limit fails" in " ".join(d(up, up, ratio=1.6)[1])


def test_load_rules_refuses_an_edited_file(tmp_path):
    f = tmp_path / "prereg.json"
    f.write_bytes(c.PREREG.read_bytes() + b" ")
    with pytest.raises(c.Refused, match="not the pinned"):
        c.load_rules(f)
    with pytest.raises(c.Refused, match="not here"):
        c.load_rules(tmp_path / "none.json")


# ---------------------------------------------------------------- a made-up archive
def parquet(path, rows: list[dict], types: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    src = path.with_suffix(".ndjson")
    src.write_text("".join(json.dumps(r) + "\n" for r in rows))
    cols = "{" + ", ".join(f"'{k}': '{v}'" for k, v in types.items()) + "}"
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute(f"COPY (SELECT * FROM read_json('{src}', format = 'newline_delimited', columns = {cols})) TO '{path}' (FORMAT parquet)")
    src.unlink()


TYPES = {"source": "VARCHAR", "kind": "VARCHAR", "model": "VARCHAR", "station_id": "VARCHAR", "variable": "VARCHAR",
         "issued_at": "TIMESTAMPTZ", "valid_end": "TIMESTAMPTZ", "period_label": "VARCHAR", "value": "DOUBLE",
         "fetched_at": "TIMESTAMPTZ", "run_id": "VARCHAR"}
ZONE = c.tz(RULES)
FETCHED = "2026-12-30T00:00:00+00:00"


@pytest.fixture(scope="module")
def archive(tmp_path_factory):
    """Every run of the rules marked and held, every station-month of observations; a third of days windy at random."""
    root = tmp_path_factory.mktemp("bucket")
    rng = np.random.default_rng(5)
    stations = c.pool(RULES)
    first = {w.name: w.first for w in p.all_winters(RULES)}
    wind: dict[tuple, float] = {}
    months: dict[str, list] = {}
    for name, start in first.items():
        end = next(w.last for w in p.all_winters(RULES) if w.name == name)
        d = start - timedelta(days=31)
        while d <= end:
            for si, sid in enumerate(stations):
                x = wind[(sid, d)] = float(rng.standard_normal())
                for i in range(1, 25):
                    local = datetime(d.year, d.month, d.day, 8, tzinfo=ZONE) + timedelta(minutes=20 * i)
                    gust = 72.4 * float(np.exp(0.35 * (x - 0.9))) + 0.01 * (i % 5)
                    base = {"source": "wind-obs", "kind": "observation", "model": "iem-asos", "station_id": sid,
                            "valid_end": local.astimezone(c.UTC).isoformat(), "period_label": "obs", "fetched_at": FETCHED, "run_id": "a"}
                    months.setdefault(f"{local.astimezone(c.UTC):%Y-%m}", []).extend([
                        {**base, "variable": "wind_speed_mean", "value": round(gust * 0.5 + 0.1 * (i % 3), 2)},
                        {**base, "variable": "wind_gust_max", "value": round(gust, 2)}])
            d += timedelta(days=1)
    for m, rows in months.items():
        parquet(root / f"archive/source=wind-obs/month={m}/a.parquet", rows, TYPES)
    done = root / "backfill/done"
    done.mkdir(parents=True)
    for sid in stations:
        k = sid.split(":")[1]
        for m in p.may_months(RULES):   # loaded and empty: a gap at the station
            (done / f"wind-iem-asos-{m}-{k}.json").write_text(json.dumps({"rows": 0, "to": "x", "station_id": sid}))
        for m in p.truth_months(RULES):
            (done / f"wind-iem-asos-{m}-{k}.json").write_text(json.dumps({"rows": 2, "to": "x", "station_id": sid}))
    fc: dict[str, list] = {}
    marks = root / "station-gust/done"
    marks.mkdir(parents=True)
    noise: dict[tuple, float] = {}   # one per model, run, station and lift day, so a day's instants agree
    for model, run in p.expected_runs(RULES):
        n = 0
        for h in RULES["sources"][model]["forecast_hours"]:
            t = run + timedelta(hours=h)
            for sid in stations:
                x = wind.get((sid, t.astimezone(ZONE).date()), 0.0)
                key = (model, run, sid, t.astimezone(ZONE).date())
                if key not in noise:
                    noise[key] = float(rng.standard_normal())
                y = 0.9 * x + 0.436 * noise[key]
                fc.setdefault(f"{run:%Y-%m}", []).append(
                    {"source": "station-gust", "kind": "forecast", "model": model, "station_id": sid, "variable": "gust_inst",
                     "issued_at": run.isoformat(), "valid_end": t.isoformat(), "period_label": "instant",
                     "value": round(48.28 * float(np.exp(0.35 * (y - 0.9))), 2), "fetched_at": FETCHED, "run_id": "a"})
                n += 1
        (marks / f"{model}-{run:%Y%m%d%H}.json").write_text(json.dumps({"rows": n, "prereg_sha256": SHA}))
    for m, rows in fc.items():
        parquet(root / f"archive/source=station-gust/month={m}/a.parquet", rows, TYPES)
    return root


@pytest.fixture
def bucket(archive):
    """The shared archive with an empty record; whatever a test moves or writes is put back."""
    moved = []
    yield p.Store(str(archive)), archive, moved
    for path, text in reversed(moved):   # one file may have been changed twice
        path.write_text(text) if text is not None else path.unlink()
    for f in sorted((archive / "wind").rglob("*"), reverse=True):
        f.unlink() if f.is_file() else f.rmdir()


def test_counts_then_one_official_run(bucket, tmp_path):
    store, root, _ = bucket
    said = []
    with pytest.raises(c.Refused, match="no finished counts run"):
        p.judge(store, tmp_path / "j0", said.append, self_test=PASSES)
    lines = p.counts(store, tmp_path / "c", said.append)
    text = "\n".join(said)
    assert "2021-22 iem:KCPW: in" in text and "forecast presence: hrrr day 1: 181 of 181" in text
    assert not __import__("re").search(r"\b(hits?|misses|miss|false alarms?|CSI|POD|FAR)\b", text)
    saved = json.loads((root / "wind/looks/past-winter/counts1/result.json").read_text())
    assert "from May files: " in saved["last_hours_of_30_april"] and lines[-1] == saved["last_hours_of_30_april"]
    assert saved["lines"] == lines and saved["rules_sha256"] == SHA and saved["inputs_sha256"] and saved["commit"]
    result = p.judge(store, tmp_path / "j1", said.append, self_test=PASSES)
    assert result["sources"]["hrrr"]["verdict"] == "PASS", result["sources"]["hrrr"]["why"]
    assert abs(result["sources"]["hrrr"]["multiplier"] - 1.5) < 0.15
    assert set(result["sources"]["hrrr"]["tables"]) == {"as_issued", "fitted", "same_calls"}
    assert result["hrrr_minus_nbm"]["rows"] > 500 and "each judging winter" in result["diagnostics"]["hrrr"]
    assert result["last_hours_of_30_april"] in said and "2026 " in result["last_hours_of_30_april"]
    assert looks(root, "run1/result.json")["last_hours_of_30_april"] == result["last_hours_of_30_april"]
    claim = json.loads((root / "wind/looks/past-winter/run1/claim.json").read_text())
    assert claim["self_test"]["ok"] and claim["rules_sha256"] == SHA and claim["inputs_sha256"]
    with pytest.raises(c.Refused, match="rerun is only to correct"):
        p.judge(store, tmp_path / "j2", said.append, self_test=PASSES)
    with pytest.raises(c.Refused, match="rerun is only to correct"):
        p.judge(store, tmp_path / "j3", said.append, reason="a documented fault", self_test=PASSES)
    p.judge(store, tmp_path / "j4", said.append, "a documented fault", "verifier 2027-01-01", self_test=PASSES)
    assert (root / "wind/looks/past-winter/run2/result.json").exists()


def test_a_failed_self_test_reads_nothing_and_takes_no_record(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)
    monkeypatch.setattr(p, "load_reports", lambda *a: pytest.fail("test data read after a failed self-test"))
    with pytest.raises(c.Refused, match="self-test"):
        p.judge(store, tmp_path / "j", lambda x: None, self_test=lambda r: {"ok": False})
    assert not (root / "wind/looks/past-winter/run1").exists()


def test_the_record_is_taken_before_anything_is_tallied(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket

    def die(*a):
        raise KeyboardInterrupt

    monkeypatch.setattr(p, "read_truth", die)
    with pytest.raises(KeyboardInterrupt):
        p.counts(store, tmp_path / "c", lambda x: None)
    assert (root / "wind/looks/past-winter/counts1/claim.json").exists()
    assert not (root / "wind/looks/past-winter/counts1/result.json").exists()


def test_counts_never_reads_a_forecast_value(bucket, tmp_path, monkeypatch):
    store, *_ = bucket
    real = p.query
    asked = []
    monkeypatch.setattr(p, "query", lambda files, cols, where, args: asked.append((cols, where)) or real(files, cols, where, args))
    p.counts(store, tmp_path / "c", lambda x: None)
    cols = next(cols for cols, where in asked if "station-gust" in where)
    assert "value" not in cols


def drop(bucket, rel):
    _, root, moved = bucket
    f = root / rel
    moved.append((f, f.read_text()))
    f.unlink()


def write(bucket, rel, body):
    _, root, moved = bucket
    f = root / rel
    moved.append((f, f.read_text() if f.exists() else None))
    f.write_text(json.dumps(body))


@pytest.mark.parametrize("spoil, why", [
    (lambda b: drop(b, "station-gust/done/nbm-2025010118.json"), "station pull is not complete"),
    (lambda b: write(b, "station-gust/done/nbm-2025010118.json", {"rows": 36, "prereg_sha256": "0" * 64}), "another rules file hash"),
    (lambda b: write(b, "station-gust/done/nbm-2025010118.json", {"rows": 36}), "another rules file hash"),
    (lambda b: write(b, "station-gust/done/nbm-2025010118.json", {"rows": 37, "prereg_sha256": SHA}), "does not hold what the pull"),
    (lambda b: drop(b, "backfill/done/wind-iem-asos-2022-01-KC99.json"), "observation load is not complete"),
    (lambda b: drop(b, "backfill/done/wind-iem-asos-2025-05-K0CO.json"), "observation load is not complete"),
    (lambda b: write(b, "backfill/done/wind-iem-asos-2022-01-KC99.json", {"rows": 2}), "whole month"),
])
def test_an_incomplete_archive_is_refused_before_any_record(bucket, tmp_path, spoil, why):
    store, root, _ = bucket
    spoil(bucket)
    # the last check needs the rows, so judge meets "no counts run" first
    for step in (p.counts,) if why == "does not hold what the pull" else (p.counts, p.judge):
        with pytest.raises(c.Refused, match=why):
            step(store, tmp_path / step.__name__, lambda x: None)
    assert not (root / "wind").exists() or not list((root / "wind").rglob("*.json"))


def test_the_command_line_refuses_without_a_bucket_and_prints_no_library_message(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("R2_BUCKET", raising=False)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    assert p.main([str(tmp_path), "counts"]) == 2 and "no bucket" in capsys.readouterr().out
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setenv("R2_ACCOUNT_ID", "a")

    def leak(*a):
        raise ValueError("gust 123.45")

    monkeypatch.setattr(p, "counts", leak)
    assert p.main([str(tmp_path), "counts"]) == 1
    out = capsys.readouterr()
    assert "123.45" not in out.out + out.err and "ValueError" in out.out
    assert p.main([str(tmp_path), "nonsense"]) == 2


def test_a_bulk_read_that_fails_or_comes_back_short_refuses(tmp_path, monkeypatch):
    monkeypatch.setenv("R2_ACCOUNT_ID", "a")
    store = p.Store("s3://b")
    done = lambda code: lambda *a, **k: p.subprocess.CompletedProcess([], code, "", "")
    for code, why in ((1, "failed"), (0, "partial")):
        monkeypatch.setattr(p.subprocess, "run", done(code))
        with pytest.raises(c.Refused, match=why):
            p.fetch(store, ["x/y.json"], tmp_path)


def looks(root, rel):
    return json.loads((root / "wind/looks/past-winter" / rel).read_text())


def test_counts_is_on_record_before_any_observation_is_read(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket

    def stop(*a):
        assert (root / "wind/looks/past-winter/counts1/started.json").exists()
        raise c.Stop("two observation rows with one fetch time differ in value")

    monkeypatch.setattr(p, "load_reports", stop)
    with pytest.raises(c.Stop):
        p.counts(store, tmp_path / "c", lambda x: None)
    got = looks(root, "counts1/stopped.json")
    assert "differ in value" in got["stopped"] and got["sources_affected"] == ["hrrr", "nbm"]
    assert got["last_hours_of_30_april"].startswith("not reached")
    with pytest.raises(c.Refused, match="no finished counts run"):   # a stopped counts run does not open judge
        p.judge(store, tmp_path / "j", lambda x: None, self_test=PASSES)


def test_a_stop_after_the_claim_is_recorded_and_a_rerun_prints_every_earlier_verdict(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    said: list[str] = []
    p.counts(store, tmp_path / "c", said.append)
    real = c.judge_source

    def half(rules, data):   # HRRR gets through, then a library fault whose message quotes a value
        if data.model == "nbm":
            raise ValueError("could not use 77.7")
        return real(rules, data)

    monkeypatch.setattr(c, "judge_source", half)
    with pytest.raises(ValueError):
        p.judge(store, tmp_path / "j1", said.append, self_test=PASSES)
    got = looks(root, "run1/stopped.json")
    assert got["sources_affected"] == ["hrrr", "nbm"] and "ValueError at " in got["stopped"] and "77.7" not in got["stopped"]
    monkeypatch.setattr(c, "judge_source", real)
    said.clear()
    p.judge(store, tmp_path / "j2", said.append, "a documented fault", "verifier 2027-01-01", self_test=PASSES)
    assert any(x.startswith("earlier official run 1: no verdict, stopped (ValueError at ") for x in said)
    said.clear()
    p.judge(store, tmp_path / "j3", said.append, "another documented fault", "verifier 2027-01-02", self_test=PASSES)
    assert any(x.startswith("earlier official run 2: hrrr PASS, nbm ") for x in said)
    assert any(x.startswith("hrrr: run 1 no verdict, stopped (ValueError at ") and " | run 2 PASS | this run 3 PASS" in x
               for x in said)
    assert [x["number"] for x in looks(root, "run3/result.json")["earlier_runs"]] == [1, 2]


def test_a_fit_cut_of_2_8_and_a_judging_cut_of_3_2_still_give_both_verdicts():
    """fit.limits (0.5 to 3) hold the fit-winter multiplier only; the matched-calls cut may fall outside them."""
    rng = np.random.default_rng(11)
    for model in ("hrrr", "nbm"):
        data = s.made_up(RULES, model, {str(x): 0.95 for x in RULES["sources"][model]["leads"]}, rng)
        true = RULES["self_test"]["generator"]["true_multiplier"]
        for w, wi in enumerate(data.winters):
            data.f[:, w] *= true / (2.8 if wi.role == "fit" else 3.2)
        res = c.judge_source(RULES, data)
        assert res["verdict"] in ("PASS", "FAIL", "UNRESOLVED") and 2.6 < res["multiplier"] <= 3.0, res
        assert res["tables"]["same_calls"]["multiplier"] > 3.0
    rows, _ = c.samples(RULES, data, "judge")
    with pytest.raises(c.Stop, match="multiplier outside"):   # the same cut as a fit would still stop
        c.fit(RULES, rows["f"], rows["o"])


def test_no_matched_calls_cut_takes_a_pass_away_and_stops_nothing(monkeypatch):
    rng = np.random.default_rng(12)
    data = s.made_up(RULES, "hrrr", {"1": 0.95}, rng)
    assert c.judge_source(RULES, data)["verdict"] == "PASS"
    real, calls = c.cut_multiplier, []

    def second_has_none(*a):
        calls.append(1)
        if len(calls) == 2:
            raise c.Stop("every forecast value of the fit is the same: no cut")
        return real(*a)

    monkeypatch.setattr(c, "cut_multiplier", second_has_none)
    res = c.judge_source(RULES, data)
    assert res["verdict"] == "UNRESOLVED" and res["tables"]["same_calls"]["multiplier"] is None


def test_only_the_last_six_utc_hours_of_30_april_are_read_from_may(tmp_path):
    base = {"source": "wind-obs", "kind": "observation", "model": "iem-asos", "station_id": "iem:KCCU",
            "variable": "wind_speed_mean", "value": 10.0, "period_label": "obs", "fetched_at": FETCHED, "run_id": "a"}
    at = lambda t: {**base, "valid_end": t}
    bucket_dir = tmp_path / "bucket"
    parquet(bucket_dir / "archive/source=wind-obs/month=2022-04/a.parquet", [at("2022-04-30T20:00:00+00:00")], TYPES)
    parquet(bucket_dir / "archive/source=wind-obs/month=2022-05/a.parquet",
            [at(f"2022-05-{t}:00+00:00") for t in ("01T00:00", "01T05:59", "01T06:00", "01T18:00", "02T03:00")], TYPES)
    may: dict = {}
    got = p.load_reports(RULES, p.Store(str(bucket_dir)), tmp_path / "w", {}, {}, may)["iem:KCCU"]
    assert [f"{r[0]:%m-%d %H:%M}" for r in got] == ["04-30 20:00", "05-01 00:00", "05-01 05:59"]
    assert may == {"2022-05": ["iem:KCCU"], "2023-05": [], "2024-05": [], "2025-05": [], "2026-05": []}
    assert p.may_statement(may, c.pool(RULES)) == (
        "The last six UTC hours of 30 April, from May files: 2022 read, no report in those hours at iem:KCPW, iem:K0CO, iem:KC99; "
        + "; ".join(f"{y} no report in those hours at any station" for y in range(2023, 2027)))


def test_the_observed_gust_diagnostic_leaves_out_iced_and_below_mean_reports():
    t = s.at(RULES, "2025-01-10", "08:20")
    reports = s.series(t, 3, 0.0)                                          # a stopped anemometer: iced
    reports[2] = (reports[2][0], 0.0, 0.0, None)
    late = t + timedelta(hours=4)
    reports += [(late, 50.0, 90.0, None), (late + timedelta(minutes=20), 99.0, 95.0, None)]   # the second: gust below mean
    reports[0] = (reports[0][0], 0.0, None, None)
    read = c.Read(RULES, reports, c.Winter("x", datetime(2025, 1, 10).date(), 1, "judge"))
    assert read.gust_max[0] == 90.0 and read.ice["zero"]["reports"] == 10
    line = next(x for x in p.counts_lines(RULES, {("iem:KCCU", "x"): read}, {}) if "lost to ice" in x)
    assert "10 lift-hour reports" in line


def test_verdicts_are_on_record_before_any_diagnostic_and_a_failed_one_changes_nothing(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)
    seen = []

    def crash(*a):
        seen.append(looks(root, "run1/result.json")["sources"]["hrrr"]["verdict"])
        raise ZeroDivisionError("could not use 77.7")

    monkeypatch.setattr(c, "diagnostics", crash)
    monkeypatch.setattr(c, "between_sources", crash)
    said: list[str] = []
    result = p.judge(store, tmp_path / "j", said.append, self_test=PASSES)
    assert seen == ["PASS"] * 3 and result["sources"]["hrrr"]["verdict"] == "PASS"
    saved = looks(root, "run1/diagnostics.json")
    for got in (saved["diagnostics"]["hrrr"], saved["diagnostics"]["nbm"], saved["hrrr_minus_nbm"]):
        assert got["diagnostic failed"].startswith("ZeroDivisionError at ") and "77.7" not in got["diagnostic failed"]
    assert any(x.startswith("diagnostic failed: hrrr: ZeroDivisionError") for x in said)
    assert looks(root, "run1/result.json")["sources"] == json.loads(json.dumps(result["sources"], default=str))
    assert not (root / "wind/looks/past-winter/run1/stopped.json").exists()


def test_a_job_killed_in_the_diagnostics_keeps_its_verdicts(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)

    def killed(*a):
        raise KeyboardInterrupt

    monkeypatch.setattr(c, "diagnostics", killed)
    with pytest.raises(KeyboardInterrupt):
        p.judge(store, tmp_path / "j", lambda x: None, self_test=PASSES)
    assert p.records(store, "run")[0]["finished"]
    with pytest.raises(c.Refused, match="verdicts are already written"):
        p.close_stopped(store, lambda x: None, "no error found", "verifier 1")


def killed_run(store, root, tmp_path, monkeypatch):
    """A claim and nothing else, as a job killed by its time limit leaves it."""
    p.counts(store, tmp_path / "c", lambda x: None)
    real_record, real_judge = p.record, c.judge_source

    def die(*a):
        raise KeyboardInterrupt

    monkeypatch.setattr(c, "judge_source", die)
    monkeypatch.setattr(p, "record", lambda st, kind, n, name, body: None if name == "stopped.json"
                        else real_record(st, kind, n, name, body))
    with pytest.raises(KeyboardInterrupt):
        p.judge(store, tmp_path / "j", lambda x: None, self_test=PASSES)
    monkeypatch.setattr(p, "record", real_record)
    monkeypatch.setattr(c, "judge_source", real_judge)
    assert sorted(f.name for f in (root / "wind/looks/past-winter/run1").iterdir()) == ["claim.json"]


def test_a_run_that_never_finished_blocks_a_plain_run_and_can_be_closed_once(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    killed_run(store, root, tmp_path, monkeypatch)
    said: list[str] = []
    with pytest.raises(c.Refused, match="(?s)use close-stopped.*earlier official run 1: started, never finished, reason unknown"):
        p.judge(store, tmp_path / "j2", said.append, self_test=PASSES)
    assert said[-1].startswith("This attempt ended before its record was made: nothing was scored")
    said.clear()
    p.counts(store, tmp_path / "c2", said.append)
    assert "earlier official run 1: started, never finished, reason unknown" in said
    for reason, ref in (("", "verifier 1"), ("no error found", " ")):
        with pytest.raises(c.Refused, match="needs --rerun-reason"):
            p.close_stopped(store, said.append, reason, ref)
    for name in ("read_truth", "load_reports", "load_forecast"):
        monkeypatch.setattr(p, name, lambda *a, **k: pytest.fail("close-stopped read data"))
    monkeypatch.setattr(c, "judge_source", lambda *a: pytest.fail("close-stopped scored"))
    said.clear()
    p.close_stopped(store, said.append, "no error found", "verifier 1")
    closed = looks(root, "run1/closed.json")
    assert {m: r["verdict"] for m, r in closed["sources"].items()} == {"hrrr": "UNRESOLVED", "nbm": "UNRESOLVED"}
    assert closed["closed"] == {"reason": "no error found", "verifier_ref": "verifier 1"}
    assert "from May files" in closed["last_hours_of_30_april"]
    assert said[0].startswith("earlier official run 1: closed as UNRESOLVED for hrrr, nbm")
    assert said[0].endswith("Before that: started, never finished, reason unknown")
    with pytest.raises(c.Refused, match="already closed"):
        p.close_stopped(store, said.append, "again", "verifier 2")
    with pytest.raises(c.Refused, match="rerun is only to correct"):
        p.judge(store, tmp_path / "j3", said.append, self_test=PASSES)


def test_the_rerun_route_after_a_run_that_never_finished(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    killed_run(store, root, tmp_path, monkeypatch)
    said: list[str] = []
    result = p.judge(store, tmp_path / "j2", said.append, "a documented fault", "verifier 1", self_test=PASSES)
    assert "earlier official run 1: started, never finished, reason unknown" in said
    assert any(x.startswith("hrrr: run 1 started, never finished, reason unknown | this run 2 PASS") for x in said)
    assert result["earlier_runs"][0]["state"] == "started, never finished, reason unknown"
    with pytest.raises(c.Refused, match="verdicts are already written"):
        p.close_stopped(store, said.append, "no error found", "verifier 2")


def test_close_stopped_refuses_off_main_and_with_nothing_to_close(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    with pytest.raises(c.Refused, match="nothing to close"):
        p.close_stopped(store, lambda x: None, "r", "v")
    monkeypatch.setattr(p.on_main, "problem", lambda: "not on main")
    with pytest.raises(c.Refused, match="not on main"):
        p.close_stopped(store, lambda x: None, "r", "v")
    assert not (root / "wind").exists() or not list((root / "wind").rglob("*.json"))


def test_a_stop_before_the_claim_leaves_no_record_and_says_so(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket

    def stop(*a, **k):
        raise c.Stop("two forecast rows with one key and fetch time differ in value")

    said: list[str] = []
    monkeypatch.setattr(p, "load_forecast", stop)
    with pytest.raises(c.Stop):
        p.counts(store, tmp_path / "c0", said.append)
    assert said[-1].startswith("This attempt ended before its record was made: nothing was tallied")
    assert not (root / "wind").exists() or not list((root / "wind").rglob("*.json"))
    monkeypatch.undo()
    monkeypatch.setattr(p.on_main, "problem", lambda: None)
    p.counts(store, tmp_path / "c", said.append)
    monkeypatch.setattr(p, "load_reports", stop)
    with pytest.raises(c.Stop):
        p.judge(store, tmp_path / "j", said.append, self_test=PASSES)
    assert said[-1].startswith("This attempt ended before its record was made: nothing was scored")
    assert not (root / "wind/looks/past-winter/run1").exists()


def test_a_may_marked_with_rows_must_be_readable_but_an_empty_one_or_late_rows_only_are_fine(bucket, tmp_path):
    store, root, moved = bucket
    marked = {("iem:KCCU", "2025-05"): 3}
    base = {"source": "wind-obs", "kind": "observation", "model": "iem-asos", "station_id": "iem:KCCU",
            "variable": "wind_speed_mean", "value": 10.0, "period_label": "obs", "fetched_at": FETCHED, "run_id": "a"}
    folder = tmp_path / "bucket"
    with_months = lambda: p.load_reports(RULES, p.Store(str(folder)), tmp_path / "w", marked, {}, {})
    parquet(folder / "archive/source=wind-obs/month=2025-04/a.parquet", [{**base, "valid_end": "2025-04-30T20:00:00+00:00"}], TYPES)
    with pytest.raises(c.Refused, match="marked with rows but none can be read"):
        with_months()
    parquet(folder / "archive/source=wind-obs/month=2025-05/a.parquet", [{**base, "valid_end": "2025-05-20T12:00:00+00:00"}], TYPES)
    assert [f"{r[0]:%m-%d}" for r in with_months()["iem:KCCU"]] == ["04-30"]   # readable; nothing late is used
    marked[("iem:K0CO", "2025-05")] = 0                                        # loaded and empty: a station gap
    with_months()


@pytest.mark.parametrize("earlier_finished", [False, True])
def test_a_stopped_run_or_rerun_leaves_no_verdict_until_closed(bucket, tmp_path, monkeypatch, earlier_finished):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)
    said: list[str] = []
    extra = ()
    if earlier_finished:
        p.judge(store, tmp_path / "j0", said.append, self_test=PASSES)
        assert "Verdicts that count: those of run 1." in said
        extra = ("a documented fault", "verifier 1")
    n = 1 + earlier_finished
    real = c.judge_source

    def stop(*a):
        raise c.Stop("multiplier outside 0.5 to 3.0")

    monkeypatch.setattr(c, "judge_source", stop)
    with pytest.raises(c.Stop):
        p.judge(store, tmp_path / "j1", said.append, *extra, self_test=PASSES)
    monkeypatch.setattr(c, "judge_source", real)
    assert said[-1].startswith(f"Official run {n} stopped before its verdicts were written. No verdict counts.")
    said.clear()
    p.counts(store, tmp_path / "c2", said.append)
    assert any(x.startswith(f"No verdict counts: run {n} no verdict, stopped") for x in said)
    assert not any(x.startswith("Verdicts that count") for x in said)
    with pytest.raises(c.Refused, match=f"(?s)use close-stopped.*No verdict counts: run {n}"):
        p.judge(store, tmp_path / "j2", said.append, self_test=PASSES)
    said.clear()
    p.close_stopped(store, said.append, "no error found", "verifier 2")
    assert f"Verdicts that count: run {n}, closed as UNRESOLVED for both sources." in said
    assert (root / f"wind/looks/past-winter/run{n}/closed.json").exists()


def test_a_stop_before_the_claim_after_counts_says_the_official_run_is_owed(bucket, tmp_path, monkeypatch):
    store, *_ = bucket
    said: list[str] = []
    failing = lambda r: {"ok": False}
    with pytest.raises(c.Refused):
        p.judge(store, tmp_path / "j0", said.append, self_test=failing)   # counts has not run: nothing is owed
    assert "owed" not in said[-1]
    p.counts(store, tmp_path / "c", lambda x: None)
    with pytest.raises(c.Refused, match="self-test"):
        p.judge(store, tmp_path / "j1", said.append, self_test=failing)
    assert said[-1].endswith("Counts has run, so the official run is still owed.")
    p.judge(store, tmp_path / "j2", said.append, self_test=PASSES)
    with pytest.raises(c.Refused, match="self-test"):
        p.judge(store, tmp_path / "j3", said.append, "a documented fault", "verifier 1", self_test=failing)
    assert said[-1].endswith("The rerun is still owed. So far: No verdict counts: run 1's verdicts are set aside until a rerun "
                             "finishes (reason: a documented fault; verifier: verifier 1).")


def old_marker(at, rows=2, month="2022-01"):
    return {"rows": rows, "month": month, "at": at, "station_id": "iem:KC99"}


def test_an_old_marker_counts_only_if_written_after_its_month_and_pre_layout_says_what_counts_would(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    rel = "backfill/done/wind-iem-asos-2022-01-KC99.json"
    monkeypatch.setattr(p, "query", lambda *a: pytest.fail("pre-layout opened an observation file"))
    for marker, state in ((old_marker("2026-12-23T01:00:00.000Z", 987654), "present"),
                          (old_marker("2022-01-15T00:00:00.000Z"), "not usable"), (None, "missing")):
        if marker is None:
            drop(bucket, rel)
        else:
            write(bucket, rel, marker)
        said: list[str] = []
        bad = p.pre_layout(store, tmp_path / state.replace(" ", "-"), said.append)
        assert f"iem:KC99 2022-01: {state}" in said and bad == ([] if state == "present" else ["iem:KC99 2022-01"])
        assert "987654" not in "\n".join(said) and not list((root / "wind").rglob("*.json"))
        assert said[-2].endswith("usable: yes" if state == "present" else "usable: no (iem:KC99 2022-01)")
        if state == "present":
            p.truth_markers(RULES, store, tmp_path / "t")
        else:
            with pytest.raises(c.Refused):
                p.truth_markers(RULES, store, tmp_path / f"t{len(said)}{state[0]}")
    monkeypatch.setattr(p.on_main, "problem", lambda: "not on main")
    with pytest.raises(c.Refused, match="not on main"):
        p.pre_layout(store, tmp_path / "x", said.append)


def test_counts_refuses_an_unreadable_month_before_any_record_and_without_reading_values(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    write(bucket, "backfill/done/wind-iem-asos-2025-05-K0CO.json", {"rows": 7, "to": "x"})
    real, asked = p.query, []
    monkeypatch.setattr(p, "query", lambda files, cols, where, args: asked.append((cols, where)) or real(files, cols, where, args))
    said: list[str] = []
    with pytest.raises(c.Refused, match="marked with rows but none can be read"):
        p.counts(store, tmp_path / "c", said.append)
    assert not (root / "wind").exists() or not list((root / "wind").rglob("*.json"))
    assert [cols for cols, where in asked if "wind-obs" in where] == ["DISTINCT station_id, strftime(valid_end, '%Y-%m')"]
    assert said[-1].startswith("This attempt ended before its record was made: nothing was tallied")


@pytest.mark.parametrize("killed", [False, True])
def test_a_stopped_counts_run_can_be_closed_as_unresolved(bucket, tmp_path, monkeypatch, killed):
    store, root, _ = bucket
    real_load, real_record = p.load_reports, p.record

    def stop(*a):
        if killed:
            raise KeyboardInterrupt
        raise c.Stop("two observation rows with one fetch time differ in value")

    monkeypatch.setattr(p, "load_reports", stop)
    if killed:
        monkeypatch.setattr(p, "record", lambda st, kind, n, name, body: None if name == "stopped.json"
                            else real_record(st, kind, n, name, body))
    said: list[str] = []
    with pytest.raises(KeyboardInterrupt if killed else c.Stop):
        p.counts(store, tmp_path / "c", said.append)
    assert "close-stopped records both sources as UNRESOLVED" in said[-1]
    monkeypatch.setattr(p, "load_reports", real_load)
    monkeypatch.setattr(p, "record", real_record)
    with pytest.raises(c.Refused, match="needs --rerun-reason"):
        p.close_stopped(store, said.append, "no error found", "")
    said.clear()
    p.close_stopped(store, said.append, "no error found", "verifier 1")
    closed = looks(root, "run1/closed.json")
    assert {m: r["verdict"] for m, r in closed["sources"].items()} == {"hrrr": "UNRESOLVED", "nbm": "UNRESOLVED"}
    why = "started, never finished, reason unknown" if killed else "no verdict, stopped (Stop: two observation rows"
    assert said[0].startswith("earlier official run 1: closed as UNRESOLVED") and f"Before that: counts run 1: {why}" in said[0]
    assert "Verdicts that count: run 1, closed as UNRESOLVED for both sources." in said
    with pytest.raises(c.Refused, match="already closed"):
        p.close_stopped(store, said.append, "again", "verifier 2")
    p.counts(store, tmp_path / "c2", lambda x: None)   # an error found later still needs the rerun route
    with pytest.raises(c.Refused, match="rerun is only to correct"):
        p.judge(store, tmp_path / "j", said.append, self_test=PASSES)


def test_nothing_to_close_after_a_counts_run_that_finished(bucket, tmp_path):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)
    with pytest.raises(c.Refused, match="nothing to close"):
        p.close_stopped(store, lambda x: None, "no error found", "verifier 1")
    assert not (root / "wind/looks/past-winter/run1").exists()


def test_asking_for_a_rerun_sets_the_finished_verdicts_aside_at_once(bucket, tmp_path, monkeypatch):
    store, root, _ = bucket
    p.counts(store, tmp_path / "c", lambda x: None)
    p.judge(store, tmp_path / "j1", lambda x: None, self_test=PASSES)
    said: list[str] = []
    with pytest.raises(c.Refused):   # a reason without the verifier's reference sets nothing aside
        p.judge(store, tmp_path / "j2", said.append, "a documented fault", "", self_test=PASSES)
    assert not (root / "wind/looks/past-winter/run1/set-aside.json").exists()
    said.clear()
    with pytest.raises(c.Refused, match="self-test"):
        p.judge(store, tmp_path / "j3", said.append, "a documented fault", "verifier 1", self_test=lambda r: {"ok": False})
    assert said[0] == "Run 1's verdicts are set aside until the rerun finishes. No verdict counts."
    said.clear()
    p.counts(store, tmp_path / "c2", said.append)   # it stays set aside in every later run's output
    assert any(x.startswith("No verdict counts: run 1's verdicts are set aside") for x in said)
    assert not any(x.startswith("Verdicts that count") for x in said)
    with pytest.raises(c.Refused, match="verdicts are already written"):
        p.close_stopped(store, said.append, "r", "v")
    said.clear()
    p.judge(store, tmp_path / "j4", said.append, "a documented fault", "verifier 1", self_test=PASSES)
    assert "Verdicts that count: those of run 2." in said
    assert any("set aside for a rerun: a documented fault" in x for x in said)
