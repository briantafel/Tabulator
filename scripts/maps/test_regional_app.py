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

# DEM source (2026-12-07): 3DEP only for frames wholly inside the US box with no Canadian chip; Copernicus elsewhere
import json as _json  # noqa: E402
import tempfile  # noqa: E402
cfg = R.load_scenes()
meta = {"snowbird": {"region": "Utah"}, "whistler": {"region": "Canada"}, "cypress": {"region": "Canada"}, "mt-baker": {"region": "Washington"}}
for sc in cfg["scenes"]:
    assert R.dem_source(sc, meta) == "usgs", sc["id"]          # the live Wasatch scenes keep 3DEP (and their caches)
coast = {"id": "coast-t", "bbox_lonlat": [-123.5, 49.2, -122.8, 50.3], "chips": [{"id": "whistler"}, {"id": "cypress"}]}
assert R.dem_source(coast, meta) == "copernicus"
baker = {"id": "baker-t", "bbox_lonlat": [-121.9, 48.5, -121.5, 49.2], "chips": [{"id": "mt-baker"}]}
assert R.dem_source(baker, meta) == "copernicus"               # a US resort whose frame crosses the border
baker_in = dict(baker, bbox_lonlat=[-121.9, 48.5, -121.5, 48.95])
assert R.dem_source(baker_in, meta) == "usgs"
canadian_south = {"id": "x", "bbox_lonlat": [-117.9, 48.9, -117.0, 48.99], "chips": [{"id": "whistler"}]}
assert R.dem_source(canadian_south, meta) == "copernicus"      # a Canadian chip always reads Copernicus
assert R.dem_source(dict(coast, dem="usgs"), meta) == "usgs"   # a scene may say so itself
# sampling: a raster that is a plane in lon/lat comes back as the same plane at the cell centres
res, box = 1 / 3600, (-123.51, 49.19, -122.79, 50.31)
ny, nx = round((box[3] - box[1]) / res), round((box[2] - box[0]) / res)
lat_c = box[3] - (np.arange(ny) + 0.5) * res
lon_c = box[0] + (np.arange(nx) + 0.5) * res
Z = 1000 + 500 * (lat_c[:, None] - 49.0) + 300 * (lon_c[None, :] + 123.0)
Hs = R.sample_grid(Z, box, res, coast["bbox_lonlat"], 20, 44)
la = coast["bbox_lonlat"][3] - (np.arange(44) + 0.5) * (1.1 / 44)
lo = coast["bbox_lonlat"][0] + (np.arange(20) + 0.5) * (0.7 / 20)
assert np.allclose(Hs, 1000 + 500 * (la[:, None] - 49.0) + 300 * (lo[None, :] + 123.0), atol=1e-3)
# cache: a Copernicus scene reads its own key; a US-keyed cache for the same box is not reused for Copernicus
with tempfile.TemporaryDirectory() as td:
    Hc = np.full((44, 20), 777.0, dtype="float32")
    np.savez_compressed(f"{td}/coast-t-regional-H.npz", H=Hc,
                        key=_json.dumps({"v": 1, "bbox": coast["bbox_lonlat"], "g": [20, 44], "dem": "copernicus"}))
    assert (R.terrain_on_grid(coast, 20, 44, td, "copernicus") == 777.0).all()
    np.savez_compressed(f"{td}/coast-t-regional-H.npz", H=Hc, key=_json.dumps({"v": 1, "bbox": coast["bbox_lonlat"], "g": [20, 44]}))
    try:
        R.terrain_on_grid(coast, 20, 44, td, "bogus")
        raise AssertionError("an unknown DEM source must be refused")
    except SystemExit:
        pass
print("regional_app tests passed")
