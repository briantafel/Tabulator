"""Tests for export_git.py. Every number here is invented."""
import gzip
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
import export_git as ex  # noqa: E402

TZ = "America/Denver"


def git(repo, *args, when="2026-11-20T10:00:00Z"):
    env = {**os.environ, "GIT_AUTHOR_DATE": when, "GIT_COMMITTER_DATE": when,
           "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid"}
    subprocess.run(["git", "-C", str(repo), "-c", "commit.gpgsign=false", *args], check=True, env=env,
                   capture_output=True)


def commit(repo, files, when):
    for name, doc in files.items():
        p = repo / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(doc if isinstance(doc, str) else json.dumps(doc))
    git(repo, "add", "-A", when=when)
    git(repo, "commit", "-qm", "x", when=when)


def blend(generated="2026-11-20T11:30:00Z", fetched="2026-11-20T11:00:00Z", **day):
    d = {"date": "2026-11-21", "lead": 1, "water": 3.5, "snow": 4.5, "t": -6.5, "models": 3, **day}
    return {"generatedAt": generated, "fetchedAt": fetched, "version": "blend-v1", "refitCutoff": None,
            "bands": None, "modelRuns": {"gfs": "2026-11-20T06:00:00Z"}, "resorts": {"alpha": {"days": [d]}}}


def paid(generated="2026-11-20T13:00:00Z", **extra):
    return {"generatedAt": generated, "source": "snow-forecast.com", "tier": "mid", "resorts": [{
        "id": "alpha", "slugs": ["Alpha"], "elevation": {"mid": 2500},
        "days": [{"date": "2026-11-20", "snow": None, "tempMax": -3, "tempMin": -9, "windMax": 25,
                  "periods": [{"name": "pm", "snow": 0, "wind": 25, "phrase": "invented"},
                              {"name": "night", "snow": 7}]}]}], **extra}


@pytest.fixture
def repo(tmp_path):
    r = tmp_path / "repo"
    r.mkdir()
    git(r, "init", "-q", "-b", "main")
    commit(r, {"src/data/resorts.json": {"resorts": [{"id": "alpha", "tz": TZ}]},
               "public/blend.json": {"version": "blend-v1", "weights": 1},
               "public/slr.json": {"a": 11}, "public/flags.json": {"forecast.blendRefit": "off", "other": 1}},
           "2026-11-20T09:00:00Z")
    return r


def rows(out, rel):
    with gzip.open(out / rel, "rt") as f:
        return [json.loads(line) for line in f]


def pick(rs, variable, label="daily"):
    return [r for r in rs if r["variable"] == variable and r["period_label"] == label]


def test_rows_times_tags_and_missing(repo, tmp_path):
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    commit(repo, {"public/forecast.json": paid()}, "2026-11-20T13:02:00Z")
    out = tmp_path / "out"
    m = ex.export(repo, out)
    assert m["complete"]

    b = rows(out, ex.BLEND_OUT)
    assert all(set(r) == set(ex.COLUMNS) and r["paid"] is False and r["source"] == "tabulator-blend" for r in b)
    s = pick(b, "snow")[0]
    assert (s["value"], s["committed_at"], s["issued_at"]) == (4.5, "2026-11-20T11:31:00Z", "2026-11-20T11:30:00Z")
    assert (s["valid_start"], s["valid_end"]) == ("2026-11-21T07:00:00Z", "2026-11-22T07:00:00Z")
    assert s["lead_as_issued"] == 1 and s["started_before_issue"] is False and s["params_changed_at_publish"] is False
    assert (out / "issued/params" / f"{s['params_hash']}.json").exists()

    p = rows(out, ex.PAID_OUT)
    assert all(r["paid"] is True and r["params_hash"] is None for r in p)
    assert not pick(p, "snow"), "a null day total must have no row, not 0"
    assert m["files"][ex.PAID_OUT]["missing_values_by_variable"] == {"snow": 1}
    assert pick(p, "snow", "pm")[0]["value"] == 0, "a real zero is kept"
    wind = pick(p, "wind_speed_max")[0]
    assert wind["periods_present"] == "pm,night"
    assert (wind["valid_start"], wind["valid_end"]) == ("2026-11-20T19:00:00Z", "2026-11-21T13:00:00Z")
    assert wind["started_before_issue"] is False
    assert [r["value_text"] for r in pick(p, "phrase", "pm")] == ["invented"]


