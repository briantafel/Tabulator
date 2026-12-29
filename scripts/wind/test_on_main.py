"""The main-only limit, on throwaway git repositories. No network."""
from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

import on_main


def git(repo: Path, *a: str) -> None:
    subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                    "-c", "commit.gpgsign=false", *a], check=True, capture_output=True)


@pytest.fixture
def clone(tmp_path, monkeypatch):
    origin, work = tmp_path / "origin", tmp_path / "work"
    origin.mkdir()
    git(origin, "init", "-q", "-b", "main")
    git(origin, "commit", "-q", "--allow-empty", "-m", "one")
    subprocess.run(["git", "clone", "-q", str(origin), str(work)], check=True, capture_output=True)
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    return origin, work


def test_a_commit_on_main_passes_also_after_main_moved_on(clone):
    origin, work = clone
    assert on_main.problem(work) is None
    git(origin, "commit", "-q", "--allow-empty", "-m", "two")
    assert on_main.problem(work) is None


@pytest.mark.parametrize("ref", ["refs/heads/claude/wind-scorer", "refs/tags/main", ""])
def test_another_ref_is_refused(clone, monkeypatch, ref):
    monkeypatch.setenv("GITHUB_REF", ref)
    assert "main only" in on_main.problem(clone[1])


def test_no_github_ref_is_refused(clone, monkeypatch):
    monkeypatch.delenv("GITHUB_REF")
    assert "no GitHub ref" in on_main.problem(clone[1])


def test_a_commit_that_is_not_on_main_is_refused(clone):
    work = clone[1]
    git(work, "commit", "-q", "--allow-empty", "-m", "local only")
    assert "not on main" in on_main.problem(work)


def test_main_that_cannot_be_fetched_is_refused(clone):
    origin, work = clone
    git(work, "remote", "set-url", "origin", str(origin) + "-gone")
    assert "could not be fetched" in on_main.problem(work)
