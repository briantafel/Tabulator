"""station_gust.py: config, rows, gaps, resume and the match comparison. No network."""
import hashlib
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pytest

import station_gust as sg

UTC = timezone.utc
C = datetime(2025, 1, 15, 18, tzinfo=UTC)
SET = sg.STATIONS
PTS = {s: (i, la, lo) for i, (s, la, lo) in enumerate(SET)}
N = len(SET)
# an unchanged copy of scripts/wind/prereg.json at claude/wind-prereg e4f2fee7. Not at the real path: that would open the pull.
RULES = Path(__file__).parent / "fixtures" / "station-gust-rules-e4f2fee7.json"
RULES_SHA = "45509d6242b2ad7836f46b746fe64310a577a1a6db83de0bbf7c182e49fad020"


@pytest.fixture(autouse=True)
def on_main_branch(monkeypatch):
    """As if dispatched from main; the check itself is tested in scripts/wind/test_on_main.py."""
    monkeypatch.setattr(sg.on_main, "problem", lambda: None)


@pytest.mark.parametrize("call", [lambda p: sg.pull(p, ["hrrr"], True, 1), lambda p: sg.pull(p, ["hrrr"], False, 0),
                                  lambda p: sg.layout(p)])
def test_off_main_refuses_pull_and_layout_before_anything(monkeypatch, tmp_path, call):
    monkeypatch.setattr(sg.on_main, "problem", lambda: "not on main")
    for name in ("prereg_problems", "done_keys", "locate", "read_points", "bucket"):
        monkeypatch.setattr(sg, name, lambda *a, _n=name, **k: pytest.fail(f"{_n} touched before refusing"))
    with pytest.raises(SystemExit, match="not on main"):
        call(tmp_path)


def test_config_counts():
    assert len(sg.cycles_of("hrrr")) == 906 and len(sg.cycles_of("nbm")) == 366
    assert 906 * len(sg.SOURCES["hrrr"]["hours"]) * len(sg.STATIONS) == 36240
    assert 366 * len(sg.SOURCES["nbm"]["hours"]) * len(sg.STATIONS) == 13176
    assert sorted({c.year + (c.month > 6) for c in sg.cycles_of("hrrr")}) == [2022, 2023, 2024, 2025, 2026]
    assert all(c.hour == 18 for m in sg.SOURCES for c in sg.cycles_of(m))
    assert sg.pending() == [] and "iem:KMYP" not in [s for s, _, _ in sg.STATIONS]


def test_the_rules_file_as_written_is_accepted():
    assert hashlib.sha256(RULES.read_bytes()).hexdigest() == RULES_SHA
    assert sg.prereg_problems(RULES) == []


def the_rules(d, model):
    return d["sources"][model]


def pool(d):
    return d["station_pool"]["stations"]


@pytest.mark.parametrize("change", [
    *[lambda d, i=i, k=k: pool(d)[i].update({k: pool(d)[i][k] + 0.0001}) for i in range(4) for k in ("lat", "lon")],
    lambda d: pool(d).pop(),
    lambda d: pool(d).append(dict(d["station_pool"]["held_out"][0])),          # Monarch back in the pool
    lambda d: d["station_pool"]["held_out"].append(dict(pool(d)[0])),           # a pulled station held out
    lambda d: pool(d)[0].update(station_id="iem:KLXV"),
    *[lambda d, i=i: d["pending_brian"]["items"][i].update(status="pending") for i in range(5)],
    *[lambda d, i=i: d["pending_brian"]["items"].pop(i) for i in range(5)],
    *[lambda d, i=i: d["pending_brian"]["items"][i].update(status="refused") for i in (1, 3, 4)],
    *[lambda d, m=m: the_rules(d, m)["forecast_hours"].pop() for m in ("hrrr", "nbm")],
    *[lambda d, m=m: the_rules(d, m).update(cycle_utc=12) for m in ("hrrr", "nbm")],
    *[lambda d, m=m: the_rules(d, m).update(field="WIND:10 m above ground") for m in ("hrrr", "nbm")],
    *[lambda d, m=m: the_rules(d, m)["winters"]["judge"].pop() for m in ("hrrr", "nbm")],
    *[lambda d, m=m: the_rules(d, m)["run_dates"][0].__setitem__(0, "2020-10-31") for m in ("hrrr", "nbm")],
    lambda d: d["sources"].pop("nbm"),
    lambda d: d["sources"].update(hrdps=dict(d["sources"]["hrrr"])),
    lambda d: d.update(position_pending=["iem:KCPW"]),
])
def test_the_rules_file_altered_is_refused(monkeypatch, tmp_path, change):
    """The field checks by themselves: the pin is moved to the altered file, so the hash is not what refuses."""
    d = json.loads(RULES.read_text())
    change(d)
    p = tmp_path / "prereg.json"
    write_pinned(monkeypatch, p, json.dumps(d))
    out = sg.prereg_problems(p)
    assert out and not any("sha256" in x for x in out)


