#!/usr/bin/env python3
"""The past-winter wind test: reader, counts, official run. Rules: scripts/wind/prereg.json; arithmetic: wind_core.py.

    python3 scripts/wind/past_winter.py <workDir> self-test
    python3 scripts/wind/past_winter.py <workDir> ready
    python3 scripts/wind/past_winter.py <workDir> pre-layout
    python3 scripts/wind/past_winter.py <workDir> counts
    python3 scripts/wind/past_winter.py <workDir> judge [--rerun-reason TEXT --verifier-ref TEXT]
    python3 scripts/wind/past_winter.py <workDir> close-stopped --rerun-reason TEXT --verifier-ref TEXT

self-test  made-up data only.
ready      is every station-month of observations the test needs marked as loaded? Object NAMES only: nothing is opened,
           nothing counted but station-months, no record taken. A marked month can still hold no rows.
pre-layout run from main only: each needed station-month is present, missing or not usable, by the test counts and judge
           apply to the marker files (markers.py). Reads the markers, prints no row count, opens no observation file.
counts and judge run from main only (on_main.py) and refuse unless the rules file has the pinned sha256, nothing in it is pending,
the station pull is complete and the observation load is complete; judge also needs a counts run on record, and runs the
self-test on the same commit first. Every counts and judge run takes a numbered record under wind/looks/past-winter/ in the
private bucket BEFORE anything is tallied or scored; nothing there is overwritten. The first counts run commits the look.
Neither mode prints a reading or a forecast value.

An official run writes claim.json, then result.json (the verdicts) BEFORE any diagnostic, then diagnostics.json; a failed
diagnostic is noted there and changes no verdict. A run that ended early has stopped.json, or only its claim when the job
was killed. Either blocks a plain new run: rerun it (a documented error) or, with no error found, close-stopped.
close-stopped  runs from main only, computes nothing, and records UNRESOLVED for both sources on the latest such run, also
when an earlier run finished. Until then no verdict counts. A run whose verdicts are written cannot be closed. With no
official run on record it does the same after a counts run that stopped or never finished.

A judge run given a rerun reason and verifier reference first writes set-aside.json beside the finished run: from then its
verdicts do not count, until a rerun finishes, even if this one stops before its claim."""
from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import traceback
from datetime import date, datetime, timedelta
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import markers  # noqa: E402
import on_main  # noqa: E402
import wind_core as c  # noqa: E402  (core puts scripts/issued on the path)
from r2 import Store  # noqa: E402

LOOKS = "wind/looks/past-winter/"
TRUTH_PREFIX = "backfill/done/wind-iem-asos-"
OBS_COLUMNS = "source, kind, model, station_id, variable, epoch(valid_end), period_label, value, epoch(fetched_at), run_id"
FC_KEYS = "source, model, station_id, epoch(issued_at), epoch(valid_end), period_label"


def utc(epoch: float) -> datetime:
    return datetime.fromtimestamp(epoch, c.UTC)


# ---------------------------------------------------------------- what must be there before counts or judge
def expected_runs(rules: dict) -> list[tuple[str, datetime]]:
    out = []
    for model, src in rules["sources"].items():
        for first, last in src["run_dates"]:
            d = date.fromisoformat(first)
            while d <= date.fromisoformat(last):
                out.append((model, datetime(d.year, d.month, d.day, src["cycle_utc"], tzinfo=c.UTC)))
                d += timedelta(days=1)
    return out


def all_winters(rules: dict) -> list[c.Winter]:
    seen = {w.name: w for model in rules["sources"] for w in c.winters_of(rules, model)}
    return [seen[k] for k in sorted(seen)]


def months(first: date, last: date) -> list[str]:
    out, d = [], first.replace(day=1)
    while d <= last:
        out.append(f"{d:%Y-%m}")
        d = (d + timedelta(days=32)).replace(day=1)
    return out


def truth_months(rules: dict) -> list[str]:
    return sorted({m for w in all_winters(rules) for m in months(w.first - timedelta(days=c.STRETCH_DAYS), w.last)})


