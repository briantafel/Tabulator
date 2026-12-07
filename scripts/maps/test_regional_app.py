#!/usr/bin/env python3
"""regional_app.py without the network:  python3 scripts/maps/test_regional_app.py"""
import copy
import math
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import live_grid as LG  # noqa: E402
import regional_app as R  # noqa: E402

gp, dp, L, _ = R.synthetic()
rows = R.verify(gp, dp, L)
assert len(rows) == len(R.windows(len(L["dates"]))) == 5, rows
assert all(r["max_chip_residual_in"] < 1e-9 for r in rows), "every chip equals its blend running total"

H, _m, A, G = LG.unpack(gp, dp, L, len(L["dates"]))
tot = [sum(r["day_cm"]) / R.CM_PER_IN for r in L["resorts"]]
f = R.field_window(H, A, G, L, 0, 2, tot)
for i, r in enumerate(L["resorts"]):
    assert abs(f["F"][tuple(r["chip"])] - tot[i]) < 1e-9

# refusals: never a guess
bad = copy.deepcopy(L)
bad["resorts"][0]["day_cm"] = [v * 6 for v in bad["resorts"][0]["day_cm"]]
try:
    R.verify(gp, dp, bad)
    raise AssertionError("a blend 6x NBM's pattern must be refused")
except SystemExit as e:
    assert "outside" in str(e.code) or "blend" in str(e.code), e.code
nan = copy.deepcopy(L)
nan["resorts"][1]["ref_g"] = [math.nan] * len(L["dates"])
assert "hidden" in R.field_window(H, A, G, nan, 0, 1, tot), "NaN is refused, not drawn as zero"
assert "hidden" in R.field_window(H, A, G, L, 0, 1, [tot[0], None, tot[2]]), "a missing total is not zero"
assert "hidden" in R.field_window(H, A, G, L, 1, 5, tot), "a window the map does not have"

# the drawing: fixed levels only, numbers inside the safe band
css = R.CELL / 3
b = [4, 8, L["gw"] * css - 4, L["gh"] * css - 8]
d = R.scene_drawing(L, f["F"], tot, css, b)
assert set(d["levels"]) <= set(R.LEVELS_IN) and d["levels"] == sorted(d["levels"])
for n in d["numbers"]:
    assert b[0] < n["x"] < b[2] and b[1] < n["y"] < b[3]
for p in d["placed"]:
    assert p["box"][0] >= b[0] and p["box"][2] <= b[2]
assert R.chip_label("Alta", 13.5) == 'Alta 14"' and R.chip_label("Alta", 13.49) == 'Alta 13"'

# marching squares: a disc gives one closed ring of the right area
w = h = 40
y, x = np.mgrid[0:h, 0:w] + 0.5
F = 10 - np.hypot(x - 20, y - 20)
rings = R.contour_rings(F.ravel(), w, h, 2.0)
assert len(rings) == 1
r = rings[0]
n = len(r) // 2
area = abs(sum(r[2 * i] * r[2 * ((i + 1) % n) + 1] - r[2 * ((i + 1) % n)] * r[2 * i + 1] for i in range(n))) / 2
assert abs(area - math.pi * 64) / (math.pi * 64) < 0.02, area
# terrain source: US boxes read 3DEP, Canadian boxes Copernicus (a stand-in module, no network)
class _TP:
    is_us = staticmethod(lambda lat, lon: 24.0 < lat < 49.0 and -125.0 < lon < -66.0)
    tiles_usgs = staticmethod(lambda b: ["usgs"])
    tiles_cop = staticmethod(lambda b: ["cop"])
assert R.dem_tile_urls(_TP, (0, 0, 1, 1), 39.2, -120.2) == (["usgs"], "USGS 3DEP")
assert R.dem_tile_urls(_TP, (0, 0, 1, 1), 49.7, -123.1) == (["cop"], "Copernicus GLO-30")
print("regional_app tests passed")
