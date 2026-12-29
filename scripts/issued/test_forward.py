"""Tests for forward.py. Invented values only."""
import csv
import gzip
import json
import sys
from datetime import date, datetime, timedelta, timezone

import duckdb
import numpy as np
import pytest

import forward as F

UTC = timezone.utc
START = date(2026, 12, 25)
MEMBERS = {"ecmwf_ifs_ens": 51, "gefs": 31}
FLAGS = {"forecast.blendRefit": "off", "forecast.northeastFactorOne": "on"}


def params(factor=1.5, near=1.0, ne="on", rule=None):
    b = {"weights": {str(l): {"gfs_seamless": 1.0} for l in range(1, 8)}, "pooled_factors": {"gfs_seamless|4": 1.2},
         "factors": {"gfs_seamless|1|Utah": near, "gfs_seamless|4|Utah": factor}, "trace_floor_promote": {}}
    rules = [{"flag": "forecast.northeastFactorOne", "leads": [4], "resorts": ["stowe"]}] + ([rule] if rule else [])
    return {"blend.json": b, "flags.forecast": {**FLAGS, "forecast.northeastFactorOne": ne}, "blend-factor-overrides.json": {"waterFactorOne": [], "leadRules": rules}}


def test_far_key_sees_only_what_moves_the_test():
    s = {"alta"}
    k = F.far_key(params(), s)
    assert k == F.far_key(params(near=9), s) == F.far_key(params(ne="off"), s)
    assert k != F.far_key(params(factor=1.6), s)
    assert k != F.far_key(params(rule={"flag": "forecast.northeastFactorOne", "leads": [4], "resorts": ["alta"]}), s)


def test_far_key_ignores_far_rules_that_are_off():
    s, k = {"alta"}, F.far_key(params(), {"alta"})
    doc = params()
    doc["blend-factor-overrides.json"]["farRules"] = {"gfsLead": {"flag": "forecast.gfsFarFactor", "leads": [5, 6, 7], "useLead": 4, "issued": [["2026-12-26", None]]}}
    assert F.far_key(doc, s) == k
    doc["flags.forecast"] = {**FLAGS, "forecast.gfsFarFactor": "on"}
    on = F.far_key(doc, s)
    assert on != k
    doc["blend-factor-overrides.json"]["farRules"]["gfsLead"]["issued"] = []
    assert F.far_key(doc, s) == on   # dates and notes are not parameters


def test_median_matches_the_app():
    sys.path.insert(0, str(F.HERE.parents[1] / "scripts/projections"))
    from build_dyn import pooled_quantiles
    rng = np.random.default_rng(3)
    for _ in range(5):
        a = [rng.gamma(0.5, 20, 51), rng.gamma(0.5, 8, 31)]
        assert round(F.median2(a), 2) == pooled_quantiles(a)["p50"]
    assert F.median2([np.full(51, 4.0), np.full(31, 4.0)]) == 4


def world(tmp_path, days=6, blend=40.0, member=4.0, obs=22.0, drop_init=None, drop_member=False, drop_issue=None, factor=1.5, prereg=None):
    """alta, one issue a day at 20Z, one ensemble run a day at 00Z, truth every day."""
    base = tmp_path / "issued/source=tabulator-blend"
    base.mkdir(parents=True)
    (tmp_path / "issued/params").mkdir()
    (tmp_path / "issued/params/h1.json").write_text(json.dumps(params(factor)))
    with gzip.open(base / "blend.ndjson.gz", "wt") as f:
        for n in range(-2, days):
            d = START + timedelta(days=n)
            if d == drop_issue:
                continue
            t = f"{d}T20:00:00Z"
            for lead in range(0, 9):
                f.write(json.dumps({"source": "tabulator-blend", "paid": False, "issued_at": t, "committed_at": t, "params_hash": "h1", "variable": "precip",
                                    "unit": "mm", "value": blend, "resort_id": "alta", "local_date": str(d + timedelta(days=lead))}) + "\n")
    rows = []
    for n in range(-2, days):
        d = START + timedelta(days=n)
        if d == drop_init:
            continue
        init = datetime(d.year, d.month, d.day, tzinfo=UTC)
        for m, k in MEMBERS.items():
            for mem in range(k - (1 if drop_member and m == "gefs" else 0)):
                for b in range(40):
                    a = init + timedelta(hours=6 * b)
                    rows.append(("dynamical-ens", "forecast", "precip", "mm", "alta", m, mem, init.isoformat(), a.isoformat(), (a + timedelta(hours=6)).isoformat(), init.isoformat(), member / 4))
    folder = tmp_path / "archive/source=dynamical-ens/month=2026-12"
    folder.mkdir(parents=True)
    with open(tmp_path / "e.csv", "w", newline="") as f:
        csv.writer(f).writerows(rows)
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("""CREATE TABLE e(source VARCHAR, kind VARCHAR, variable VARCHAR, unit VARCHAR, resort_id VARCHAR, model VARCHAR, member INT, issued_at VARCHAR,
                   valid_start VARCHAR, valid_end VARCHAR, fetched_at VARCHAR, value DOUBLE)""")
    con.execute(f"COPY e FROM '{tmp_path / 'e.csv'}' (HEADER false)")
    con.execute(f"COPY e TO '{folder / 'a.parquet'}' (FORMAT parquet)")
    con.execute("CREATE TABLE p(resort_id VARCHAR, local_date DATE, tier VARCHAR, pair_quality VARCHAR, obs_swe_gain_mm DOUBLE)")
    con.executemany("INSERT INTO p VALUES ('alta', ?, 'mid', 'strict', ?)", [(START + timedelta(days=n), obs) for n in range(days + 8)])
    con.execute(f"COPY p TO '{tmp_path / 'p.parquet'}' (FORMAT parquet)")
    p = json.loads(F.PREREG.read_text())
    p["param_eras"] = [{"key": F.far_key(params(), {"alta"}), "from": str(START), "material": False}]
    p.update(prereg or {})
    (tmp_path / "prereg.json").write_text(json.dumps(p))
    return p


