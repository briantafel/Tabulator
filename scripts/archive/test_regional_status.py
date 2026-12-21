"""Tests for regional_status.py (no network).

    python3 -m pytest scripts/archive/test_regional_status.py
"""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_status as S  # noqa: E402

NOW = datetime(2026, 12, 19, 13, 7, tzinfo=timezone.utc)


def out(model, kind, rt, result, variable="tot_prec", reason="boom"):
    return {"key": S.cycle_key(model, kind, rt), "model": model, "kind": kind, "run": S.iso(rt),
            "result": result, "variable": variable, "reason": reason}


def eu(h):  # an icon-eu-eps run time `h` hours before NOW, snapped to the 00/12 schedule
    t = NOW - timedelta(hours=h)
    return t.replace(hour=0 if t.hour < 12 else 12, minute=0, second=0, microsecond=0)


def all_done(now):
    return {S.cycle_key(m, k, rt) for m, rt in S.candidate_cycles(now) for k in S.KINDS}


def test_all_collected_means_no_alert():
    alerts, lost = S.evaluate(NOW, all_done(NOW), S.empty_state())
    assert alerts == [] and lost == []


def test_overdue_surface_cycle_alerts_with_model_variable_and_time_left():
    done = all_done(NOW)
    rt = eu(10)  # 12z run this morning is 1 h old; pick the 00z run: 13 h old
    rt = datetime(2026, 12, 19, 0, tzinfo=timezone.utc)
    done.discard(S.cycle_key("icon-eu-eps", "surface", rt))
    done.discard(S.cycle_key("icon-eu-eps", "profile", rt))
    alerts, lost = S.evaluate(NOW, done, S.empty_state())
    assert [(a["model"], a["kind"]) for a in alerts] == [("icon-eu-eps", "surface")]  # profile is moot without surface
    a = alerts[0]
    assert a["variable"] == "tot_prec" and a["at_risk"] == 1
    assert abs(a["left_h"] - (23 - 13.1)) < 0.2 and a["oldest"] == "icon-eu-eps-2026121900"
    assert "icon-eu-eps surface" in S.alert_text(a) and "tot_prec" in S.alert_text(a)


def test_young_missing_cycle_is_not_an_alert():
    done = all_done(NOW)
    done.discard("icon-eu-eps-2026121912")  # 1.1 h old: not published yet
    alerts, _ = S.evaluate(NOW, done, S.empty_state())
    assert alerts == []


def test_two_failed_runs_in_a_row_alert_before_the_overdue_limit():
    rt = datetime(2026, 12, 19, 12, tzinfo=timezone.utc)
    now = rt + timedelta(hours=5)
    done = all_done(now) - {"icon-eu-eps+profile-2026121912"}
    st = S.empty_state()
    for i in range(2):
        S.record_run(st, now - timedelta(hours=3 * (1 - i)), f"r{i}", [out("icon-eu-eps", "profile", rt, "unavailable", "pressure-level profile fields")],
                     {("icon-eu-eps", "profile")})
    alerts, _ = S.evaluate(now, done, st)
    assert len(alerts) == 1 and alerts[0]["kind"] == "profile" and alerts[0]["streak"] == 2
    assert alerts[0]["variable"] == "pressure-level profile fields"


def test_one_failed_run_is_not_yet_an_alert_and_success_resets_the_streak():
    rt = datetime(2026, 12, 19, 12, tzinfo=timezone.utc)
    now = rt + timedelta(hours=5)
    st = S.empty_state()
    S.record_run(st, now, "r1", [out("icon-eu-eps", "surface", rt, "failed")], {("icon-eu-eps", "surface")})
    alerts, _ = S.evaluate(now, all_done(now) - {"icon-eu-eps-2026121912"}, st)
    assert alerts == []
    S.record_run(st, now, "r2", [out("icon-eu-eps", "surface", rt, "collected", None)], {("icon-eu-eps", "surface")})
    assert st["models"]["icon-eu-eps surface"]["consecutive_failed_runs"] == 0
    assert st["cycles"]["icon-eu-eps-2026121912"]["status"] == "collected"


def test_only_flag_does_not_touch_other_models():
    st = S.empty_state()
    rt = datetime(2026, 12, 19, 12, tzinfo=timezone.utc)
    S.record_run(st, NOW, "r1", [out("icon-eu-eps", "surface", rt, "failed")], {("icon-eu-eps", "surface")})
    S.record_run(st, NOW, "r2", [], {("icon-d2-eps", "surface")})
    assert st["models"]["icon-eu-eps surface"]["consecutive_failed_runs"] == 1


def test_cycle_past_the_limit_is_marked_lost_once():
    done = all_done(NOW) - {"icon-d2-eps-2026121815"}  # 22 h? 12-18 15z is 22.1 h old; use 12-18 03z (34 h)
    done = all_done(NOW) - {"icon-d2-eps-2026121803"}
    st = S.empty_state()
    _, lost = S.evaluate(NOW, done, st)
    assert [l["key"] for l in lost] == ["icon-d2-eps-2026121803"]
    st["cycles"]["icon-d2-eps-2026121803"] = {"status": "lost"}
    assert S.evaluate(NOW, done, st)[1] == []


