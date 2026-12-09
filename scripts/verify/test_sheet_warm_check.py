"""Tests for sheet_warm_check.py: parity of the sheet arithmetic with scripts/blend/lib.js (needs node), the truth rule,
the gate, and one end-to-end run on a fake archive tree.

    python3 scripts/verify/test_sheet_warm_check.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import sheet_warm_check as C  # noqa: E402
import snow_level_check as SL  # noqa: E402

ROOT = C.ROOT
params = json.loads((ROOT / "public/blend.json").read_text())
slr = json.loads((ROOT / "public/slr.json").read_text())

# ---- parity with lib.js (blendDay + snowFrom, daily path, rounded as resortDays)
rng = np.random.default_rng(1)
cases = []
for i in range(400):
    models = [m for m in SL.OM_MODELS if rng.random() > 0.15] or ["ecmwf_ifs025"]
    per = {m: {"water": float(rng.choice([0, rng.gamma(1.5, 8)])), "t": float(rng.uniform(-12, 5))} for m in models}
    cases.append({"perModel": per, "lead": int(rng.integers(1, 8)), "region": str(rng.choice(["California", "Washington", "Canada", "Utah", "Nowhere"])),
                  "resort": str(rng.choice(["palisades", "whistler", "alta", "mt-baker"]))})
if shutil.which("node"):
    tmp = tempfile.mkdtemp()
    js = os.path.join(tmp, "p.mjs")
    open(js, "w").write(f"""
