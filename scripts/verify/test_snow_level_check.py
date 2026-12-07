"""Synthetic tests for snow_level_check.py: the phase rules, the gate, and one end-to-end run on a fake archive tree.

    python3 scripts/verify/test_snow_level_check.py
"""
import os
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import snow_level_check as C  # noqa: E402

# ---- phase rules
assert C.classify_pillow(4.9, 10) is None                 # not a wet day
assert C.classify_pillow(10, 5) == "snow"
assert C.classify_pillow(20, 6) == "snow" and C.classify_pillow(20, 5.9) == "mixed"
assert C.classify_pillow(30, 5) == "mixed"                # 30 mm, only 5 cm kept: neither
assert C.classify_pillow(10, 0, version=1) == "rain" and C.classify_pillow(10, -4, version=1) == "rain"
assert C.classify_pillow(10, 0, 1.5) == "rain" and C.classify_pillow(10, -4, 0.2) == "unconfirmed"   # v2: settling at -0 C is not rain
assert C.classify_pillow(10, 0) is None                    # v2 without a temperature: not classified
assert C.classify_pillow(10, None) is None and C.classify_pillow(10, float("nan")) is None
assert C.classify_pillow(200, 5) is None                  # sensor fault
assert C.classify_eccc(10, 8) == "snow" and C.classify_eccc(10, 0.5) == "rain" and C.classify_eccc(10, 3) == "mixed"
assert C.classify_eccc(10, None, 6) == "snow"             # automatic station: depth rule
assert C.classify_eccc(10, None, -1, 3.0) == "rain" and C.classify_eccc(10, None, -1, -2.0) == "unconfirmed"
# ---- the map's line
assert C.ours_snow_at(2.0, 1500, 1500) and not C.ours_snow_at(2.1, 1500, 1500)
assert abs(C.ours_line(2.0 + 0.0065 * 300, 1000) - 1300) < 1e-9
assert C.ours_snow_at(3.0, 1000, 1200) and not C.ours_snow_at(3.0, 1000, 1100)
assert C.day_t([(0, 1), (10, 3)]) == 3 and C.day_t([(0, 1), (0, 3)]) == 2
assert C.nbm_day_line([(0, 1000, 1200), (10, 1400, 1600), (0, np.nan, np.nan)]) == 1500
assert C.nbm_day_line([(0, 1000, 1200), (0, np.nan, np.nan)]) is None
# ---- scores and the gate
t = C.table([True, True, False, False], [True, False, True, False])
assert (t["hits"], t["false_alarms"], t["misses"], t["correct_rain"]) == (1, 1, 1, 1) and t["pod"] == 0.5 and t["hss"] == 0


def sd_frame(n_dates, rain_per, snow_per, ours_far=0, ours_miss=0, nbm=True):
    rows = []
    for i in range(n_dates):
        d = date(2025, 1, 1) + timedelta(days=i)
        for k in range(rain_per):
            rows.append(dict(local_date=d, obs="rain", obs_snow=False, ours_snow=k < ours_far, nbm_snow=False if nbm else np.nan))
        for k in range(snow_per):
            rows.append(dict(local_date=d, obs="snow", obs_snow=True, ours_snow=k >= ours_miss, nbm_snow=True if nbm else np.nan))
    return pd.DataFrame(rows)


v = C.verdict(sd_frame(5, 2, 2))
assert v["verdict"] == "NOT ENOUGH DATA" and "warm-storm dates" in v["why"], v
assert C.verdict(sd_frame(20, 3, 3, nbm=False))["verdict"] == "PASS"
v = C.verdict(sd_frame(20, 3, 3, ours_far=1, nbm=False))   # FAR = 20 / 80 = 0.25
assert v["verdict"] == "FAIL", v
v = C.verdict(sd_frame(20, 3, 3, ours_far=1))              # NBM perfect on the same days: clearly better, and passes
assert v["verdict"].startswith("FAIL (NBM's line clearly better") and "use it" in v["verdict"], v
v = C.verdict(sd_frame(20, 3, 3, ours_miss=1, nbm=False))  # POD 40 / 60
assert v["verdict"] == "FAIL", v
print("OK rules")

# ---- end to end on a fake archive: one Cascades resort (crystal, z_fc 1741), true line 1500 m, two SNOTEL stations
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


F = datetime(2025, 6, 1, tzinfo=timezone.utc)
N = 60
T_DAY = 2 + 0.0065 * (1500 - 1741)            # the blend's day temperature that puts our line at 1500 m
snot, om, nbm = [], [], []
snot += [dict(source="snotel", kind="mapping", resort_id="crystal", station_id=s, value=km, elevation_m=z, variable="candidate_distance", fetched_at=F)
         for s, km, z in (("lo:WA:SNTL", 5.0, 1200.0), ("hi:WA:SNTL", 8.0, 1800.0))]
