"""Tests for warmcap_far_check.py (Test B): parity of the capped arm with scripts/blend/lib.js (needs node), every verdict branch with
the boundaries exactly on the limit, and one end-to-end run on a fake archive tree. Every number here is invented.

    python3 scripts/verify/test_warmcap_far_check.py
"""
import copy
import json
import os
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
import warmcap_far_check as B  # noqa: E402
import sheet_warm_check as SW  # noqa: E402
import snow_level_check as SL  # noqa: E402

ROOT = B.ROOT
slr = B.pinned("slr.json")

# ---- the two arms == lib.js snowFrom without and with capFar
rng = np.random.default_rng(3)
J = pd.DataFrame([{"resort_id": str(rng.choice(["alta", "crystal", "palisades"])), "lead": int(rng.integers(4, 7)), "water": float(rng.gamma(1.5, 10)),
                   "t": float(rng.uniform(-6, 3)), "z_fc": 2000.0, "nbm_line": float(rng.choice([np.nan, 1500.0, 2500.0]))} for _ in range(300)])
J["sheet"] = [SW.r1(SW.snow_from(r.water, r.t, SW.slr_line_for(slr, r.resort_id), r.lead)) for r in J.itertuples()]
J["cf_veto"] = np.where(J.nbm_line.notna(), np.where(J.z_fc >= J.nbm_line, J.sheet, 0.0), np.nan)
veto = {"crystal", "palisades"}
J = B.add_candidate(B.add_base(J, veto), veto, slr)
tmp = tempfile.mkdtemp()
js = os.path.join(tmp, "p.mjs")
open(js, "w").write(f"""
import {{ snowFrom }} from "{ROOT}/scripts/blend/lib.js";
import {{ slrLineFor }} from "{ROOT}/scripts/projections/lib.js";
import {{ readFileSync }} from "node:fs";
const slr = JSON.parse(readFileSync(process.argv[3], "utf8"));
console.log(JSON.stringify(JSON.parse(readFileSync(process.argv[2], "utf8")).map((c) => [false, true].map((capFar) =>
  Math.round(snowFrom(c.water, c.t, slrLineFor(slr, c.resort_id), c.lead, null, {{ capFar }}) * 10) / 10))));
""")
J[["resort_id", "lead", "water", "t"]].to_json(os.path.join(tmp, "c.json"), orient="records", double_precision=15)
open(os.path.join(tmp, "slr.json"), "w").write(json.dumps(slr))
out = json.loads(subprocess.run(["node", js, os.path.join(tmp, "c.json"), os.path.join(tmp, "slr.json")], capture_output=True, text=True, check=True).stdout)
for r, (plain, capped) in zip(J.itertuples(), out):
    zero = r.resort_id in veto and np.isfinite(r.nbm_line) and r.z_fc < r.nbm_line
    assert abs(r.base - (0 if zero else plain)) < 1e-9 and abs(r.cand - (0 if zero else capped)) < 1e-9, (r, plain, capped)
assert (J.cand <= J.base + 1e-9).all() and (J.cand < J.base).any()
assert (J[J.resort_id == "alta"].base == J[J.resort_id == "alta"].sheet).all()           # no veto outside the list
print("OK parity with lib.js, both arms")

# ---- verdict: each branch once, boundaries on the limit
ARM = {"pod": 0.60, "far": 0.50, "csi": 0.40}
M = {"warm_events": 100, "warm_event_dates": 30, "disagree": 30,
     "arms": {"base": {"10": dict(ARM)}, "cand": {"10": dict(ARM, far=0.40)}},
     "warm_pod": {"base": 0.60, "cand": 0.55}, "warm_volume": {"base": 2.0, "cand": 1.5},
     "csi_range": {"10": {"low": -0.009, "high": 0.02}, "20": {"low": -0.019, "high": 0.02}}}


def v(**change):
    m = copy.deepcopy(M)
    for path, value in change.items():
        node = m
        *head, last = path.split("__")
        for k in head:
            node = node[k]
        node[last] = value
    return B.verdict(m)[0]


assert v() == "PASS"                                        # 100 events, 30 dates, 30 disagreements, warm POD drop exactly 0.05
for k in ("warm_events", "warm_event_dates", "disagree"):
    assert v(**{k: M[k] - 1}) == "NOT ENOUGH DATA", k
assert v(csi_range__10__high=-0.001) == "FAIL" and v(csi_range__10__high=0.0) != "FAIL"
assert v(warm_pod__cand=0.549) == "FAIL"
assert v(arms__cand__10__pod=0.58) == "PASS" and v(arms__cand__10__pod=0.579) == "FAIL"
assert v(arms__cand__10__far=0.50) == "FAIL"                # not lower
assert v(csi_range__10__low=-0.01) == "UNRESOLVED"          # must be above
assert v(csi_range__20__low=-0.02) == "UNRESOLVED"
assert v(arms__cand__10__csi=0.399) == "UNRESOLVED"
assert v(warm_volume__cand=0.5) == "UNRESOLVED"             # |ln 0.5| = |ln 2|: not closer
assert v(csi_range__20__low=None) == "UNRESOLVED" and v(csi_range__10__low=None, csi_range__10__high=None) == "UNRESOLVED"
print("OK verdict")

