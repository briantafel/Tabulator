"""The workflow's held-data rules, on a folder standing in for the bucket, and the workflow's own locks."""
import json
import re
from pathlib import Path

import pytest
import yaml

import held as H

WF = Path(__file__).resolve().parents[2] / ".github/workflows/elevwater.yml"


def put(root, stamp, at, names=H.FILES):
    d = root / H.PREFIX / "extract" / stamp
    d.mkdir(parents=True)
    for n in names:
        (d / n).write_text(json.dumps({"at": at}) if n == "_done.json" else stamp)


def test_newest_finished_extract_or_the_named_one(tmp_path):
    s, out = tmp_path / "s", tmp_path / "o"
    s.mkdir()
    with pytest.raises(H.Refused):
        H.fetch(H.Store(str(s)), out)
    put(s, "b" * 16, "2026-12-28T01:00:00Z")
    put(s, "a" * 16, "2026-12-29T01:00:00Z")
    put(s, "c" * 16, "", names=("readings.csv",))                 # unfinished: never read
    assert H.fetch(H.Store(str(s)), out) == "a" * 16
    assert H.fetch(H.Store(str(s)), out, "b" * 16) == "b" * 16 and (out / "lines.csv").read_text() == "b" * 16
    with pytest.raises(H.Refused):
        H.fetch(H.Store(str(s)), out, "c" * 16)


def test_one_result_only(tmp_path):
    (s := tmp_path / "s").mkdir()
    (r := tmp_path / "r.json").write_text("{}")
    assert H.main(["result-held", "--store", str(s)]) == H.NONE_HELD
    assert H.main(["save-result", "--store", str(s), str(r)]) == 0
    assert H.main(["result-held", "--store", str(s)]) == 0
    with pytest.raises(SystemExit):
        H.main(["save-result", "--store", str(s), str(r)])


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
