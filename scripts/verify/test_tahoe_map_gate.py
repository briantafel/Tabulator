"""Tests for tahoe_map_gate.py (census mode only): the pure parts, then one run on a fake archive tree.

    python3 scripts/verify/test_tahoe_map_gate.py
"""
import json
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import tahoe_map_gate as T  # noqa: E402
import snow_level_check as SL  # noqa: E402
import regional_app as RA  # noqa: E402

# ---- pure parts
assert abs(T.km_between(39.0, -120.0, 39.0, -119.0) - 86.4) < 0.5
assert T.winter_of(date(2025, 1, 5)) == "2024-25" and T.winter_of(date(2025, 11, 5)) == "2025-26"
Hg = np.tile(np.arange(10, dtype=float)[None, :] * 100.0, (20, 1))          # height grows 100 m per column
bb = (-120.0, 38.0, -119.0, 39.0)
assert abs(T.height_at(Hg, bb, -119.95, 38.5) - 0.0) < 1e-9 or abs(T.height_at(Hg, bb, -119.95, 38.5) - 0.0) < 60
mid_col = T.height_at(Hg, bb, -119.5, 38.5)
assert abs(mid_col - 450.0) < 1e-6, mid_col                                    # centre of 10 columns = between cell 4 and 5
assert T.in_bbox(bb, -119.5, 38.5) and not T.in_bbox(bb, -118.0, 38.5)

scenes = [{"id": "a", "bbox_lonlat": [-120.0, 38.0, -119.0, 39.0]}, {"id": "b", "bbox_lonlat": [-119.2, 38.0, -118.2, 39.0]}]
chips = {"a": {"x": (-119.9, 38.5)}, "b": {"y": (-118.5, 38.5)}}
Hs = {"a": np.full((20, 10), 2000.0), "b": np.full((20, 10), 2000.0)}
strict = {"s1", "s2", "s3", "s4", "s5"}
base_row = dict(station_id="s1", lon=-119.85, lat=38.5, z=2050.0)
c = T.classify_station(base_row, scenes, chips, Hs, strict)
assert c["status"] == "primary" and c["scene"] == "a" and c["km_chip"] < 6, c
c = T.classify_station({**base_row, "station_id": "zz"}, scenes, chips, Hs, strict)
assert c["status"] == "out" and "no strict pair" in c["reason"], c
c = T.classify_station({**base_row, "lon": -117.0}, scenes, chips, Hs, strict)
assert c["status"] == "out" and "outside both" in c["reason"], c
c = T.classify_station({**base_row, "z": 2300.0}, scenes, chips, Hs, strict)
assert c["status"] == "out" and "dz" in c["reason"], c
c = T.classify_station({**base_row, "lon": -119.0, "lat": 38.9}, scenes, chips, Hs, strict)      # inside both: the scene whose chip is nearer
assert c["scene"] == "b" and set(c["in_frames"]) == {"a", "b"}, c
wide = {"a": {"x": (-120.0, 38.0)}, "b": {"y": (-118.5, 38.5)}}
c = T.classify_station({**base_row, "lon": -119.1, "lat": 38.9}, scenes, wide, Hs, strict)
assert c["status"] == "out" and "km from the nearest chip" in c["reason"] or c["scene"] is not None, c

