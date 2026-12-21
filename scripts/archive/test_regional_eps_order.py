"""Tests for the cycle ORDER of regional_eps.py (no network, fake clock).

    python3 -m pytest scripts/archive/test_regional_eps_order.py

2026-12-21: cycles are handled deadline-first (least time left before upstream deletion first). Before, they were
handled newest first per model, so after an outage the cycle closest to deletion was collected last and was the one
the 50 min limit cut off.
"""
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_eps as R  # noqa: E402

NOW = datetime(2026, 12, 21, 13, 7, tzinfo=timezone.utc)


def old_due(now, models, only=None):
    """The ordering the collector used before this change (copied from the old main(): per model, newest first)."""
    out = []
    for model, cfg in models.items():
        if only and model != only:
            continue
        cands = []
        for back in range(0, 2):
            day = (now - timedelta(days=back)).date()
            for h in cfg["runs"]:
                rt = datetime(day.year, day.month, day.day, h, tzinfo=timezone.utc)
                if timedelta(hours=1) < now - rt < timedelta(hours=23):
                    cands.append(rt)
        out += [(model, rt) for rt in sorted(cands, reverse=True)]
    return out


def left(model_rt, now=NOW):
    return model_rt[1] + timedelta(hours=R.UPSTREAM_DELETE_H) - now


class Clock:
    """Fake time.time(): only moves when a (stubbed) fetch spends `step` seconds."""
    def __init__(self, step):
        self.t, self.step = 1_000_000.0, step

    def __call__(self):
        return self.t

    def spend(self):
        self.t += self.step


def test_mixed_cycles_ordered_by_time_left():
    got = R.due_cycles(NOW, R.MODELS)
    assert len(got) == 8
    assert [left(c) for c in got] == sorted(left(c) for c in got)
    assert got[0] == ("icon-d2-eps", datetime(2026, 12, 20, 15, tzinfo=timezone.utc))  # 22 h old: 1.9 h left
    assert got[-1][1] == datetime(2026, 12, 21, 12, tzinfo=timezone.utc)               # 1 h old: most time left
    # tie (same run time, three models): the order of MODELS is kept
    z0 = [m for m, rt in got if rt.hour == 0 and rt.day == 21]
    assert z0 == [m for m in R.MODELS if m in z0]


def test_only_filters_and_nothing_due():
    assert {m for m, _ in R.due_cycles(NOW, R.MODELS, "icon-d2-eps")} == {"icon-d2-eps"}
    one = {"x": dict(R.MODELS["icon-eu-eps"], runs=(0,))}
    assert R.due_cycles(datetime(2026, 12, 21, 0, 30, tzinfo=timezone.utc), one) == []  # 0.5 h and 24.5 h old: none due
    assert R.due_cycles(NOW, R.MODELS, "no-such-model") == []


def test_same_cycles_as_before_every_hour_for_a_week():
    for i in range(0, 7 * 24 * 4):
        now = datetime(2026, 12, 14, 0, 7, tzinfo=timezone.utc) + timedelta(minutes=15 * i)
        assert sorted(R.due_cycles(now, R.MODELS)) == sorted(old_due(now, R.MODELS)), now


