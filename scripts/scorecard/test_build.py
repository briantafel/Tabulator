#!/usr/bin/env python3
"""Tests for build.py: small hand-made histories whose scores can be worked out by hand. Plain script, or pytest.

    python3 scripts/scorecard/test_build.py
    python3 scripts/scorecard/test_build.py --sample out.json --repo <full clone>   made-up station readings on our real issued files,
                                                                                     for laying out the page (marked "sample": true)
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build as B  # noqa: E402

RESORTS = [{"id": "alta", "name": "Alta", "region": "Utah", "tz": "America/Denver"}, {"id": "vail", "name": "Vail", "region": "Colorado", "tz": "America/Denver"},
           {"id": "stowe", "name": "Stowe", "region": "Vermont", "tz": "America/New_York"}]
COLS = ("source", "model", "paid", "tier", "pair_quality", "space", "resort_id", "local_date", "lead_day", "issue_ts", "fc_amount", "station_id",
        "truth_source", "obs_depth_gain_cm", "obs_depth_peak_gain_cm", "obs_swe_gain_mm")
TYPES = ("VARCHAR", "VARCHAR", "BOOLEAN", "VARCHAR", "VARCHAR", "VARCHAR", "VARCHAR", "DATE", "INTEGER", "TIMESTAMPTZ", "DOUBLE", "VARCHAR", "VARCHAR",
         "DOUBLE", "DOUBLE", "DOUBLE")
TCOLS, TTYPES = ("paid", "tier", "pair_quality", "resort_id", "local_date", "var", "station_id", "st_elev", "obs"), \
    ("BOOLEAN", "VARCHAR", "VARCHAR", "VARCHAR", "DATE", "VARCHAR", "VARCHAR", "DOUBLE", "DOUBLE")


def parquet(path: Path, rows: list[dict], cols=COLS, types=TYPES) -> Path:
    import duckdb
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    src = path.with_suffix(".ndjson")
    src.write_text("".join(json.dumps({c: r.get(c) for c in cols}) + "\n" for r in rows))
    spec = ", ".join(f"{c}: '{t}'" for c, t in zip(cols, types))
    con.execute(f"COPY (SELECT * FROM read_json('{src}', format = 'newline_delimited', columns = {{{spec}}})) TO '{path}' (FORMAT parquet)")
    return path


def truth(rid: str, day, snow, water, peak=None, **o) -> dict:
    return {"source": "open-meteo-previous-runs", "model": "ecmwf_ifs025", "paid": False, "tier": "mid", "pair_quality": "strict", "space": "liquid",
            "resort_id": rid, "local_date": str(day), "lead_day": 1, "fc_amount": water, "station_id": f"S-{rid}", "truth_source": "snotel",
            "obs_depth_gain_cm": snow, "obs_depth_peak_gain_cm": peak, "obs_swe_gain_mm": water, **o}


class Repo:
    def __init__(self, resorts=RESORTS):
        self.dir = Path(tempfile.mkdtemp(prefix="scorecard-"))
        self.git("init", "-q", "-b", "main")
        (self.dir / "src/data").mkdir(parents=True)
        (self.dir / "public").mkdir()
        (self.dir / "src/data/resorts.json").write_text(json.dumps({"resorts": resorts}))
        for name in ("projections", "temps"):
            self.commit(name, {"generatedAt": "2026-11-01T00:00:00Z", "resorts": {}}, "2026-11-01T00:00:00Z")

    def git(self, *args, when=None):
        env = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
        if when:
            env |= {"GIT_COMMITTER_DATE": when, "GIT_AUTHOR_DATE": when}
        subprocess.run(["git", "-C", str(self.dir), *args], check=True, env=env, capture_output=True)

    def commit(self, name: str, doc: dict, when: str):
        (self.dir / f"public/{name}.json").write_text(json.dumps(doc))
        self.git("add", "-A")
        self.git("commit", "-q", "--allow-empty", "-m", name, when=when)

    def blend(self, when: str, amounts: dict, **doc):
        """amounts: {resort: {day: (snow, water)}}"""
        self.commit("blend-forecast", {"generatedAt": when, "fetchedAt": when, "version": "blend-v1", **doc, "resorts": {
            r: {"days": [{"date": str(d), "snow": s, "water": w} for d, (s, w) in days.items()]} for r, days in amounts.items()}}, when)


def run(repo: Repo, rows, first: date, today: date, temp_rows=None) -> dict:
    temp = parquet(repo.dir / "t.parquet", temp_rows, TCOLS, TTYPES) if temp_rows else None
    return B.build(repo.dir, parquet(repo.dir / "p.parquet", rows), temp, today, first=first)


def pick(items, **want):
    got = [x for x in items if all(x[k] == v for k, v in want.items())]
    assert len(got) == 1, (want, len(got))
    return got[0]


D0 = date(2026, 12, 1)
D = [D0 + timedelta(i) for i in range(12)]


def refused(fn, words: str):
    try:
        fn()
    except SystemExit as e:
        assert e.code == 2, words
        return
    raise AssertionError(f"not refused: {words}")


def test_as_issued_at_six_in_the_evening():
    """17:59 local counts, 18:01 does not; a resort missing from the newest file is missing, not taken from an older one."""
    r = Repo()
    days = lambda s, w: {d: (s, w) for d in D[1:10]}
    r.blend("2026-12-01T20:00:00Z", {"alta": days(50, 50), "vail": days(7, 7)})
    r.blend("2026-12-02T00:59:00Z", {"alta": days(20, 12)})
    r.blend("2026-12-02T01:01:00Z", {"alta": days(0, 0), "vail": days(0, 0)})
    out = run(r, [truth(x, D[1], 10.0, 11.0) for x in ("alta", "vail")], D0, D[3])
    rows = {x["resort"]: x for x in out["latest"]["resorts"]}
    assert set(rows) == {"alta"} and rows["alta"]["saidSnowCm"] == 20 and rows["alta"]["fellSnowIn"] == 3.937 and rows["alta"]["result"] == "hit"
    assert out["missing"]["resort-days x lead without our forecast"] == 1
    assert out["lastScoredDay"] == str(D[1]) and out["latest"]["said"] == str(D0)


def four_days() -> tuple[Repo, list]:
    """Alta, one issue on D0: said 12, 12, 0, 0 mm for D1..D4; fell 11, 0, 11, 0."""
    r = Repo()
    r.blend("2026-12-01T20:00:00Z", {"alta": {D[1]: (12, 12), D[2]: (12, 12), D[3]: (0, 0), D[4]: (0, 0)}})
    return r, [truth("alta", d, s, w, peak) for d, s, w, peak in ((D[1], 10, 11, 14), (D[2], 0, 0, 0), (D[3], 9, 11, 9), (D[4], 0, 0, 0))]


def test_scores_by_hand():
    r, rows = four_days()
    out = run(r, rows, D0, D[5])
    at = lambda lead, m="water10": pick(out["byLead"], metric=m, window="season", lead=lead)
    assert [at(k)["hits"] for k in (1, 2, 3, 4)] == [1, 0, 0, 0]
    assert at(2)["falseAlarms"] == 1 and at(3)["misses"] == 1 and (at(4)["n"], at(4)["quiet"]) == (1, 1)
    assert at(1)["volumeRatio"] == round(24 / 22, 3), "said 12 + 12 + 0 + 0 over 11 + 0 + 11 + 0"
    t = pick(out["headline"], key="water_hit_1_3")
    # leads 1-3 of the one issue of D0 (later evenings read the same file: 2 to 3 more rows per day)
    assert t["season"]["thin"] is True and t["season"]["low"] is None and t["moved"]["last7"]["verdict"] == "too few events"
    # 3 days from D1: said 24, fell 19 settled and 23 at the peak: both over 15
    c = at(1, "snow3d15")
    assert (c["n"], c["hits"], c["quiet"]) == (2, 1, 1), c     # the next evening's 3 days: said 12, fell 9
    assert pick(out["byLead"], metric="snow3d30", window="season", lead=1)["hits"] == 0
    assert pick(out["coverage"]["regions"], region="Vermont")["notScored"] == ["Stowe"]


def test_three_day_events_do_not_overlap():
    """8 snowy days at one station: 6 windows all over 15 cm, but only 2 that do not overlap. Resorts sharing a station count once."""
    repo = Repo()
    repo.blend("2026-12-01T20:00:00Z", {x: {d: (10, 12) for d in D[1:12]} for x in ("alta", "vail")})
    rows = [truth(x, d, 10, 11, station_id="S-one") for x in ("alta", "vail") for d in D[1:9]]
    out = run(repo, rows, D0, D[9])
    c = pick(out["byLead"], metric="snow3d15", window="season", lead=1)
    assert (c["n"], c["hits"], c["events"], c["thin"]) == (12, 12, 2, True), c
    t = pick(out["headline"], key="snow_catch_3day")
    assert t["season"]["events"] == 2 and t["season"]["n"] == 12
    assert pick(out["byRegion"], region="Utah", metric="snow3d15", leads="1-3")["events"] == 2
    assert pick(out["byLead"], metric="water10", window="season", lead=1)["events"] == 8, "daily rows still count station-days"
    many = [{"station": f"s{i}", "start": D[j], "day": D[j + 2], "region": "Utah", "f": 20, "o": 20} for i in range(9) for j in range(6)]
    assert B.cell(many, "f", "o", 15)["events"] == 18 and B.cell(many, "f", "o", 15)["thin"], "54 windows are 18 events: thin"


def test_missing_is_dropped_never_zero():
    r = Repo()
    r.blend("2026-12-01T20:00:00Z", {"alta": {D[1]: (12, 12), D[2]: (None, None), D[3]: (-0.1, -0.1), D[4]: (12, 12)}})
    out = run(r, [truth("alta", d, 10, 11) for d in D[1:5]], D0, D[5])
    first = [pick(out["byLead"], metric="water10", window="season", lead=k) for k in range(1, 5)]
    assert sum(c["misses"] for c in first) == 0, "a missing forecast was read as zero"
    assert pick(out["byLead"], metric="snow3d15", window="season", lead=1)["n"] == 0
    assert out["missing"]["negative amounts, treated as missing"] > 0
    # a missing station day breaks the 3-day total too, and is counted
    r, rows = four_days()
    out = run(r, [x for x in rows if x["local_date"] != str(D[2])], D0, D[5])
    assert pick(out["byLead"], metric="snow3d15", window="season", lead=1)["n"] == 0
    assert out["missing"]["resort-days x lead without a station reading"] > 0


def test_paid_rows_are_never_read():
    """A paid row with another reading for the same day would stop the run (two truth rows) or change a score."""
    r, rows = four_days()
    clean = run(r, rows, D0, D[5])
    poison = [{**x, "paid": True, "source": "sf", "obs_depth_gain_cm": 99.0, "obs_swe_gain_mm": 99.0, "fc_amount": 99.0} for x in rows]
    dirty = run(r, rows + poison, D0, D[5])
    for x in (clean, dirty):
        x.pop("generatedAt")
    assert clean == dirty
    source = (Path(__file__).parent / "build.py").read_text()
    assert source.count("FROM read_parquet(?)") == source.count("WHERE {STRICT}") == 4 and B.STRICT.startswith("NOT paid AND")
    assert '"public/forecast.json"' not in source and "prereg.json" not in source
    text = json.dumps(clean).lower()
    for word in ("snow-forecast", "snow forecast", "opensnow", "benchmark", "paid"):
        assert word not in text, word


def test_models_on_the_same_resort_days():
    r, rows = four_days()
    extra = [{**truth("alta", D[1], 10, 11, 14), "model": m, "fc_amount": v} for m, v in (("gfs_seamless", 3.0), ("gem_seamless", 12.0))]
    out = run(r, rows + extra, D0, D[5])["models"]
    one = {x["model"]: x for x in out["byLead"] if x["lead"] == 1}
    assert {k: (v["n"], v["hits"], v["misses"]) for k, v in one.items()} == {
        "ours": (1, 1, 0), "ecmwf_ifs025": (1, 1, 0), "gfs_seamless": (1, 0, 1), "gem_seamless": (1, 1, 0)}, "only the day all three have"
    assert all(m["verdict"] == "too few events" for g in out["groups"] for m in g["models"])


def test_nbm_uses_a_run_we_could_have_had():
    r, rows = four_days()
    nbm = lambda at, v: {**truth("alta", D[1], 10, 11, 14), "source": "nbm", "model": "", "issue_ts": at, "fc_amount": v}
    p = parquet(r.dir / "n.parquet", [nbm("2026-12-01T12:00:00Z", 5.0), nbm("2026-12-02T00:00:00Z", 50.0)])
    got = B.load_nbm(p, D0, {"alta": "America/Denver"})
    assert got[("alta", D[1], 1)] == 5.0, "18:00 Denver is 01:00Z: the 00Z run was not out yet"


def test_temperature_moves_to_the_station_height_and_reads_in_f():
    r, rows = four_days()
    r.commit("temps", {"generatedAt": "2026-12-01T20:00:00Z", "resorts": {"alta": {"elevation": 2800, "days": [
        {"date": str(D[1]), "hi": 0.0, "lo": -10.0}]}}}, "2026-12-01T20:00:00Z")
    obs = [{"paid": False, "tier": "mid", "pair_quality": "strict", "resort_id": "alta", "local_date": str(D[1]), "var": v, "station_id": "S-alta", "st_elev": 2600, "obs": o}
           for v, o in (("hi", 0.3), ("lo", -12.0))]
    t = run(r, rows, D0, D[5], obs)["temperature"]
    hi, lo = (pick(t["byLead"], window="season", lead=1, what=w) for w in ("high", "low"))
    assert hi["missF"] == 1.8 and hi["within3F"] == 1, hi           # 0 + 1.3 - 0.3 = 1 C
    assert lo["missF"] == 5.94 and lo["biasF"] == 5.94 and lo["within3F"] == 0, lo
    gone = run(*four_days(), D0, D[5])
    assert gone["temperature"]["available"] is False and "Verify" in gone["temperature"]["why"] and not [x for x in gone["headline"] if x["unit"] == "F"]


def test_ranges():
    assert B.band_around(10, {"p10": 1, "p25": 2, "p50": 4, "p75": 7, "p90": 12}) == {"p10": 7, "p25": 8, "p75": 13, "p90": 18}
    assert B.band_around(1, {"p10": 1, "p25": 2, "p50": 4, "p75": 3, "p90": 12}) == {"p10": 0, "p25": 0, "p75": 1, "p90": 9}
    assert B.band_around(1, {}) is None
    rows = [{"resort": "a", "station": "a", "region": "Utah", "day": D[i], "lead": 6, "kind": "far", "p10": 5, "p25": 6, "p75": 8, "p90": 10, "obs_snow": o, "obs_peak": None}
            for i, o in enumerate((3.8, 3.6, 11.2, 11.4))]
    got = B.inside(rows, "p10", "p90", "obs_snow")
    assert (got["inside"], got["fellBelow"], got["fellAbove"]) == (0.5, 0.25, 0.25) and got["low"] is None
    dry = [{**rows[0], "p90": 1.0, "obs_snow": 9.0}]
    item = pick(B.ranges(dry), kind="far", band="possible")
    assert item["wet"]["n"] == 0 and item["dry"] == {"n": 1, "surprises": 1}


def test_the_midpoint_tests_days_stay_closed():
    """Nothing published scores the ensemble middle at leads 4-7, or splits leads 4-5 by the size of a range."""
    repo = Repo()
    q = {"p10": 0, "p25": 1, "p50": 5, "p75": 8, "p90": 12}
    far = [D0 + timedelta(i) for i in range(6, 10)]
    repo.blend("2026-12-01T20:00:00Z", {"alta": {D0 + timedelta(i): (5, 12) for i in range(1, 10)}})
    repo.commit("projections", {"generatedAt": "2026-12-01T20:00:00Z", "resorts": {"alta": {"issuedAt": "2026-12-01T20:00:00Z", "membersSlr": {"m": []},
        "days": [{"date": str(d), "snow": q, "snowSlr": q} for d in far], "spread": {str(d): q for d in D[1:6]}}}}, "2026-12-01T20:00:00Z")
    out = run(repo, [truth("alta", D0 + timedelta(i), 5, 11) for i in range(1, 11)], D0, D[11])
    assert sorted({x["lead"] for x in out["ranges"]["days7to10"]}) == [8, 9] and all(x["n"] for x in out["ranges"]["days7to10"])
    for x in out["ranges"]["items"]:
        assert x["leads"] == ([6, 7, 8, 9] if x["kind"] == "far" else [1, 2, 3]), x["kind"]
    near, later = (pick(out["ranges"]["items"], kind=k, band="possible")["all"]["n"] for k in ("near", "far"))
    # evenings of D0 and the next day read a file under 36 h old: 3 leads each near; 4 and 3 far
    assert near == 6 and later == 7, (near, later)
    assert [t["leads"] for t in out["headline"] if t["key"] == "range_near"] == [[1, 2, 3]]


def test_storms_and_last_day():
    ev = lambda region, *days: [{"region": region, "day": D[i]} for i in days]
    assert B.storms(ev("Utah", 0, 1, 4) + ev("Sierra", 0, 4)) == 3, "two dry days join, three split; each region counts"
    truth_ = {(r, d): {"swe_mm": 0.0} for d in D for r in "abcde"}
    for r in "abc":
        truth_[(r, D[-1])] = {"swe_mm": None}
    assert B.last_full_day(truth_) == D[-2]
    r, rows = four_days()
    refused(lambda: run(r, rows, D0, D[4] + timedelta(8)), "old truth")


def weeks(seed: int, n: int, shift=0.0):
    """n days of storms over 30 resorts: one weather state per day that lasts, with a week-to-week swing in skill."""
    rng = np.random.default_rng(seed)
    state, top, bottom, day = 0.0, [], [], []
    for d in range(n):
        if d % 7 == 0:
            skill = 0.5 + 0.1 * rng.normal()
        state = 0.6 * state + rng.normal()
        k = int(30 / (1 + np.exp(1.5 - 1.5 * state)))
        p = np.clip(skill + 0.08 * rng.normal() + (shift if d >= n - 7 else 0), 0, 1)
        top += list(rng.random(k) < p)
        bottom += [1] * k
        day += [D0.toordinal() + d] * k
    return np.array(top, float), np.array(bottom, float), np.array(day)


def test_moved_does_not_call_noise_a_trend():
    false = 0
    for s in range(400):
        t, b, d = weeks(s, 49)
        v = B.moved(t, b, d, D0 + timedelta(42), "higher", True, True)["verdict"]
        false += v in ("better", "worse")
    assert false / 400 <= 0.09, f"{false / 400:.3f} of quiet weeks were called a change"
    got = [B.moved(*weeks(s, 49, 0.45), D0 + timedelta(42), "higher", True, True)["verdict"] for s in range(40)]
    assert got.count("better") > 20 and "worse" not in got
    t, b, d = weeks(1, 21)
    assert B.moved(t, b, d, D0 + timedelta(14), "higher", True, True)["verdict"] == "too little history"
    up = B.moved(np.r_[np.full(40, 1.1), np.full(7, 2.0)], np.ones(47), D0.toordinal() + np.arange(47), D0 + timedelta(40), 1.0, True, False)
    assert up["verdict"] == "worse", "a volume ratio moving away from 1 is worse"


def test_ranges_are_wide_enough_and_need_four_weeks():
    t, b, d = weeks(3, 27)
    assert B.ranged(t, b, d)[0] is not None and B.ranged(t, b, d)[1] <= 1.2
    assert B.ranged(t[d < D0.toordinal() + 20], b[d < D0.toordinal() + 20], d[d < D0.toordinal() + 20]) == (None, None)
    missed = 0
    for s in range(150):
        low, high = B.ranged(*weeks(1000 + s, 49))
        missed += not low <= 0.5 <= high
    assert missed / 150 <= 0.16, missed / 150


def test_recipe_changes_are_listed():
    r, rows = four_days()
    r.blend("2026-12-02T20:00:00Z", {"alta": {D[3]: (0, 0), D[4]: (0, 0)}}, farRules={"gfsLead": {}, "bigDay": {}})
    got = run(r, rows, D0, D[5])["changes"]
    assert len(got) == 1 and got[0]["date"] == str(D[1]) and "GFS repair at leads 5-7: False to True" in got[0]["what"]


def test_shallow_clone_is_refused():
    r, rows = four_days()
    thin = Path(tempfile.mkdtemp(prefix="scorecard-")) / "c"
    subprocess.run(["git", "clone", "-q", "--depth", "1", f"file://{r.dir}", str(thin)], check=True, capture_output=True)
    refused(lambda: B.build(thin, parquet(r.dir / "s.parquet", rows), None, D[5], first=D0), "shallow")


# ------------------------------------------------------------------ the sample for the page
def write_sample(out: Path, repo: Path) -> None:
    """Station readings made up from our own last forecast before each day, times noise: plausible, and wrong on purpose."""
    rng = np.random.default_rng(7)
    resorts = [r for r in json.loads((repo / "src/data/resorts.json").read_text())["resorts"] if not r.get("archiveOnly")]
    git = B.Git(repo)
    blend, temps = B.Issued(git, "public/blend-forecast.json"), B.Issued(git, "public/temps.json")
    today = datetime.now(timezone.utc).date()
    last, rows, heat = today - timedelta(2), [], []
    paired = [r for r in resorts if r["region"] in B.REGIONS and (r["region"] != "Canada" or r["id"] in ("cypress", "fernie")) and rng.random() < 0.85]
    d = B.SEASON_START + timedelta(1)
    while d <= last:
        for r in paired:
            when = B.decision(d - timedelta(1), r["tz"])
            x = next((x for x in (blend.at(when) or {"resorts": {}})["resorts"].get(r["id"], {}).get("days", []) if x["date"] == str(d)), None)
            if x is None or rng.random() < 0.02:
                continue
            w = max(0.0, x.get("water") or 0) * rng.lognormal(-0.15, 0.55) + (rng.random() < 0.15) * rng.exponential(4)
            w = round(w / 2.54) * 2.54
            snow = max(0.0, round((w * (x.get("snow") or 0) / max(x.get("water") or 1, 1) * 0.7 + rng.normal(0, 1.5)) / 2.54) * 2.54)
            t = truth(r["id"], d, snow, w, round(snow * 1.25 / 2.54) * 2.54)
            for lead in range(1, 8):
                for m, sd in (("ecmwf_ifs025", 0.5), ("gfs_seamless", 0.7), ("gem_seamless", 0.65)):
                    rows.append({**t, "model": m, "lead_day": lead, "fc_amount": w * rng.lognormal(0, sd + 0.08 * lead) + (rng.random() < 0.1) * rng.exponential(6)})
            for k in range(1, 15):
                rows.append({**t, "source": "nbm", "model": "", "fc_amount": w * rng.lognormal(0, 0.45 + 0.05 * k),
                             "issue_ts": str(datetime(d.year, d.month, d.day, tzinfo=timezone.utc) - timedelta(hours=12 * k))})
            tr = (temps.at(when) or {"resorts": {}})["resorts"].get(r["id"], {})
            y = next((y for y in tr.get("days", []) if y["date"] == str(d)), None)
            if y:
                for var in ("hi", "lo"):
                    heat.append({"paid": False, "tier": "mid", "pair_quality": "strict", "resort_id": r["id"], "local_date": str(d), "var": var,
                                 "station_id": t["station_id"], "st_elev": tr["elevation"] - 50, "obs": y[var] + 0.3 + rng.normal(0, 1.8)})
        d += timedelta(1)
    tmp = Path(tempfile.mkdtemp(prefix="scorecard-"))
    p, t = parquet(tmp / "pairs.parquet", rows), parquet(tmp / "temp_pairs.parquet", heat, TCOLS, TTYPES)
    B.main(["--pairs", str(p), "--temp-pairs", str(t), "--out", str(out), "--repo", str(repo), "--sample"])


if __name__ == "__main__":
    if "--sample" in sys.argv:
        a = sys.argv
        write_sample(Path(a[a.index("--sample") + 1]), Path(a[a.index("--repo") + 1]))
    else:
        for name, fn in list(globals().items()):
            if name.startswith("test_"):
                fn()
                print(f"ok {name}")
