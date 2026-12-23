"""Tests for rules A6 (R2 scrapes) and A7 (official looks are recorded; the latest finished run counts). Every value here is made up; a folder is the bucket."""
import gzip
import json
import shutil
import subprocess
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

import pytest

import export_r2 as R
import ledger
import score as S
from r2 import Store
from test_score import LOOK1, P, RESORTS, UTC, add_scrapes, season, write, z

duckdb = pytest.importorskip("duckdb")

CFG = {"combine": {"rule": "max"}, "resorts": [{"id": "one", "tz": "America/Denver", "slugs": ["A"]},
                                     {"id": "two", "tz": "America/Denver", "slugs": ["B", "C"]}]}
RUN = "2026-12-01T2145Z-11"
START = datetime(2026, 12, 1, 21, 45, tzinfo=UTC)


def parquet_rows(slug, rid, amounts, tier="mid"):
    """am, pm, night of 12-02 local (Denver is UTC-7)."""
    spans = {"am": (13, 19), "pm": (19, 25), "night": (25, 37)}
    day = datetime(2026, 12, 2, tzinfo=UTC)
    return [(rid, slug, day + timedelta(hours=spans[n][0]), day + timedelta(hours=spans[n][1]), n, v, "cm", 2500, "sf-archive-3", "forecast", tier, "snow")
            for n, v in amounts.items()]


FULL = {"am": 1.0, "pm": 2.0, "night": 3.0}
ROWS = parquet_rows("A", "one", FULL) + parquet_rows("B", "two", FULL) + parquet_rows("C", "two", {"am": 0.0, "pm": 0.0, "night": 9.0}) \
    + parquet_rows("A", "one", {"am": 50.0}, tier="top")


def bucket(tmp, run=RUN, rows=ROWS, record=True, parquet=True, ok=True, stated=None, seconds=600):
    root = tmp / "bucket"
    if parquet:
        f = root / "archive" / "source=snow-forecast" / f"month={run[:7]}" / f"{run}.parquet"
        f.parent.mkdir(parents=True, exist_ok=True)
        con = duckdb.connect()
        con.execute("SET TimeZone = 'UTC'")
        con.execute("""CREATE TABLE t (resort_id VARCHAR, station_id VARCHAR, valid_start TIMESTAMPTZ, valid_end TIMESTAMPTZ, period_label VARCHAR,
                       value DOUBLE, unit VARCHAR, elevation_m INTEGER, parser_version VARCHAR, kind VARCHAR, tier VARCHAR, variable VARCHAR)""")
        if rows:
            con.executemany("INSERT INTO t VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", rows)
        con.execute(f"COPY t TO '{f}' (FORMAT parquet)")
    if record:
        m = root / "runs" / f"{run}.json"
        m.parent.mkdir(parents=True, exist_ok=True)
        m.write_text(json.dumps({"runId": run, "fetchedAt": z(START), "sources": {"snow-forecast": {"ok": ok, "seconds": seconds, "rows": len(rows) if stated is None else stated}}}))
    return root


def git_export(tmp, issued="2026-12-01T21:10:00Z"):
    f = tmp / "out" / "issued" / "source=snow-forecast" / "paid.ndjson.gz"
    f.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(f, "wt") as fh:
        fh.write(json.dumps({"issued_at": issued}) + "\n")
    return tmp / "out"


def export(tmp, root, **kw):
    out = git_export(tmp, **kw)
    m = R.export(Store(str(root)), out, CFG, "2026-12-01")
    with gzip.open(out / R.OUT, "rt") as fh:
        return m, [json.loads(x) for x in fh]


# ------------------------------------------------------------------ A6
def test_a_scrape_becomes_one_issue_available_after_its_last_page(tmp_path):
    m, rows = export(tmp_path, bucket(tmp_path))
    assert {(r["issued_at"], r["fetched_at"], r["committed_at"]) for r in rows} == {("2026-12-01T21:45:00Z", "2026-12-01T21:45:00Z", "2026-12-01T21:55:01Z")}
    assert all(r["paid"] and r["run_id"] == RUN and r["tier"] == "mid" for r in rows) and m["counts"]["scrapes added"] == 1
    day = {r["resort_id"]: r["value"] for r in rows if r["period_label"] == "daily"}
    assert day == {"one": 6.0, "two": 9.0}                  # two pages: the higher total, as the app
    assert [r["value"] for r in rows if r["resort_id"] == "two" and r["period_label"] != "daily"] == [1.0, 2.0, 3.0]   # periods: first page
    assert {r["local_date"] for r in rows} == {"2026-12-02"}


