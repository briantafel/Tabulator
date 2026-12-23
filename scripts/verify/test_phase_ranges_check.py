"""Tests for phase_ranges_check.py (Test C): the board rule and windows, stage 1 compares nothing, every verdict branch with the
boundaries exactly on the limit, and count / score / stage3 end to end on a fake archive tree. Every number here is invented.

    python3 scripts/verify/test_phase_ranges_check.py
"""
import copy
import json
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import phase_ranges_check as C  # noqa: E402
import sheet_warm_check as SW  # noqa: E402
import snow_level_check as SL  # noqa: E402
import warmcap_far_check as B  # noqa: E402

meta = SL.resorts_meta()

# ---- ranges and membership (prereg counts)
table = C.range_table(B.node_json("RANGES"))
assert [len(table[n]) for n in C.RANGE_NAMES] == [14, 10, 4, 7, 7, 3, 5, 1], {n: len(v) for n, v in table.items()}
assert C.parse_ranges("the Wasatch, the BC Interior") == ["the Wasatch", "the BC Interior"]
for bad in ("", "Utah", "the Northeast,the Wasatch"):
    try:
        C.parse_ranges(bad)
        raise AssertionError(bad)
    except SystemExit:
        pass

# ---- the board rule
assert C.classify_board(5, 3) == "snow" and C.classify_board(10, 6) == "snow" and C.classify_board(10, 5.9) == "mixed"
assert C.classify_board(10, 1) == "rain" and C.classify_board(10, 0) == "rain" and C.classify_board(4.9, 9) is None
assert C.classify_board(150, 90) == "snow" and C.classify_board(150.1, 90) is None and C.classify_board(100, 150.1) is None
assert C.classify_board(float("nan"), 3) is None and C.classify_board(10, float("nan")) is None

# ---- board window: the four blocks whose midpoints fall inside it; fewer, or one without precipitation = no line
UTC = timezone.utc
D0 = date(2025, 1, 10)


def om_rows(rid, lead, days, t=-5.0, z=600.0, skip=()):
    out = []
    for d in days:
        for b in range(4):
            vs = datetime(d.year, d.month, d.day, tzinfo=UTC) + timedelta(hours=6 * b)
            if vs in skip:
                continue
            for mdl in SL.OM_MODELS:
                for var, val in (("precip", 3.0), ("temp_min", t - 1), ("temp_max", t + 1)):
                    out.append(dict(source="open-meteo-previous-runs", kind="forecast", resort_id=rid, tier="mid", elevation_m=z, model=mdl,
                                    variable=var, value=val, period_label=f"previous_day{lead}", valid_start=vs,
                                    valid_end=vs + timedelta(hours=6), issued_at=vs - timedelta(days=lead), fetched_at=vs))
    return out


def nbm_rows(rid, lead, days, level=200.0, skip=()):
    out = []
    for d in days:                                     # the cycle `lead` days before window date d covers d and d + 1
        cyc = datetime(d.year, d.month, d.day, 12, tzinfo=UTC) - timedelta(days=lead)
        for k in range(8):
            vs = datetime(d.year, d.month, d.day, tzinfo=UTC) + timedelta(hours=6 * k)
            if vs in skip:
                continue
            for var, val in (("precip", 3.0), ("snow_level_min", level - 100), ("snow_level_max", level + 100)):
                out.append(dict(source="nbm", kind="forecast", resort_id=rid, variable=var, value=val, valid_start=vs,
                                valid_end=vs + timedelta(hours=6), issued_at=cyc, fetched_at=vs, parser_version="nbm-3", model="nbm"))
    return out


ws = datetime(2025, 1, 10, 12, tzinfo=UTC)             # 7 am in Vermont
bd = pd.DataFrame([dict(station_id="b1", resort_id="stowe", local_date=D0, ws=pd.Timestamp(ws), we=pd.Timestamp(ws + timedelta(days=1)),
                        z=300.0, P=20.0, S=15.0, obs="snow")])
days = [D0, D0 + timedelta(days=1)]
full = C.board_lines(bd, pd.DataFrame(om_rows("stowe", 1, days)), pd.DataFrame(nbm_rows("stowe", 1, [D0])), meta, 1)
assert full.t.iat[0] == -5.0 and full.nbm_line.iat[0] == 200.0 and full.ours_snow.iat[0] and full.nbm_snow.iat[0] == 1.0, full
# midpoints at 15, 21, 03, 09 Z: the blocks starting 12Z, 18Z (day 1) and 00Z, 06Z (day 2)
for hole in (datetime(2025, 1, 10, 12, tzinfo=UTC), datetime(2025, 1, 11, 6, tzinfo=UTC)):
    x = C.board_lines(bd, pd.DataFrame(om_rows("stowe", 1, days, skip=(hole,))), pd.DataFrame(nbm_rows("stowe", 1, [D0], skip=(hole,))), meta, 1)
    assert np.isnan(x.t.iat[0]) and np.isnan(x.nbm_line.iat[0]) and x.ours_snow.iat[0] is None, hole
