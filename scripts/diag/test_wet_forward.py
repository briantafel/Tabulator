#!/usr/bin/env python3
"""Made-up data only. Plain script: python3 scripts/diag/test_wet_forward.py"""
import contextlib
import datetime as D
import io
import json
import sys
import tempfile
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import wet_forward as W  # noqa: E402

TMP = Path(tempfile.mkdtemp())
W.P = {**W.P, "stations_a": {"palisades": ["S-palisades"], "alta": ["S-alta"]}, "stations_b": {"palisades": ["T-palisades"], "alta": ["T-alta"]}}
MODELS = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
FIRST, SECOND = D.date(2027, 5, 1), D.date(2028, 5, 1)


def make(tag, start, n, ratio, amount=30.0, seed=1):
    """Two frozen resorts, one Vermont resort and one new station; rows also before the first valid day."""
    rng, P, Q = np.random.default_rng(seed), [], []
    for i in range(n):
        d = start + D.timedelta(i)
        s = rng.gamma(.5, amount) if i % 5 < 3 else 0
        ws = D.datetime(d.year, d.month, d.day, 15, tzinfo=D.timezone.utc)
        for rid, reg, st in (("palisades", "California", "palisades"), ("alta", "Utah", "alta"), ("stowe", "Vermont", "stowe"), ("palisades", "California", "new")):
            o, T = s * rng.uniform(.6, 1.2), rng.uniform(-6, -1)
            snow = o * ratio / 10
            for lead in (1, 2, 3):
                for m in MODELS:
                    f, lab = s * rng.uniform(.7, 1.4), "open-meteo-previous-runs:" + m
                    P.append(("open-meteo-previous-runs", lab, False, "liquid", "strict", "mid", reg, rid, "T-" + st, d, lead, f"previous_day{lead}", f, T, o, o))
                    for sp, ob in (("liquid", o), ("snow", snow)):
                        Q.append(("cocorahs", rid, reg, "S-" + st, 0, ws, ws + D.timedelta(1), sp, ob, "open-meteo-previous-runs", lab, f"previous_day{lead}", lead, False, f))
    con = duckdb.connect()
    con.execute("SET TimeZone='UTC'")
    con.execute("""CREATE TABLE p(source VARCHAR, source_label VARCHAR, paid BOOLEAN, space VARCHAR, pair_quality VARCHAR, tier VARCHAR, region VARCHAR, resort_id VARCHAR, station_id VARCHAR,
        local_date DATE, lead_day INT, issue_key VARCHAR, fc_amount DOUBLE, fc_temp_c DOUBLE, obs DOUBLE, obs_swe_gain_mm DOUBLE)""")
    con.execute("""CREATE TABLE w(truth_source VARCHAR, resort_id VARCHAR, region VARCHAR, station_id VARCHAR, delev_mid INT, ws TIMESTAMPTZ, we TIMESTAMPTZ, space VARCHAR, obs DOUBLE,
        source VARCHAR, source_label VARCHAR, issue_key VARCHAR, lead_day INT, paid BOOLEAN, fc DOUBLE)""")
    import pandas as pd
    for t, rows in (("p", P), ("w", Q)):
        df = pd.DataFrame(rows)  # noqa: F841
        con.execute(f"INSERT INTO {t} SELECT * FROM df")
        con.execute(f"COPY {t} TO '{TMP / (tag + t)}.parquet' (FORMAT parquet)")
    return tuple(str(TMP / f"{tag}{t}.parquet") for t in "pw")


def run(args, today):
    out = io.StringIO()
    try:
        with contextlib.redirect_stdout(out):
            W.main(list(args), today)
    except SystemExit as e:
        return f"{out.getvalue()}\n{e}"
    return out.getvalue()


def fresh(name):
    W.RECORD = TMP / f"{name}.json"
    W.RECORD.unlink(missing_ok=True)


def record():
    return json.loads(W.RECORD.read_text())["looks"]


# long enough to go past both cutoffs
f = make("LONG", D.date(2026, 12, 1), 560, 8, amount=150.0)
fresh("a")
x = W.boards(duckdb.connect(), *f, [("palisades", "America/Los_Angeles"), ("alta", "America/Denver")], "2027-04-24")
assert set(x["st"]) == {"S-palisades", "S-alta"}, "only frozen boards"
assert str(x["d"].min()) >= "2026-12-29" and str(x["d"].max()) <= "2027-04-24", "dates inside the look"
y = W.days(duckdb.connect(), f[0], "2027-04-24")
assert set(y["rid"]) == {"palisades", "alta"} and str(y["d"].max()) <= "2027-04-24" and str(y["d"].min()) >= "2026-12-29"
assert len(y["d"]) == len(set(zip(y["rid"], y["d"].astype(str), y["lead"]))), "the new station did not add rows"

