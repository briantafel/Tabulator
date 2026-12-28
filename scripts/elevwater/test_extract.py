"""The extractor end to end on a made-up store and made-up sources (no network, no real reading): the four CSVs load in the
scorer, a second run pulls nothing, a missing NBM block writes no row, and the board parsers are the live collectors'."""
import argparse
import csv
import gzip
import json
import math
import subprocess
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pytest

import core
import extract as X
import score_pairs as S

W = {"2024-25": (date(2024, 11, 1), date(2024, 11, 4), "v4.2", "replicate"), "2025-26": (date(2025, 11, 1), date(2025, 11, 4), "v4.3", "decide")}
JH, SP = (43.5875, -110.828), (47.7462, -121.0859)          # Jackson Hole, Stevens Pass
LO, HI, G = "1:WY:SNTL", "2:WY:SNTL", "3:WA:SNTL"
BOARD, BOARD_WA = "WY-TT-1", "WA-KG-1"


def grid():
    lat, lon = [], []
    for la, lo in (JH, SP):
        for i in range(-18, 19):
            for j in range(-18, 19):
                lat.append(la + i * 0.0225)
                lon.append(lo + j * 0.031)
    return {"lat": np.array(lat), "lon": np.array(lon), "idx": np.arange(len(lat)), "n_full": np.array(len(lat))}


def height(lat, lon):
    return 2400 + 600 * np.sin(lon * 90) * np.cos(lat * 70)


def fake_fetch(skip=()):
    def fetch(cycle, g):
        g = g or grid()
        z = height(g["lat"], g["lon"])
        f = {}
        for e in X.BLOCK_ENDS:
            if (cycle.day, e) in skip:
                continue
            f["apcp", e] = np.maximum(0, 3 + (z - 2400) / 400)
            f["asnow", e] = f["apcp", e] * 0.012
        return f, g
    return fetch


def fake_awdb(url):
    q = dict(p.split("=", 1) for p in url.split("?")[1].split("&"))
    a, b = date.fromisoformat(q["beginDate"]), date.fromisoformat(q["endDate"])
    ds = [a + timedelta(days=i) for i in range((b - a).days + 1)]
    return [{"stationTriplet": s, "data": [{"stationElement": {"elementCode": e, "storedUnitCode": "degF" if e == "TMAX" else "in"},
                                            "values": [{"date": d.isoformat(), "value": 25 if e == "TMAX" else round(10 + 0.3 * i, 2)} for i, d in enumerate(ds)]}
                                           for e in X.ELEMENTS]} for s in q["stationTriplets"].split(",")]


def parquet(path, rows):
    import duckdb
    cols = ["source", "station_id", "resort_id", "variable", "period_label", "value", "issued_at", "fetched_at", "valid_start", "valid_end", "parser_version"]
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    types = {"value": "DOUBLE", "issued_at": "TIMESTAMPTZ", "fetched_at": "TIMESTAMPTZ", "valid_start": "TIMESTAMPTZ", "valid_end": "TIMESTAMPTZ"}
    con.execute("CREATE TABLE t(" + ", ".join(f"{c} {types.get(c, 'VARCHAR')}" for c in cols) + ")")
    con.executemany("INSERT INTO t VALUES (" + ", ".join("?" * len(cols)) + ")", [[r.get(c) for c in cols] for r in rows])
    path.parent.mkdir(parents=True, exist_ok=True)
    con.execute(f"COPY t TO '{path}' (FORMAT parquet)")