for outside in (datetime(2025, 1, 10, 6, tzinfo=UTC), datetime(2025, 1, 11, 12, tzinfo=UTC)):
    x = C.board_lines(bd, pd.DataFrame(om_rows("stowe", 1, days, skip=(outside,))), pd.DataFrame(nbm_rows("stowe", 1, [D0], skip=(outside,))), meta, 1)
    assert x.t.iat[0] == -5.0 and x.nbm_line.iat[0] == 200.0, outside
assert np.isnan(C.board_lines(bd, pd.DataFrame(om_rows("stowe", 1, days)), pd.DataFrame(nbm_rows("stowe", 2, [D0])), meta, 1).nbm_line.iat[0])  # wrong cycle

# ---- stage 2 verdict
OK = {"rain": 40, "snow": 40, "dates": 10, "nbm": {"far": 0.15, "pod": 0.85}, "hss_nbm_minus_ours": {"low": 0.001, "high": 0.2}}


def v(**change):
    m = copy.deepcopy(OK)
    for path, value in change.items():
        node = m
        *head, last = path.split("__")
        for k in head:
            node = node[k]
        node[last] = value
    return C.phase_verdict(m)


assert v() == "PASS"
for k in ("rain", "snow", "dates"):
    assert v(**{k: OK[k] - 1}) == "NOT ENOUGH DATA", k