@pytest.mark.parametrize("change", [
    lambda d: d["event"].update(threshold_mph=40),
    lambda d: d["sources"]["nbm"].update(leads=[1, 2]),
    lambda d: d["sources"]["hrrr"]["winters"].update(fit=d["sources"]["hrrr"]["winters"]["judge"][:2],
                                                     judge=d["sources"]["hrrr"]["winters"]["fit"] + d["sources"]["hrrr"]["winters"]["judge"][2:]),
], ids=["edited threshold", "edited NBM leads", "swapped winters"])
def test_an_edit_the_field_checks_cannot_see_is_refused_by_the_hash(monkeypatch, tmp_path, change):
    d = json.loads(RULES.read_text())
    change(d)
    assert d != json.loads(RULES.read_text())
    p = tmp_path / "prereg.json"
    p.write_text(json.dumps(d, indent=2))
    assert [x for x in sg.prereg_problems(p) if "not the pinned " + RULES_SHA in x]
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(sg, "PREREG", p)
    for name in ("bucket", "locate", "grid_points", "read_points"):
        monkeypatch.setattr(sg, name, lambda *a, _n=name: pytest.fail(f"{_n} called before refusing"))
    for dry in (False, True):
        with pytest.raises(SystemExit, match="sha256"):
            sg.pull(tmp_path, ["hrrr"], dry, 0)
    with pytest.raises(SystemExit, match="no layout.*sha256"):
        sg.layout(tmp_path)


def test_the_pin_is_the_amendment_3_file():
    assert sg.PREREG_SHA256 == RULES_SHA


def write_pinned(monkeypatch, path, text):
    path.write_text(text)
    monkeypatch.setattr(sg, "PREREG_SHA256", hashlib.sha256(path.read_bytes()).hexdigest())


def test_the_rules_file_on_this_branch_agrees_when_it_is_here():
    if not sg.PREREG.exists():
        pytest.skip("prereg.json is on branch claude/wind-prereg, not merged here yet")
    assert sg.prereg_problems() == []


def test_rows_are_instants_in_kmh_and_a_hole_is_no_row():
    vals = {21: np.array([10.0, np.nan, 0.0, 5.0])}
    rows, holes = sg.rows_of("nbm", C, vals, PTS, "2026-12-24T00:00:00Z", "r")
    assert holes == ["iem:KCCU@f021"] and len(rows) == 3
    r = rows[0]
    assert (r["source"], r["variable"], r["unit"], r["value"], r["station_id"]) == ("station-gust", "gust_inst", "km/h", 36.0, "iem:KCPW")
    assert r["valid_start"] == r["valid_end"] == "2025-01-16T15:00:00Z" and r["issued_at"] == "2025-01-15T18:00:00Z"
    assert r["resort_id"] is None and r["tier"] is None and r["period_label"] == "instant" and r["member"] is None
    assert rows[1]["value"] == 0.0   # a forecast calm is a value; only a missing one is left out


def test_implausible_value_stops_the_run():
    with pytest.raises(RuntimeError, match="implausible"):
        sg.rows_of("hrrr", C, {20: np.array([200.0, 1, 1, 1])}, PTS, "t", "r")