def make_store(root):
    # one station's 2025-26 winter is already in the archive: NRCS must not be asked for it
    rows = []
    for i in range(182):
        d = date(2025, 11, 1) + timedelta(days=i)
        for var, v in (("precip_accum", 500 + 12.0 * i), ("swe", 100 + 12.0 * i), ("temp_max", -4.0)):
            rows.append({"source": "snotel", "station_id": LO, "variable": var, "period_label": "daily", "value": v,
                         "valid_start": f"{d}T08:00:00Z", "fetched_at": "2026-05-02T00:00:00Z"})
    for m in sorted({r["valid_start"][:7] for r in rows}):
        parquet(root / f"archive/source=snotel/month={m}/a.parquet", [r for r in rows if r["valid_start"].startswith(m)])
    # a morning report (7 am Mountain = 14Z) for the board; new snow 10 cm, water 9 mm
    parquet(root / "archive/source=cocorahs/month=2025-11/a.parquet",
            [{"source": "cocorahs", "station_id": b, "variable": var, "period_label": "24h", "value": v, "valid_end": "2025-11-03T15:00:00Z",
              "fetched_at": "2026-05-02T00:00:00Z"} for b in (BOARD, BOARD_WA) for var, v in (("precip_24h", 9.0), ("new_snow_24h", 10.16))])
    nbm = [{"source": "nbm", "resort_id": "stevens-pass", "variable": var, "value": v, "parser_version": "nbm-3", "issued_at": "2025-10-31T12:00:00Z",
            "valid_start": f"2025-11-02T{h:02d}:00:00Z", "fetched_at": "2025-10-31T18:00:00Z"}
           for h in (6, 12, 18) for var, v in (("precip", 2.0), ("snow_level_min", 900.0), ("snow_level_max", 1100.0))]
    nbm += [{**r, "valid_start": f"2025-11-03T{h}:00:00Z"} for h in ("00", "06") for r in nbm[:3]]
    parquet(root / "archive/source=nbm/month=2025-11/a.parquet", nbm)
    # Previous Runs replies, hourly
    times = [(datetime(2025, 10, 30) + timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M") for h in range(24 * 9)]
    hourly, units = {"time": times}, {}
    for L in X.LEADS:
        hourly[f"precipitation_previous_day{L}"] = [0.5] * len(times)
        hourly[f"temperature_2m_previous_day{L}"] = [-6.0] * len(times)
        units |= {f"precipitation_previous_day{L}": "mm", f"temperature_2m_previous_day{L}": "°C"}
    for rid in ("jackson-hole", "stevens-pass"):
        for m in X.MODELS:
            p = root / f"raw/source=open-meteo-previous-runs/backfill/om-{rid}-{m}-2025.json.gz"
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(gzip.compress(json.dumps({"hourly": hourly, "hourly_units": units}).encode()))


def inputs(tmp):
    st = [{"id": LO, "elev_m": 2150.0, "lat": JH[0] + .02, "lon": JH[1]}, {"id": HI, "elev_m": 2800.0, "lat": JH[0] - .03, "lon": JH[1] - .02},
          {"id": G, "elev_m": 1250.0, "lat": SP[0] + .01, "lon": SP[1]}]
    lists = {"stations": st,
             "pairs": [{"id": f"{LO}~{HI}", "range": "Wyoming", "low": LO, "high": HI, "mid_lat": JH[0], "mid_lon": JH[1] - .01, "mid_m": 2475.0, "forward_only": False}],
             "guard": [{"id": s, "resort": r, "tier": "below", "forward_only": False} for s, r in ((LO, "jackson-hole"), (G, "stevens-pass"))],
             "boards": [{"id": b, "source": "cocorahs", "elev_m": e, "lat": p[0], "lon": p[1], "resort": r}
                        for b, e, p, r in ((BOARD, 1900, JH, "jackson-hole"), (BOARD_WA, 900, SP, "stevens-pass"))]}
    (tmp / "lists.json").write_text(json.dumps(lists))
    (tmp / "boards.json").write_text("[]")
    (tmp / "stations.json").write_text(json.dumps([{"stationTriplet": s["id"], "dataTimeZone": -8.0} for s in st]))
    return lists


def args(tmp, out):
    return argparse.Namespace(lists=str(tmp / "lists.json"), stations=str(tmp / "stations.json"), store=str(tmp / "store"),
                              out=str(tmp / out), work=str(tmp / f"work-{out}"), time_budget_min=None, boards=None)


def rows(path):
    return list(csv.DictReader(open(path)))


def test_end_to_end_then_nothing_is_pulled_again(tmp_path, monkeypatch):
    monkeypatch.setattr(X, "WINTERS", W)
    monkeypatch.setattr(X, "CLIMO_YEARS", (2023,))
    make_store(tmp_path / "store")
    lists = inputs(tmp_path)
    monkeypatch.setattr(X, "check_lists", lambda *a: None)          # these lists are made by hand; checked on its own below
    asked, board_jobs = [], []

    def awdb(url):
        asked.append(url)
        return fake_awdb(url)

    def no_boards(job, work):
        board_jobs.append(job)
        return {}

    X.extract(args(tmp_path, "a"), fetch=fake_fetch(skip={(1, 42)}), dem=lambda lat, lon, need: height(lat[need], lon[need]), awdb=awdb,
              boards_fetch=no_boards)
    out = tmp_path / "a"
    lines, guard, read = rows(out / "lines.csv"), rows(out / "guard.csv"), rows(out / "readings.csv")
    # 8 days x 4 leads, less the one block the cycle of 1 November 2025 (and 2024) lacks: lead 1 of 2 November, both winters
    assert len(lines) == 8 * 4 - 2
    assert not [r for r in lines if r["date"] == "2025-11-02" and r["lead"] == "1"]
    assert {r["ok"] for r in lines} == {"1"} and {r["nbm_version"] for r in lines} == {"v4.2", "v4.3"}
    assert {r["paid"] for r in guard} == {"0"} and {r["kind"] for r in guard} == {"snotel", "board"}
    assert not [r for r in guard if r["date"] == "2025-11-02" and r["lead"] == "1" and r["kind"] == "snotel"]
    assert all(r["date"].startswith("2025-") for r in guard)
    assert all(r["rho_live"] and r["rho_fix"] and r["water_mm"] for r in guard if r["kind"] == "snotel")
    one = next(r for r in read if r["station"] == LO and r["date"] == "2025-11-01")
    assert float(one["prec_gain_mm"]) == 12.0 and float(one["tmax_c"]) == -4.0        # from the archive
    assert all(LO not in u for u in asked if "beginDate=2025" in u)
    hit = [r for r in guard if r["station"] == BOARD and r["date"] == "2025-11-02" and r["obs_mm"]]
    assert sorted(r["lead"] for r in hit) == ["2", "3", "4"] and float(hit[0]["obs_snow_in"]) == 4.0 and float(hit[0]["live_snow_in"]) > 0
    assert float(hit[0]["fix_snow_in"]) == pytest.approx(float(hit[0]["live_snow_in"]) * float(hit[0]["g"]), abs=.01)
    # Stevens Pass base is under NBM's 1,000 m line that day at lead 2: today's rule gives no snow there, in both arms
    wa = next(r for r in guard if r["station"] == BOARD_WA and r["date"] == "2025-11-02" and r["lead"] == "2")
    assert float(wa["live_snow_in"]) == 0.0 == float(wa["fix_snow_in"])
    done = json.loads((out / "_done.json").read_text())
    assert done["lists_sha256"] == X.sha256(tmp_path / "lists.json") and done["rules_sha256"] == X.sha256(X.HERE / "ewg-1.json")
    assert done["replay"]["board replay days"] > 0 and done["replay"]["board replay days with fewer than 3 models"] == 0
    assert done["replay"]["board replay days on the 2 C snow-line fallback"] > 0            # Stevens: one archived cycle only
    D = S.load(out, lists)
    assert len(D["lines"]) == len(lines) and len(D["guard"]) == len(guard)

    def never(*a, **k):
        raise AssertionError("a source was asked again")

    n = len(board_jobs)
    assert X.extract(args(tmp_path, "b"), fetch=never, dem=never, awdb=never, boards_fetch=never) == 0
    assert (tmp_path / "b" / "lines.csv").read_bytes() == (out / "lines.csv").read_bytes() and len(board_jobs) == n


def test_the_point_downscale_and_triangle_are_linear():
    g = grid()
    pt = X.Point(JH[0] + .005, JH[1] + .007, g["lat"], g["lon"])
    assert float(np.dot(pt.bary, g["lat"][pt.tri])) == pytest.approx(JH[0] + .005)
    assert float(np.dot(pt.bary, g["lon"][pt.tri])) == pytest.approx(JH[1] + .007)
    z = height(g["lat"], g["lon"])
    base, grad, zbar = X.map_downscale(pt, 1.0 + z * 3.28084 / 1000, z)          # 1 in per 1,000 ft, no noise
    assert grad == pytest.approx(1.0) and base == pytest.approx(1.0 + zbar)


def test_cut_out_keeps_missing_as_missing():
    v = np.array([0.0, 12.34, np.nan])
    got = X.unpack_cut(X.pack_cut({("apcp", 24): v}), np.arange(3))["apcp", 24]
    assert got[:2].tolist() == [0.0, 12.34] and math.isnan(got[2])


def test_board_fetch_uses_the_live_parsers(tmp_path, monkeypatch):
    stub = tmp_path / "stub.mjs"
    stub.write_text("""
const csv = "ObservationDate,ObservationTime,StationNumber,TotalPrecipAmt,NewSnowDepth,NewSnowSWE,TotalSnowDepth,TotalSnowSWE\\n2025-11-03,02:00 PM,WY-TT-1,0.35,4.0,NA,NA,NA\\n";
const coop = { data: [{ meta: { name: "C", sids: ["486428 2"], ll: [-110.82, 43.6], elev: 6200 }, data: [[["4.0", " ", "7"], ["0.35", " ", "7"], ["M", " ", "-1"]]] }] };
globalThis.fetch = async (url) => new Response(String(url).includes("cocorahs") ? csv : String(url).endsWith("robots.txt") ? "" : JSON.stringify(coop), { status: 200 });
""")
    monkeypatch.setenv("NODE_OPTIONS", f"--import {stub}")
    got = X.fetch_boards({"cocorahs": [{"state": "WY", "from": "2025-11-03", "to": "2025-11-03", "stations": {BOARD: {"lat": 43.6, "lon": -110.8, "elevation_m": 1900}}}],
                          "coop": [{"state": "WY", "from": "2025-11-03", "to": "2025-11-03"}]}, tmp_path)
    assert {r["variable"] for r in got["cocorahs-WY-2025-11"]} == {"precip_24h", "new_snow_24h"}
    assert {(r["station_id"], r["variable"]) for r in got["nws-coop-WY-2025-11"]} == {("coop:486428", "new_snow_24h"), ("coop:486428", "precip_24h")}
    assert all(r["period_label"] == "24h" for r in got["nws-coop-WY-2025-11"])


def test_the_boards_day_runs_seven_to_seven(tmp_path):
    """Water that falls at 03:00 local belongs to the board report of that morning, i.e. to the day before."""
    store = tmp_path / "store"
    make_store(store)
    times = [(datetime(2025, 10, 30) + timedelta(hours=h)).strftime("%Y-%m-%dT%H:%M") for h in range(24 * 9)]
    hourly, units = {"time": times}, {}
    for L in X.LEADS:       # 10:00 UTC on 3 November (the hour ending then) = 03:00 Mountain standard time
        hourly[f"precipitation_previous_day{L}"] = [20.0 if t == "2025-11-03T10:00" else 0.0 for t in times]
        hourly[f"temperature_2m_previous_day{L}"] = [-6.0] * len(times)
        units |= {f"precipitation_previous_day{L}": "mm", f"temperature_2m_previous_day{L}": "°C"}
    for m in X.MODELS[:2]:
        (store / f"raw/source=open-meteo-previous-runs/backfill/om-jackson-hole-{m}-2025.json.gz").write_bytes(
            gzip.compress(json.dumps({"hourly": hourly, "hourly_units": units}).encode()))
    lost = store / f"raw/source=open-meteo-previous-runs/backfill/om-jackson-hole-{X.MODELS[2]}-2025.json.gz"
    short = {"hourly": {k: v[:24] for k, v in hourly.items()}, "hourly_units": units}          # third model: one day only
    lost.write_bytes(gzip.compress(json.dumps(short).encode()))
    (work := tmp_path / "work").mkdir()
    cal, board = X.replay_blend(X.Store(str(store)), set(), work, [X.resort_table()["jackson-hole"]], 2025, {}, ["jackson-hole"])
    key = lambda d: ("jackson-hole", d, 2)                                                     # noqa: E731
    assert cal[key("2025-11-03")]["water"] > 0 and cal[key("2025-11-02")]["water"] == 0
    assert board[key("2025-11-02")]["water"] > 0 and board[key("2025-11-03")]["water"] == 0
    counts = X.replay_counts(board, (date(2025, 11, 1), date(2025, 11, 4)), "board")
    assert counts["board replay days with fewer than 3 models"] == counts["board replay days"] > 0


def test_lists_must_be_what_both_saved_station_lists_give(tmp_path):
    st = [{"stationTriplet": f"{n}:WY:SNTL", "name": str(n), "latitude": 43.6 + n / 100, "longitude": -110.82, "elevation": 6500 + 2000 * n,
           "beginDate": "1980-10-01 00:00", "endDate": "2100-01-01 00:00"} for n in (1, 2)]
    boards = [{"id": "WY-TT-1", "source": "cocorahs", "name": "t", "state": "WY", "lat": 43.59, "lon": -110.83, "elevation_m": 1900}]
    paths = [tmp_path / n for n in ("lists.json", "stations.json", "boards.json")]
    paths[1].write_text(json.dumps(st))
    paths[2].write_text(json.dumps(boards))
    doc = X.F.build(st, boards)
    doc["inputs_sha256"] = {"snotel": X.sha256(paths[1]), "boards": X.sha256(paths[2])}
    paths[0].write_text(json.dumps(doc, indent=1))
    X.check_lists(*paths)
    paths[2].write_text(json.dumps([{**boards[0], "elevation_m": 1800}]))                      # only the board list moved
    with pytest.raises(SystemExit, match="boards"):
        X.check_lists(*paths)


@pytest.mark.parametrize("held, asked, stops", [(100, 3, False), (10, 3, True), (0, 3, True)])
def test_an_all_empty_nrcs_answer_is_a_fault_only_when_it_is_a_real_share(monkeypatch, tmp_path, held, asked, stops):
    """A rerun asks only for the stations still missing; if those few have nothing, that is not a broken source."""
    have = {f"{X.PREFIX}awdb/2025/{i}_CO_SNTL.json" for i in range(held)}
    ids = {f"{i}:CO:SNTL" for i in range(held + asked)}
    monkeypatch.setattr(X, "archive_query", lambda *a, **k: [])
    monkeypatch.setattr(X, "read", lambda store, key, work: "{}")
    run = lambda: X.snotel_readings(None, have, tmp_path, {2025: ids}, {s: -8.0 for s in ids}, get=lambda url: [])
    if stops:
        with pytest.raises(X.Failed):
            run()
    else:
        assert len(run()) == held


@pytest.mark.parametrize("held,asked,code,stops", [(100, 3, 403, False), (10, 3, 403, True), (100, 3, 500, True)])
def test_a_refusing_nrcs_is_survived_only_for_a_small_leftover(tmp_path, monkeypatch, held, asked, code, stops):
    import urllib.error
    calls = []
    def get(url):
        calls.append(url)
        raise urllib.error.HTTPError(url, code, "no", None, None)
    ids = {f"{i}:CO:SNTL" for i in range(held + asked)}
    have = {f"{X.PREFIX}awdb/2025/{i}_CO_SNTL.json" for i in range(held)}
    monkeypatch.setattr(X, "read", lambda store, key, work: b"{}")
    monkeypatch.setattr(X, "archive_query", lambda *a, **k: [])
    unanswered = []
    run = lambda: X.snotel_readings(None, have, tmp_path, {2025: ids}, {s: -8.0 for s in ids}, get=get, unanswered=unanswered)
    if stops:
        with pytest.raises(urllib.error.HTTPError):
            run()
    else:
        assert len(run()) == held
        assert len(unanswered) == asked
    assert len(calls) == 1
