"""python3 -m pytest -q scripts/maps/test_nbm_grid_backfill.py   (numpy only; NOAA is faked, the bucket is a folder)"""
import io
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parents[1] / "archive"))
import nbm_grid_backfill as B  # noqa: E402

UTC = timezone.utc
NOW = datetime(2026, 12, 21, 12, tzinfo=UTC)
BOX = B.region_box("tahoe")
NY, NX = 120, 160
LAT = np.linspace(40.2, 38.0, NY)[:, None] + 0 * np.linspace(0, 1, NX)[None, :]       # north at row 0
LON = np.linspace(-121.5, -118.7, NX)[None, :] + 0 * np.linspace(0, 1, NY)[:, None]


class FakeNoaa:
    """Same four calls as B.Noaa. The value of a message is its lead (m) x column index / NX: checkable at any cell."""
    def __init__(self, missing_cycles=(), missing_leads=(), bad=None):
        self.missing_cycles, self.missing_leads, self.bad = set(missing_cycles), set(missing_leads), bad
        self.messages = 0

    def leads(self, cycle):
        if f"{cycle:%Y%m%d%H}" in self.missing_cycles:
            return {}
        return {l: f"blend.{cycle:%Y%m%d}/{cycle:%H}/core/f{l:03d}" for l in range(1, 100)}

    def idx(self, key):
        return key

    def pick(self, idx, lead):
        return None if lead in self.missing_leads else (lead * 1000, lead * 1000 + 649_999)

    def message(self, key, rng):
        self.messages += 1
        return json.dumps({"lead": rng[0] // 1000}).encode()

    def decode(self, raw, with_coords):
        lead = json.loads(raw)["lead"]
        v = np.broadcast_to(lead / 1000.0 * np.arange(NX)[None, :] / NX, (NY, NX)).astype("float64").copy()
        if self.bad == "huge":
            v[NY // 2, NX // 2] = 99.0
        if self.bad == "nan":
            v[:] = np.nan
        return v, (LAT if with_coords else None), (LON if with_coords else None)


def run(tmp_path, args, noaa=None, store=None):
    store = store or B.LocalStore(tmp_path / "bucket")
    rc = B.run([str(tmp_path / "work"), "--region", "tahoe", *args], noaa=noaa or FakeNoaa(), store=store, now=NOW)
    return rc, store


def test_keys_carry_source_parser_cycle_and_stay_in_prefix():
    c = datetime(2025, 1, 5, 12, tzinfo=UTC)
    for k in (B.npz_key("tahoe", c), B.done_key("tahoe", c)):
        assert k.startswith("nbm-grid/v1/region=tahoe/") and "source=nbm" in k and "nbm-3" in k and "2025010512" in k
    with pytest.raises(B.Abort):
        B.guard_keys("tahoe", ["nbm-grid/v1/region=tahoe/ok.npz", "archive/source=nbm/x.parquet"])
    with pytest.raises(B.Abort):
        B.guard_keys("tahoe", ["nbm-grid/v1/region=tahoe/../x"])
    with pytest.raises(B.Abort):
        B.guard_keys("tahoe", ["nbm-grid/done/tahoe-2025010512.json"])     # the plan's first-draft marker path is outside


def test_leads_are_the_twelve_blocks_f024_to_f090():
    for c in (datetime(2024, 11, 1, 12, tzinfo=UTC), datetime(2025, 1, 5, 12, tzinfo=UTC), datetime(2026, 12, 8, 12, tzinfo=UTC)):
        assert B.cycle_leads(c, "America/Los_Angeles") == list(range(24, 91, 6))


def test_box_matches_the_plan():
    W, S, E, N = BOX
    assert (round(W, 2), round(S, 2), round(E, 2), round(N, 2)) == (-120.74, 38.32, -119.50, 39.85)


def test_wanted_cycles_12z_only_and_old_enough():
    cs = B.wanted_cycles("20241101-20241103,20261218-20261221", NOW)
    assert [f"{c:%Y%m%d%H}" for c in cs] == ["2024110112", "2024110212", "2024110312"]   # 3 recent days dropped


def test_dry_run_writes_nothing_and_counts(tmp_path, capsys):
    rc, store = run(tmp_path, ["--range", "20241101-20241105", "--dry-run"])
    out = capsys.readouterr().out
    assert rc == 0 and "DRY RUN: 60 messages in 5 cycles" in out and "10 keys" in out
    assert not (tmp_path / "bucket").exists() or not list((tmp_path / "bucket").rglob("*"))


def test_real_run_then_rerun_is_idempotent(tmp_path):
    rc, store = run(tmp_path, ["--range", "20241101-20241103"])
    assert rc == 0
    files = store.list("nbm-grid/")
    assert len(files) == 6 and all(k.startswith("nbm-grid/v1/region=tahoe/") for k in files)
    c = datetime(2024, 11, 2, 12, tzinfo=UTC)
    z = np.load(io.BytesIO(store.get(B.npz_key("tahoe", c))), allow_pickle=False)
    meta = json.loads(str(z["meta"]))
    assert list(z["leads"]) == list(range(24, 91, 6)) and z["asnow_m"].dtype == np.float32
    assert meta["parser"] == "nbm-3" and meta["source"] == "nbm" and meta["paid"] is False and meta["complete"] is True
    assert z["asnow_m"].shape == (12, *z["lat"].shape) and not np.isnan(z["asnow_m"]).any()
    # the cell at a known lat/lon holds that message's value (lead/1000 x col/NX), the crop did not shift anything
    i, j = np.unravel_index(np.argmin((z["lat"] - 39.2) ** 2 + (z["lon"] + 120.2) ** 2), z["lat"].shape)
    col = int(np.argmin(np.abs(LON[0] - z["lon"][i, j])))
    assert abs(z["asnow_m"][3, i, j] - 42 / 1000.0 * col / NX) < 1e-6      # lead index 3 = f042
    before = {k: (tmp_path / "bucket" / k).stat().st_mtime_ns for k in files}
    noaa = FakeNoaa()
    rc2, _ = run(tmp_path, ["--range", "20241101-20241103"], noaa=noaa, store=store)
    assert rc2 == 0 and noaa.messages == 0                                    # done markers: nothing fetched
    assert before == {k: (tmp_path / "bucket" / k).stat().st_mtime_ns for k in store.list("nbm-grid/")}


def test_never_overwrites(tmp_path):
    store = B.LocalStore(tmp_path / "bucket")
    c = datetime(2024, 11, 1, 12, tzinfo=UTC)
    store.put(B.npz_key("tahoe", c), b"someone else's file")
    rc = None
    with pytest.raises(B.Abort):                      # file without a marker and not this cycle's: not adopted, not replaced
        run(tmp_path, ["--range", "20241101-20241101"], store=store)
    assert store.get(B.npz_key("tahoe", c)) == b"someone else's file"
    w = B.Writer(store, "tahoe", 10**9, 0)
    with pytest.raises(B.Abort):
        w.put(B.npz_key("tahoe", c), b"x")


def test_foreign_object_under_the_prefix_is_not_a_problem_but_outside_is_never_written(tmp_path):
    store = B.LocalStore(tmp_path / "bucket")
    w = B.Writer(store, "tahoe", 10**9, 0)
    with pytest.raises(B.Abort):
        w.put("archive/source=nbm/month=2024-11/x.parquet", b"x")
    assert store.list("") == {}


def test_byte_budget_aborts(tmp_path):
    with pytest.raises(B.Abort):
        run(tmp_path, ["--range", "20241101-20241103", "--budget-mb", "0.0001"])
    assert B.LocalStore(tmp_path / "bucket").list("nbm-grid/") == {}


def test_block_missing_is_nan_gap_not_zero(tmp_path):
    rc, store = run(tmp_path, ["--range", "20241101-20241101"], noaa=FakeNoaa(missing_leads={60}))
    assert rc == 0
    c = datetime(2024, 11, 1, 12, tzinfo=UTC)
    z = np.load(io.BytesIO(store.get(B.npz_key("tahoe", c))), allow_pickle=False)
    k = list(z["leads"]).index(60)
    assert np.isnan(z["asnow_m"][k]).all() and not np.isnan(np.delete(z["asnow_m"], k, 0)).any()
    marker = json.loads(store.get(B.done_key("tahoe", c)))
    assert marker["complete"] is False and marker["gaps"][0]["lead"] == 60


def test_cycle_not_on_noaa_is_a_marker_only(tmp_path):
    rc, store = run(tmp_path, ["--range", "20241101-20241102"], noaa=FakeNoaa(missing_cycles={"2024110112"}))
    c = datetime(2024, 11, 1, 12, tzinfo=UTC)
    assert rc == 0 and not store.exists(B.npz_key("tahoe", c)) and "missing" in json.loads(store.get(B.done_key("tahoe", c)))


def test_implausible_value_fails_loudly_and_writes_nothing_for_that_cycle(tmp_path, capsys):
    rc, store = run(tmp_path, ["--range", "20241101-20241101"], noaa=FakeNoaa(bad="huge"))
    assert rc == 1 and store.list("nbm-grid/") == {}
    assert "outside 0.." in capsys.readouterr().err


def test_all_nan_block_is_a_gap_and_all_gaps_is_missing(tmp_path):
    rc, store = run(tmp_path, ["--range", "20241101-20241101"], noaa=FakeNoaa(bad="nan"))
    c = datetime(2024, 11, 1, 12, tzinfo=UTC)
    assert rc == 0 and not store.exists(B.npz_key("tahoe", c)) and "missing" in json.loads(store.get(B.done_key("tahoe", c)))


def test_max_cycles_batches(tmp_path):
    rc, store = run(tmp_path, ["--range", "20241101-20241110", "--max-cycles", "4"])
    assert rc == 0 and len([k for k in store.list("nbm-grid/") if "/done/" in k]) == 4
    rc, store = run(tmp_path, ["--range", "20241101-20241110", "--max-cycles", "4"], store=store)
    assert len([k for k in store.list("nbm-grid/") if "/done/" in k]) == 8


def test_parser_name_is_the_collectors():
    import nbm
    assert nbm.PARSER_VERSION == B.PARSER


def test_cycles_file_is_the_scope(tmp_path, capsys):
    f = tmp_path / "cycles.txt"
    f.write_text("# a comment\n2024110112\n2024120512\n2025011012  # trailing\n2026122012\n\n")      # the last is under 3 days old
    rc, store = run(tmp_path, ["--cycles-file", str(f)])
    done = sorted(k.rsplit("cycle=", 1)[1] for k in store.list("nbm-grid/") if "/done/" in k)
    assert rc == 0 and done == ["2024110112.json", "2024120512.json", "2025011012.json"]
    rc, _ = run(tmp_path, ["--cycles-file", str(f), "--dry-run"], store=store)
    assert rc == 0 and "0 messages in 0 cycles" in capsys.readouterr().out                                  # all done: nothing left
    f.write_text("2024110100\n")
    with pytest.raises(B.Abort):
        run(tmp_path, ["--cycles-file", str(f)])


def test_cycle_selection_needs_every_resort(tmp_path):
    import nbm_grid_cycles as C
    full = {r: 12 for r in C.RESORTS["tahoe"]}
    short = {**full, "heavenly": 11}
    c1, c2, c3 = (datetime(2025, 1, d, 12, tzinfo=UTC) for d in (1, 2, 3))
    counts = {c1: full, c2: short, c3: {k: v for k, v in full.items() if k != "kirkwood"}, datetime(2025, 1, 4, 0, tzinfo=UTC): full}
    assert C.select(counts, "tahoe", 12) == [c1]
    assert C.select(counts, "tahoe", 11) == [c1, c2]