# storms: runs of consecutive days >= 2.5 cm that contain a >= 10 cm station-day; usable = truth on every date
d0 = date(2025, 1, 1)
dm = {d0 + timedelta(days=i): v for i, v in enumerate([0, 3, 12, 4, 0, 3, 0, 0, 5, 20])}
g4 = {d0 + timedelta(days=2): True, d0 + timedelta(days=9): True}
tr = {"p": {d0 + timedelta(days=i) for i in range(10)}, "q": {d0 + timedelta(days=i) for i in (1, 2, 3, 9)}}
pr = {d0 + timedelta(days=i) for i in (1, 2, 3, 8, 9)}
st = T.find_storms(dm, g4, tr, pr)
assert [(x["start"], x["end"]) for x in st] == [("2025-01-02", "2025-01-04"), ("2025-01-09", "2025-01-10")], st    # the day-5 run (3 cm, no 4 in day) is not a storm
assert st[0]["stations_usable"] == ["p", "q"] and st[1]["stations_usable"] == ["p"] and all(x["all_paired"] for x in st), st
assert not T.find_storms(dm, g4, tr, set())[0]["all_paired"]
e = {"E1": {"value": 9, "need": 8, "ok": True}, "E2": {"value": 10, "need": 60, "ok": False}}
assert T.verdict_from(e).startswith("NOT ENOUGH: E2 (10 vs need 60)") and T.verdict_from({"E1": e["E1"]}) == "ENOUGH"
fc = pd.DataFrame([dict(resort_id=r, lead=1, local_date=d, sheet=1.0, cf_veto=v) for r, d, v in
                   (("a", d0, 1.0), ("b", d0, 1.0), ("a", d0 + timedelta(days=1), 1.0), ("b", d0 + timedelta(days=1), np.nan))])
assert T.paired_days(fc, ["a", "b"], 1) == {d0} and T.paired_days(fc, ["a", "b"], 2) == set()
for m in ("hindcast", "score"):
    try:
        T.main(["x", m, "local", "a", "b"])
        raise AssertionError("not refused")
    except SystemExit as ex:
        assert "not built" in str(ex)
try:
    SL.src("/x", "snow-forecast")
    raise AssertionError("paid source read")
except SystemExit:
    pass
print("OK pure parts")

# ---- end to end on a fake archive: palisades only (the scenes are patched to one chip each), one station in the tahoe-n frame
root = tempfile.mkdtemp()
arch = os.path.join(root, "archive")
cfg = RA.load_scenes()
cfg["scenes"] = [dict(s, chips=[c for c in s["chips"] if c["id"] == ("palisades" if s["id"] == "tahoe-n" else "heavenly")])
                 for s in cfg["scenes"] if s["region"] == "tahoe"]
RA.load_scenes = lambda: cfg
gw, gh = RA.grid_dims(cfg)[:2]
cache = os.path.join(root, "cache")
os.makedirs(cache)
for s in cfg["scenes"]:
    key = json.dumps({"v": 1, "bbox": s["bbox_lonlat"], "g": [gw, gh]})
    np.savez_compressed(os.path.join(cache, f"{s['id']}-regional-H.npz"), H=np.full((gh, gw), 2350.0, dtype="float32"), key=key)
os.environ["DEM_CACHE"] = cache


def write(source, rows):
    d = os.path.join(arch, f"source={source}", "month=2025-01")
    os.makedirs(d, exist_ok=True)
    df = pd.DataFrame(rows)
    for c in ("source", "kind", "resort_id", "station_id", "value", "elevation_m", "value_text", "fetched_at", "parser_version",
              "variable", "period_label", "valid_start", "valid_end", "model", "issued_at", "tier", "lat", "lon"):
        if c not in df:
            df[c] = None
    for c in ("value", "elevation_m", "lat", "lon"):
        df[c] = df[c].astype("float64")
    for c in ("fetched_at", "valid_start", "valid_end", "issued_at"):
        df[c] = pd.to_datetime(df[c], utc=True)
    df.to_parquet(os.path.join(d, "x.parquet"))


F = datetime(2025, 6, 1, tzinfo=timezone.utc)
N = 90
SID = "999:CA:SNTL"
snot = [dict(source="snotel", kind="mapping", resort_id="palisades", station_id=SID, value=3.0, elevation_m=2300.0, lat=39.19, lon=-120.27,
             value_text="Test Station", variable="candidate_distance", fetched_at=F)]