def fetch(store: Store, keys: list[str], work: Path) -> dict[str, Path]:
    """The files for these keys, one bulk copy per folder (one request per file would take longer than the job). Every
    key asked for must arrive."""
    if store.bucket is None:
        return {k: store.get(k, work / "files" / k) for k in keys}
    endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    for folder in sorted({k.rsplit("/", 1)[0] for k in keys}):
        names = [k.rsplit("/", 1)[1] for k in keys if k.rsplit("/", 1)[0] == folder]
        only = [x for n in names for x in ("--include", n)] if len(names) <= 200 else ["--include", "*"]
        r = subprocess.run(["aws", "s3", "cp", f"s3://{store.bucket}/{folder}/", str(work / "files" / folder), "--recursive",
                            "--only-show-errors", "--exclude", "*", *only, "--endpoint-url", endpoint], capture_output=True, text=True)
        if r.returncode:
            raise c.Refused(f"the bucket read of {folder}/ failed (aws exit {r.returncode})")
    got = {k: work / "files" / k for k in keys}
    absent = [k for k, f in got.items() if not f.is_file()]
    if absent:
        raise c.Refused(f"the bucket read was partial: {len(absent)} files did not arrive (first {absent[0]})")
    return got


def pull_markers(rules: dict, store: Store, work: Path, pin: str) -> dict[tuple[str, datetime], int]:
    """(model, run) -> rows the pull wrote. Refuses unless every run of the rules is marked under this rules file."""
    have = set(store.list("station-gust/done/"))
    want = {(m, t): f"station-gust/done/{m}-{t:%Y%m%d%H}.json" for m, t in expected_runs(rules)}
    lacking = [k for k in want.values() if k not in have]
    if lacking:
        raise c.Refused(f"the station pull is not complete: {len(lacking)} of {len(want)} runs are not marked (first {lacking[0]})")
    out, other = {}, 0
    files = fetch(store, list(want.values()), work)
    for k, key in want.items():
        m = json.loads(files[key].read_text())
        other += m.get("prereg_sha256") != pin
        out[k] = m.get("rows")
    if other:
        raise c.Refused(f"{other} pull markers carry another rules file hash, or none")
    return out


def truth_keys(rules: dict) -> dict[tuple[str, str], str]:
    """(station, month) -> the marker the history load writes, for every month the test reads: the look-back before each
    winter and the May after it, which holds the last hours of 30 April local."""
    return {(s, m): f"{TRUTH_PREFIX}{m}-{s.split(':')[1]}.json" for s in c.pool(rules)
            for m in sorted({*truth_months(rules), *may_months(rules)})}


def marker_states(rules: dict, store: Store, work: Path) -> dict[tuple[str, str], tuple[str, int]]:
    """(station, month) -> ("present" | "missing" | "not usable", rows). The one test of the observation markers: counts,
    judge and pre-layout all go by it."""
    have = set(store.list(TRUTH_PREFIX))
    want = truth_keys(rules)
    files = fetch(store, [k for k in want.values() if k in have], work)
    out = {}
    for k, key in want.items():
        if key not in have:
            out[k] = ("missing", 0)
            continue
        try:
            m = json.loads(files[key].read_text())
        except ValueError:
            m = None
        out[k] = ("present", m["rows"]) if markers.usable(m, k[1]) else ("not usable", 0)
    return out


def truth_markers(rules: dict, store: Store, work: Path) -> dict[tuple[str, str], int]:
    """(station, month) -> rows the history load wrote. Refuses unless every station-month is marked done."""
    states = marker_states(rules, store, work)
    want = truth_keys(rules)
    lacking = [want[k] for k, (state, _) in states.items() if state == "missing"]
    if lacking:
        raise c.Refused(f"the observation load is not complete: {len(lacking)} of {len(want)} station-months are not marked "
                        f"(first {lacking[0]})")
    bad = [want[k] for k, (state, _) in states.items() if state == "not usable"]
    if bad:
        raise c.Refused(f"{bad[0]} does not say it covers the whole month ({len(bad)} markers are not usable)")
    return {k: rows for k, (_, rows) in states.items()}


def pre_layout(store: Store, work: Path, say, rules_path: Path = c.PREREG, pin: str = c.PREREG_SHA256) -> list[str]:
    """Before the station pull's layout step: would counts and judge accept every observation marker? Yes or no only."""
    require_main()
    rules = c.load_rules(rules_path, pin)
    bad = []
    for (station, month), (state, _) in marker_states(rules, store, work).items():
        say(f"{station} {month}: {state}")
        if state != "present":
            bad.append(f"{station} {month}")
    say("every needed station-month marker is usable: " + ("no (" + ", ".join(bad) + ")" if bad else "yes"))
    say("Not checked here: that the observation files can be read. counts checks that before it takes any record.")
    return bad


