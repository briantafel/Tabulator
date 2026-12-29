"""The job's own checks, on a folder standing in for the bucket. No real reading."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import run_anysnow_2024 as J  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def world(tmp_path, monkeypatch):
    """A made-up bucket with two gauge files, and a made-up frozen commit."""
    b, z, w = tmp_path / "bucket", tmp_path / "frozen", tmp_path / "work"; w.mkdir()
    for m in ("2024-02", "2024-04"):
        p = b / f"{J.SOURCE}month={m}/a@b+c.parquet"; p.parent.mkdir(parents=True); p.write_bytes(m.encode())
    (z / "scripts/trials").mkdir(parents=True); (z / "x.py").write_text("x")
    rules = z / "scripts/trials/anysnow_2024.json"; rules.write_text(json.dumps({"pinned": {"x.py": J.sha(z / "x.py")}}))
    s = J.Store(str(b)); g = tmp_path / "gauges.json"
    doc = J.copy_gauges(s, g, tmp_path / "copying"); doc["rules_sha256"] = J.sha(rules); g.write_text(json.dumps(doc))
    monkeypatch.setattr(J, "GAUGES", g); monkeypatch.setattr(J, "RULES_SHA", J.sha(rules)[:16])
    return s, z, w, b


def ok(s, z, w):
    J.ready(s, z, w, installed=lambda p: J.VERSIONS[p])


def test_everything_right_is_ready_and_only_pinned_files_come_down(world):
    s, z, w, b = world; ok(s, z, w)
    assert sorted(p.name for p in (w / "gauges").rglob("*.parquet")) == ["a@b+c.parquet"] * 2
    assert (w / "gauges/source=snotel/month=2024-02/a@b+c.parquet").read_bytes() == b"2024-02"


@pytest.mark.parametrize("break_it", ["gauge", "extra", "gone", "rules", "code", "version", "started", "result"])
def test_anything_else_is_refused(world, break_it):
    s, z, w, b = world; h = b / J.HOME; f = next((h / "gauges").rglob("*.parquet")); ver = dict(J.VERSIONS)
    if break_it == "gauge": f.write_bytes(b"2024-99")
    if break_it == "extra": (f.parent / "new.parquet").write_bytes(b"1")
    if break_it == "gone": f.unlink()
    if break_it == "rules": (z / "scripts/trials/anysnow_2024.json").write_text("{}")
    if break_it == "code": (z / "x.py").write_text("y")
    if break_it == "version": ver["pandas"] = "3.1.1"
    if break_it in ("started", "result"): (h / f"{break_it}.json").write_text("{}")
    with pytest.raises(SystemExit):
        J.ready(s, z, w, installed=lambda p: ver[p])


def pulled(w):
    p = w / "pull/source=x/month=2024-02/r.parquet"; p.parent.mkdir(parents=True); p.write_bytes(b"runs")


def test_a_later_change_in_the_archive_does_not_reach_the_copy(world):
    s, z, w, b = world; next((b / J.SOURCE).rglob("*.parquet")).write_bytes(b"edited later"); ok(s, z, w)


def test_one_start_only_and_only_after_the_pull_is_saved(world, tmp_path):
    s, z, w, b = world
    with pytest.raises(SystemExit):
        J.start(s, "1", w)
    pulled(w); J.save_pull(s, w); J.start(s, "1", w)
    for again in (lambda: J.start(s, "2", w), lambda: ok(s, z, w)):
        with pytest.raises(SystemExit):
            again()


def test_a_saved_pull_is_used_again_and_a_second_is_refused(world, tmp_path):
    s, z, w, b = world; pulled(w); J.save_pull(s, w)
    with pytest.raises(SystemExit):
        J.save_pull(s, w)
    w2 = tmp_path / "w2"; w2.mkdir(); J.save_pull(s, w2)
    assert (w2 / "pull/model-runs.parquet").read_bytes() == b"runs"
    (b / J.PULL).write_bytes(b"other"); w3 = tmp_path / "w3"; w3.mkdir()
    with pytest.raises(SystemExit):
        J.save_pull(s, w3)


@pytest.mark.parametrize("lo,flag", [(.0029, True), (-.003, True), (.0031, False), (-.02, False)])
def test_the_near_zero_note_never_changes_the_outcome(world, lo, flag, capsys):
    s, z, w, b = world; pulled(w); J.save_pull(s, w); J.start(s, "7", w)
    word = "PASS" if lo > 0 else "NO ANSWER"
    (w / "result.json").write_text(json.dumps({"lo": lo, "hi": .05, "outcome": word})); J.finish(s, w, "7")
    d = json.loads((b / J.RESULT).read_text())
    assert d["outcome"] == d["result"]["outcome"] == word and bool(d["report_notes"]) == flag
    with pytest.raises(SystemExit):
        J.finish(s, w, "7")


def test_the_real_lists_agree():
    d = json.loads(J.__dict__["GAUGES"].read_text())
    assert len(d["files"]) == 12 and J.sha(ROOT / "scripts/trials/anysnow_2024.json") == d["rules_sha256"] and d["rules_sha256"].startswith(J.RULES_SHA)
    y = (ROOT / ".github/workflows/anysnow-2024.yml").read_text()
    assert all(f"{p}=={v}" in y for p, v in J.VERSIONS.items()) and f"FREEZE: {J.FREEZE}" in y
    assert "schedule:" not in y and "push:" not in y and y.index("save-pull") < y.index(".py start") < y.index("score \"$RUNNER_TEMP") < y.index(".py finish")