def run(tmp_path, what, now, *extra):
    return F.main([what, "--issued", str(tmp_path), "--archive", str(tmp_path / "archive"), "--pairs", str(tmp_path / "p.parquet"),
                   "--prereg", str(tmp_path / "prereg.json"), *extra], now=now)


NOW = datetime(2026, 12, 31, 12, tzinfo=UTC)   # decision days 12-25 to 12-30


def test_check_is_green_and_counts_triggers(tmp_path, capsys):
    world(tmp_path)
    assert run(tmp_path, "check", NOW) == 0
    t = capsys.readouterr().out
    assert "24 cases at 1 resorts" in t and "triggered: 24 cases on 9 dates" in t and "FAILED" not in t
    assert "22" not in t   # what fell is never printed


@pytest.mark.parametrize("broken,word", [({"drop_init": date(2026, 12, 27)}, "ensemble missing for 2026-12-27"), ({"drop_member": True}, "ensemble missing"),
                                         ({"drop_issue": date(2026, 12, 28)}, "blend missing for 2026-12-28"), ({"factor": 1.7}, "parameters at leads 4-7 changed")])
def test_check_fails_loudly(tmp_path, capsys, broken, word):
    world(tmp_path, **broken)
    assert run(tmp_path, "check", NOW) == 1
    assert word in capsys.readouterr().out


def test_stations_count_before_their_newest_days_arrive(tmp_path, capsys):
    world(tmp_path)
    con = duckdb.connect()
    con.execute(f"COPY (SELECT 'alta' AS resort_id, DATE '2026-02-01' AS local_date, 'mid' AS tier, 'strict' AS pair_quality, 9.0 AS obs_swe_gain_mm) TO '{tmp_path / 'p.parquet'}' (FORMAT parquet)")
    assert run(tmp_path, "check", NOW) == 0
    assert "24 cases at 1 resorts with a station, 24 with the full ensemble, 0 with truth" in capsys.readouterr().out


def test_known_gap_is_dropped_not_filled(tmp_path, capsys):
    world(tmp_path, drop_init=date(2026, 12, 27), prereg={"known_gaps": [{"day": "2026-12-27", "side": "ensemble", "reason": "test"}]})
    assert run(tmp_path, "check", NOW) == 0
    assert "24 cases at 1 resorts with a station, 20 with the full ensemble" in capsys.readouterr().out


def test_nothing_due_yet(tmp_path, capsys):
    world(tmp_path)
    assert run(tmp_path, "check", datetime(2026, 12, 25, 12, tzinfo=UTC)) == 0
    assert "no decision day is complete yet" in capsys.readouterr().out


def rewrite_blend(tmp_path, edit):
    f = tmp_path / "issued/source=tabulator-blend/blend.ndjson.gz"
    with gzip.open(f, "rt") as fh:
        rows = [json.loads(x) for x in fh]
    with gzip.open(f, "wt") as fh:
        fh.writelines(json.dumps(r) + "\n" for r in map(edit, rows) if r)


LOST = {"empty export": lambda r: None, "all water null": lambda r: {**r, "value": None},
        "stopped before the first decision day": lambda r: r if r["issued_at"] < "2026-12-24" else None}


@pytest.mark.parametrize("how", LOST)
def test_total_loss_is_red(tmp_path, capsys, how):
    world(tmp_path)
    rewrite_blend(tmp_path, LOST[how])
    assert run(tmp_path, "check", NOW) == 1
    t = capsys.readouterr().out
    failed = [x for x in t.splitlines() if x.startswith("FAILED")]
    assert "not one has a case" in failed[0]
    for n in range(6):
        assert any(f"blend missing for {START + timedelta(days=n)} at" in x for x in failed)
    assert "no decision day is complete" not in t and "40.0" not in t and "22.0" not in t