def test_state_machine_one_comment_per_state_change():
    a = [{"model": "icon-eu-eps", "kind": "profile", "variable": "v", "reason": "r", "why": "w", "streak": 2,
          "last_success": None, "cycles": [], "at_risk": 2, "left_h": 7.0, "oldest": "k"}]
    act, st = S.decide({"status": "ok", "keys": []}, a, NOW)
    assert act["action"] == "down" and st["status"] == "down" and "regional-eps-down" in act["add_labels"]
    act, st = S.decide(st, a, NOW + timedelta(hours=3))
    assert act is None                                   # same state, 3 h later: silence
    act, st = S.decide(st, a, NOW + timedelta(hours=6, minutes=1))
    assert act["action"] == "still_down"
    act, st = S.decide(st, a, NOW + timedelta(hours=7))
    assert act is None
    b = a + [dict(a[0], model="icon-d2-eps")]
    act, st = S.decide(st, b, NOW + timedelta(hours=8))
    assert act["action"] == "changed"
    act, st = S.decide(st, [], NOW + timedelta(hours=9))
    assert act["action"] == "recovered" and "regional-eps-down" in act["remove_labels"] and st["status"] == "ok"
    act, st = S.decide(st, [], NOW + timedelta(hours=12))
    assert act is None


def test_gaps_manifest_lists_only_missing_cycles():
    st = S.empty_state()
    rt = datetime(2026, 12, 19, 0, tzinfo=timezone.utc)
    S.record_run(st, NOW, "r", [out("icon-eu-eps", "surface", rt, "collected", None),
                                out("icon-d2-eps", "surface", rt, "failed")], {("icon-eu-eps", "surface"), ("icon-d2-eps", "surface")})
    g = S.gaps_doc(st, NOW)["gaps"]
    assert [x["key"] for x in g] == ["icon-d2-eps-2026121900"] and g[0]["status"] == "failed"


def test_old_records_are_pruned_after_30_days_and_gap_manifest_says_so():
    st = S.empty_state()
    old = NOW - timedelta(days=31)
    recent = NOW - timedelta(days=29)
    for rt, status in ((old, "lost"), (old + timedelta(hours=12), "failed"), (recent, "lost"), (NOW - timedelta(hours=3), "failed")):
        key = S.cycle_key("icon-eu-eps", "surface", rt)
        st["cycles"][key] = {"model": "icon-eu-eps", "kind": "surface", "run": S.iso(rt), "status": status}
    assert S.prune_old(st, NOW) == 2
    assert len(st["cycles"]) == 2
    doc = S.gaps_doc(st, NOW)
    assert [g["run"] for g in doc["gaps"]] == sorted(g["run"] for g in doc["gaps"]) and len(doc["gaps"]) == 2
    assert doc["pruned_before"] == S.iso(NOW - timedelta(days=30))
    assert "no longer listed" in doc["pruned_note"]
    # nothing to prune: pruned_before stays unset, so an untouched manifest does not claim a cut-off
    fresh = S.empty_state()
    assert S.prune_old(fresh, NOW) == 0 and S.gaps_doc(fresh, NOW)["pruned_before"] is None


def test_record_run_also_prunes():
    st = S.empty_state()
    old = NOW - timedelta(days=40)
    st["cycles"][S.cycle_key("icon-eu-eps", "surface", old)] = {"model": "icon-eu-eps", "kind": "surface", "run": S.iso(old), "status": "lost"}
    S.record_run(st, NOW, "1", [out("icon-eu-eps", "surface", eu(5), "failed")], {("icon-eu-eps", "surface")})
    assert all(c["run"] != S.iso(old) for c in st["cycles"].values()) and len(st["cycles"]) == 1


def test_record_run_last_error_is_the_newest_failed_cycle_not_the_first_in_list():
    # the collector lists cycles deadline-first (oldest first); last_variable / last_reason must describe the newest failure
    st = S.empty_state()
    old, new = eu(30), eu(5)
    S.record_run(st, NOW, "r", [out("icon-eu-eps", "surface", old, "failed", "tot_prec", "old cycle error"),
                                out("icon-eu-eps", "surface", new, "unavailable", "snow_gsp", "new cycle error")],
                 {("icon-eu-eps", "surface")})
    m = st["models"][S.mk_name("icon-eu-eps", "surface")]
    assert (m["last_variable"], m["last_reason"]) == ("snow_gsp", "new cycle error")
    assert m["consecutive_failed_runs"] == 1  # one invocation, however many cycles failed in it


def test_upstream_delete_hours_match_the_collector():
    # one source of truth: regional_status takes the figure from regional_eps; this guards against someone re-hardcoding it
    import regional_eps as R
    assert R.UPSTREAM_DELETE_H == S.DWD_DELETE_H
