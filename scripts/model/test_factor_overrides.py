#!/usr/bin/env python3
"""factor_overrides.py, and that refit.py and digest.py score the override only from its issue date on.
    python3 scripts/model/test_factor_overrides.py
"""
import json
import sys
import tempfile
from datetime import date, timedelta
from pathlib import Path

import duckdb

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parents[1] / "verify"))
import digest  # noqa: E402
import factor_overrides as FO  # noqa: E402
import refit  # noqa: E402

MODELS = ("ecmwf_ifs025", "gem_seamless", "gfs_seamless")
SINCE = {"cypress": date(2026, 12, 24)}
D = date
# live 12-24 to 12-25, off, live again from 12-27
STOWE = {"stowe": FO.LeadRule((4, 5, 6, 7), ((D(2026, 12, 24), D(2026, 12, 25)), (D(2026, 12, 27), None)))}


def raises(fn, text):
    try:
        fn()
    except ValueError as e:
        assert text in str(e), e
        return
    raise AssertionError(f"no error: {text}")


# the shipped file: same resorts as the build reads, each with a date
real = json.loads((FO.PUBLIC / "blend-factor-overrides.json").read_text())
lead_ids = {i for r in real["leadRules"] for i in r["resorts"]}
assert set(FO.load()) == set(real["waterFactorOne"]) | lead_ids and not lead_ids & set(real["waterFactorOne"])
assert all(isinstance(FO.load()[i], FO.LeadRule) for i in lead_ids)