def test_compare_wants_every_block_on_both_sides():
    assert sg.compare({"a": 10.0, "b": 20.0}, {"a": 10.01, "b": 20.0}) == (2, [])
    n, bad = sg.compare({"a": 10.0, "b": 20.0}, {"a": 10.02, "c": 1.0})
    assert n == 0 and len(bad) == 3


def test_block_maxima_use_the_collectors_functions():
    c = datetime(2025, 1, 15, 12, tzinfo=UTC)
    assert sg.block_maxima("nbm", c, {3: np.array([1.0]), 6: np.array([2.0])}) == {"2025-01-15T12:00:00Z": 7.2}
    hrrr = {l: np.array([float(l)]) for l in range(1, 7)}
    assert sg.block_maxima("hrrr", c.replace(hour=18), hrrr) == {"2025-01-15T18:00:00Z": 21.6}


@pytest.fixture
def fake(monkeypatch, tmp_path):
    """Two HRRR runs of one month; no network, no bucket."""
    uploads, state = [], {"done": set(), "lack": set(), "boom": set()}
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(sg, "STATIONS", SET)
    monkeypatch.setattr(sg, "prereg_problems", lambda: [])
    monkeypatch.setattr(sg, "recover", lambda *a: [])
    monkeypatch.setattr(sg, "cycles_of", lambda m: [C, C + timedelta(days=1)])
    monkeypatch.setattr(sg, "done_keys", lambda work: state["done"])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: PTS)

    def locate(m, cycle, hours):
        if cycle.day in state["boom"]:
            raise RuntimeError("503")
        return {h: None if (cycle.day, h) in state["lack"] else ("u", (0, 1)) for h in hours}

    monkeypatch.setattr(sg, "locate", locate)
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: np.full(N, 10.0) for h, r in refs.items() if r})
    monkeypatch.setattr(sg.subprocess, "run", lambda *a, **k: None)

    def upload(src, key, *extra):
        uploads.append((key, sorted(p.name for p in Path(src).rglob("*") if p.is_file())))

    monkeypatch.setattr(sg, "upload", upload)
    return tmp_path, uploads, state


def markers(work):
    return {p.stem: json.loads(p.read_text()) for p in work.rglob("markers/*.json")}


def test_a_missing_hour_is_recorded_and_has_no_row(fake):
    work, uploads, state = fake
    state["lack"] = {(15, 20)}
    assert sg.pull(work, ["hrrr"], False, 0) == 0
    m = markers(work)["hrrr-2025011518"]
    assert m["missing_hours"] == [20] and m["rows"] == 36
    assert uploads[-1][0] == "station-gust/done/"   # markers go after the rows


def test_marked_runs_are_skipped(fake):
    work, uploads, state = fake
    state["done"] = {"hrrr-2025011518", "hrrr-2025011618"}
    assert sg.pull(work, ["hrrr"], False, 0) == 0 and uploads == []


def test_a_failed_run_is_loud_and_unmarked_and_the_other_goes_up(fake):
    work, uploads, state = fake
    state["boom"] = {15}
    assert sg.pull(work, ["hrrr"], False, 0) == 1
    assert list(markers(work)) == ["hrrr-2025011618"]


def test_a_month_with_nothing_at_all_is_not_marked(fake):
    work, uploads, state = fake
    state["lack"] = {(d, h) for d in (15, 16) for h in sg.SOURCES["hrrr"]["hours"]}
    assert sg.pull(work, ["hrrr"], False, 0) == 1 and uploads == []


def test_dry_run_uploads_nothing_and_limit_is_dry_only(fake):
    work, uploads, state = fake
    assert sg.pull(work, ["hrrr"], True, 1) == 0 and uploads == []
    with pytest.raises(SystemExit):
        sg.pull(work, ["hrrr"], False, 1)


def test_verify_does_not_pick_the_rows_up():
    """scripts/verify/build.py chooses forecasts by source name; this one is in neither list."""
    text = (Path(__file__).resolve().parents[1] / "verify" / "build.py").read_text()
    assert sg.SOURCE not in text


