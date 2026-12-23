"""Tests for nbm_line_check.py and scripts/blend/nbm_snowline.py: the JS day line / veto against the python counterfactual, the
reversal rule, and the archive reader on a synthetic archive.

    python3 scripts/verify/test_nbm_line_check.py
"""
import json
import os
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "blend"))
import nbm_line_check as N  # noqa: E402
import nbm_snowline as R  # noqa: E402
import snow_level_check as SL  # noqa: E402

ROOT = N.ROOT

# ---- JS day line == python nbm_day_line, JS veto == sheet_warm_check's rule, on random blocks
rng = np.random.default_rng(7)
cases = []
for _ in range(500):
    blocks = []
    for _b in range(4):
        have = rng.random() > 0.2
        lo = float(rng.uniform(300, 2500)) if have else None
        blocks.append([float(rng.choice([0, rng.gamma(1.2, 4)])), lo, lo + float(rng.uniform(0, 400)) if have else None])
    cases.append(blocks)
code = f"""
import {{ dayLine }} from "{ROOT}/scripts/blend/nbm-line.js";
import {{ readFileSync }} from "node:fs";
console.log(JSON.stringify(JSON.parse(readFileSync(process.argv[2], "utf8")).map(dayLine)));
"""
tmp = tempfile.mkdtemp()
open(os.path.join(tmp, "p.mjs"), "w").write(code)
json.dump(cases, open(os.path.join(tmp, "c.json"), "w"))
js = json.loads(subprocess.run(["node", os.path.join(tmp, "p.mjs"), os.path.join(tmp, "c.json")], capture_output=True, text=True, check=True).stdout)
nn = lambda x: np.nan if x is None else x  # noqa: E731
for blocks, j in zip(cases, js):
    py = SL.nbm_day_line([(p, nn(lo), nn(hi)) for p, lo, hi in blocks])
    assert (py is None) == (j is None), (blocks, py, j)
    if py is not None:
        assert abs(py - j) < 1e-9, (blocks, py, j)
print(f"OK day line parity ({len(cases)} cases, {sum(j is not None for j in js)} with a line)")

# ---- reversal rule
def frame(n_days, new_far_better=True, new_ratio=1.5, old_ratio=2.5, storms=True):
    rows = []
    for i in range(n_days):
        d = date(2026, 12, 8) + timedelta(days=i)
        big = storms
        # shadow over-calls (4 in, nothing fell); new over-calls less
        rows.append(dict(resort_id="mt-baker", range="Cascades", local_date=d, lead=1, stratum="warm", obs=0.0 if big else 0.0,
                         new=(0.0 if new_far_better else 12.0), shadow=12.0))
        rows.append(dict(resort_id="mt-baker", range="Cascades", local_date=d, lead=1, stratum="warm", obs=12.0, new=12.0 * new_ratio / old_ratio * 0 + 12.0, shadow=12.0))
    return pd.DataFrame(rows)


r = N.decide(frame(10))
assert r["verdict"] == "TOO EARLY" and "need 21" in r["why"], r
r = N.decide(frame(25))
assert r["verdict"] == "KEEP" and r["far_lower"] and not r["volume_worse"], r
r = N.decide(frame(25, new_far_better=False))
assert r["verdict"] == "REVERT" and "FAR" in r["why"], r
f = frame(25)
f.loc[f.obs == 12.0, "new"] = 40.0    # new volume far above 1 while the shadow stays closer
r = N.decide(f)
assert r["verdict"] == "REVERT" and "volume" in r["why"], r
f = frame(25)
f["obs"] = 0.0
f["new"], f["shadow"] = 0.0, 0.0       # no storm at all: the storm count holds the verdict back
assert N.decide(f)["verdict"] == "TOO EARLY" and N.decide(f)["storms"] == 0
assert N.decide(pd.DataFrame(columns=frame(1).columns))["verdict"] == "TOO EARLY"
# guards: cold days where the veto removed real snow -> REVERT even though the warm FAR improved
f = frame(25)
cold = pd.DataFrame([dict(resort_id="mt-baker", range="Cascades", local_date=date(2026, 12, 8) + timedelta(days=i), lead=1, stratum="cold",
                          obs=15.0, new=0.0, shadow=15.0) for i in range(5)])