for i in range(N + 2):
    d = date(2025, 1, 1) + timedelta(days=i)
    v0 = datetime(d.year, d.month, d.day, 8, tzinfo=timezone.utc)   # Pacific local midnight
    for s, dz in (("lo:WA:SNTL", -1.0), ("hi:WA:SNTL", 15.0)):
        for var, val in (("precip_accum", 20.0 * i), ("snow_depth", 100 + dz * i), ("swe", 300 + (0 if dz < 0 else 20) * i)):
            snot.append(dict(source="snotel", kind="observation", station_id=s, variable=var, value=val, period_label="daily",
                             valid_start=v0, valid_end=v0, fetched_at=F))
        for hh in range(24):
            ts = v0 + timedelta(hours=hh)
            snot.append(dict(source="snotel", kind="observation", station_id=s, variable="temp", value=3.0 if dz < 0 else -4.0,
                             period_label="hourly", valid_start=ts, valid_end=ts, fetched_at=F))
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, tzinfo=timezone.utc) + timedelta(hours=6 * b + 8)
        for m in C.OM_MODELS:
            for var, val in (("precip", 5.0), ("temp_min", T_DAY - 1), ("temp_max", T_DAY + 1)):
                om.append(dict(source="open-meteo-previous-runs", kind="forecast", resort_id="crystal", tier="mid", elevation_m=1741.0,
                               model=m, variable=var, value=val, period_label="previous_day1", valid_start=vs, valid_end=vs + timedelta(hours=6),
                               issued_at=vs - timedelta(days=1), fetched_at=F))
    # NBM blocks of local day D (Pacific): 06-12Z, 12-18Z, 18-24Z, 00-06Z next UTC day (block midpoints inside the local day)
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, 6, tzinfo=timezone.utc) + timedelta(hours=6 * b)
        cyc = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=1)
        for var, val in (("precip", 5.0), ("snow_level_min", 1400.0), ("snow_level_max", 1600.0)):
            nbm.append(dict(source="nbm", kind="forecast", resort_id="crystal", variable=var, value=val, valid_start=vs,
                            valid_end=vs + timedelta(hours=6), issued_at=cyc, fetched_at=F, parser_version="nbm-3", model="nbm"))
write("snotel", snot)
write("open-meteo-previous-runs", om)
write("nbm", nbm)
dummy = [dict(kind="mapping", resort_id="nowhere", station_id="x", value=1.0, elevation_m=1.0, variable="candidate_distance", fetched_at=F,
              parser_version="eccc-daily-2")]
write("bc-asws", [dict(source="bc-asws", **dummy[0])])
write("eccc-daily", [dict(source="eccc-daily", **dummy[0])])
res, cw = C.main(["x", "local", arch, os.path.join(root, "out")])
r = res["Cascades"]
# local days 2025-01-01..; the NBM block 06-12Z of day D+1 belongs to local day D: the first and last days are partial
assert r["rain_station_days"] >= 55 and r["snow_station_days"] >= 55, r
assert r["verdict"] == "PASS", r
assert r["ours"]["far"] == 0 and r["ours"]["pod"] == 1 and r["nbm"]["hss"] == 1, r
assert abs(r["line_diff_m"]["median_abs"]) < 1, r["line_diff_m"]
prox = pd.read_csv(os.path.join(root, "out", "blend_proxy_days.csv"))
assert len(prox) >= N and (prox.water == 20).all() and (prox.snow > 0).all(), prox.head()
assert "snow-forecast" not in open(os.path.join(root, "out", "snow_level_report.md")).read().lower()
print("OK end to end")

# ---- BC pillow hours → days, ECCC days
meta = {"whistler": {"tz": "America/Vancouver", "region": "Canada", "latlon": [50.1, -122.9], "mid_m": 1480}}
mp = pd.DataFrame([dict(source="bc-asws", resort_id="whistler", station_id="3A25P", km=5.0, z=1500.0, name=""),
                   dict(source="eccc-daily", resort_id="whistler", station_id="1048898", km=2.0, z=658.0, name="")])
hrs = []
for i in range(48 + 30):
    ts = datetime(2025, 1, 1, 8, tzinfo=timezone.utc) + timedelta(hours=i - 3)   # from 21:00 local Dec 31
    day = (ts - timedelta(hours=8) + timedelta(minutes=90)).date()
    k = (day - date(2025, 1, 1)).days
    for var, val in (("precip_accum", 100 + 12 * k), ("swe", 500 + 10 * k), ("snow_depth", 200 + 8 * k)):
        hrs.append(dict(station_id="3A25P", variable=var, valid_start=ts, value=float(val)))
b = C.bc_days(pd.DataFrame(hrs), mp, meta)
b1 = b[b.local_date == date(2025, 1, 1)].iloc[0]
assert (b1.P, b1.dSWE, b1.dH) == (12, 10, 8) and C.classify_pillow(b1.P, b1.dH) == "snow", b
ec = pd.DataFrame([dict(station_id="1048898", variable=v, valid_start=datetime(2025, 1, d, 8, tzinfo=timezone.utc), value=x)
                   for d, vals in ((1, (("total_precip", 20.0), ("total_snow", 0.0))), (2, (("total_precip", 10.0), ("total_snow", 9.0))))
                   for v, x in vals])
e = C.eccc_days(ec, mp, meta).set_index("local_date")
assert C.classify_eccc(e.loc[date(2025, 1, 1)].P, e.loc[date(2025, 1, 1)].S) == "rain"
assert C.classify_eccc(e.loc[date(2025, 1, 2)].P, e.loc[date(2025, 1, 2)].S) == "snow"
print("OK bc / eccc days")