def test_nbm_takes_only_the_plain_gust_line_and_exactly_one():
    plain = "1:0:d=2025:GUST:10 m above ground:21 hour fcst:"
    spread = "2:100:d=2025:GUST:10 m above ground:21 hour fcst:ens std dev"
    prob = "3:200:d=2025:GUST:10 m above ground:21 hour fcst:prob >17.49:prob fcst 1/1"
    pct = "4:300:d=2025:GUST:10 m above ground:21 hour fcst:50% level"
    assert sg.nbm_gust_line("\n".join([plain, spread, prob, pct]), 21) == (0, 99)
    assert sg.nbm_gust_line("\n".join([spread, prob, pct]), 21) is None
    assert sg.nbm_gust_line("\n".join([plain, plain.replace("1:0:", "2:100:")]), 21) is None


def test_a_pending_position_refuses_any_pull_before_asking_for_anything(monkeypatch, tmp_path):
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(sg, "STATIONS", (("iem:KCPW", None, None), *SET[1:]))
    for name in ("done_keys", "locate", "upload"):
        monkeypatch.setattr(sg, name, lambda *a, **k: pytest.fail("touched before refusing"))
    for dry in (False, True):
        with pytest.raises(SystemExit, match="REFUSED.*KCPW"):
            sg.pull(tmp_path, ["hrrr"], dry, 0)


def test_markers_carry_the_rules_hash(fake, monkeypatch):
    work = fake[0]
    monkeypatch.setattr(sg, "PREREG", RULES)
    assert sg.pull(work, ["hrrr"], False, 0) == 0
    assert {m["prereg_sha256"] for m in markers(work).values()} == {RULES_SHA}


def test_cell_edge_distance_on_a_square_grid():
    k = 6371000 * np.pi / 180
    y, x = np.mgrid[-3:4, -3:4] * 3000.0
    lat, lon = (y / k).ravel(), (x / k).ravel()
    assert round(sg.edge_m(lat, lon, 24, 0.0, 1000.0 / k)) == 500
    assert round(sg.edge_m(lat, lon, 24, 0.0, 0.0)) == 1500


def test_no_gust_value_is_printed(fake, capsys, monkeypatch):
    work, uploads, state = fake
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: np.full(N, 12.3456) for h, r in refs.items() if r})
    assert sg.pull(work, ["hrrr"], True, 0) == 0
    out = capsys.readouterr()
    text = out.out + out.err
    assert "80 rows" in text and "44.4" not in text and "km/h" not in text
    with pytest.raises(RuntimeError) as e:
        sg.rows_of("hrrr", C, {20: np.full(N, 200.0)}, PTS, "t", "r")
    assert "720" not in str(e.value)


def test_a_changed_grid_fails_that_month(fake, monkeypatch):
    work, uploads, state = fake
    monkeypatch.setattr(sg, "cycles_of", lambda m: [C, C + timedelta(days=31)])
    grids = iter([PTS, {k: (v[0] + 1, v[1], v[2]) for k, v in PTS.items()}])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: next(grids))
    assert sg.pull(work, ["hrrr"], False, 0) == 1
    assert list(markers(work)) == ["hrrr-2025011518"]


def test_layout_passes_only_when_field_grid_and_rows_agree(fake, monkeypatch, capsys):
    work = fake[0]
    monkeypatch.setattr(sg, "prereg_problems", lambda: [])
    asked = []

    def grid(m, ref, p):
        asked.extend(x["id"] for x in p)
        return {x["id"]: (0, 39.5, -106.1) for x in p}

    monkeypatch.setattr(sg, "grid_points", grid)
    monkeypatch.setattr(sg, "message_keys", lambda ref: {"shortName": "gust"})
    assert sg.layout(work) == 0
    assert set(asked) == {"breckenridge"}   # no pool station is read
    calls = iter([{"shortName": "gust"}] * 10 + [{"shortName": "other"}] * 30)
    monkeypatch.setattr(sg, "message_keys", lambda ref: next(calls))
    assert sg.layout(work) == 1
    assert "km/h" not in capsys.readouterr().err


