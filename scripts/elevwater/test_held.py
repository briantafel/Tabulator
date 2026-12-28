"""The workflow's held-data rules, on a folder standing in for the bucket, and the workflow's own locks."""
import json
import re
from pathlib import Path

import pytest
import yaml

import held as H

WF = Path(__file__).resolve().parents[2] / ".github/workflows/elevwater.yml"


def inputs(tmp_path):
    (lists := tmp_path / "lists.json").write_text('{"pairs": [], "boards": []}')
    (rules := tmp_path / "rules.json").write_text('{"id": "ewg-1"}')
    return {"lists": lists, "rules": rules}


def put(root, stamp, at, f, names=H.FILES, **over):
    d = root / H.PREFIX / "extract" / stamp
    d.mkdir(parents=True)
    done = {"at": at, "lists_sha256": H.sha256(f["lists"]), "rules_sha256": H.sha256(f["rules"]), **over}
    for n in names:
        (d / n).write_text(json.dumps(done) if n == "_done.json" else stamp)


def test_newest_finished_extract_or_the_named_one(tmp_path):
    f, s, out = inputs(tmp_path), tmp_path / "s", tmp_path / "o"
    s.mkdir()
    with pytest.raises(H.Refused):
        H.fetch(H.Store(str(s)), out, **f)
    put(s, "b" * 16, "2026-12-28T01:00:00Z", f)
    put(s, "a" * 16, "2026-12-29T01:00:00Z", f)
    put(s, "c" * 16, "", f, names=("readings.csv",))                 # unfinished: never read
    assert H.fetch(H.Store(str(s)), out, **f) == "a" * 16
    assert H.fetch(H.Store(str(s)), out, "b" * 16, **f) == "b" * 16 and (out / "lines.csv").read_text() == "b" * 16
    with pytest.raises(H.Refused):
        H.fetch(H.Store(str(s)), out, "c" * 16, **f)


@pytest.mark.parametrize("over", [{"lists_sha256": "0" * 64}, {"rules_sha256": "0" * 64}, {"lists_sha256": None}])
def test_an_extract_from_other_lists_or_rules_is_refused(tmp_path, over):
    f = inputs(tmp_path)
    put(tmp_path / "s", "a" * 16, "2026-12-28T01:00:00Z", f, **over)
    with pytest.raises(H.Refused):
        H.fetch(H.Store(str(tmp_path / "s")), tmp_path / "o", **f)


def test_one_scoring_run_only(tmp_path):
    (s := tmp_path / "s").mkdir()
    (r := tmp_path / "r.json").write_text("{}")
    state = ["score-state", "--store", str(s)]
    start = ["start-score", "--store", str(s), "--stamp", "a" * 16]
    assert H.main(state) == H.NONE_HELD
    assert H.main(start) == 0
    with pytest.raises(H.Refused):                                   # started, nothing saved: no second run
        H.main(state)
    with pytest.raises(SystemExit):
        H.main(start)
    assert H.main(["save-result", "--store", str(s), str(r)]) == 0
    assert H.main(state) == 0
    with pytest.raises(SystemExit):
        H.main(["save-result", "--store", str(s), str(r)])


def test_a_short_sample_never_starts_the_run(tmp_path):
    p = tmp_path / "c.txt"
    p.write_text('rules ewg-1 x\n{"near": {"2025-26": {"short": {}}}, "far": {}}\n')
    H.check_minimums(p)
    p.write_text('rules ewg-1 x\n{"near": {"2025-26": {"short": {"pairs": [1, 25]}}}}\n')
    with pytest.raises(H.Refused):
        H.check_minimums(p)


def test_workflow_is_manual_read_only_and_score_is_locked():
    text = WF.read_text()
    y = yaml.safe_load(text)
    on = y.get("on", y.get(True))
    assert list(on) == ["workflow_dispatch"]
    assert on["workflow_dispatch"]["inputs"]["mode"]["default"] == "counts"
    assert on["workflow_dispatch"]["inputs"]["score_stamp"]["default"] == ""
    assert y["permissions"] == {"contents": "read"} and y["concurrency"]["group"] == "elevwater"
    assert '[ "$MODE" = score ] && ! [[ "$SCORE_STAMP" =~ ^[0-9a-f]{16}$ ]]' in text
    assert len(re.findall(r"--score\b", text)) == 1
    job = y["jobs"]["run"]
    assert "secrets." not in json.dumps(job["env"])
    for step in job["steps"]:
        if "pip install" in step.get("run", "") or "uses" in step:
            assert "secrets." not in json.dumps(step)
    score = next(s["run"] for s in job["steps"] if s.get("id") == "score")
    order = [score.index(x) for x in ("check-minimums", "start-score", "--score --out", "save-result", 'cat "$RUNNER_TEMP/score.log"')]
    assert order == sorted(order)