def test_a_resort_lacking_one_page_is_missing_not_filled(tmp_path):
    m, rows = export(tmp_path, bucket(tmp_path, rows=parquet_rows("A", "one", FULL) + parquet_rows("B", "two", FULL)))
    assert {r["resort_id"] for r in rows} == {"one"} and m["gaps"]["resort-scrapes missing a page"] == 1


def test_a_partial_scrape_is_left_out_whole_and_git_copies_are_not_read(tmp_path):
    root = bucket(tmp_path)
    bucket(tmp_path, run="2026-12-02T0645Z-12", ok=False)
    (root / "archive" / "source=snow-forecast" / "month=2026-12" / "backfill-git.parquet").write_bytes(b"not even parquet")
    m, rows = export(tmp_path, root)
    assert {r["run_id"] for r in rows} == {RUN} and m["counts"]["failed or partial scrapes left out"] == 1


def test_a_scrape_with_a_git_issues_fetch_time_is_not_counted_twice(tmp_path):
    bucket(tmp_path)
    root = bucket(tmp_path, run="2026-12-02T0645Z-12")
    m = json.loads((root / "runs" / "2026-12-02T0645Z-12.json").read_text())
    m["fetchedAt"] = "2026-12-02T06:45:00Z"
    (root / "runs" / "2026-12-02T0645Z-12.json").write_text(json.dumps(m))
    man, rows = export(tmp_path, root, issued=z(START))
    assert man["counts"]["copies of a git issue left out"] == 1 and {r["run_id"] for r in rows} == {"2026-12-02T0645Z-12"}


@pytest.mark.parametrize("kw,words", [
    ({"parquet": False}, "holds no rows"), ({"record": False}, "has no run record"),
    ({"stated": 99}, "its run record says 99"), ({"rows": [], "stated": 0}, "no usable"),
])
def test_a_read_that_does_not_add_up_stops_and_leaves_no_output(tmp_path, capsys, kw, words):
    root = bucket(tmp_path, run="2026-12-03T0645Z-13")          # one good run, so the listings are not empty
    bucket(tmp_path, **kw)
    with pytest.raises(SystemExit):
        export(tmp_path, root)
    assert words in capsys.readouterr().err
    assert not (tmp_path / "out" / R.OUT).exists() and not (tmp_path / "out" / R.MANIFEST).exists()


def test_a_damaged_file_or_an_empty_bucket_stops(tmp_path):
    root = bucket(tmp_path)
    next((root / "archive").rglob("*.parquet")).write_bytes(b"cut off")
    with pytest.raises(SystemExit):
        export(tmp_path, root)
    shutil.rmtree(root)
    root.mkdir()
    with pytest.raises(SystemExit):
        export(tmp_path, root)


def test_a_failed_aws_call_stops(tmp_path, monkeypatch, capsys):
    (tmp_path / "aws").write_text("#!/bin/sh\necho denied >&2\nexit 254\n")
    (tmp_path / "aws").chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("R2_ACCOUNT_ID", "x")
    with pytest.raises(SystemExit) as e:
        Store("s3://b").list("runs/")
    assert e.value.code == 2 and "REFUSED: R2 list of runs/ failed" in capsys.readouterr().err


def test_other_jobs_run_records_are_passed_over(tmp_path):
    root = bucket(tmp_path)
    (root / "runs" / "2026-12-01T1200Z-77.json").write_text(json.dumps({"runId": "2026-12-01T1200Z-77", "rows": 5}))
    m, rows = export(tmp_path, root)
    assert m["counts"] == {"scrapes added": 1} and rows


def test_a_partial_copy_of_the_run_records_stops(tmp_path, monkeypatch, capsys):
    (tmp_path / "aws").write_text("#!/bin/sh\nexit 0\n")            # says it worked and copied nothing
    (tmp_path / "aws").chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("R2_ACCOUNT_ID", "x")
    with pytest.raises(SystemExit):
        Store("s3://b").get_runs(["runs/2026-12-01T2145Z-11.json"], tmp_path / "d")
    assert "failed or was partial" in capsys.readouterr().err


