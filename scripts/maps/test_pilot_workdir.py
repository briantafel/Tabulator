"""Folder choice for test_terrain_pilot.py (stdlib only, runs in python-tests.yml)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import pilot_workdir as pw  # noqa: E402

ARGV_SHAPES = [["pytest"], ["pytest", "-q"], ["pytest", "-q", "-p", "no:cacheprovider"], ["pytest", "-q", "-k", "x"],
               ["pytest", "-q", "scripts/maps"], ["test_terrain_pilot.py", "somewhere"], ["x", "--", "-q"]]


def test_argv_is_never_a_folder(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for argv in ARGV_SHAPES:
        for under in (True, False):
            monkeypatch.setattr(sys, "argv", argv)
            w = pw.pick_workdir(env={}, pytest_running=under)
            assert w.exists() and w.name.startswith("pilot-test-"), (argv, w)
            assert tmp_path not in w.parents, "must not be inside the current folder"
    assert list(tmp_path.iterdir()) == [], "nothing created in the current folder (no '-q', 'x' or 'scripts/maps')"


def test_env_folder_only_as_a_script(tmp_path):
    want = tmp_path / "chosen"
    assert pw.pick_workdir(env={pw.ENV_VAR: str(want)}, pytest_running=False) == want and want.is_dir()
    other = tmp_path / "ignored"
    got = pw.pick_workdir(env={pw.ENV_VAR: str(other)}, pytest_running=True)
    assert got != other and not other.exists(), "under pytest the env var is ignored too"
    assert pw.pick_workdir(env={pw.ENV_VAR: "  "}, pytest_running=False).name.startswith("pilot-test-")


def test_detects_pytest():
    assert pw.under_pytest() is True            # this very run
    assert pw.under_pytest({}) is False


if __name__ == "__main__":
    import pytest
    sys.exit(pytest.main(["-q", "-p", "no:cacheprovider", __file__]))