def test_first_commit_of_an_issue_wins_and_samples_are_skipped(repo, tmp_path):
    commit(repo, {"public/forecast.json": paid(synthetic=True, generated="2026-11-19T00:00:00Z")}, "2026-11-20T10:00:00Z")
    commit(repo, {"public/forecast.json": paid()}, "2026-11-20T13:02:00Z")
    commit(repo, {"public/forecast.json": paid(note="rewritten")}, "2026-11-20T15:00:00Z")
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T15:01:00Z")
    out = tmp_path / "out"
    m = ex.export(repo, out)
    assert m["files"][ex.PAID_OUT]["issues"] == 1
    assert {r["committed_at"] for r in rows(out, ex.PAID_OUT)} == {"2026-11-20T13:02:00Z"}
    assert sorted(s["reason"] for s in m["skipped"]) == ["same issue as an earlier commit", "sample data"]


def test_params_hash_is_the_checkout_at_fetch_time(repo, tmp_path):
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    # Parameters change while the second pass is still collecting.
    commit(repo, {"public/slr.json": {"a": 12}}, "2026-11-20T12:30:00Z")
    commit(repo, {"public/blend-forecast.json": blend("2026-11-20T13:00:00Z", "2026-11-20T12:00:00Z")},
           "2026-11-20T13:01:00Z")
    # A flag outside forecast.* does not change the hash.
    commit(repo, {"public/flags.json": {"forecast.blendRefit": "off", "other": 2}}, "2026-11-20T14:00:00Z")
    commit(repo, {"public/blend-forecast.json": blend("2026-11-20T16:00:00Z", "2026-11-20T15:00:00Z")},
           "2026-11-20T16:01:00Z")
    commit(repo, {"public/forecast.json": paid()}, "2026-11-20T16:02:00Z")
    out = tmp_path / "out"
    ex.export(repo, out)
    by_issue = {r["issued_at"]: (r["params_hash"], r["params_changed_at_publish"]) for r in rows(out, ex.BLEND_OUT)}
    first, second, third = (by_issue[k] for k in sorted(by_issue))
    assert second == (first[0], True)
    assert third[0] != first[0] and third[1] is False


def test_broken_commit_is_loud(repo, tmp_path):
    commit(repo, {"public/blend-forecast.json": "{half"}, "2026-11-20T11:00:00Z")
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    commit(repo, {"public/forecast.json": paid()}, "2026-11-20T13:02:00Z")
    m = ex.export(repo, tmp_path / "out")
    assert m["complete"] is False and m["files"][ex.BLEND_OUT]["issues"] == 1


def test_refuses_output_in_repo_and_shallow_clone(repo, tmp_path):
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    with pytest.raises(SystemExit, match="inside a repository"):
        ex.export(repo, repo / "out")
    shallow = tmp_path / "shallow"
    subprocess.run(["git", "clone", "-q", "--depth", "1", repo.as_uri(), str(shallow)], check=True)
    with pytest.raises(SystemExit, match="shallow"):
        ex.export(shallow, tmp_path / "out2")


def test_dst_night_is_thirteen_hours():
    start, end = ex.window("2026-10-31", 18, 12, TZ)
    assert (end - start).total_seconds() == 13 * 3600


def test_a_file_with_no_values_is_marked_so_the_scorer_does_not_fall_back(repo, tmp_path):
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    commit(repo, {"public/forecast.json": paid()}, "2026-11-20T13:02:00Z")
    empty = {**blend(generated="2026-11-20T17:30:00Z"), "resorts": {}}
    commit(repo, {"public/blend-forecast.json": empty}, "2026-11-20T17:31:00Z")
    m = ex.export(repo, tmp_path / "out")
    b = rows(tmp_path / "out", ex.BLEND_OUT)
    mark, = [r for r in b if r["variable"] == "issue_without_values"]
    assert set(mark) == set(ex.COLUMNS) and mark["value"] is None and mark["paid"] is False
    assert (mark["issued_at"], mark["committed_at"]) == ("2026-11-20T17:30:00Z", "2026-11-20T17:31:00Z")
    stats = m["files"][ex.BLEND_OUT]
    assert stats["issues"] == 2 and stats["rows"] == len(b) - 1
    import score
    from test_score import add_scrapes
    p, _ = score.load_prereg()
    add_scrapes(tmp_path / "out")
    iss = score.load_issues(tmp_path / "out", p, True, resorts=[{"id": "alpha", "tz": TZ}])["ours"]
    assert len(iss) == 2 and not iss[-1].daily