c = run(["count", *f], D.date(2027, 2, 1))
assert not W.RECORD.exists() and "observed snow" not in c and "CSI" not in c and "fell" not in c, c
for args, today, word in ((["look", "1", *f], D.date(2027, 4, 30), "runs from"), (["look", "1", *f], D.date(2027, 9, 9), "runs from"), (["look", "3", *f], FIRST, "only looks 1 and 2"),
                          (["look", "2", *f], SECOND, "look 1 is not on record"), (["look", *f], FIRST, "usage")):
    out = run(args, today)
    assert word in out and not W.RECORD.exists(), out
out = run(["look", "1", *f], FIRST)
assert "boards on the pooled line" in out and "TEST A: TOO HIGH" in out and record()[0]["test_a"] == "TOO HIGH" and record()[0]["test_b"] in ("PASS", "FAIL"), out
assert "already on record" in run(["look", "1", *f], FIRST)
out = run(["look", "2", *f], SECOND)
assert "not scored again" in out and "observed snow" not in out and "acted days" not in out and len(record()) == 2, out

# truth that stops early: refused, nothing recorded
fresh("b")
g = make("SHORT", D.date(2026, 12, 1), 60, 8)
g8 = make("SHORTB", D.date(2026, 12, 1), 100, 8)   # ends 2027-03-10, as in the verifier's case
for files, word in ((g, "the frozen boards end"), ((f[0], g8[1]), "the frozen boards end 2027-03-10"), ((g8[0], f[1]), "the frozen stations end 2027-03-10"), ((f[0], str(TMP / "none.parquet")), None)):
    try:
        out = run(["look", "1", *files], FIRST)
    except duckdb.Error:
        out = ""
    assert not W.RECORD.exists() and (word is None or word in out) and "TEST A" not in out, out
# boards may lag by the slack, not more
for lag, ok in ((3, True), (4, False)):
    fresh("lag")
    b = make("LAG", D.date(2026, 12, 1), (D.date(2027, 4, 24) - D.date(2026, 12, 1)).days + 1 - lag, 8)
    assert W.RECORD.exists() is False
    run(["look", "1", f[0], b[1]], FIRST)
    assert W.RECORD.exists() is ok, lag
# only new stations in the file: refused in both modes
fresh("n")
keep = W.P
for t in ("a", "b"):
    W.P = {**keep, f"stations_{t}": {"palisades": ["X-1"]}}
    for args in (["count", *f], ["look", "1", *f]):
        out = run(args, FIRST)
        assert f"no frozen pair of test {t.upper()}" in out and not W.RECORD.exists(), out
W.P = {**keep, "stations_a": {**keep["stations_a"], "kirkwood": ["S-gone"]}}
out = run(["count", *f], FIRST)
assert "2 of 3 frozen pairs found" in out and "kirkwood/S-gone NONE" in out and "palisades/S-palisades 20" in out, out
W.P = keep

# a crash after the start is on record and is not scored again
fresh("c")
W.save_record([{"look": 1, "test_a": "started", "test_b": "NOT ENOUGH DATA"}])
out = run(["look", "2", *f], SECOND)
assert "test_a: 'started' is on record" in out and record()[1]["test_b"] in ("PASS", "FAIL"), out

# West clearly fine, California + Nevada below 0.90: UNRESOLVED, not NOT TOO HIGH
v = lambda s, st, reg: {"st": np.full(40, st), "reg": np.full(40, reg), "d": np.datetime64("2027-01-01") + np.arange(40) * 4, "lead": np.ones(40), "w": np.full(40, 30.), "s": np.full(40, s),  # noqa: E731
                        "F": np.full(40, 30.), "T": np.full(40, -2.), "line": np.full(40, 12.)}
two = lambda ca, ut: {k: np.concatenate([v(ca, "a", "California")[k], v(ut, "b", "Utah")[k]]) for k in v(1., "a", "x")}  # noqa: E731
with contextlib.redirect_stdout(io.StringIO()):
    got = [W.test_a(two(a, b), True) for a, b in ((36 * .85, 36 * 1.2), (36., 36.), (36 * .7, 36 * .7), (36., 36 * .7))]
assert got == ["UNRESOLVED", "NOT TOO HIGH", "TOO HIGH", "UNRESOLVED"], got

# Test B: enough dates and storms, but nothing ever measured 40 mm at a lead: NOT ENOUGH DATA, never FAIL
n = 60
d = np.repeat(np.datetime64("2027-01-01") + np.arange(n) * 4, 3)
z = {"rid": np.full(3 * n, "alta"), "reg": np.full(3 * n, "Utah"), "d": d, "lead": np.tile([1, 2, 3], n), "obs": np.full(3 * n, 32.), "raw": np.full(3 * n, 35.), "v1": np.full(3 * n, 42.)}
z["L"] = z["raw"] + (z["v1"] - z["raw"]) * 25 / z["raw"]
out = io.StringIO()
with contextlib.redirect_stdout(out):
    assert W.test_b(z, True) == "NOT ENOUGH DATA"
assert "40 mm at lead 1" in out.getvalue() and "CSI" not in out.getvalue()
print("ok")