# ---- measure(): counts distinct days, not lead rows
g = pd.DataFrame([{"resort_id": "a", "local_date": date(2026, 1, 1) + timedelta(days=i), "lead": lead, "stratum": "warm", "obs": 15.0,
                   "base": 12.0, "cand": 8.0 if lead == 4 else 12.0} for i in range(40) for lead in (4, 5, 6)])
m = B.measure(g)
assert (m["rows"], m["resort_days"], m["warm_events"], m["warm_event_dates"], m["disagree"]) == (120, 40, 40, 40, 40), m
assert m["csi_range"]["10"]["high"] < 0 and m["arms"]["base"]["10"]["csi"] == 1.0
assert B.season_of(date(2025, 4, 30)) == "2024-25" and B.season_of(date(2025, 5, 1)) is None
assert B.season_of(date(2025, 11, 1)) == "2025-26" and B.season_of(date(2026, 11, 1)) == "this season"
print("OK measure")

# ---- end to end on a fake archive: crystal, one strict SNOTEL station, leads 4-6 and NBM leads 1, 4, 5, 6
root = tempfile.mkdtemp()
arch = os.path.join(root, "archive")


def write(source, rows):
    d = os.path.join(arch, f"source={source}", "month=2026-01")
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


F = datetime(2026, 6, 1, tzinfo=timezone.utc)
snot = [dict(source="snotel", kind="mapping", resort_id="crystal", station_id="s1:WA:SNTL", value=5.0, elevation_m=1700.0,
             variable="candidate_distance", fetched_at=F)]
om, nbm = [], []
depth, gauge = 100.0, 0.0
for i in range(92):
    d = date(2025, 11, 1) + timedelta(days=i)
    warm = i % 2 == 0
    v0 = datetime(d.year, d.month, d.day, 8, tzinfo=timezone.utc)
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
        for mdl in SL.OM_MODELS:
            for lead in (4, 5, 6):
                tt = 1.0 if warm else -6.0
                for var, val in (("precip", 6.0), ("temp_min", tt - 1), ("temp_max", tt + 1)):
                    om.append(dict(source="open-meteo-previous-runs", kind="forecast", resort_id="crystal", tier="mid", elevation_m=1741.0,
                                   model=mdl, variable=var, value=val, period_label=f"previous_day{lead}", valid_start=vs,
                                   valid_end=vs + timedelta(hours=6), issued_at=vs - timedelta(days=lead), fetched_at=F))
        for lead in (1, 4, 5, 6):
            vsn = datetime(d.year, d.month, d.day, 6, tzinfo=timezone.utc) + timedelta(hours=6 * b)
            cyc = datetime(d.year, d.month, d.day, 12, tzinfo=timezone.utc) - timedelta(days=lead)
            for var, val in (("precip", 5.0), ("snow_level_min", 700.0), ("snow_level_max", 900.0)):
                nbm.append(dict(source="nbm", kind="forecast", resort_id="crystal", variable=var, value=val, valid_start=vsn,
                                valid_end=vsn + timedelta(hours=6), issued_at=cyc, fetched_at=F, parser_version="nbm-3", model="nbm"))
write("snotel", snot)
write("open-meteo-previous-runs", om)
write("nbm", nbm)
dummy = dict(kind="mapping", resort_id="nowhere", station_id="x", value=1.0, elevation_m=1.0, variable="candidate_distance", fetched_at=F,
             parser_version="eccc-daily-2")
write("bc-asws", [dict(source="bc-asws", **dummy)])
write("eccc-daily", [dict(source="eccc-daily", **dummy)])

calls = []
real = B.add_candidate
B.add_candidate = lambda *a: calls.append(1) or real(*a)
try:
    B.main(["x", "local", arch, os.path.join(root, "out")])
    raise AssertionError("fake data cannot reproduce run 48199013693")
except SystemExit as e:
    assert "self-check" in str(e), e
assert not calls and not os.path.exists(os.path.join(root, "out", "warmcap_far.md"))      # nothing of the capped arm
_rows = B.SELF_ROWS_TOL
B.SELF_CHECK, B.SELF_TOL = {"csi_old": 0.5, "csi_veto": 0.5, "far_old": 0.5, "far_veto": 0.5}, 1.0
B.SELF_ROWS_TOL = 1.0
assert B.main(["x", "local", arch, os.path.join(root, "out")]) == "NOT ENOUGH DATA"
txt = open(os.path.join(root, "out", "warmcap_far.md")).read()
assert calls and "Board cross-check" in txt and "Lead 4 alone" in txt and "0.359 -> 0.353" in txt and "snow-forecast" not in txt.lower()
assert "no strict pillow pair" in txt
# self-check (amendment 1): every day through 12-08 counts, this season too; a wrong row count fails whatever the scores
B.SELF_ROWS_TOL = _rows
_n = B.SELF_ROWS
_o = np.tile([20.0, 0.0], _n // 2)
_j = pd.DataFrame({"resort_id": "a", "nbm_line": 1.0, "local_date": date(2026, 12, 1), "obs": _o, "sheet": _o, "cf_veto": _o})
_want, B.SELF_CHECK = B.SELF_CHECK, {"csi_old": 1.0, "csi_veto": 1.0, "far_old": 0.0, "far_veto": 0.0}
assert B.self_check(_j, {"a"})[0] and not B.self_check(_j.iloc[:-600], {"a"})[0]
assert B.self_check(_j.assign(local_date=date(2026, 12, 9)), {"a"})[1]["n"] == 0
B.SELF_CHECK = _want

print("OK end to end")