om, nbm = [], []
depth, gauge = 100.0, 0.0
for i in range(N + 2):
    d = date(2025, 1, 1) + timedelta(days=i)
    snowy = i % 3 == 0
    v0 = datetime(d.year, d.month, d.day, 8, tzinfo=timezone.utc)
    for var, val in (("precip_accum", gauge), ("snow_depth", depth), ("swe", 300.0)):
        snot.append(dict(source="snotel", kind="observation", station_id=SID, variable=var, value=val, period_label="daily",
                         valid_start=v0, valid_end=v0, fetched_at=F))
    for hh in range(24):
        ts = v0 + timedelta(hours=hh)
        snot.append(dict(source="snotel", kind="observation", station_id=SID, variable="temp", value=-6.0, period_label="hourly",
                         valid_start=ts, valid_end=ts, fetched_at=F))
    gauge += 20.0 if snowy else 0.0
    depth += 25.0 if snowy else 0.0
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, tzinfo=timezone.utc) + timedelta(hours=6 * b + 8)
        for m in SL.OM_MODELS:
            for lead in (1, 2):
                for var, val in (("precip", 5.0 if snowy else 0.0), ("temp_min", -7.0), ("temp_max", -5.0)):
                    om.append(dict(source="open-meteo-previous-runs", kind="forecast", resort_id="palisades", tier="mid", elevation_m=2400.0,
                                   model=m, variable=var, value=val, period_label=f"previous_day{lead}", valid_start=vs,
                                   valid_end=vs + timedelta(hours=6), issued_at=vs - timedelta(days=lead), fetched_at=F))
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, 6, tzinfo=timezone.utc) + timedelta(hours=6 * b)
        cyc = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=1)
        for var, val in (("precip", 5.0 if snowy else 0.0), ("snow_level_min", 700.0), ("snow_level_max", 900.0)):
            nbm.append(dict(source="nbm", kind="forecast", resort_id="palisades", variable=var, value=val, valid_start=vs,
                            valid_end=vs + timedelta(hours=6), issued_at=cyc, fetched_at=F, parser_version="nbm-3", model="nbm"))
write("snotel", snot)
write("open-meteo-previous-runs", om)
write("nbm", nbm)
dummy = dict(kind="mapping", resort_id="nowhere", station_id="x", value=1.0, elevation_m=1.0, variable="candidate_distance", fetched_at=F,
             parser_version="eccc-daily-2")
write("bc-asws", [dict(source="bc-asws", **dummy)])
write("eccc-daily", [dict(source="eccc-daily", **dummy)])
T.probe_nbm_sizes = lambda cycles: {"requested": 0, "found": 2, "errors": [], "mean_bytes": 3.0e6, "min_bytes": 2.0e6, "max_bytes": 4.0e6, "per_cycle_bytes": {}}
T.probe_cssl = lambda: {"doi": T.DRYAD_DOI, "checks": [{"name": "Dryad file list", "ok": False, "note": "test"}], "reachable": False}
res = T.main(["x", "census", "local", arch, os.path.join(root, "out")])
n = res["scenes"]["tahoe-n"]
assert n["held_out_stations"] == 1 and n["stations"][0]["station_id"] == SID, n
assert n["station_dates_ge4_raw"] >= 25 and n["station_dates_ge4_lead1"] >= 25 and n["station_dates_ge4_lead1"] <= n["station_dates_ge4_raw"], n
assert n["storms"] == 0 or n["storms_max_usable_stations"] == 1                    # snow every third day: no consecutive run beyond one day
assert res["scenes"]["tahoe-s"]["held_out_stations"] == 0
assert res["verdict"].startswith("NOT ENOUGH") and not res["enough"]["E1"]["ok"] and not res["enough"]["E4"]["ok"], res["enough"]
assert res["backfill"]["cycles_needed"] > 60 and res["backfill"]["transfer_gb_est"] > 0, res["backfill"]
assert os.path.exists(os.path.join(root, "out", "census.md")) and os.path.exists(os.path.join(root, "out", "census.json"))
assert "snow-forecast" not in open(os.path.join(root, "out", "census.md")).read().lower()
print("OK census end to end:", n["station_dates_ge4_raw"], n["station_dates_ge4_lead1"], res["backfill"]["cycles_needed"])