def ready(store: Store, say, rules_path: Path = c.PREREG, pin: str = c.PREREG_SHA256) -> list[str]:
    """Says present or missing per station-month and returns the missing ones. It lists names and opens no object."""
    rules = c.load_rules(rules_path, pin)
    have = set(store.list(TRUTH_PREFIX))
    missing = []
    for (station, month), key in truth_keys(rules).items():
        say(f"{station} {month}: {'present' if key in have else 'missing'}")
        if key not in have:
            missing.append(f"{station} {month}")
    say(f"{len(missing)} station-months missing: {', '.join(missing)}" if missing else
        "every station-month the test needs is marked (names only: a marked month can still hold no rows)")
    return missing


# ---------------------------------------------------------------- reading the archive
def parquet(store: Store, prefixes: list[str], work: Path, hashes: dict) -> list[str]:
    keys = [k for prefix in prefixes for k in store.list(prefix) if k.endswith(".parquet")]
    files = fetch(store, keys, work)
    for key, f in files.items():
        hashes[key] = hashlib.sha256(f.read_bytes()).hexdigest()
    return [str(f) for f in files.values()]


def query(files: list[str], columns: str, where: str, args: list) -> list[tuple]:
    import duckdb
    if not files:
        raise c.Refused("no archive files to read")
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    return con.execute(f"SELECT {columns} FROM read_parquet(?, union_by_name = true, hive_partitioning = false) WHERE {where}",
                       [files, *args]).fetchall()


def may_months(rules: dict) -> list[str]:
    """The May after each winter: it holds the last six UTC hours of 30 April local."""
    return sorted({f"{w.last.year}-05" for w in all_winters(rules)})


def may_statement(may: dict, stations: list[str]) -> str:
    """Said with every counts and official-run result (design doc, second note of 2026-12-29). Yes or no, no counts."""
    parts = []
    for month, read in sorted(may.items()):
        lacking = [s for s in stations if s not in read]
        parts.append(f"{month[:4]} read" if not lacking else f"{month[:4]} no report in those hours at any station"
                     if len(lacking) == len(stations) else f"{month[:4]} read, no report in those hours at {', '.join(lacking)}")
    return "The last six UTC hours of 30 April, from May files: " + "; ".join(parts)


OBS_WHERE = ("source = 'wind-obs' AND kind = 'observation' AND model = 'iem-asos' AND period_label = 'obs' "
             "AND list_contains(?, station_id)")


def must_be_readable(rules: dict, store: Store, work: Path, loaded: dict) -> None:
    """Every station-month marked with rows has rows that can be read. Station names and months only, no values: counts
    asks this before its record, so an unreadable month refuses and nothing is committed."""
    files = parquet(store, [f"archive/source=wind-obs/month={m}/" for m in sorted({*truth_months(rules), *may_months(rules)})],
                    work, {})
    found = set(query(files, "DISTINCT station_id, strftime(valid_end, '%Y-%m')", OBS_WHERE, [c.pool(rules)]))
    refuse_unreadable(loaded, found)


def refuse_unreadable(loaded: dict, found: set) -> None:
    short = sorted(k for k, n in loaded.items() if n and k not in found)
    if short:
        raise c.Refused(f"{len(short)} station-months are marked with rows but none can be read (first {short[0]})")


def load_reports(rules: dict, store: Store, work: Path, loaded: dict, hashes: dict, may: dict) -> dict[str, list]:
    """may is filled with month -> the stations with a report of 30 April's last hours in a May file."""
    stations = c.pool(rules)
    files = parquet(store, [f"archive/source=wind-obs/month={m}/" for m in truth_months(rules)], work, hashes)
    where = OBS_WHERE
    rows = query(files, OBS_COLUMNS, where, [stations])
    readable = set()   # which station-Mays hold rows at all: station names only, nothing of May's later hours is used
    for month in may_months(rules):   # only the hours that are still 30 April local; nothing else of May is read
        late = parquet(store, [f"archive/source=wind-obs/month={month}/"], work, hashes)
        may[month] = []
        if late:
            end = datetime(int(month[:4]), 5, 1, tzinfo=c.tz(rules)).timestamp()
            got = query(late, OBS_COLUMNS, where + " AND epoch(valid_end) < ?", [stations, end])
            may[month] = sorted({r[3] for r in got})
            rows += got
            readable |= {(r[0], month) for r in query(late, "DISTINCT station_id", where, [stations])}
    rows = [(*r[:5], utc(r[5]), r[6], r[7], r[8], r[9]) for r in rows]
    have = {(r[3], f"{r[5]:%Y-%m}") for r in rows if f"{r[5]:%Y-%m}" not in may} | readable
    refuse_unreadable(loaded, have)
    return c.reports_from_rows(rows, stations)