r = N.decide(pd.concat([f, cold], ignore_index=True))
assert r["verdict"] == "REVERT" and "cold-day POD" in r["why"], r
cold["new"] = 15.0
assert N.decide(pd.concat([f, cold], ignore_index=True))["verdict"] == "KEEP"
print("OK reversal rule")

# ---- Part A live check (leads 0, 4-6): arms, then every verdict branch, boundaries on the limit. Invented numbers.
iss = pd.DataFrame([("a", date(2026, 12, 11), 4, 9.0, 9.0, "2c", 2000, "x"), ("a", date(2026, 12, 12), 4, 9.0, 9.0, "2c", 2000, "x"),
                    ("a", date(2026, 12, 13), 4, 9.0, 9.0, "2c", 1500, "x"), ("a", date(2026, 12, 14), 4, 9.0, 9.0, "2c", None, "x"),
                    ("a", date(2026, 12, 15), 0, 0.0, 9.0, "nbm", 2000, "x")],
                   columns=["resort_id", "local_date", "lead", "new", "shadow", "src", "line", "fetched_at"])
arm = N.far_arms(iss, {"a": 1500})
assert arm.old.tolist() == [9.0] * 4 and arm.veto.tolist()[:2] == [0.0, 9.0] and np.isnan(arm.veto.iat[2]) and arm.veto.iat[3] == 0.0, arm


def far_frame(n=25, cold=100, lost=0, warm_fixed=True, leads=(0, 4, 5, 6)):
    rows = []
    for i in range(n):
        for lead in leads:
            rows.append(dict(resort_id="r", local_date=date(2026, 12, 12) + timedelta(days=i), lead=lead, stratum="warm", obs=0.0, old=12.0,
                             veto=0.0 if warm_fixed else 12.0))
    for i in range(cold):
        for lead in leads:
            rows.append(dict(resort_id=f"c{i}", local_date=date(2026, 12, 12) + timedelta(days=i % n), lead=lead, stratum="cold", obs=12.0, old=12.0,
                             veto=0.0 if i < lost else 12.0))
    return pd.DataFrame(rows)


assert N.decide_far(far_frame())["verdict"] == "NO HARM SEEN"
assert N.decide_far(far_frame(lost=3))["verdict"] == "NO HARM SEEN"                     # exactly 0.03 of cold hits
r = N.decide_far(far_frame(lost=4))
assert r["verdict"] == "HOLD" and any("cold-day" in w for w in r["why"]), r
assert N.decide_far(far_frame(warm_fixed=False))["verdict"] == "HOLD"
assert N.decide_far(far_frame(n=21))["verdict"] == "NO HARM SEEN" and N.decide_far(far_frame(n=20))["verdict"] == "TOO EARLY"
r = N.decide_far(far_frame(cold=19))                                                    # 19 days at three leads are 19 events, not 57
assert r["verdict"] == "TOO EARLY" and r["events_4_6"] == 19 and not r["groups"], r
assert N.decide_far(far_frame(cold=20))["verdict"] == "NO HARM SEEN"
f = far_frame()
f.loc[f.stratum == "warm", "stratum"] = "cold"
assert N.decide_far(f)["verdict"] == "TOO EARLY" and N.decide_far(f)["storms"] == 0
f = far_frame()
f.loc[(f.lead == 0) & (f.stratum == "warm"), "veto"] = 12.0                              # lead 0 alone unhelped holds the switch
assert N.decide_far(f)["why"] == ["lead 0: false alarms at 10 cm not lower"]
f = pd.concat([far_frame(), pd.DataFrame([dict(resort_id=f"w{i}", local_date=date(2026, 12, 12), lead=4, stratum="warm", obs=12.0, old=12.0, veto=0.0)
                                          for i in range(120)])], ignore_index=True)
assert any("CSI" in w for w in N.decide_far(f)["why"]), N.decide_far(f)
print("OK Part A live check")