def test_the_scorer_will_not_score_git_alone(tmp_path):
    season(tmp_path, last=date(2026, 12, 12))
    (tmp_path / "exp" / "issued" / "scrapes-manifest.json").unlink()
    with pytest.raises(SystemExit):
        S.load_issues(tmp_path / "exp", P, False)
    add_scrapes(tmp_path / "exp")
    with gzip.open(tmp_path / "exp" / "issued" / "source=snow-forecast" / "scrapes.ndjson.gz", "wt") as fh:
        fh.write("{}\n")                                            # not the file the manifest describes
    with pytest.raises(SystemExit):
        S.load_issues(tmp_path / "exp", P, False)


def test_the_same_selection_rule_takes_the_newest_available_by_the_decision(tmp_path):
    """A git copy and a later R2 scrape: the scrape counts from when it was available, not from when it started."""
    r = RESORTS[0]
    base = {"source": "snow-forecast", "paid": True, "tier": "mid", "resort_id": r["id"], "period_label": "am", "variable": "snow", "unit": "cm",
            "value": 1.0, "local_date": "2026-12-02", "valid_start": "2026-12-02T13:00:00Z", "valid_end": "2026-12-02T19:00:00Z", "params_hash": None}
    at = lambda s, a: {**base, "issued_at": s, "fetched_at": s, "committed_at": a}
    ours = [{**base, "source": "tabulator-blend", "paid": False, "period_label": "daily", "issued_at": "2026-12-01T00:00:00Z",
             "fetched_at": "2026-12-01T00:00:00Z", "committed_at": "2026-12-01T00:05:00Z"}]
    write(tmp_path, ours, [at("2026-12-01T21:10:00Z", "2026-12-01T21:15:00Z")], [])
    add_scrapes(tmp_path / "exp", [at("2026-12-01T21:45:00Z", "2026-12-01T21:55:01Z")])
    iss = S.load_issues(tmp_path / "exp", P, False)["benchmark"]
    assert S.newest(iss, datetime(2026, 12, 1, 21, 50, tzinfo=UTC)).fetched_at.minute == 10
    assert S.newest(iss, datetime(2026, 12, 1, 22, 0, tzinfo=UTC)).fetched_at.minute == 45


# ------------------------------------------------------------------ A7
@pytest.fixture(scope="module")
def data(tmp_path_factory):
    d = tmp_path_factory.mktemp("look")
    season(d, paid_err=.6)
    return d


def look_args(data, tmp, *extra):
    return ["look", "--look", "1", "--issued", str(data / "exp"), "--pairs", str(data / "truth.json"), "--hourly", str(data / "hourly.json"),
            "--sealed-dir", str(tmp / "sealed"), "--record", str(tmp / "record"), *extra]


def official(argv, now):
    return S.main(argv, now=now, local_record=True)


WHO = ["--confirmed-by", "independent verifier (Opus 5.6), 2027-02-02"]


def test_the_first_run_is_recorded_with_its_inputs_hash_and_a_second_is_refused(data, tmp_path, capsys):
    assert official(look_args(data, tmp_path), now=LOOK1) == 0
    run1 = tmp_path / "record" / "issued" / "looks" / "look1" / "run1"
    claim, result = (json.loads((run1 / n).read_text()) for n in ("claim.json", "result.json"))
    assert claim["inputs_sha256"] == result["inputs_sha256"] and len(claim["inputs_sha256"]) == 64
    assert sorted(f.suffix for f in run1.iterdir()) == [".json", ".json", ".json", ".md"]
    before = {f.name: f.read_bytes() for f in run1.iterdir()}
    out = capsys.readouterr().out
    assert not any(w in out for w in ("AHEAD", "BEHIND", "UNRESOLVED", "CSI"))
    with pytest.raises(SystemExit):
        official(look_args(data, tmp_path), now=LOOK1 + timedelta(1))
    assert "already had its official run" in capsys.readouterr().err
    assert {f.name: f.read_bytes() for f in run1.iterdir()} == before and not (run1.parent / "run2").exists()