def load_forecast(rules: dict, store: Store, work: Path, marked: dict, hashes: dict, values: bool) -> list[tuple]:
    """Forecast rows. values=False (counts) does not select the value column at all."""
    ms = sorted({f"{t:%Y-%m}" for _, t in marked})
    files = parquet(store, [f"archive/source=station-gust/month={m}/" for m in ms], work, hashes)
    rows = query(files, FC_KEYS + (", value, epoch(fetched_at)" if values else ""),
                 "source = 'station-gust' AND list_contains(?, station_id)", [c.pool(rules)])
    rows = [(r[0], r[1], r[2], utc(r[3]), utc(r[4]), *r[5:]) for r in rows]
    keys: dict[tuple, set] = {}
    for r in rows:
        keys.setdefault((r[1], r[3]), set()).add((r[2], r[4], r[5]))
    wrong = [k for k, n in marked.items() if len(keys.get(k, ())) != n]
    if wrong:
        raise c.Refused(f"the archive does not hold what the pull marked for {len(wrong)} runs "
                        f"(first {wrong[0][0]} {wrong[0][1]:%Y-%m-%d})")
    return rows


def read_truth(rules: dict, reports: dict) -> dict[tuple[str, str], c.Read]:
    return {(s, w.name): c.Read(rules, reports[s], w) for s in c.pool(rules) for w in all_winters(rules)}


def presence(rules: dict, keys: list[tuple]) -> dict[tuple, tuple[int, int]]:
    """(model, station, winter, lead) -> (lift days with every instant, days). From keys alone."""
    have = {(r[1], r[2], r[3], r[4]) for r in keys if r[5] == "instant"}
    out = {}
    for model, src in rules["sources"].items():
        for w in c.winters_of(rules, model):
            for lead in src["leads"]:
                runs = [(c.run_of(rules, model, w.date(d), lead), c.instants(rules, model, w.date(d), lead)) for d in range(w.days)]
                for s in c.pool(rules):
                    out[(model, s, w.name, lead)] = (sum(all((model, s, run, t) in have for t in ts) for run, ts in runs), w.days)
    return out


def source_data(rules: dict, model: str, reads: dict, fc: dict) -> c.Data:
    winters, leads, stations = c.winters_of(rules, model), rules["sources"][model]["leads"], c.pool(rules)
    data = c.Data(model, stations, winters, leads)
    for s, station in enumerate(stations):
        for w, wi in enumerate(winters):
            r = reads[(station, wi.name)]
            data.truth[s, w, :len(r.truth)] = r.truth
            data.truth30[s, w, :len(r.truth30)] = r.truth30
            data.gust_max[s, w, :wi.days] = r.gust_max
            data.gust_share[s, w] = r.gust_share
            for d in range(wi.days):
                for li, lead in enumerate(leads):
                    data.f[s, w, d, li] = c.day_value(rules, fc, model, station, wi.date(d), lead)
    return data


# ---------------------------------------------------------------- counts output (no forecast value, no score)
def counts_lines(rules: dict, reads: dict, present: dict) -> list[str]:
    r = rules["sample_rules"]
    out = ["Coverage, by station and winter (lift days; nothing here compares a forecast with an observation)"]
    names = sorted({w for _, w in reads})
    for winter in names:
        pooled = []
        for (station, w), x in sorted(reads.items()):
            if w != winter:
                continue
            truth = x.truth[c.PRE_DAYS:]
            days, valid = len(truth), int((truth >= 0).sum())
            windy = [(0, int(d)) for d in np.flatnonzero(truth == c.EVENT)]
            ok = valid / days >= r["min_station_truth_share"] and x.gust_share >= r["min_gust_report_share"]
            pooled += windy if ok else []   # a storm is dates with an event at any used station
            out.append(f"{winter} {station}: {'in' if ok else 'OUT of this winter'}; valid days {valid} of {days} "
                       f"(truth share {valid / days:.0%}); gust-report share {x.gust_share:.1%} "
                       f"({x.gust_reports} of {x.reports_with_mean}); windy days {len(windy)}; storms {c.storms(windy)}")
            out.append("    days lost: " + ", ".join(f"{k} {v}" for k, v in x.lost.items()))
            out.append("    lost to ice: " + "; ".join(f"{rule} {v['reports']} lift-hour reports, {v['station-hours']} station-hours, "
                                                      f"{v['lift days']} lift days" for rule, v in x.ice.items()))
            have = [f"{m} day {lead}: {n} of {d}" for (m, s, wn, lead), (n, d) in sorted(present.items()) if (s, wn) == (station, w)]
            out.append("    forecast presence: " + ("; ".join(have) or "none"))
        out.append(f"{winter} stations in: storms {c.storms(pooled)}")
    return out