# ---------------------------------------------------------------- a stopped job must not write a month twice
class Bucket:
    """R2 as a folder: the pull's own upload, listing, to_parquet and recovery run against it."""

    def __init__(self, root):
        self.root, self.die = root, None

    def __call__(self, op, src, *rest):
        done = lambda out="", code=0: sg.subprocess.CompletedProcess([], code, out, "")
        if op == "ls":
            d = self.root / src.split("/", 3)[3]
            names = sorted(p.name for p in d.glob("*.json")) if d.exists() else []
            return done("".join(f"2026-12-28 00:00:00 1 {n}\n" for n in names), 0 if names else 1)
        dst, args = rest[0], rest[1:]
        if str(src).startswith("s3://"):  # download, filtered by --include
            d, pattern = self.root / src.split("/", 3)[3], args[args.index("--include") + 1]
            for p in (d.glob(pattern) if d.exists() else ()):
                (Path(dst) / p.name).write_bytes(p.read_bytes())
            return done()
        key = dst.split("/", 3)[3]
        for p in sorted(Path(src).rglob("*")):
            if not p.is_file():
                continue
            if self.die and key.startswith("station-gust/done"):
                how, after = self.die
                if after == 0:
                    raise how("stopped while marking")
                self.die = (how, after - 1)
            to = self.root / key / p.relative_to(src)
            to.parent.mkdir(parents=True, exist_ok=True)
            to.write_bytes(p.read_bytes())
        return done()

    def rows(self):
        import duckdb
        files = [str(p) for p in self.root.rglob("*.parquet")]
        return duckdb.connect().execute(
            "SELECT source, model, station_id, CAST(issued_at AS VARCHAR), CAST(valid_end AS VARCHAR), period_label "
            "FROM read_parquet(?)", [files]).fetchall()

    def markers(self):
        return sorted(p.stem for p in (self.root / "station-gust/done").glob("*.json"))


@pytest.fixture
def stored(monkeypatch, tmp_path):
    b = Bucket(tmp_path / "bucket")
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setenv("R2_ACCOUNT_ID", "a")
    monkeypatch.setattr(sg, "bucket", b)
    monkeypatch.setattr(sg, "STATIONS", SET)
    monkeypatch.setattr(sg, "prereg_problems", lambda: [])
    monkeypatch.setattr(sg, "cycles_of", lambda m: [C, C + timedelta(days=1)])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: PTS)
    state = {"lack": set()}
    monkeypatch.setattr(sg, "locate", lambda m, c, hours: {h: None if (c.day, h) in state["lack"] else ("u", (0, 1)) for h in hours})
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: np.full(N, 10.0) for h, r in refs.items() if r})
    attempt = iter(range(1, 9))

    def run():  # a new work folder and attempt number each time, as a new dispatch has
        n = next(attempt)
        monkeypatch.setenv("GITHUB_RUN_ATTEMPT", str(n))
        return sg.pull(tmp_path / f"work{n}", ["hrrr"], False, 0)

    return b, run, state


@pytest.mark.parametrize("after", [0, 1])   # killed before any marker, and between two markers
def test_a_job_killed_between_rows_and_markers_does_not_write_the_month_again(stored, after):
    b, run, state = stored
    state["lack"] = {(16, 25)}
    b.die = (KeyboardInterrupt, after)
    with pytest.raises(KeyboardInterrupt):
        run()
    assert len(b.rows()) == 76 and len(b.markers()) == after
    b.die = None
    assert run() == 0
    rows = b.rows()
    assert len(rows) == 76 and len(set(rows)) == 76
    assert b.markers() == ["hrrr-2025011518", "hrrr-2025011618"]
    m = json.loads((b.root / "station-gust/done/hrrr-2025011618.json").read_text())
    assert m["missing_hours"] == [25] and m["rows"] == 36


def test_a_failed_marker_upload_is_red_and_the_rerun_repairs_it(stored):
    b, run, state = stored
    b.die = (RuntimeError, 0)
    assert run() == 1 and len(b.rows()) == 80 and b.markers() == []
    b.die = None
    assert run() == 0 and len(b.rows()) == 80 and len(b.markers()) == 2
    assert run() == 0 and len(b.rows()) == 80


def test_a_run_with_no_file_left_unmarked_can_still_be_marked(stored):
    b, run, state = stored
    state["lack"] = {(16, h) for h in sg.SOURCES["hrrr"]["hours"]}
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    assert run() == 0 and len(b.rows()) == 40 and len(b.markers()) == 2