def test_a_rerun_needs_a_reason_and_a_confirmer_and_shows_every_run(data, tmp_path):
    why = "2027-02-02: the truth file was the wrong one"
    assert official(look_args(data, tmp_path), now=LOOK1) == 0
    for bad in (["--rerun", why], WHO, ["--rerun", why, "--confirmed-by", "  me  "],
                *(["--rerun", r, *WHO] for r in ("wrong truth file was used", "2027-02-01: wrong truth file was used", "2027-02-02: short"))):
        with pytest.raises(SystemExit):
            official(look_args(data, tmp_path, *bad), now=LOOK1)
    assert official(look_args(data, tmp_path, "--rerun", why, *WHO), now=LOOK1) == 0
    runs = ledger.runs(Store(str(tmp_path / "record")), 1)
    assert [r["run"] for r in runs] == [1, 2] and all(r["verdict"] for r in runs)
    assert runs[1]["rerun"] == {"date": "2027-02-02", "reason": "the truth file was the wrong one", "confirmed_by": WHO[1]}
    assert runs[0]["inputs_sha256"] == runs[1]["inputs_sha256"]           # same inputs, although run again
    report = next((tmp_path / "record" / "issued" / "looks" / "look1" / "run2").glob("*.md")).read_text()
    assert f"the one that counts: {runs[1]['verdict']}" in report and f"replaced: {runs[0]['verdict']}" in report
    assert "the truth file was the wrong one" in report and WHO[1] in report


@pytest.mark.parametrize("first,second", [("AHEAD", "BEHIND"), ("BEHIND", "AHEAD")])
def test_the_corrected_run_counts_whether_it_helps_or_hurts(data, tmp_path, monkeypatch, first, second):
    for verdict, extra in ((first, []), (second, ["--rerun", "2027-02-02: an error was corrected", *WHO])):
        monkeypatch.setattr(S, "overall", lambda *a, v=verdict: v)
        assert official(look_args(data, tmp_path, *extra), now=LOOK1) == 0
    latest = json.loads(next((tmp_path / "record" / "issued" / "looks" / "look1" / "run2").glob("issued-*.json")).read_text())
    assert latest["official"]["current_verdict"] == second and [r["verdict"] for r in latest["official"]["earlier_runs"]] == [first]


def test_a_command_line_user_cannot_record_a_look_in_a_folder(data, tmp_path, capsys, monkeypatch):
    for name in ("ISSUED_LOCAL_RECORD", "CI", "PYTEST_CURRENT_TEST"):
        monkeypatch.setenv(name, "1")
    with pytest.raises(SystemExit):
        S.main(look_args(data, tmp_path), now=LOOK1)
    assert "must be the private bucket" in capsys.readouterr().err
    assert not (tmp_path / "record").exists() and not (tmp_path / "sealed").exists()
    r = subprocess.run([sys.executable, S.__file__, *look_args(data, tmp_path), "--local-record"], capture_output=True, text=True)
    assert r.returncode == 2 and "unrecognized arguments" in r.stderr