with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    p, bf = tmp / "o.json", tmp / "bf.json"
    p.write_text(json.dumps({"waterFactorOne": ["cypress"], "issuedFrom": {}}))
    raises(lambda: FO.load(p), "no issuedFrom date for cypress")
    p.write_text(json.dumps({"waterFactorOne": ["cypress"]}))
    raises(lambda: FO.load(p), "issuedFrom")

    def shipped(day, marked, since=SINCE):
        bf.write_text(json.dumps({"fetchedAt": f"{day}T12:00:00Z", "resorts": {"cypress": {"waterFactor": 1} if marked else {}, "alta": {}}}))
        FO.check_shipped(since, bf)
    shipped("2026-12-23", False)          # not live yet
    shipped("2026-12-23", True)           # live the evening before
    shipped("2026-12-24", False)          # the start day may be mixed
    shipped("2026-12-26", True)
    raises(lambda: shipped("2026-12-25", False), "unmarked")
    raises(lambda: shipped("2026-12-20", True), "already marked")
    raises(lambda: shipped("2026-12-26", True, {}), "not set")

    def rule(**kw):
        p.write_text(json.dumps({"waterFactorOne": ["cypress"], "issuedFrom": {"cypress": "2026-12-24"},
                                 "leadRules": [{"flag": "f", "leads": [4, 5, 6, 7], "resorts": ["stowe"], "issued": [], **kw}]}))
        return FO.load(p)
    assert rule()["stowe"] == FO.LeadRule((4, 5, 6, 7), ())
    assert rule(issued=[["2026-12-24", "2026-12-25"], ["2026-12-27", None]])["stowe"] == STOWE["stowe"]
    raises(lambda: rule(leads=[4, 6]), "consecutive")
    raises(lambda: rule(issued=None), "no issued list")
    raises(lambda: rule(issued=[["2026-12-24", None], ["2026-12-27", None]]), "overlap")
    raises(lambda: rule(issued=[["2026-12-24", "2026-12-23"]]), "overlap")
    raises(lambda: rule(resorts=["cypress"]), "two water factor rules")

    def shipped_lead(day, leads, rules=STOWE):
        bf.write_text(json.dumps({"fetchedAt": f"{day}T12:00:00Z", "resorts": {"stowe": {"waterFactorOneLeads": leads} if leads else {}, "alta": {}}}))
        FO.check_shipped(rules, bf)
    L = [4, 5, 6, 7]
    shipped_lead("2026-12-22", None)
    shipped_lead("2026-12-23", L)
    shipped_lead("2026-12-24", None)     # the start day may be mixed
    shipped_lead("2026-12-26", None)     # off
    shipped_lead("2026-12-28", L)
    raises(lambda: shipped_lead("2026-12-28", None), "turned off")
    raises(lambda: shipped_lead("2026-12-22", L), "no issued period")
    raises(lambda: shipped_lead("2026-12-28", [4, 5]), "the rule says")
    raises(lambda: shipped_lead("2026-12-28", L, {}), "nothing")
    raises(lambda: shipped_lead("2026-12-28", L, {"stowe": FO.LeadRule((4, 5, 6, 7), ())}), "no issued period")

    # one storm at two resorts, 10 mm in every model, region factor 1.5: 15 mm by the old rule, 10 mm by the new one
    v1 = {"version": "blend-v1", "weights": {str(l): {m: 1 / 3 for m in MODELS} for l in range(1, 8)},
          "factors": {f"{m}|{l}|Canada": 1.5 for m in MODELS for l in range(1, 8)}, "pooled_factors": {f"{m}|{l}": 1.2 for m in MODELS for l in range(1, 8)}}
    con = duckdb.connect()
    con.execute("""CREATE TABLE d(model VARCHAR, region VARCHAR, resort_id VARCHAR, local_date DATE, lead INTEGER, split VARCHAR, fc DOUBLE, obs DOUBLE)""")
    days = [date(2026, 12, 20) + timedelta(days=i) for i in range(10)]
    con.executemany("INSERT INTO d VALUES (?,?,?,?,?,'live',10,?)",
                    [(m, "Canada", r, d, l, {"cypress": 1.0, "fernie": 2.0}[r]) for m in MODELS for r in ("cypress", "fernie") for d in days for l in range(1, 8)])
    cand = {**v1, "factors": {k: 1.8 for k in v1["factors"]}}
    r = refit.scored_rows(con, v1, {date(2026, 12, 13): cand}, SINCE)
    n_new = 0
    for day, lead, obs, a, b in zip(r["local_date"], r["lead"], r["obs"], r["v1"], r["rf"]):
        new = obs == 1.0 and day.astype("datetime64[D]").astype(date) - timedelta(days=int(lead)) >= SINCE["cypress"]
        n_new += new
        assert (round(float(a), 6), round(float(b), 6)) == ((10, 10) if new else (15, 18)), (day, lead, obs, a, b)
    assert 0 < n_new < len(r["obs"]) / 2, n_new
    r = refit.scored_rows(con, v1, {date(2026, 12, 13): cand})
    assert {round(float(a), 6) for a in r["v1"]} == {15}

    # a lead rule: 10 mm only at leads 4-7 and only for issues inside a live period; every other row, and the row count, unchanged
    con.execute("UPDATE d SET resort_id = 'stowe' WHERE resort_id = 'cypress'")
    r = refit.scored_rows(con, v1, {date(2026, 12, 13): cand}, STOWE)
    assert len(r["obs"]) == 140
    n_new = 0
    for day, lead, obs, a, b in zip(r["local_date"], r["lead"], r["obs"], r["v1"], r["rf"]):
        issue = day.astype("datetime64[D]").astype(date) - timedelta(days=int(lead))
        new = obs == 1.0 and lead >= 4 and issue >= D(2026, 12, 24) and issue != D(2026, 12, 26)
        n_new += new
        assert (round(float(a), 6), round(float(b), 6)) == ((10, 10) if new else (15, 18)), (day, lead, obs, a, b)
    assert n_new > 0
    assert FO.note(STOWE) == "stowe at leads 4-7 from issue date 2026-12-24 to 2026-12-25, from issue date 2026-12-27"

    # digest: both places that rebuild "ours" (gauge scores and resort reports)
    out = tmp / "out"
    out.mkdir()
    (out / "blend.json").write_text(json.dumps(v1))
    (out / "slr.json").write_text(json.dumps({"version": "t", "a": 10.0, "b": 0.0, "clamp": [5, 25]}))
    rows = []
    for split, first in (("test", date(2025, 12, 20)), ("live", date(2026, 12, 20))):
        for rid in ("cypress", "fernie"):
            for i in range(10):
                for lead in range(1, 8):
                    for m in MODELS:
                        rows.append(("open-meteo-previous-runs", f"open-meteo-previous-runs:{m}", False, "liquid", split, rid, first + timedelta(days=i),
                                     lead, 10.0, 12.0, "strict", "mid", -3.0, 10.0 + i))
                    rows.append(("snow-forecast", "snow-forecast", True, "snow", split, rid, first + timedelta(days=i), lead, 11.0, 12.0, "strict", "mid", None, 10.0 + i))
    con = duckdb.connect()
    con.execute("""CREATE TABLE p(source VARCHAR, source_label VARCHAR, paid BOOLEAN, space VARCHAR, split VARCHAR, resort_id VARCHAR, local_date DATE,
                   lead_day INTEGER, fc_amount DOUBLE, obs DOUBLE, pair_quality VARCHAR, tier VARCHAR, fc_temp_c DOUBLE, ots_reported_cm DOUBLE)""")
    con.executemany("INSERT INTO p VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    con.execute(f"COPY p TO '{out / 'pairs.parquet'}' (FORMAT parquet)")
    FO.load, FO.check_shipped = (lambda: SINCE), (lambda s: None)
    digest.setup(con, FO.ROOT / "src/data/resorts.json")
    text = digest.snowfall(con, out)
    assert "cypress from issue date 2026-12-24" in text
    digest.resort_reports(con, out)
    for table, label, unit in (("sd", "ours (blend-v1)", 1), ("sd", "ours (blend × SLR)", 1), ("rb", "ours (blend × SLR)", 1)):
        got = con.execute(f"SELECT resort_id, split, local_date, lead, fc FROM {table} WHERE source_label = '{label}'").fetchall()
        assert len(got) == 280, (table, label, len(got))
        for rid, split, day, lead, fc in got:
            new = rid == "cypress" and day - timedelta(days=lead) >= SINCE["cypress"]
            assert abs(fc - (10 if new else 15)) < 1e-6, (table, label, rid, split, day, lead, fc)
print("factor override scoring tests passed")