def test_rows_that_do_not_fit_the_config_stop_the_month(stored, monkeypatch):
    b, run, state = stored
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    monkeypatch.setattr(sg, "STATIONS", SET[:3])
    monkeypatch.setattr(sg, "grid_points", lambda m, ref, p: {x["id"]: PTS[x["id"]] for x in p})
    assert run() == 1 and len(b.rows()) == 80 and b.markers() == []


def rewrite(b, sql):
    """Change the month file in the bucket with a query over its rows."""
    import duckdb
    f = next(b.root.rglob("*.parquet"))
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute(f"CREATE TABLE t AS SELECT * FROM read_parquet('{f}', hive_partitioning = false)")
    con.execute(sql)
    con.execute(f"COPY t TO '{f}' (FORMAT parquet)")


ONE = "WHERE rowid = 0"


@pytest.mark.parametrize("sql, why", [
    (f"UPDATE t SET source = 'nbm' {ONE}", "source"),
    (f"UPDATE t SET model = 'nbm' {ONE}", "model"),
    (f"UPDATE t SET issued_at = issued_at - INTERVAL 6 HOUR {ONE}", "run time"),
    (f"UPDATE t SET variable = 'gust_max' {ONE}", "variable"),
    (f"UPDATE t SET period_label = NULL {ONE}", "period_label"),
    (f"UPDATE t SET valid_end = valid_end + INTERVAL 30 MINUTE, valid_start = valid_end + INTERVAL 30 MINUTE {ONE}", "valid_end"),
    (f"UPDATE t SET lat = lat + 0.03 {ONE}", "grid point"),
    (f"UPDATE t SET value = NULL {ONE}", "value (1 rows)"),
    (f"UPDATE t SET value = 'nan'::DOUBLE {ONE}", "value (1 rows)"),
    (f"UPDATE t SET value = 'infinity'::DOUBLE {ONE}", "value (1 rows)"),
    (f"UPDATE t SET value = -0.1 {ONE}", "value (1 rows)"),
    (f"UPDATE t SET value = 450.1 {ONE}", "value (1 rows)"),
    ("DELETE FROM t", "has no rows"),
    (f"INSERT INTO t SELECT * FROM t {ONE}", "twice"),
])
def test_an_unexpected_row_or_an_empty_file_fails_the_month(stored, capsys, sql, why):
    b, run, state = stored
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    rewrite(b, sql)
    before = len(b.rows())
    capsys.readouterr()
    assert run() == 1 and len(b.rows()) == before and b.markers() == []
    assert why in capsys.readouterr().err


@pytest.mark.parametrize("sql", [
    "DELETE FROM t WHERE date_diff('hour', issued_at, valid_end) = 25",     # a whole hour
    f"DELETE FROM t {ONE}",                                                  # one station's value
])
def test_a_recovered_gap_the_source_does_not_have_is_loud_and_unmarked(stored, capsys, sql):
    b, run, state = stored
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    rewrite(b, sql)
    capsys.readouterr()
    assert run() == 1 and b.markers() == []
    assert "that the source has" in capsys.readouterr().err


def test_a_recovered_value_gap_the_source_also_lacks_is_marked(stored, monkeypatch):
    b, run, state = stored
    holed = np.array([10.0, np.nan, 10.0, 10.0])
    monkeypatch.setattr(sg, "read_points", lambda m, refs, p: {h: holed for h, r in refs.items() if r})
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    assert run() == 0 and len(b.markers()) == 2
    m = json.loads((b.root / "station-gust/done/hrrr-2025011518.json").read_text())
    assert m["recovered"] and m["missing_hours"] == [] and m["missing_values"][0] == "iem:KCCU@f020"


def stopped_upload(stored):
    """Rows and upload record in the bucket, no marker: what a job killed while marking leaves."""
    b, run, state = stored
    b.die = (RuntimeError, 0)
    assert run() == 1
    b.die = None
    return b, run, next((b.root / "station-gust/upload").glob("*.json"))