def test_total_loss_before_anything_is_due_is_not_a_failure(tmp_path, capsys):
    world(tmp_path)
    rewrite_blend(tmp_path, LOST["empty export"])
    assert run(tmp_path, "check", datetime(2026, 12, 25, 12, tzinfo=UTC)) == 0
    assert "FAILED" not in capsys.readouterr().out


def test_total_loss_refuses_the_look(tmp_path):
    p = json.loads(F.PREREG.read_text())
    world(tmp_path, prereg={"look": {**p["look"], "date": "2026-12-31"}})
    rewrite_blend(tmp_path, LOST["empty export"])
    with pytest.raises(SystemExit) as e:
        run(tmp_path, "look", NOW, "--out", str(tmp_path / "r.json"))
    assert e.value.code == 2 and not (tmp_path / "r.json").exists()


def test_first_days_lost_for_everyone_are_named(tmp_path, capsys):
    world(tmp_path)
    rewrite_blend(tmp_path, lambda r: r if r["issued_at"] > "2026-12-27" else None)
    assert run(tmp_path, "check", NOW) == 1
    t = capsys.readouterr().out
    assert "blend missing for 2026-12-25" in t and "blend missing for 2026-12-26" in t and "blend missing for 2026-12-27" not in t


def test_resort_never_published_is_named_but_not_failed(tmp_path, capsys):
    world(tmp_path)
    assert run(tmp_path, "check", NOW) == 0   # the rules let a resort join from its first published forecast
    note = [x for x in capsys.readouterr().out.splitlines() if x.startswith("NOTE")]
    assert len(note) == 1 and "snowbird" in note[0] and "alta," not in note[0]


def test_look_refuses_early_rehearsed_and_twice(tmp_path):
    world(tmp_path)
    out = tmp_path / "r.json"
    late = datetime(2027, 4, 14, 1, tzinfo=UTC)
    for now, extra in ((NOW, ["--out", str(out)]), (late, ["--out", str(out), "--rehearse-from", "2026-12-20"]), (late, [])):
        with pytest.raises(SystemExit) as e:
            run(tmp_path, "look", now, *extra)
        assert e.value.code == 2
    out.write_text("{}")
    with pytest.raises(SystemExit):
        run(tmp_path, "look", late, "--out", str(out))


def test_look_end_to_end(tmp_path):
    end = {"last_valid_day": "2027-01-02", "min_dates_last_material_era": 5}
    p = json.loads(F.PREREG.read_text())
    world(tmp_path, prereg={**end, "look": {**p["look"], "date": "2026-12-31", "min_triggered_dates": 5}})
    assert run(tmp_path, "look", NOW, "--out", str(tmp_path / "r.json")) == 0
    r = json.loads((tmp_path / "r.json").read_text())
    assert r["triggered_dates"] == 5 and r["fell_over_blend"] == pytest.approx(0.55) and r["fell_over_midpoint"] == pytest.approx(1)
    assert r["verdict"] == "PASS", r


def cases(n, obs, blend=40.0, med=4.0, era="a", start=START):
    return [{"resort": "alta", "day": start + timedelta(days=i), "decision": start + timedelta(days=i - 4), "blend": blend, "med": med, "obs": obs(i) if callable(obs) else obs,
             "on": blend >= 25 and blend >= 2.5 * med, "era": era} for i in range(n)]


def rules(**kw):
    p = json.loads(F.PREREG.read_text())
    p["look"]["draws"] = 500
    return {**p, "first_decision_day": "2026-12-01", **kw}


def test_too_few_dates_scores_nothing():
    r = F.judge(cases(29, 22.0), rules())
    assert r["verdict"] == "NOT ENOUGH DATA" and "fell_over_blend" not in r and "csi_change" not in r


def test_no_change_when_the_blend_was_right_or_storms_are_lost():
    assert F.judge(cases(60, 39.0), rules())["verdict"] == "NO CHANGE"
    # The midpoint (15.5) is closer to what fell on average but drops every 20 mm call, right half the time.
    r = F.judge(cases(60, lambda i: 26.0 if i // 7 % 2 else 4.0, blend=26.0, med=5.0), rules())
    assert not r["tests"]["20 mm CSI over all days not worse than -0.02"] and r["verdict"] == "NO CHANGE"


def test_a_material_change_needs_its_own_dates():
    eras = [{"key": "a", "from": "2026-12-01", "material": False}, {"key": "b", "from": "2027-02-10", "material": True}]
    r = F.judge(cases(60, 22.0), rules(param_eras=eras))
    assert r["last_material_era"]["dates"] < 10 and r["verdict"] == "NO CHANGE"
    eras[1]["from"] = "2027-01-10"
    assert F.judge(cases(60, 22.0), rules(param_eras=eras))["verdict"] == "PASS"
