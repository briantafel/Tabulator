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
W.P = {**W.P, "stations_a": {"palisades": ["S-palisades"], "alta": ["S-alta"]}, "stations_b": {"palisades": ["T-palisades"], "alta": ["T-alta"]},
       "fresh": {k: {**v, "min_current": 2} for k, v in W.P["fresh"].items()}}   # the made-up data has two of each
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

# what a look needs from the data. Rows after the last valid day never help, and a refused look leaves no record.
def cut(tag, src, where):
    out = str(TMP / f"{tag}.parquet")
    duckdb.connect().execute(f"SET TimeZone='UTC'; COPY (SELECT * FROM read_parquet('{src}') WHERE NOT ({where})) TO '{out}' (FORMAT parquet)")
    return out


LATE_P, LATE_W = "local_date > DATE '2027-03-10'", "ws > TIMESTAMPTZ '2027-03-11 00:00Z'"
GEM = "source_label LIKE '%gem_seamless' AND "
IN_APRIL_P, IN_APRIL_W = "local_date BETWEEN '2027-03-11' AND '2027-04-24'", "ws BETWEEN '2027-03-11 00:00Z' AND '2027-04-25 00:00Z'"
cases = {
    "boards stop": (f[0], cut("c1", f[1], LATE_W), "test A's newest complete day is 2027-03-10"),
    "one model stops at the boards": (f[0], cut("c2", f[1], GEM + LATE_W), "test A's newest complete day is 2027-03-10"),
    "water readings stop": (f[0], cut("c3", f[1], "space = 'liquid' AND " + LATE_W), "test A's newest complete day is 2027-03-10"),
    "snow readings stop": (f[0], cut("c4", f[1], "space = 'snow' AND " + LATE_W), "test A's newest complete day is 2027-03-10"),
    "stations stop": (cut("c5", f[0], LATE_P), f[1], "test B's newest complete day is 2027-03-10"),
    "one model stops at the stations": (cut("c6", f[0], GEM + LATE_P), f[1], "test B's newest complete day is 2027-03-10"),
    "one lead stops": (cut("c7", f[0], "lead_day = 3 AND " + LATE_P), f[1], "test B's newest complete day is 2027-03-10"),
    "gap before the cutoff, rows after it": (cut("c8", f[0], IN_APRIL_P), cut("c9", f[1], IN_APRIL_W), "test A's newest complete day is 2027-03-10"),
    "one board stops": (f[0], cut("c10", f[1], "station_id = 'S-alta' AND " + LATE_W), "only 1 of test A's 2 frozen stations are current"),
    "one station stops": (cut("c11", f[0], "station_id = 'T-alta' AND " + LATE_P), f[1], "only 1 of test B's 2 frozen stations are current"),
}
con = duckdb.connect()
con.execute("SET TimeZone='UTC'")
con.execute(f"COPY (SELECT * REPLACE (CASE WHEN {GEM + LATE_P} THEN NULL ELSE fc_temp_c END AS fc_temp_c) FROM read_parquet('{f[0]}')) TO '{TMP / 'c12.parquet'}' (FORMAT parquet)")
cases["one model's temperature stops"] = (str(TMP / "c12.parquet"), f[1], "test A's newest complete day is 2027-03-10")
fresh("b")
for name, (a, b, word) in cases.items():
    out = run(["look", "1", a, b], FIRST)
    assert "REFUSED" in out and word in out and not W.RECORD.exists() and "TEST A" not in out, (name, out)
    assert "would be refused" in run(["count", a, b], FIRST), name
try:
    run(["look", "1", f[0], str(TMP / "none.parquet")], FIRST)
    raise AssertionError("a missing file must stop the look")
except duckdb.Error:
    assert not W.RECORD.exists()
# the newest board may lag by the slack, not more
for lag, ok in ((W.P["fresh"]["a"]["slack_days"], True), (W.P["fresh"]["a"]["slack_days"] + 1, False)):
    fresh("lag")
    run(["look", "1", f[0], cut("lag", f[1], f"ws > TIMESTAMPTZ '{D.date(2027, 4, 25) - D.timedelta(lag)} 00:00Z'")], FIRST)
    assert W.RECORD.exists() is ok, lag
# only stations that are not frozen
fresh("n")
keep = W.P
for t in ("a", "b"):
    W.P = {**keep, f"stations_{t}": {"palisades": ["X-1"]}}
    out = run(["look", "1", *f], FIRST)
    assert f"no frozen station of test {t.upper()}" in out and not W.RECORD.exists(), out
W.P = {**keep, "stations_a": {**keep["stations_a"], "kirkwood": ["S-gone"]}}
out = run(["count", *f], FIRST)
assert "2 of 3 frozen stations have complete rows, 2 of them" in out and "S-gone NONE" in out and "S-palisades 2027-04-24" in out, out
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