def test_the_upload_record_names_the_rules_file_and_goes_before_the_rows(stored):
    b, run, record = stopped_upload(stored)
    assert json.loads(record.read_text())["prereg_sha256"] == RULES_SHA
    assert record.stem in next(b.root.rglob("*.parquet")).name
    assert run() == 0
    assert {json.loads(p.read_text())["prereg_sha256"] for p in b.root.glob("station-gust/done/*.json")} == {RULES_SHA}


@pytest.mark.parametrize("spoil", [
    lambda p: p.unlink(),
    lambda p: p.write_text(json.dumps({"prereg_sha256": "0" * 64})),
    lambda p: p.write_text(json.dumps({"run_id": "x"})),
    lambda p: p.write_text("not json"),
], ids=["no record", "another hash", "no hash", "unreadable"])
def test_rows_uploaded_under_another_or_unknown_rules_are_not_marked(stored, capsys, spoil):
    b, run, record = stopped_upload(stored)
    spoil(record)
    capsys.readouterr()
    assert run() == 1 and b.markers() == [] and len(b.rows()) == 80
    assert "uploaded under the pinned rules file" in capsys.readouterr().err


def test_a_new_pin_does_not_adopt_rows_of_the_old_one(stored, monkeypatch, capsys):
    b, run, record = stopped_upload(stored)
    monkeypatch.setattr(sg, "PREREG_SHA256", "1" * 64)
    assert run() == 1 and b.markers() == []


@pytest.mark.parametrize("marker", [{"prereg_sha256": "0" * 64}, {"key": "x"}], ids=["another hash", "no hash"])
def test_a_marker_from_other_rules_stops_any_pull(stored, marker):
    b, run, state = stored
    d = b.root / "station-gust/done"
    d.mkdir(parents=True)
    (d / "nbm-2025011518.json").write_text(json.dumps(marker))
    for dry in (False, True):
        with pytest.raises(SystemExit, match="another rules file hash"):
            sg.pull(b.root.parent / f"w{dry}", ["hrrr"], dry, 0)
    assert not list(b.root.rglob("*.parquet"))


# ---------------------------------------------------------------- the rules file
def rules():
    two = lambda first, last: {"first_valid_day": first, "last_valid_day": last, "days": 181}
    src = {m: {"model": m, "field": c["field"], "forecast_hours": list(c["hours"]), "cycle_utc": c["cycle"],
               "run_dates": [[f"{x[:4]}-{x[4:6]}-{x[6:]}" for x in r.split("-")] for r in c["runs"].split(",")],
               "winters": [two(*w) for w in sorted(sg.config_winters(m))]} for m, c in sg.SOURCES.items()}
    return {"sources": src, "station_pool": {"stations": [{"station_id": s, "lat": la, "lon": lo} for s, la, lo in sg.STATIONS]},
            "pending_brian": {"rule": "no step runs while any status is 'pending'",
                              "items": [{"id": n, "status": "approved"} for n in sg.BRIAN_ITEMS]}}


def test_config_winters_are_lift_days():
    assert sorted(sg.config_winters("nbm")) == [("2024-11-01", "2025-04-30"), ("2025-11-01", "2026-04-30")]
    assert len(sg.config_winters("hrrr")) == 5 and ("2023-11-01", "2024-04-30") in sg.config_winters("hrrr")


@pytest.mark.parametrize("change, why", [
    (None, None),
    (lambda d: d["pending_brian"]["items"][0].update(status="pending"), "pending"),
    (lambda d: d["sources"]["hrrr"].update(position_pending=True), "pending"),
    (lambda d: d["station_pool"]["stations"].pop(), "stations"),
    (lambda d: d["station_pool"]["stations"][0].update(lat=37.45), "stations"),
    (lambda d: d["sources"]["nbm"]["forecast_hours"].pop(), "hours"),
    (lambda d: d["sources"]["hrrr"].update(cycle_utc=12), "cycle"),
    (lambda d: d["sources"]["hrrr"]["winters"].pop(), "winters"),
    (lambda d: d.pop("station_pool"), "could not be read"),
])
def test_the_rules_file_must_agree(monkeypatch, tmp_path, change, why):
    monkeypatch.setattr(sg, "STATIONS", SET)
    d = rules()
    if change:
        change(d)
    p = tmp_path / "prereg.json"
    write_pinned(monkeypatch, p, json.dumps(d))
    out = sg.prereg_problems(p)
    assert out == [] if why is None else any(why in x for x in out)


