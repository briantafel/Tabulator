#!/usr/bin/env python3
"""Chip label layout at the real geometry of each scene (no network):  python3 scripts/maps/test_regional_layout.py
Each scene's frame at 3072 px: no label box overlaps another label, a dot, the legend/caption block, the scene's name or the day label;
every label stays inside the frame (and clear of its edge); the label size is the settled one (never shrunk); placement is deterministic;
a layout that cannot be made without overlap fails loudly."""
import json, math, random, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_map as RM  # noqa: E402
import regional_scenes as S  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
ids = ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"]
res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
tot = dict(zip(ids, [18, 19, 20, 20, 16, 16, 16]))
rs = [{"id": i, "name": res[i]["name"], "lat": res[i]["nws"][0], "lon": res[i]["nws"][1], "totalIn": tot[i], "totalCm": tot[i] * 2.54} for i in ids]
NAMES = json.loads((ROOT / "scripts/maps/regional-regions.json").read_text())["wasatch"]["sceneNames"]
PX = 3072
assert RM.SIZES["chip"] == 54 and RM.SIZES["contour"] == 40, "label sizes are settled: they must not shrink"
caption = [("NOAA NBM • Tabulator terrain-adjusted", 38), ("Running total Dec 1 to 5  ·  NBM Dec 1 06:00Z  ·  Tabulator blend Dec 1 11:11Z", 30),
           ("Visual pilot. The terrain downscale is NOT yet scored against SNOTEL.", 30)]
y0 = PX - 60 - 48 - 30 * 3.4 - 38 * 1.3 - 38 * 2.0


def dots(s, jitter_m=0.0, seed=0):
    rng = random.Random(seed)
    fbox = s["fbox"]
    out = []
    for r in s["members"]:
        la, lo = r["lat"], r["lon"]
        la += rng.uniform(-1, 1) * jitter_m / 111320.0
        lo += rng.uniform(-1, 1) * jitter_m / (111320.0 * math.cos(math.radians(la)))
        out.append((f'{r["name"]} {r["totalIn"]}"', (lo - fbox[0]) / (fbox[2] - fbox[0]) * PX, (fbox[3] - la) / (fbox[3] - fbox[1]) * PX))
    return out


for s in S.scenes_for({"resorts": rs}, NAMES):
    name, side_m = s["name"], s["side_m"]
    for (la, lo) in [(r["lat"], r["lon"]) for r in s["members"]]:       # every resort at least the margin inside the frame
        k_ = math.cos(math.radians(la))
        for d_ in ((la - s["fbox"][1]) * 111320.0, (s["fbox"][3] - la) * 111320.0, (lo - s["fbox"][0]) * 111320.0 * k_, (s["fbox"][2] - lo) * 111320.0 * k_):
            assert d_ >= RM.FRAME_MARGIN_KM * 1000 - 50, d_
    for day in (None, ("Dec 4", "Running total, Dec 1 to 4", 'Added this day at the chips: 11"–14"')):
        reserved = RM.reserved_boxes(PX, caption, day, y0, 120 * 7, name)
        for jitter, seed in [(0, 0)] + [(400, q) for q in range(40)]:
            d = dots(s, jitter, seed)
            placed, boxes = RM.place_chips(d, PX, RM.SIZES["chip"], reserved)
            RM.check_layout([(f"label {p[0]}", p[6]) for p in placed] + [(f"reserved {i}", r) for i, r in enumerate(reserved)])
            for p in placed:
                b = p[6]
                assert 8 <= b[0] and b[2] <= PX - 8 and 8 <= b[1] and b[3] <= PX - 8, f"{p[0]} clipped by the frame: {b}"
                assert math.hypot(p[3] - p[1], p[4] - p[2]) < 700, p[0]
        first, _ = RM.place_chips(dots(s), PX, RM.SIZES["chip"], reserved)
        again, _ = RM.place_chips(dots(s), PX, RM.SIZES["chip"], reserved)
        assert first == again, "placement is deterministic"
    placed, _ = RM.place_chips(dots(s), PX, RM.SIZES["chip"], RM.reserved_boxes(PX, caption, None, y0, 840, name))
    print(f"{name}: frame {side_m / 1000:.1f} km, {side_m / PX:.1f} m/px")
    for p in placed:
        mv = math.hypot(p[3] - p[1], p[4] - p[2])
        print(f"  {p[0]:<22} moved {mv:5.0f} px = {mv * side_m / PX / 1000:4.1f} km, leader {p[7]}")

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