# ---------------------------------------------------------------- the record
def records(store: Store, kind: str) -> list[dict]:
    """Every earlier run of a kind ('counts' or 'run'), oldest first: finished, stopped, closed or never finished."""
    keys = store.list(LOOKS)
    numbers = sorted({int(m[1]) for k in keys if (m := re.match(re.escape(LOOKS + kind) + r"(\d+)/", k))})
    out = []
    with tempfile.TemporaryDirectory() as tmp:
        for n in numbers:
            base = f"{LOOKS}{kind}{n}/"
            first = next((base + x for x in ("claim.json", "started.json") if base + x in keys), None)
            if first is None:
                raise c.Refused(f"{base} has files but no claim; look at the record by hand")
            claim = json.loads(store.get(first, Path(tmp) / f"c{n}.json").read_text())
            body = {x: json.loads(store.get(f"{base}{x}.json", Path(tmp) / f"{x}{n}.json").read_text())
                    for x in ("result", "stopped", "closed", "set-aside") if f"{base}{x}.json" in keys}
            verdicts = (body.get("result") or body.get("closed") or {}).get("sources", {})
            out.append({"number": n, **claim, "finished": "result" in body,
                        "verdicts": {m: r["verdict"] for m, r in verdicts.items()},
                        "stopped": body.get("stopped", {}).get("stopped"), "closed": body.get("closed", {}).get("closed"),
                        "aside": body.get("set-aside")})
    return out


UNFINISHED = "started, never finished, reason unknown"


def state(x: dict) -> str:
    """What became of a run, in the words used everywhere it is shown."""
    if x["finished"]:
        aside = f" (set aside for a rerun: {x['aside']['reason']})" if x["aside"] else ""
        return (", ".join(f"{m} {v}" for m, v in x["verdicts"].items()) or "finished") + aside
    before = f"no verdict, stopped ({x['stopped']})" if x["stopped"] else UNFINISHED
    if x.get("from_counts"):   # entered by close-stopped for a counts run: no official run was ever started
        before = f"counts run {x['from_counts']}: {x['counts_state']}"
    if x["closed"]:
        return (f"closed as UNRESOLVED for {', '.join(x['verdicts'])} (reason: {x['closed']['reason']}; verifier: "
                f"{x['closed']['verifier_ref']}). Before that: {before}")
    return before


NONE_COUNTS = "It must be made again (a documented error) or closed with close-stopped."


def standing(runs: list[dict]) -> str:
    """Which official verdicts count. The latest run decides; an earlier finished one never comes back by default."""
    x = runs[-1]
    if x["finished"] and x["aside"]:
        return (f"No verdict counts: run {x['number']}'s verdicts are set aside until a rerun finishes "
                f"(reason: {x['aside']['reason']}; verifier: {x['aside']['verifier_ref']}).")
    if x["finished"]:
        return f"Verdicts that count: those of run {x['number']}."
    if x["closed"]:
        return f"Verdicts that count: run {x['number']}, closed as UNRESOLVED for both sources."
    return f"No verdict counts: run {x['number']} {state(x)}. {NONE_COUNTS}"


def earlier_lines(earlier: list[dict], kind: str = "official") -> list[str]:
    return [f"earlier {kind} run {x['number']}: {state(x)}" for x in earlier]


def record(store: Store, kind: str, number: int, name: str, body: dict) -> None:
    with tempfile.TemporaryDirectory() as tmp:
        f = Path(tmp) / name
        f.write_text(json.dumps(body, indent=1, default=str))
        store.put_new(f"{LOOKS}{kind}{number}/{name}", f)


def why_of(e: BaseException) -> str:
    """Ours say what is wrong; a library's message can quote a value, so for those the name and place only."""
    if isinstance(e, (c.Stop, c.Refused)):
        return f"{type(e).__name__}: {e}"
    last = traceback.extract_tb(e.__traceback__)[-1]
    return f"{type(e).__name__} at {Path(last.filename).name}:{last.lineno}"


