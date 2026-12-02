"""Synthetic checks of the downscale scorer: it finds a real improvement, finds none in a null, and fails loudly."""
import csv
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
import downscale_score as D  # noqa: E402

GATES = json.loads(D.GATES.read_text())


def synth(ds_good=True, seasons=(("v4.3", date(2025, 12, 1)),), n_st=12, days=180, seed=0):
    rng = np.random.default_rng(seed)
    rows = []
    for ver, d0 in seasons:
        for k in range(days):
            d = d0 + timedelta(days=k)
            storm = rng.random() < 0.3
            amp = rng.gamma(2.0, 8.0) if storm else 0.0
            for s in range(n_st):
                z = 7.0 + 0.3 * s                        # kft
                truth = max(0.0, amp * (1 + 0.25 * (z - 8.5)) + rng.normal(0, 1.0)) if storm else 0.0
                cell = max(0.0, amp + rng.normal(0, 2.0)) if storm else max(0.0, rng.normal(0, 0.5))
                ds = max(0.0, truth + rng.normal(0, 1.0)) if ds_good else cell
                for cyc in ("00z", "12z"):
                    rows.append({"station": f"s{s}", "elev_ft": z * 1000, "date": d, "cycle": cyc, "lead_h": 36.0,
                                 "ver": ver, "obs_mm": truth, "cell_mm": cell, "ds_mm": ds})
    return rows


def test_finds_real_improvement():
    out = D.run(synth(True), GATES)
    assert out["G2_verdict"] == "better", out["G2_verdict"]
    st = out["strata"]["v4.3 12z 24-48h"]
    assert st["G1_pass"] and st["G2"]["ci95"][0] > 0
    assert st["G3"]["call"] == "better"


def test_null_is_not_better():
    out = D.run(synth(False), GATES)
    assert out["G2_verdict"] != "better"


def test_small_sample_says_so():
    out = D.run(synth(True, n_st=4, days=30), GATES)
    st = out["strata"]["v4.3 12z 24-48h"]
    assert not st["G1_pass"] and "stations" in st["short"]
    assert out["G2_verdict"].startswith("sample too small")


def _write(tmp, rows, extra=None):
    p = tmp / "t.csv"
    with open(p, "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["station", "elev_ft", "date", "cycle", "lead_h", "nbm_version", "obs_mm", "cell_mm", "ds_mm", "paid"])
        for r in rows:
            w.writerow(r)
    return p


def test_missing_dropped_not_zero(tmp_path):
    p = _write(tmp_path, [["a", 8000, "2025-12-01", "12z", 36, "v4.3", "", 1, 1, 0],
                          ["a", 8000, "2025-12-02", "12z", 36, "v4.3", 3, 1, 2, 0]])
    rows, dropped = D.load(p)
    assert len(rows) == 1 and dropped == 1


def test_paid_refused(tmp_path):
    p = _write(tmp_path, [["a", 8000, "2025-12-01", "12z", 36, "v4.3", 1, 1, 1, 1]])
    with pytest.raises(D.ScoreError):
        D.load(p)


def test_duplicates_refused(tmp_path):
    r = ["a", 8000, "2025-12-01", "12z", 36, "v4.3", 1, 1, 1, 0]
    with pytest.raises(D.ScoreError):
        D.load(_write(tmp_path, [r, r]))