def harness(monkeypatch, tmp_path, order, *, done=(), step=20 * 60, models=None, now=NOW):
    """Run the REAL main() with every network call stubbed. The first fetch for a cycle spends `step` seconds of fake
    time and finds nothing, so each attempt ends as a loud (non-zero exit) failure. Returns (cycles attempted in order,
    exit code, report lines printed)."""
    clock = Clock(step)
    attempted, logged = [], []

    class FakeDT(datetime):
        @classmethod
        def now(cls, tz=None):
            return now

    def note(model, rt):
        key = f"{model}-{rt:%Y%m%d%H}"
        if key not in attempted:
            attempted.append(key)
            clock.spend()
        return {}

    def ch_stub(coll, rt, var, pert):
        return note(next(m for m, c in R.MODELS.items() if c.get("collection") == coll), rt)

    monkeypatch.setattr(sys, "argv", ["regional_eps.py", str(tmp_path), "--dry-run"])
    monkeypatch.setattr(R.time, "time", clock)
    monkeypatch.setattr(R, "datetime", FakeDT)
    monkeypatch.setattr(R, "done_markers", lambda: set(done))
    monkeypatch.setattr(R, "dwd_files", lambda model, rt, dvar, members: note(model, rt))
    monkeypatch.setattr(R, "ch_items", ch_stub)
    monkeypatch.setattr(R, "log", logged.append)

    def no_network(*a, **k):
        raise AssertionError("unstubbed network call")
    for name in ("http", "ls", "dwd_profile_files", "ch_variables", "dwd_constants", "ch_constants", "bucket_cmd"):
        monkeypatch.setattr(R, name, no_network)
    monkeypatch.delenv("R2_BUCKET", raising=False)
    monkeypatch.delenv("GITHUB_STEP_SUMMARY", raising=False)
    if models is not None:
        monkeypatch.setattr(R, "MODELS", models)
    if order == "old":
        monkeypatch.setattr(R, "due_cycles", old_due)
    rc = R.main()
    return attempted, rc, logged[-1]


def keys(cycles):
    return [f"{m}-{rt:%Y%m%d%H}" for m, rt in cycles]


def test_old_order_starves_the_oldest_cycle_when_the_budget_runs_out(monkeypatch, tmp_path):
    """8 cycles due, 20 min each, 50 min limit: only 3 start (at 0, 20, 40 min). The oldest, closest to deletion
    (icon-d2-eps 2026-12-20 15z, 1.9 h left) must be among them; with the old order it was not."""
    oldest = "icon-d2-eps-2026122015"
    old, rc_old, report_old = harness(monkeypatch, tmp_path, "old")
    assert len(old) == 3 and oldest not in old                       # the old order starved it ...
    assert f"{oldest}: time limit, next invocation" in report_old    # ... and said so (waiting, not lost yet)
    monkeypatch.undo()
    new, rc_new, report_new = harness(monkeypatch, tmp_path, "new")
    assert len(new) == 3 and new[0] == oldest                        # the new order takes it first
    assert new == keys(R.due_cycles(NOW, R.MODELS))[:3]
    assert rc_old == 1 and rc_new == 1                               # failures stay loud (stubs find nothing)


def test_every_cycle_is_still_attempted_when_time_allows(monkeypatch, tmp_path):
    new, _, _ = harness(monkeypatch, tmp_path, "new", step=60)
    assert new == keys(R.due_cycles(NOW, R.MODELS)) and len(new) == 8
    monkeypatch.undo()
    old, _, _ = harness(monkeypatch, tmp_path, "old", step=60)
    assert sorted(new) == sorted(old)                                # same cycles, different order only


def test_cycles_already_done_are_skipped_and_cost_no_time(monkeypatch, tmp_path):
    done = {"icon-d2-eps-2026122015", "icon-eu-eps-2026122100"}
    got, _, _ = harness(monkeypatch, tmp_path, "new", done=done)
    assert not done & set(got)
    assert got == [k for k in keys(R.due_cycles(NOW, R.MODELS)) if k not in done][:3]   # freed time goes to the next ones
    monkeypatch.undo()
    all_done = {f"{m}{k}-{rt:%Y%m%d%H}" for m, rt in R.due_cycles(NOW, R.MODELS) for k in ("", "+profile")}
    got, rc, report = harness(monkeypatch, tmp_path, "new", done=all_done)
    assert got == [] and rc == 0 and "nothing to do" in report


def test_nothing_due_is_a_clean_no_op(monkeypatch, tmp_path):
    one = {"icon-eu-eps": dict(R.MODELS["icon-eu-eps"], runs=(0,))}
    got, rc, report = harness(monkeypatch, tmp_path, "new", models=one, now=datetime(2026, 12, 21, 0, 30, tzinfo=timezone.utc))
    assert got == [] and rc == 0 and "nothing to do" in report