def test_rain_snow_switches_off_keep_the_version_and_on_change_it(repo, tmp_path):
    g = ex.Git(repo)
    base = ex.Params(g).hash_at(g.commits()[-1][0], False, False)
    keys = ("forecast.snowLineFar", "forecast.snowLineWide", "forecast.warmCapFar")
    off = {"forecast.blendRefit": "off", "other": 1, **{k: "off" for k in keys}}
    commit(repo, {"public/flags.json": off}, "2026-11-20T12:00:00Z")
    g = ex.Git(repo)
    assert ex.Params(g).hash_at(g.commits()[-1][0], False, False) == base
    for i, k in enumerate(keys):
        files = {"public/flags.json": {**off, k: "on"}, "public/snow-line.json": {"version": "snow-line-1", "ranges": []}}
        commit(repo, files, f"2026-11-20T13:0{i}:00Z")
        g = ex.Git(repo)
        p = ex.Params(g)
        h = p.hash_at(g.commits()[-1][0], False, False)
        assert h != base, k
        assert ("snow-line.json" in p.docs[h]) == (k == "forecast.snowLineWide")
    # with the wide switch on, the list of ranges is part of the version
    commit(repo, {"public/flags.json": {**off, "forecast.snowLineWide": "on"}}, "2026-11-20T14:00:00Z")
    g = ex.Git(repo)
    one = ex.Params(g).hash_at(g.commits()[-1][0], False, False)
    commit(repo, {"public/snow-line.json": {"version": "snow-line-1", "ranges": [{"range": "x"}]}}, "2026-11-20T15:00:00Z")
    g = ex.Git(repo)
    assert ex.Params(g).hash_at(g.commits()[-1][0], False, False) != one


def test_the_wind_switch_is_not_part_of_the_forecast_version(repo, tmp_path):
    """forecast.summitWind never feeds the blend: missing, off, preview and on all hash the same."""
    base = {"forecast.blendRefit": "off", "other": 1}
    states = [base] + [{**base, "forecast.summitWind": v} for v in ("off", "preview", "on", True, False)]
    shas = []
    for i, flags in enumerate(states):
        commit(repo, {"public/flags.json": {**flags, "other": i}}, f"2026-11-20T11:{i:02d}:00Z")
        shas.append(subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip())
    p = ex.Params(ex.Git(repo))
    hashes = [p.hash_at(sha, False, False) for sha in shas]
    assert hashes[0] is not None and len(set(hashes)) == 1
    assert "forecast.summitWind" not in p.docs[hashes[0]]["flags.forecast"]


def test_factor_override_file_is_part_of_the_version(repo):
    g = ex.Git(repo)
    base = ex.Params(g).hash_at(g.commits()[-1][0], False, False)
    commit(repo, {"public/blend-factor-overrides.json": {"waterFactorOne": ["alpha"]}}, "2026-11-20T12:00:00Z")
    g = ex.Git(repo)
    p = ex.Params(g)
    h = p.hash_at(g.commits()[-1][0], False, False)
    assert h != base and "blend-factor-overrides.json" in p.docs[h]


def test_a_switch_that_changes_no_number_keeps_the_version(repo, tmp_path):
    flags = {"forecast.blendRefit": "off", "other": 1}
    commit(repo, {"public/blend-forecast.json": blend()}, "2026-11-20T11:31:00Z")
    for i, mode in enumerate(("preview", "on", "off")):
        commit(repo, {"public/flags.json": {**flags, "forecast.ensembleWarning": mode}}, f"2026-11-20T1{2 + i}:00:00Z")
        commit(repo, {"public/blend-forecast.json": blend(f"2026-11-20T1{2 + i}:30:00Z", f"2026-11-20T1{2 + i}:10:00Z",
                                                          ens={"min": 0, "max": 1, "n": 82, "over": True})},
               f"2026-11-20T1{2 + i}:31:00Z")
    out = tmp_path / "out"
    ex.export(repo, out)
    assert len({r["params_hash"] for r in rows(out, ex.BLEND_OUT)}) == 1
