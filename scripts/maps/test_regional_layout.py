#!/usr/bin/env python3
"""Chip label layout at the real Wasatch geometry (no network):  python3 scripts/maps/test_regional_layout.py
Seven resorts on the 100 km frame at 3072 px: no label box overlaps another label, a dot, the legend/caption block or the
day label; every label stays in the frame; the label size is the settled one (never shrunk); placement is deterministic;
a layout that cannot be made without overlap fails loudly."""
import json, math, random, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_map as RM  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
ids = ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"]
res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
pts = [(res[i]["nws"][0], res[i]["nws"][1], res[i]["name"]) for i in ids]
tot = dict(zip(ids, [18, 19, 20, 20, 16, 16, 16]))
fbox, side_m = RM.frame_for_points([(a, b) for a, b, _ in pts])
PX = 3072
assert 105_000 < side_m < 112_000, side_m                   # 88.5 km of resorts + 2 x 10 km
for (la, lo, _n) in pts:   # every resort at least 10 km inside the frame on all four sides
    k_ = math.cos(math.radians(la))
    for d_ in ((la - fbox[1]) * 111320.0, (fbox[3] - la) * 111320.0, (lo - fbox[0]) * 111320.0 * k_, (fbox[2] - lo) * 111320.0 * k_):
        assert d_ >= 9_900, d_
assert RM.SIZES["chip"] == 54 and RM.SIZES["contour"] == 40, "label sizes are settled: they must not shrink"


def dots(jitter_m=0.0, seed=0):
    rng = random.Random(seed)
    out = []
    for (la, lo, name), rid in zip(pts, ids):
        la += rng.uniform(-1, 1) * jitter_m / 111320.0
        lo += rng.uniform(-1, 1) * jitter_m / (111320.0 * math.cos(math.radians(la)))
        x = (lo - fbox[0]) / (fbox[2] - fbox[0]) * PX
        y = (fbox[3] - la) / (fbox[3] - fbox[1]) * PX
        out.append((f'{name} {tot[rid]}"', x, y))
    return out


caption = [("NOAA NBM • Tabulator terrain-adjusted", 38), ("Running total Dec 1 to 5  ·  NBM Dec 1 06:00Z  ·  Tabulator blend Dec 1 11:11Z", 30),
           ("Visual pilot. The terrain downscale is NOT yet scored against SNOTEL.", 30)]
y0 = PX - 60 - 48 - 30 * 3.4 - 38 * 1.3 - 38 * 2.0
for day in (None, ("Dec 4", "Running total, Dec 1 to 4", 'Added this day at the chips: 11"–14"')):
    reserved = RM.reserved_boxes(PX, caption, day, y0, 120 * 7)
    for jitter, seed in [(0, 0)] + [(700, s) for s in range(40)]:
        d = dots(jitter, seed)
        placed, boxes = RM.place_chips(d, PX, RM.SIZES["chip"], reserved)
        named = [(f"label {p[0]}", p[6]) for p in placed] + [(f"reserved {i}", r) for i, r in enumerate(reserved)]
        RM.check_layout(named)                              # raises on any overlap
        for p in placed:
            b = p[6]
            assert 0 <= b[0] and b[2] <= PX and 0 <= b[1] and b[3] <= PX
        for p in placed:                                    # every label sits within 330 px (11 km) of its dot
            assert math.hypot(p[3] - p[1], p[4] - p[2]) < 330, p[0]
    again, _ = RM.place_chips(dots(0, 0), PX, RM.SIZES["chip"], reserved)
    first, _ = RM.place_chips(dots(0, 0), PX, RM.SIZES["chip"], reserved)
    assert again == first, "placement is deterministic"

# the real geometry: how far each label had to move, for the report
placed, _ = RM.place_chips(dots(), PX, RM.SIZES["chip"], RM.reserved_boxes(PX, caption, None, y0, 840))
print("frame km", round(side_m / 1000, 1), "m/px", round(side_m / PX, 1))
for p in placed:
    print(f"  {p[0]:<22} moved {math.hypot(p[3] - p[1], p[4] - p[2]):5.0f} px = {math.hypot(p[3] - p[1], p[4] - p[2]) * side_m / PX / 1000:4.1f} km, leader {p[7]}")

# impossible layouts fail loudly: two labels forced onto the same spot, a frame with no room
try:
    RM.check_layout([("label a", (0, 0, 10, 10)), ("label b", (5, 5, 20, 20))])
    raise AssertionError("overlap must raise")
except SystemExit:
    pass
try:
    RM.place_chips([("A 10\"", 50.0, 50.0), ("B 10\"", 52.0, 52.0)], 200, 54.0, [(0, 0, 200, 200)])
    raise AssertionError("no room must raise")
except SystemExit:
    pass
print("ok")
