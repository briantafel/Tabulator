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
        for m in p.truth_months(RULES):
            k = sid.split(":")[1]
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
    for path, text in moved:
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
    assert saved["lines"] == lines and saved["rules_sha256"] == SHA and saved["inputs_sha256"] and saved["commit"]
    result = p.judge(store, tmp_path / "j1", said.append, self_test=PASSES)
    assert result["sources"]["hrrr"]["verdict"] == "PASS", result["sources"]["hrrr"]["why"]
    assert abs(result["sources"]["hrrr"]["multiplier"] - 1.5) < 0.15
    assert set(result["sources"]["hrrr"]["tables"]) == {"as_issued", "fitted", "same_calls"}
    assert result["hrrr_minus_nbm"]["rows"] > 500 and "each judging winter" in result["diagnostics"]["hrrr"]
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