def still_owed(store: Store, rerun: bool) -> str:
    try:
        runs = records(store, "run")
        if not runs:
            return " Counts has run, so the official run is still owed." if records(store, "counts") else ""
        return f" The rerun is still owed. So far: {standing(runs)}" if rerun else ""
    except (Exception, SystemExit):  # noqa: BLE001  the stop itself must still come through
        return " Whether an official run is still owed could not be checked."


@contextlib.contextmanager
def before_the_record(store: Store, say, what: str, rerun: bool = False):
    """A stop before the claim uses nothing up and needs no record; the output says so, and what is still owed."""
    try:
        yield
    except BaseException:
        say(f"This attempt ended before its record was made: nothing was {what}, and no record is needed."
            + still_owed(store, rerun))
        raise


def set_aside(store: Store, say, reason: str, verifier: str) -> None:
    """A rerun means an error is confirmed: from now the finished run's verdicts do not count, whatever becomes of this one."""
    runs = records(store, "run")
    if not runs or not runs[-1]["finished"]:
        return
    number = runs[-1]["number"]
    if not runs[-1]["aside"]:
        record(store, "run", number, "set-aside.json",
               {"reason": reason, "verifier_ref": verifier, "commit": code_commit(), "at": datetime.now(c.UTC).isoformat()})
    say(f"Run {number}'s verdicts are set aside until the rerun finishes. No verdict counts.")


def require_main() -> None:
    if why := on_main.problem():
        raise c.Refused(why)


@contextlib.contextmanager
def stop_recorded(rules: dict, store: Store, kind: str, number: int, may: dict, say):
    """Once a run is on record, whatever ends it early is written beside it: no verdict for any source."""
    try:
        yield
    except BaseException as e:
        record(store, kind, number, "stopped.json", {"stopped": why_of(e), "sources_affected": list(rules["sources"]),
                                                     "last_hours_of_30_april": may_statement(may, c.pool(rules)) if may else
                                                     "not reached: stopped before the observations were read",
                                                     "at": datetime.now(c.UTC).isoformat()})
        if kind == "run":
            say(f"Official run {number} stopped before its verdicts were written. No verdict counts. {NONE_COUNTS}")
        else:
            say(f"Counts run {number} stopped. Run counts again once a documented error is fixed; if none is found, close-stopped "
                "records both sources as UNRESOLVED.")
        raise


def code_commit() -> str:
    sha = os.environ.get("GITHUB_SHA")
    if not sha:
        r = subprocess.run(["git", "-C", str(c.HERE), "rev-parse", "HEAD"], capture_output=True, text=True)
        sha = r.stdout.strip() if not r.returncode else ""
    if not sha:
        raise c.Refused("the code commit is not known")
    return sha


def inputs_hash(hashes: dict) -> str:
    return hashlib.sha256(json.dumps(sorted(hashes.items())).encode()).hexdigest()


def gate(store: Store, work: Path, rules_path: Path, pin: str):
    rules = c.load_rules(rules_path, pin)
    c.check_open(rules)
    return rules, pull_markers(rules, store, work, pin), truth_markers(rules, store, work)


def counts(store: Store, work: Path, say, rules_path: Path = c.PREREG, pin: str = c.PREREG_SHA256) -> list[str]:
    require_main()
    with before_the_record(store, say, "tallied"):
        rules, pulled, loaded = gate(store, work, rules_path, pin)
        commit = code_commit()
        hashes, may = {}, {}
        keys = load_forecast(rules, store, work, pulled, hashes, values=False)   # keys only; a short archive refuses here
        must_be_readable(rules, store, work, loaded)
        before = records(store, "counts")
        runs = records(store, "run")
        for line in earlier_lines(before, "counts") + earlier_lines(runs) + ([standing(runs)] if runs else []):
            say(line)
    number = len(before) + 1
    started = {"rules_sha256": pin, "commit": commit, "at": datetime.now(c.UTC).isoformat()}
    record(store, "counts", number, "started.json", started)   # before any observation is read
    say(f"counts run {number} is on record; the look is committed")
    with stop_recorded(rules, store, "counts", number, may, say):
        reports = load_reports(rules, store, work, loaded, hashes, may)
        claim = {**started, "inputs_sha256": inputs_hash(hashes), "may_files": may}
        record(store, "counts", number, "claim.json", claim)   # before anything is tallied
        lines = counts_lines(rules, read_truth(rules, reports), presence(rules, keys))
        lines.append(may_statement(may, c.pool(rules)))
        record(store, "counts", number, "result.json", {**claim, "last_hours_of_30_april": lines[-1], "lines": lines})
    for line in lines:
        say(line)
    return lines