import {{ blendDay, snowFrom }} from "{ROOT}/scripts/blend/lib.js";
import {{ slrLineFor }} from "{ROOT}/scripts/projections/lib.js";
import {{ readFileSync }} from "node:fs";
const cases = JSON.parse(readFileSync(process.argv[2], "utf8"));
const params = JSON.parse(readFileSync("{ROOT}/public/blend.json", "utf8"));
const slr = JSON.parse(readFileSync("{ROOT}/public/slr.json", "utf8"));
console.log(JSON.stringify(cases.map((c) => {{
  const b = blendDay(c.perModel, {{ lead: c.lead, region: c.region, params }});
  if (!b) return null;
  return {{ water: b.water, t: b.t, snow: Math.round(snowFrom(b.water, b.t, slrLineFor(slr, c.resort), c.lead, null) * 10) / 10 }};
}})));
""")
    cj = os.path.join(tmp, "c.json")
    json.dump(cases, open(cj, "w"))
    js_out = json.loads(subprocess.run(["node", js, cj], capture_output=True, text=True, check=True).stdout)
    bad = 0
    for c, j in zip(cases, js_out):
        b = C.blend_day({m: (v["water"], v["t"]) for m, v in c["perModel"].items()}, c["lead"], c["region"], params)
        if j is None:
            assert b is None, (c, b)
            continue
        s = C.r1(C.snow_from(b[0], b[1], C.slr_line_for(slr, c["resort"]), c["lead"]))
        if abs(b[0] - j["water"]) > 1e-9 or abs(b[1] - j["t"]) > 1e-9 or abs(s - j["snow"]) > 1e-9:
            bad += 1
            print("MISMATCH", c, b, s, j)
    assert bad == 0
    print(f"OK parity with lib.js ({len(cases)} cases)")
else:
    print("SKIP parity: no node")

# ---- the warm-day decision and the warm cap
line = C.slr_line_for(slr, "palisades")
assert C.snow_from(10, 2.01, line, 1) == 0 and C.snow_from(10, 2.0, line, 1) > 0
assert abs(C.snow_from(10, 1.5, line, 1) - 10 * min(C.slr_of(1.5, line), 4.23) / 10) < 1e-9     # warm cap at leads 1-3
assert abs(C.snow_from(10, 1.5, line, 5) - 10 * C.slr_of(1.5, line) / 10) < 1e-9                # no cap at 4-7
assert C.ratio_at(3.0, line, 1) == slr["warm"]["r"][-1]

# ---- truth rule
tr = pd.DataFrame([
    dict(station_id="a", local_date=date(2025, 1, 1), network="snotel", P=10.0, dH=8.0, S=np.nan),
    dict(station_id="a", local_date=date(2025, 1, 2), network="snotel", P=10.0, dH=-2.0, S=np.nan),   # T 3 C: rain -> 0
    dict(station_id="a", local_date=date(2025, 1, 3), network="snotel", P=10.0, dH=-2.0, S=np.nan),   # T -3 C: unconfirmed
    dict(station_id="a", local_date=date(2025, 1, 4), network="snotel", P=1.0, dH=-1.0, S=np.nan),    # dry: 0
    dict(station_id="a", local_date=date(2025, 1, 5), network="snotel", P=10.0, dH=-1.0, S=np.nan),   # no T: dropped
    dict(station_id="a", local_date=date(2025, 1, 6), network="snotel", P=-30.0, dH=5.0, S=np.nan),   # gauge reset: dropped
    dict(station_id="e", local_date=date(2025, 1, 1), network="eccc", P=10.0, dH=np.nan, S=7.0),      # manual snowfall
])
td = pd.DataFrame([dict(station_id="a", local_date=date(2025, 1, d), T=t) for d, t in ((1, -2.0), (2, 3.0), (3, -3.0), (4, 0.0))])
s = C.station_amounts(tr, td).set_index(["station_id", "local_date"])
assert s.loc[("a", date(2025, 1, 1)), "amt"] == 8 and s.loc[("a", date(2025, 1, 2)), "amt"] == 0
assert np.isnan(s.loc[("a", date(2025, 1, 3)), "amt"]) and s.loc[("a", date(2025, 1, 3)), "amt_s1"] == 0
assert s.loc[("a", date(2025, 1, 4)), "amt"] == 0
assert np.isnan(s.loc[("a", date(2025, 1, 5)), "amt"]) and np.isnan(s.loc[("a", date(2025, 1, 6)), "amt"])
assert s.loc[("e", date(2025, 1, 1)), "amt"] == 7 and s.loc[("e", date(2025, 1, 1)), "cls"] == "manual"
print("OK truth rule")

# ---- gate
def sc(n_obs, n_fc, hits, ratio):
    o = np.r_[np.full(n_obs, 20.0), np.zeros(200)]
    f = np.r_[np.full(hits, 20.0), np.zeros(n_obs - hits), np.full(n_fc - hits, 20.0), np.zeros(200 - (n_fc - hits))]
    s_ = C.scores(f, o)
    s_["ratio"] = ratio
    return s_


assert C.gate(sc(30, 30, 30, 1.0), 12) == "PASS"
assert C.gate(sc(30, 30, 30, 1.0), 9) == "NOT ENOUGH DATA"
assert C.gate(sc(20, 30, 20, 1.0), 12) == "NOT ENOUGH DATA"
assert C.gate(sc(30, 30, 30, 1.3), 12) == "FAIL (over-calls: volume)"
assert C.gate(sc(30, 40, 30, 1.1), 12) == "FAIL (over-calls: false alarms)"   # FAR 10/40 = 0.25
assert C.gate(sc(30, 30, 30, 0.7), 12) == "FAIL (under-calls)"
assert "more" in C.need_more(sc(10, 10, 10, 1.0), 5)
print("OK gate")

# ---- end to end: crystal (mid 1741, forecast at 1741), one strict SNOTEL station at 1700 m.
# Even days: warm (station 2 C), the blend's t 0.5 C (snow by the 2 C rule), it rained: obs 0 -> over-call.
# Odd days: cold (station -6 C), t -6 C, 20 cm fell. NBM line 2000 m on warm days (rain at mid), 800 m on cold days.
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
N = 90
snot = [dict(source="snotel", kind="mapping", resort_id="crystal", station_id="s1:WA:SNTL", value=5.0, elevation_m=1700.0,
             variable="candidate_distance", fetched_at=F)]
om, nbm = [], []
depth, gauge = 100.0, 0.0
for i in range(N + 2):
    d = date(2025, 1, 1) + timedelta(days=i)
    warm = i % 2 == 0
    v0 = datetime(d.year, d.month, d.day, 8, tzinfo=timezone.utc)
    # SNOTEL daily readings at local midnight; the change over day D is reading(D+1) - reading(D) ("end" alignment picks it)
    for var, val in (("precip_accum", gauge), ("snow_depth", depth), ("swe", 300.0)):
        snot.append(dict(source="snotel", kind="observation", station_id="s1:WA:SNTL", variable=var, value=val, period_label="daily",
                         valid_start=v0, valid_end=v0, fetched_at=F))
    for hh in range(24):
        ts = v0 + timedelta(hours=hh)
        snot.append(dict(source="snotel", kind="observation", station_id="s1:WA:SNTL", variable="temp", value=2.0 if warm else -6.0,
                         period_label="hourly", valid_start=ts, valid_end=ts, fetched_at=F))
    gauge += 20.0
    depth += 0.0 if warm else 20.0
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, tzinfo=timezone.utc) + timedelta(hours=6 * b + 8)
        for m in SL.OM_MODELS:
            for lead in (1, 2):
                tt = 0.5 if warm else -6.0
                for var, val in (("precip", 5.0), ("temp_min", tt - 1), ("temp_max", tt + 1)):
                    om.append(dict(source="open-meteo-previous-runs", kind="forecast", resort_id="crystal", tier="mid", elevation_m=1741.0,
                                   model=m, variable=var, value=val, period_label=f"previous_day{lead}", valid_start=vs,
                                   valid_end=vs + timedelta(hours=6), issued_at=vs - timedelta(days=lead), fetched_at=F))
    for b in range(4):
        vs = datetime(d.year, d.month, d.day, 6, tzinfo=timezone.utc) + timedelta(hours=6 * b)
        cyc = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=1)
        lv = 2000.0 if warm else 800.0
        for var, val in (("precip", 5.0), ("snow_level_min", lv - 100), ("snow_level_max", lv + 100)):
            nbm.append(dict(source="nbm", kind="forecast", resort_id="crystal", variable=var, value=val, valid_start=vs,
                            valid_end=vs + timedelta(hours=6), issued_at=cyc, fetched_at=F, parser_version="nbm-3", model="nbm"))
write("snotel", snot)
write("open-meteo-previous-runs", om)
write("nbm", nbm)
dummy = dict(kind="mapping", resort_id="nowhere", station_id="x", value=1.0, elevation_m=1.0, variable="candidate_distance", fetched_at=F,
             parser_version="eccc-daily-2")
write("bc-asws", [dict(source="bc-asws", **dummy)])
write("eccc-daily", [dict(source="eccc-daily", **dummy)])
res, sens = C.main(["x", "local", arch, os.path.join(root, "out")])
r = next(x for x in res if x["range"] == "Cascades" and x["lead"] == 1)
w, c = r["warm"], r["cold"]
assert w["n"] >= 40 and c["n"] >= 40, (w["n"], c["n"])
assert w["obs_sum"] == 0 and w["fc_sum"] > 0 and w["10"]["far"] == 1.0, w            # every warm day over-called
assert c["10"]["far"] == 0 and c["10"]["pod"] == 1, c
assert r["verdict"] == "NOT ENOUGH DATA" and "no events" in r["why_thin"], r        # no observed >= 10 cm on warm days
assert r["cf_veto"]["fc_sum"] == 0 and r["cf_switch"]["fc_sum"] == 0, r              # NBM's line says rain at mid: no snow
r2 = next(x for x in res if x["range"] == "Cascades" and x["lead"] == 2)
assert r2["warm"]["n"] >= 40, r2
assert "snow-forecast" not in open(os.path.join(root, "out", "sheet_warm_report.md")).read().lower()
print("OK end to end")

# ---- all-strata veto score (PR #28 merge condition)
# nbm_days_leads (one vectorised pass) == snow_level_check.nbm_days (per lead) on messy random NBM rows
rng2 = np.random.default_rng(7)
meta = SL.resorts_meta()
rows = []
for rid in ("crystal", "palisades"):
    for dd in range(20):
        base_d = datetime(2025, 1, 1, tzinfo=timezone.utc) + timedelta(days=dd)
        for hh in (0, 12):
            cyc = base_d + timedelta(hours=hh)
            for b in range(4 * 8):
                vs = cyc + timedelta(hours=6 * b)
                if rng2.random() < 0.03:
                    continue                                   # a missing block
                for var in ("precip", "snow_level_min", "snow_level_max"):
                    if var != "precip" and rng2.random() < 0.15:
                        continue                               # a block without a level
                    if var == "precip" and rng2.random() < 0.02:
                        continue
                    val = float(rng2.choice([0.0, rng2.gamma(1.2, 3)])) if var == "precip" else float(rng2.uniform(500, 2500))
                    rows.append(dict(resort_id=rid, issued_at=cyc, variable=var, valid_start=vs, valid_end=vs + timedelta(hours=6), value=val))
nbr = pd.DataFrame(rows)
fast = C.nbm_days_leads(nbr, meta, (0, 1, 2, 3, 4, 5, 6))
for lead in (1, 2, 3, 4, 5, 6):
    ref = SL.nbm_days(nbr, meta, lead)
    ref = ref[ref.nbm_line.notna()].sort_values(["resort_id", "local_date"]).reset_index(drop=True)
    got = fast[lead].sort_values(["resort_id", "local_date"]).reset_index(drop=True)
    assert len(ref) > 10 and len(ref) == len(got), (lead, len(ref), len(got))
    assert (ref.resort_id == got.resort_id).all() and (ref.local_date == got.local_date).all()
    assert np.allclose(ref.nbm_line, got.nbm_line) and np.allclose(ref.nbm_precip, got.nbm_precip), lead
    assert (pd.to_datetime(ref.cycle) == pd.to_datetime(got.cycle)).all(), lead
ref0 = SL.nbm_days(nbr, meta, 0.5)          # 0.5 days before + 12 h = 00z of the same UTC date
ref0 = ref0[ref0.nbm_line.notna()]
got0 = fast[0].sort_values(["resort_id", "local_date"]).reset_index(drop=True)
ref0 = ref0.sort_values(["resort_id", "local_date"]).reset_index(drop=True)
assert len(got0) > 10 and len(ref0) == len(got0) and np.allclose(ref0.nbm_line, got0.nbm_line)
assert all(pd.Timestamp(c).hour == 0 for c in got0.cycle)
print("OK nbm_days_leads == nbm_days (leads 0-6)")


# veto_group / veto_verdict on hand-made days: 60 cold snow days (20 cm), 60 warm rain days (sheet over-calls 15 cm, obs 0)
def mk(n_cold_lost=0, n_warm_kept=0):
    d0 = date(2025, 1, 1)
    r = []
    for i in range(60):
        r.append(dict(local_date=d0 + timedelta(days=i), stratum="cold", obs=20.0, sheet=20.0, cf_veto=0.0 if i < n_cold_lost else 20.0))
        r.append(dict(local_date=d0 + timedelta(days=i), stratum="warm", obs=0.0, sheet=15.0, cf_veto=15.0 if i < n_warm_kept else 0.0))
    return pd.DataFrame(r)


g_ok = C.veto_group(mk())
assert all(g_ok["tests"].values()) and g_ok["cold_pod_drop"] == 0, g_ok["tests"]
assert C.veto_verdict({"L1": g_ok, "L23": g_ok, "L0": g_ok, "L456": None}) == ("ACCEPT", {"L0": "SUPPORTED", "L456": "NOT ENOUGH DATA"})
assert C.veto_verdict({"L1": g_ok, "L23": None})[0] == "ACCEPT AT LEAD 1 ONLY"
g_cold = C.veto_group(mk(n_cold_lost=3))                       # 3 of 60 cold powder days vetoed: POD drop 0.05 > 0.03
assert not g_cold["tests"]["ii_cold_pod"] and C.veto_verdict({"L1": g_cold, "L23": g_ok})[0] == "REJECT"
g_far = C.veto_group(mk(n_warm_kept=60))                       # veto removes nothing: FAR equal (passes iii), CSI equal
assert g_far["tests"]["iii_far"] and g_far["tests"]["i_csi"]
thin = C.veto_group(mk().iloc[:60])                            # 30 observed events < 40
assert not thin["tests"]["iv_enough"] and C.veto_verdict({"L1": thin, "L23": g_ok})[0] == "NOT ENOUGH DATA"
print("OK veto gate")

# end to end on the fake archive above (crystal only): cold days keep their snow, warm days are vetoed
res_a, repro_ok = C.main_allstrata(["x", "allstrata", "local", arch, os.path.join(root, "out_all")])
ca = res_a["Cascades"]["groups"]["L1"]
assert ca["strata"]["cold"]["n"] >= 40 and ca["strata"]["warm"]["n"] >= 40, ca["strata"]
assert ca["cold_pod_drop"] == 0 and ca["veto"]["10"]["far"] == 0 and ca["shadow"]["10"]["far"] > 0.4, ca
assert res_a["Cascades"]["verdict"] == "ACCEPT AT LEAD 1 ONLY"   # the fake NBM has no lead-2 cycle
assert res_a["Tahoe"]["verdict"] == "NOT ENOUGH DATA" and not repro_ok
assert os.path.exists(os.path.join(root, "out_all", "veto_allstrata_report.md"))
print("OK all-strata end to end")