def test_a_run_that_dies_while_scoring_still_holds_the_slot(data, tmp_path, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("x")
    monkeypatch.setattr(S, "score_threshold", boom)
    with pytest.raises(RuntimeError):
        official(look_args(data, tmp_path), now=LOOK1)
    monkeypatch.undo()
    with pytest.raises(SystemExit):
        official(look_args(data, tmp_path), now=LOOK1)
    assert [r["verdict"] for r in ledger.runs(Store(str(tmp_path / "record")), 1)] == [None]


def test_an_official_look_needs_a_record_and_an_early_read_never_has_one(data, tmp_path):
    a = look_args(data, tmp_path)
    i = a.index("--record")
    with pytest.raises(SystemExit):
        official(a[:i] + a[i + 2:], now=LOOK1)
    early = ["--early", "2027-01-10: checking the pipeline"]
    with pytest.raises(SystemExit):
        official(a + early, now=datetime(2027, 1, 10, 12, tzinfo=UTC))
    assert official(a[:i] + a[i + 2:] + early, now=datetime(2027, 1, 10, 12, tzinfo=UTC)) == 0
    assert not (tmp_path / "record").exists()
    with pytest.raises(SystemExit):      # nothing to rerun
        official(look_args(data, tmp_path, "--rerun", "2027-02-02: nothing has run yet"), now=LOOK1)


def test_looks_have_separate_slots(tmp_path):
    store = Store(str(tmp_path))
    ledger.write(store, 1, 1, "claim.json", "{}")
    assert ledger.runs(store, 2) == []
    with pytest.raises(SystemExit):
        ledger.write(store, 1, 1, "claim.json", "{}")


@pytest.mark.parametrize("seen,out", [([], "UNRESOLVED"), (["AHEAD"], "AHEAD"), (["BEHIND", "AHEAD"], "AHEAD"), (["AHEAD", "BEHIND"], "BEHIND")])
def test_the_latest_finished_run_is_the_verdict(seen, out):
    assert ledger.current_verdict(seen) == out


def test_the_combine_rule_is_read_as_the_app_reads_it():
    real = json.loads((Path(R.__file__).parents[2] / "src" / "data" / "resorts.json").read_text())
    assert R.combine_rule(real) == real["combine"]["rule"] and R.combine_rule({}) == "max"
    for bad in ({"combine": "max"}, {"combine": {"rule": "sum"}}, {"combine": None}):
        with pytest.raises(SystemExit):
            R.combine_rule(bad)


def test_a_mean_rule_is_applied(tmp_path):
    m = R.export(Store(str(bucket(tmp_path))), git_export(tmp_path), {**CFG, "combine": {"rule": "mean"}}, "2026-12-01")
    with gzip.open(tmp_path / "out" / R.OUT, "rt") as fh:
        day = {r["resort_id"]: r["value"] for r in map(json.loads, fh) if r["period_label"] == "daily"}
    assert day["two"] == 7.5 and m["complete"]


def test_reads_what_the_archive_writes_and_the_scorer_reads_the_result(tmp_path):
    """Contract: collector-shaped rows -> to_parquet.py -> export_r2.py -> score.load_issues."""
    day = datetime(2026, 12, 2, tzinfo=UTC)
    rows = [{"source": "snow-forecast", "kind": "forecast", "resort_id": rid, "tier": "mid", "elevation_m": 2500, "station_id": slug,
             "fetched_at": z(START), "valid_start": z(day + timedelta(hours=a)), "valid_end": z(day + timedelta(hours=b)), "period_label": n,
             "variable": "snow", "value": v, "unit": "cm", "run_id": RUN, "parser_version": "sf-archive-3"}
            for rid, slug in (("one", "A"), ("two", "B"), ("two", "C")) for n, a, b, v in (("am", 13, 19, 1), ("pm", 19, 25, 2), ("night", 25, 37, 3))]
    (tmp_path / "rows").mkdir()
    with gzip.open(tmp_path / "rows" / "snow-forecast.ndjson.gz", "wt") as fh:
        fh.write("".join(json.dumps(r) + "\n" for r in rows))
    root = bucket(tmp_path, parquet=False, stated=len(rows))
    subprocess.run([sys.executable, str(Path(R.__file__).parents[1] / "archive" / "to_parquet.py"), str(tmp_path / "rows"),
                    str(root / "archive"), RUN, "2026-12"], check=True, capture_output=True)
    out = git_export(tmp_path)
    R.export(Store(str(root)), out, CFG, "2026-12-01")
    base = {"tier": "mid", "resort_id": "one", "variable": "snow", "unit": "cm", "value": 1.0, "local_date": "2026-12-02", "params_hash": None,
            "period_label": "daily", "issued_at": "2026-12-01T00:00:00Z", "fetched_at": "2026-12-01T00:00:00Z", "committed_at": "2026-12-01T00:05:00Z"}
    for name, extra in (("tabulator-blend/blend", {"source": "tabulator-blend", "paid": False}),
                        ("snow-forecast/paid", {"source": "snow-forecast", "paid": True, "issued_at": "2026-12-01T21:10:00Z"})):
        f = out / "issued" / f"source={name}.ndjson.gz"
        f.parent.mkdir(parents=True, exist_ok=True)
        with gzip.open(f, "wt") as fh:
            fh.write(json.dumps({**base, **extra}) + "\n")
    iss = S.load_issues(out, P, False, resorts=CFG["resorts"])["benchmark"][-1]
    assert iss.fetched_at == START and iss.daily[("two", "snow")] == {date(2026, 12, 2): (6.0, "am,pm,night")}
    assert S.cut_sum(iss, "one", day + timedelta(hours=13), day + timedelta(hours=37)) == 6.0
