#!/usr/bin/env python3
"""Regional map rules that need no network and no Blender:  python3 scripts/maps/test_regional_map.py
Synthetic world through the real compose path: chips equal the blend totals, the field is exact at the chips, the scale
is the FIXED 2..32 in one, and a failure leaves no picture behind."""
import json, sys, tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_map as RM  # noqa: E402

with tempfile.TemporaryDirectory() as t:
    RM.selftest(t)
    j = json.loads((Path(t) / "selftest.json").read_text())
    v = j["verification"]
    assert v["max_abs_chip_minus_rounded_blend_total_in"] == 0, v
    assert v["max_abs_field_at_chip_minus_blend_in"] < 0.02, v
    assert j["scale_in"]["levels"] == [2, 4, 8, 12, 18, 24, 32] and j["scale_in"]["fixed"], "the scale is fixed"
    assert j["method"]["snow_forecast_data"] == "never read"
    assert "NOT scored" in j["method"]["scored"] or "NO:" in j["method"]["scored"]
    assert "NOT yet scored against SNOTEL" in (Path(t) / "selftest.svg").read_text(), "caption note present"
    assert (Path(t) / "selftest.png").stat().st_size > 10_000

# fixed colour by value: a level's colour never depends on which other levels exist
assert [RM.band_color_index(l) for l in RM.FIXED_LEVELS_IN] == list(range(7))
assert RM.FIXED_LEVELS_IN[0] == 2 and RM.FIXED_LEVELS_IN[-1] == 32

# a failure writes FAILED.txt, exits non-zero, and removes any older picture
with tempfile.TemporaryDirectory() as t:
    for n in ("wasatch-cottonwoods.png", "wasatch-cottonwoods.svg"):
        (Path(t) / n).write_bytes(b"old")
    sys.argv = ["regional_map.py", "snow", t, "--facts", str(Path(t) / "nope.json")]
    try:
        RM.main()
        raise AssertionError("must exit non-zero")
    except SystemExit as e:
        assert e.code == 1
    assert (Path(t) / "FAILED.txt").exists()
    assert not (Path(t) / "wasatch-cottonwoods.png").exists(), "no stale picture next to a failure"
print("ok")