def guarded(say, name: str, diagnostic) -> dict | None:
    """A diagnostic decides nothing, so its fault is noted where it would have stood and the rest goes on."""
    try:
        return diagnostic()
    except (Exception, SystemExit) as e:  # noqa: BLE001
        say(f"diagnostic failed: {name}: {why_of(e)}")
        return {"diagnostic failed": why_of(e)}


def judge(store: Store, work: Path, say, reason: str = "", verifier: str = "", rules_path: Path = c.PREREG,
          pin: str = c.PREREG_SHA256, self_test=None) -> dict:
    require_main()
    with before_the_record(store, say, "scored", bool(reason.strip())):
        if reason.strip() and verifier.strip():
            set_aside(store, say, reason, verifier)   # first: it holds even if this attempt goes no further
        rules, pulled, loaded = gate(store, work, rules_path, pin)
        if not any(x["finished"] and x["rules_sha256"] == pin for x in records(store, "counts")):
            raise c.Refused("no finished counts run is on record for this rules file")
        earlier = records(store, "run")
        if earlier and not (reason.strip() and verifier.strip()):
            open_run = not (earlier[-1]["finished"] or earlier[-1]["closed"])
            other = " If no error is found, use close-stopped instead." if open_run else ""
            raise c.Refused(f"the official run is on record ({len(earlier)} so far). A rerun is only to correct a documented "
                            f"error: it needs --rerun-reason and --verifier-ref.{other}\n" + "\n".join(earlier_lines(earlier) + [standing(earlier)]))
        commit = code_commit()
        if self_test is None:
            import wind_selftest as selftest
            self_test = selftest.run
        tested = self_test(rules)
        if not tested["ok"]:
            raise c.Refused("the self-test does not pass on this commit; nothing was read from the test data")
        hashes, may = {}, {}
        reports = load_reports(rules, store, work, loaded, hashes, may)
        rows = load_forecast(rules, store, work, pulled, hashes, values=True)
    number = len(earlier) + 1
    claim = {"rules_sha256": pin, "inputs_sha256": inputs_hash(hashes), "commit": commit, "at": datetime.now(c.UTC).isoformat(),
             "rerun_reason": reason or None, "verifier_ref": verifier or None, "self_test": tested, "may_files": may}
    record(store, "run", number, "claim.json", claim)   # before any score is computed
    say(f"official run {number} is on record")
    for line in earlier_lines(earlier):
        say(line)
    with stop_recorded(rules, store, "run", number, may, say):
        reads = read_truth(rules, reports)
        fc = c.forecast_index(rows, c.pool(rules))
        datas = {m: source_data(rules, m, reads, fc) for m in rules["sources"]}
        result = {"sources": {m: c.judge_source(rules, d) for m, d in datas.items()}, "choices": c.CHOICES,
                  "last_hours_of_30_april": may_statement(may, c.pool(rules)),
                  "earlier_runs": [{"number": x["number"], "commit": x["commit"], "verdicts": x["verdicts"], "state": state(x)}
                                   for x in earlier]}
        record(store, "run", number, "result.json",   # the verdicts are on record before any diagnostic runs
               {**{k: claim[k] for k in ("rules_sha256", "inputs_sha256", "commit")}, **result})
    for m, r in result["sources"].items():
        beside = "".join(f"run {x['number']} {x['verdicts'].get(m) or state(x)} | " for x in earlier)
        say(f"{m}: {beside}{'this run ' + str(number) + ' ' if earlier else ''}{r['verdict']}"
            + "".join(f"\n    {w}" for w in r["why"]))
    say(result["last_hours_of_30_april"])
    say(f"Verdicts that count: those of run {number}.")
    scored = {m: r["multiplier"] for m, r in result["sources"].items() if "multiplier" in r}
    extra = {"diagnostics": {m: guarded(say, m, lambda: c.diagnostics(rules, datas[m], k)) for m, k in scored.items()},
             "hrrr_minus_nbm": guarded(say, "HRRR minus NBM", lambda: c.between_sources(
                 rules, datas["hrrr"], scored["hrrr"], datas["nbm"], scored["nbm"])) if len(scored) == 2 else None}
    record(store, "run", number, "diagnostics.json", extra)
    say(json.dumps({**result, **extra}, indent=1, default=str))
    return {**result, **extra}