# ---- the archive reader on a synthetic archive (layout of scripts/archive/to_parquet.py)
root = tempfile.mkdtemp()
now = datetime(2026, 12, 8, 16, 0, tzinfo=timezone.utc)
d = os.path.join(root, "source=nbm", "month=2026-12")
os.makedirs(d)
for cyc, level in ((datetime(2026, 12, 8, 12, tzinfo=timezone.utc), 1500.0), (datetime(2026, 12, 8, 6, tzinfo=timezone.utc), 99.0),
                   (datetime(2026, 12, 8, 0, tzinfo=timezone.utc), 900.0)):
    rows = []
    for k in range(20):
        vs = cyc + timedelta(hours=6 * k)
        for rid in ("whistler", "alta"):
            for var, val in (("precip", 3.0), ("snow_level_min", level - 50), ("snow_level_max", level + 50)):
                rows.append(dict(resort_id=rid, issued_at=cyc, valid_start=vs, variable=var, value=val, parser_version="nbm-3",
                                 fetched_at=cyc + timedelta(hours=4)))
    rows.append(dict(resort_id="whistler", issued_at=cyc, valid_start=cyc, variable="precip", value=None, parser_version="nbm-2",
                     fetched_at=cyc + timedelta(hours=4)))
    pd.DataFrame(rows).astype({"value": "float64"}).to_parquet(os.path.join(d, f"{cyc:%Y-%m-%dT%H%M}Z-nbm-1.parquet"))
out = os.path.join(root, "out")


class Then(datetime):          # the reader looks 3 days back from "now": fix it, or the test fails from 2026-12-12 on
    @classmethod
    def now(cls, tz=None):
        return now


R.datetime = Then
assert R.main([out, "--resorts", "whistler,cypress", "--archive", root]) == 0
doc = json.load(open(os.path.join(out, "nbm-snowlevel.json")))
assert sorted(doc["resorts"]) == ["whistler"]                                  # alta not asked for; cypress has no rows (build.js falls it back)
assert sorted(doc["resorts"]["whistler"]) == ["2026-12-08T00:00:00Z", "2026-12-08T12:00:00Z"]   # 06z is not read
b = doc["resorts"]["whistler"]["2026-12-08T12:00:00Z"]
assert len(b) == 20 and b[0] == ["2026-12-08T12:00:00Z", 3.0, 1450.0, 1550.0] and doc["newestCycle"] == "2026-12-08T12:00:00Z"
assert R.main([os.path.join(root, "o2"), "--resorts", "whistler", "--archive", os.path.join(root, "nothing")]) == 1   # no archive: exit 1, no file
assert not os.path.exists(os.path.join(root, "o2", "nbm-snowlevel.json"))
# and the JS reads it
nodejs = f"""
import {{ nbmDays }} from "{ROOT}/scripts/blend/nbm-line.js";
import {{ readFileSync }} from "node:fs";
const d = JSON.parse(readFileSync("{out}/nbm-snowlevel.json", "utf8"));
const r = nbmDays(d.resorts.whistler, "America/Vancouver", Date.parse("2026-12-08T16:00:00Z"));
console.log(JSON.stringify([...r.days.entries()]));
"""
open(os.path.join(tmp, "r.mjs"), "w").write(nodejs)
days = json.loads(subprocess.run(["node", os.path.join(tmp, "r.mjs")], capture_output=True, text=True, check=True).stdout)
assert any(v.get("line") == 1500.0 for _, v in days), days
# the blend job installs only duckdb: the reader must run with pandas, numpy and pytz unavailable (pytz was the 2026-12-08 live miss:
# DuckDB hands a timestamptz to Python through pytz)
r = subprocess.run([sys.executable, "-c", "import sys; sys.modules['pandas'] = None; sys.modules['numpy'] = None; sys.modules['pytz'] = None; "
                    f"sys.path.insert(0, {os.path.join(ROOT, 'scripts/blend')!r}); import nbm_snowline as R; "
                    "import datetime as D; T = type('T', (D.datetime,), {'now': classmethod(lambda c, tz=None: D.datetime(2026, 12, 8, 16, tzinfo=D.timezone.utc))}); "
                    "R.datetime = T; "
                    f"sys.exit(R.main([{os.path.join(root, 'o3')!r}, '--resorts', 'whistler', '--archive', {root!r}]))"], capture_output=True, text=True)
assert r.returncode == 0, r.stderr[-600:]
d3 = json.load(open(os.path.join(root, "o3", "nbm-snowlevel.json")))
assert d3["resorts"] == doc["resorts"], "pandas/numpy/pytz-free reader gives the same file"
print("OK archive reader")
