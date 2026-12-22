"""Tests for weekly.py. Invented values only."""
import json
import subprocess
import sys

import pytest

import weekly


def repo_with(tmp_path, *paths):
    r = tmp_path / "repo"
    r.mkdir()
    run = lambda *a: subprocess.run(["git", "-C", str(r), "-c", "user.name=t", "-c", "user.email=t@t", *a], check=True, capture_output=True)
    run("init", "-q")
    for p in (*paths, "src/data/resorts.json"):
        (r / p).parent.mkdir(parents=True, exist_ok=True)
        (r / p).write_text("{}")
    run("add", "-A")
    run("commit", "-qm", "x")
    return r, run


def test_fingerprint_changes_with_each_input_and_only_then(tmp_path):
    r, run = repo_with(tmp_path, *weekly.FORECASTS)
    first = weekly.fingerprint(r, "etag-1")
    (r / "other.txt").write_text("a")
    run("add", "-A")
    run("commit", "-qm", "unrelated")
    assert weekly.fingerprint(r, "etag-1") == first
    assert weekly.fingerprint(r, "etag-2") != first
    (r / "public/forecast.json").write_text('{"a": 1}')
    run("commit", "-qam", "new issue")
    assert weekly.fingerprint(r, "etag-1") != first


def test_fingerprint_refuses_missing_inputs(tmp_path):
    r, _ = repo_with(tmp_path, weekly.FORECASTS[0])
    with pytest.raises(SystemExit):
        weekly.fingerprint(r, "etag")
    with pytest.raises(SystemExit):
        weekly.fingerprint(r, " ")


def manifest(path, **issues):
    path.write_text(json.dumps({"files": {k: {"issues": v} for k, v in issues.items()}}))
    return str(path)


def test_guard(tmp_path):
    old = manifest(tmp_path / "old.json", a=5, b=3)
    assert weekly.main(["guard", old, manifest(tmp_path / "same.json", a=5, b=4)]) == 0
    assert weekly.main(["guard", old, manifest(tmp_path / "less.json", a=4, b=3)]) == 2
    assert weekly.main(["guard", old, manifest(tmp_path / "gone.json", a=9)]) == 2


def test_quiet_never_echoes_a_message_that_may_quote_a_value(tmp_path, capfd):
    log = tmp_path / "err.txt"
    code = weekly.main(["quiet", "--log", str(log), "--", sys.executable, "-c",
                        "import sys; print('REFUSED: no rows', file=sys.stderr); float('SECRET-123.4')"])
    err = capfd.readouterr().err
    assert code == 1
    assert "REFUSED: no rows" in err and "ValueError" in err
    assert "SECRET" not in err
    assert "SECRET" in log.read_text()


def test_quiet_passes_the_exit_code_and_stdout(tmp_path, capfd):
    code = weekly.main(["quiet", "--log", str(tmp_path / "e"), "--", sys.executable, "-c", "print('counts'); raise SystemExit(2)"])
    assert code == 2
    assert "counts" in capfd.readouterr().out