def test_no_rules_file_refuses_before_touching_anything(monkeypatch, tmp_path):
    monkeypatch.setenv("R2_BUCKET", "b")
    monkeypatch.setattr(sg, "STATIONS", SET)
    monkeypatch.setattr(sg, "PREREG", tmp_path / "none.json")
    for name in ("bucket", "locate", "grid_points", "read_points"):
        monkeypatch.setattr(sg, name, lambda *a, _n=name: pytest.fail(f"{_n} called before refusing"))
    with pytest.raises(SystemExit, match="no layout"):
        sg.layout(tmp_path)
    for dry, limit in ((False, 0), (True, 0), (True, 2)):
        with pytest.raises(SystemExit, match="not on this branch"):
            sg.pull(tmp_path, ["hrrr"], dry, limit)


def first(d):
    return d["pending_brian"]["items"][0]


@pytest.mark.parametrize("change", [
    *[lambda d, v=v: first(d).update(status=v)
      for v in ("pending (KC99)", "awaiting Brian", "not approved", "", None, "Approved", "approved ", True)],
    lambda d: first(d).pop("status"),
    lambda d: d.pop("pending_brian"),
    lambda d: d.update(pending_brian=None),
    lambda d: d.update(pending_brian=[]),
    lambda d: d.update(pending_brian="yes"),
    lambda d: d.update(pending_brian={"items": []}),
    lambda d: d["pending_brian"].pop("items"),
    lambda d: d["pending_brian"]["items"].pop(),
    lambda d: d.update(pending=["add_KC99"]),
    lambda d: d.update(pending="yes"),
    lambda d: d["pending_brian"]["items"][1].update(status="refused"),  # KC99 refused but still in the pool
    lambda d: d["pending_brian"]["items"].append({"id": "move_KCPW", "status": "refused"}),
    lambda d: d["sources"]["hrrr"].update(field="GUST:10 m above ground"),
    lambda d: d["sources"]["nbm"].pop("field"),
    lambda d: d["sources"]["nbm"].update(model="hrrr"),
])
def test_anything_short_of_a_clear_answer_refuses(monkeypatch, tmp_path, change):
    monkeypatch.setattr(sg, "STATIONS", SET)
    d = rules()
    change(d)
    p = tmp_path / "prereg.json"
    write_pinned(monkeypatch, p, json.dumps(d))
    assert sg.prereg_problems(p)


def test_a_refused_station_that_left_the_pool_and_config_is_accepted(monkeypatch, tmp_path):
    monkeypatch.setattr(sg, "STATIONS", tuple(s for s in SET if s[0] != "iem:KC99"))
    d = rules()
    d["pending_brian"]["items"][1]["status"] = "refused"
    d["pending_brian"]["items"][2]["status"] = "refused"
    p = tmp_path / "prereg.json"
    write_pinned(monkeypatch, p, json.dumps(d))
    assert sg.prereg_problems(p) == []


def test_a_status_written_twice_is_refused(monkeypatch, tmp_path):
    monkeypatch.setattr(sg, "STATIONS", SET)
    p = tmp_path / "prereg.json"
    write_pinned(monkeypatch, p, json.dumps(rules()).replace('"status": "approved"', '"status": "pending", "status": "approved"', 1))
    assert any("twice" in x for x in sg.prereg_problems(p))


def test_config_field_is_the_one_the_code_reads():
    assert sg.SOURCES["hrrr"]["field"] == "GUST:surface" and sg.SOURCES["nbm"]["field"] == "GUST:10 m above ground"
    line = "1:0:d=2025:GUST:surface:20 hour fcst:"
    assert len(sg.em.hrrr_gust_picks(sg.parse_noaa_idx(line), 20)) == 1
    assert sg.nbm_gust_line(f"1:0:d=2025:{sg.SOURCES['nbm']['field']}:21 hour fcst:", 21)