def close_stopped(store: Store, say, reason: str = "", verifier: str = "", rules_path: Path = c.PREREG,
                  pin: str = c.PREREG_SHA256) -> None:
    """No error was found after a stop: both sources UNRESOLVED, their judging winters used up. Computes nothing."""
    if why := on_main.problem():
        raise c.Refused(why)
    if not (reason.strip() and verifier.strip()):
        raise c.Refused("close-stopped needs --rerun-reason and --verifier-ref")
    rules = c.load_rules(rules_path, pin)
    runs = records(store, "run")
    if not runs:   # a counts run that stopped leaves no way to an official run: enter the verdict as one
        tries = records(store, "counts")
        if not tries or tries[-1]["finished"]:
            raise c.Refused("there is nothing to close: no official run is on record and the latest counts run did not stop "
                            "(a stop before the claim needs no record)")
        t = tries[-1]
        record(store, "run", 1, "claim.json", {"rules_sha256": pin, "commit": code_commit(), "at": datetime.now(c.UTC).isoformat(),
                                               "from_counts": t["number"], "counts_state": state(t),
                                               "may_files": t.get("may_files", {})})
        runs = records(store, "run")
    last = runs[-1]
    if last["finished"]:
        raise c.Refused(f"run {last['number']}'s verdicts are already written: it cannot be closed as stopped")
    if last["closed"]:
        raise c.Refused(f"run {last['number']} is already closed: {state(last)}")
    body = {"sources": {m: {"verdict": "UNRESOLVED", "why": [f"closed after a stop or an unfinished run: {reason}"]}
                        for m in rules["sources"]},
            "closed": {"reason": reason, "verifier_ref": verifier}, "rules_sha256": pin, "commit": code_commit(),
            "last_hours_of_30_april": may_statement(last["may_files"], c.pool(rules)) if last.get("may_files") else
            "The last six UTC hours of 30 April, from May files: not established, the stopped run did not get that far",
            "at": datetime.now(c.UTC).isoformat()}
    record(store, "run", last["number"], "closed.json", body)
    runs = records(store, "run")
    for line in earlier_lines(runs) + [standing(runs), body["last_hours_of_30_april"]]:
        say(line)


def say_and_summarise(line: str) -> None:
    print(line, flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(line + "\n")


def main(a: list[str]) -> int:
    if len(a) < 2 or a[1] not in ("self-test", "ready", "pre-layout", "counts", "judge", "close-stopped"):
        print(__doc__)
        return 2
    work, mode = Path(a[0]), a[1]
    work.mkdir(parents=True, exist_ok=True)
    opt = lambda name: a[a.index(name) + 1] if name in a and a.index(name) + 1 < len(a) else ""
    try:
        if mode == "self-test":
            import wind_selftest as selftest
            out = selftest.run(c.load_rules(), say_and_summarise)
            say_and_summarise("SELF-TEST PASSED" if out["ok"] else "SELF-TEST FAILED")
            return 0 if out["ok"] else 1
        c.check_open(c.load_rules())   # refuse before the bucket is touched
        if not os.environ.get("R2_BUCKET"):
            raise c.Refused("no bucket: set R2_BUCKET")
        store = Store(f"s3://{os.environ['R2_BUCKET']}")
        if mode == "ready":
            return 1 if ready(store, say_and_summarise) else 0
        if mode == "pre-layout":
            return 1 if pre_layout(store, work, say_and_summarise) else 0
        if mode == "counts":
            counts(store, work, say_and_summarise)
        elif mode == "close-stopped":
            close_stopped(store, say_and_summarise, opt("--rerun-reason"), opt("--verifier-ref"))
        else:
            judge(store, work, say_and_summarise, opt("--rerun-reason"), opt("--verifier-ref"))
        return 0
    except c.Refused as e:
        say_and_summarise(f"REFUSED: {e}")
        return 2
    except c.Stop as e:
        say_and_summarise(f"STOPPED: {e}")
        return 3
    except Exception as e:  # noqa: BLE001  a library's message can quote a value: name and place only
        say_and_summarise(f"FAILED: {type(e).__name__}")
        for f in traceback.extract_tb(e.__traceback__):   # no source lines or messages
            print(f"  {Path(f.filename).name}:{f.lineno} in {f.name}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