assert v(nbm__far=0.151) == "FAIL" and v(nbm__pod=0.849) == "FAIL"
assert v(hss_nbm_minus_ours__low=-0.2, hss_nbm_minus_ours__high=-0.001) == "FAIL"
assert v(hss_nbm_minus_ours__low=0.0) == "UNRESOLVED" and v(hss_nbm_minus_ours__low=-0.1, hss_nbm_minus_ours__high=0.0) == "UNRESOLVED"
assert v(hss_nbm_minus_ours__low=None, hss_nbm_minus_ours__high=None) == "UNRESOLVED"
# the HSS difference matches SL.table and is shared by both lines
rng = np.random.default_rng(5)
o, a, b = (rng.random(400) < 0.5), (rng.random(400) < 0.5), None
b = np.where(rng.random(400) < 0.9, o, ~o)
r = C.hss_block_range(b, a, o, np.arange(400) // 7, 0.9, True, B.RANGE_RULE)
assert abs(r["diff"] - (SL.table(b, o)["hss"] - SL.table(a, o)["hss"])) < 1e-12 and r["low"] > 0
assert C.hss_block_range(b, b, o, np.arange(400) // 7, 0.9, False, B.RANGE_RULE)["high"] == 0
print("OK rules")

# ---- fake archive: the Northeast (one board station at 300 m, one ECCC manual station) over one winter
root = tempfile.mkdtemp()
arch = os.path.join(root, "archive")


def write(source, rows):
    d = os.path.join(arch, f"source={source}", "month=2025-01")
    os.makedirs(d, exist_ok=True)
    df = pd.DataFrame(rows)
    for c in ("source", "kind", "resort_id", "station_id", "value", "elevation_m", "value_text", "fetched_at", "parser_version",
              "variable", "period_label", "valid_start", "valid_end", "model", "issued_at", "tier"):
        if c not in df:
            df[c] = None
    for c in ("value", "elevation_m"):
        df[c] = df[c].astype("float64")
    for c in ("fetched_at", "valid_start", "valid_end", "issued_at"):
        df[c] = pd.to_datetime(df[c], utc=True)
    df.to_parquet(os.path.join(d, "x.parquet"))


F = datetime(2025, 6, 1, tzinfo=UTC)
boards = [dict(source="cocorahs", kind="mapping", resort_id="stowe", station_id="VT-1", value=4.0, elevation_m=300.0,
               lat=meta["stowe"]["latlon"][0], lon=meta["stowe"]["latlon"][1], variable="candidate_distance", fetched_at=F)]
eccc = [dict(source="eccc-daily", kind="mapping", resort_id="tremblant", station_id="7000001", value=8.0, elevation_m=250.0,
             variable="candidate_distance", fetched_at=F, parser_version="eccc-daily-2")]
om, nbm = [], []
start = date(2025, 1, 1)
for i in range(120):
    d = start + timedelta(days=i)
    rain = i % 2 == 0
    s = datetime(d.year, d.month, d.day, 12, tzinfo=UTC)
    for var, val in (("precip_24h", 20.0), ("new_snow_24h", 0.0 if rain else 18.0)):
        boards.append(dict(source="cocorahs", kind="observation", station_id="VT-1", variable=var, value=val, period_label="24h",
                           valid_start=s, valid_end=s + timedelta(days=1), fetched_at=F))
    e = datetime(d.year, d.month, d.day, 5, tzinfo=UTC)
    for var, val in (("total_precip", 20.0), ("total_snow", 0.0 if rain else 6.0)):
        eccc.append(dict(source="eccc-daily", kind="observation", station_id="7000001", variable=var, value=val, period_label="daily",
                         valid_start=e, valid_end=e, fetched_at=F, parser_version="eccc-daily-2"))
for rid in ("stowe", "tremblant"):
    for lead in (1, 2, 3):
        for i in range(121):
            # ours calls snow every day (t = 0 C at 600 m, the stations lower: still under 2 C)
            om += om_rows(rid, lead, [start + timedelta(days=i)], t=0.0)
    # NBM: every 12z cycle once; the level follows the 12Z-to-12Z weather day (above the stations on rain days)
    for i in range(-4, 122):
        cyc = datetime(2025, 1, 1, 12, tzinfo=UTC) + timedelta(days=i)
        for k in range(16):
            vs = cyc + timedelta(hours=6 * k)
            level = 1500.0 if ((vs - timedelta(hours=12)).date() - start).days % 2 == 0 else -500.0
            for var, val in (("precip", 3.0), ("snow_level_min", level), ("snow_level_max", level)):
                nbm.append(dict(source="nbm", kind="forecast", resort_id=rid, variable=var, value=val, valid_start=vs,
                                valid_end=vs + timedelta(hours=6), issued_at=cyc, fetched_at=vs, parser_version="nbm-3", model="nbm"))
dummy = dict(kind="mapping", resort_id="nowhere", station_id="x", value=1.0, elevation_m=1.0, variable="candidate_distance", fetched_at=F)
write("cocorahs", boards)
write("eccc-daily", eccc)
write("open-meteo-previous-runs", om)
write("nbm", nbm)
write("snotel", [dict(source="snotel", **dummy)])
write("bc-asws", [dict(source="bc-asws", **dummy)])
C.SL.RANGES = table
# at most the 5 nearest boards per resort, however many the backfills mapped; then a station counts once, with its nearest resort
more = os.path.join(root, "more")
arch0, arch = arch, more
_jay = dict(lat=meta["jay-peak"]["latlon"][0], lon=meta["jay-peak"]["latlon"][1])   # S2 sits at Jay Peak, the rest at Stowe
write("cocorahs", [dict(boards[0], station_id=f"S{i}", value=float(i), **(_jay if i == 2 else {})) for i in range(1, 8)]
      + [dict(boards[0], resort_id="jay-peak", station_id="S2", value=0.5, **_jay)])
arch = arch0
mp7, _, _ = C.load_boards(*SL.connect("local", [more]), ["stowe", "jay-peak"], {"stowe", "jay-peak"}, meta)
assert dict(zip(mp7.station_id, mp7.resort_id)) == {"S2": "jay-peak", "S1": "stowe", "S3": "stowe", "S4": "stowe", "S5": "stowe"}, mp7


# amendment 1: same boards, each given to its nearest resort that has both lines; none within 30 km = dropped
# A is mapped only to the ineligible "new" but sits about 5 km from "old"; B is far from every eligible resort
_at = {"new": {"latlon": [44.0, -73.0]}, "old": {"latlon": [44.05, -73.0]}, "far": {"latlon": [46.0, -73.0]}}
_mp = C.pd.DataFrame([("new", "A", 1.0, 1.0, 44.005, -73.0), ("new", "B", 2.0, 1.0, 43.5, -73.0),
                      ("old", "C", 3.0, 1.0, 44.06, -73.0)], columns=["resort_id", "station_id", "km", "z", "lat", "lon"])
_got, _mv = C.assign_boards(_mp, {"old", "far"}, _at)
assert dict(zip(_got.station_id, _got.resort_id)) == {"A": "old", "C": "old"}, _got
assert dict(zip(_mv.station_id, _mv.nearest)) == {"A": "new", "B": "new", "C": "old"} and _mv.assigned.isna().sum() == 1, _mv


def refuse(*a, **k):
    raise AssertionError("stage 1 must not compare a line with an observation")


# no station-days at all (no past forecasts): NOT ENOUGH DATA, never a crash
_e = C.measure_phase(C.pd.DataFrame(columns=["local_date", "obs", "ours_snow", "nbm_snow", "network"]))
assert (_e["rain"], _e["snow"], _e["dates"]) == (0, 0, 0) and C.phase_verdict(_e) == "NOT ENOUGH DATA"

saved = (SL.score_snow_level, SL.table, SL.verdict, SL.boot_hss_diff, C.measure_phase, C.station_scores)
SL.score_snow_level = SL.table = SL.verdict = SL.boot_hss_diff = C.measure_phase = C.station_scores = refuse
con, base = SL.connect("local", [arch])
out = C.Path(root) / "out"
out.mkdir()
cl = C.classified(C.load_range(con, base, C.NE, table[C.NE], meta), meta)
assert set(cl.network) == {"boards", "eccc"}, set(cl.network)
c = C.counts(cl)
SL.score_snow_level, SL.table, SL.verdict, SL.boot_hss_diff, C.measure_phase, C.station_scores = saved
p = c["past"]
assert p["rain"] >= 100 and p["snow"] >= 55 and p["mixed"] >= 55 and c["enough"] and p["scored_with_both_lines"] > 150, c
assert c["this season"]["rain"] == 0 and p["stations"]["boards"]["z_median"] == 300
res = C.main(["x", "count", "local", arch, str(out)])
assert res[C.NE]["enough"] and not res["the Wasatch"]["enough"]
assert "NOT ENOUGH DATA" in (out / "phase_count.md").read_text()
print("OK stage 1")

res = C.main(["x", "score", "local", arch, str(out), "the Northeast"])
assert "Snow boards by nearest resort" in (out / "phase_score.md").read_text()
ne = res[C.NE]
assert ne["verdict"] == "PASS", (ne["verdict"], ne["leads"][1])
assert ne["leads"][1]["nbm"]["far"] == 0 and ne["leads"][1]["ours"]["far"] > 0.4 and set(ne["leads"]) == {1, 2, 3}
assert ne["leads"][2]["rain"] > 0 and ne["leads"][3]["snow"] > 0
assert C.main(["x", "score", "local", arch, str(out), "the Wasatch"])["the Wasatch"]["verdict"] == "NOT ENOUGH DATA"
print("OK stage 2")

try:
    C.main(["x", "stage3", "local", arch, str(out), "the Northeast"])
    raise AssertionError("the Northeast reached stage 3")
except SystemExit as e:
    assert "cannot reach stage 3" in str(e)
s2 = C.Path(root) / "stage2.json"
C.STAGE2_FILE = s2
for entry in ({}, {"the Wasatch": {"verdict": "FAIL", "run": "12"}}, {"the Wasatch": {"verdict": "PASS", "run": ""}}):
    s2.write_text(json.dumps({"ranges": entry}))
    try:
        C.main(["x", "stage3", "local", arch, str(out), "the Wasatch"])
        raise AssertionError(entry)
    except SystemExit as e:
        assert "no stage 2 PASS" in str(e), e
s2.write_text(json.dumps({"ranges": {"the Wasatch": {"verdict": "PASS", "run": "12"}}}))
assert C.main(["x", "stage3", "local", arch, str(out), "the Wasatch"])["the Wasatch"]["verdict"] == "NOT ENOUGH DATA"

# stage 3 gate on hand-made resort-days: the veto removes warm false alarms and loses no cold snow
d0 = date(2025, 1, 1)
J = pd.DataFrame([dict(resort_id="alta", local_date=d0 + timedelta(days=i), lead=lead, stratum="cold" if i % 2 else "warm",
                       obs=20.0 if i % 2 else 0.0, sheet=15.0, cf_veto=15.0 if i % 2 else 0.0, nbm_line=1.0)
                  for i in range(100) for lead in (1, 2, 3)])
assert C.stage3_range(J)["verdict"] == "ACCEPT"
assert C.stage3_range(J.assign(cf_veto=np.where(J.lead > 1, 0.0, J.cf_veto)))["verdict"] == "ACCEPT AT LEAD 1 ONLY"
assert C.stage3_range(J.assign(cf_veto=0.0))["verdict"] == "REJECT"
assert C.stage3_range(J[J.local_date < d0 + timedelta(days=60)])["verdict"] == "NOT ENOUGH DATA"
print("OK stage 3")
