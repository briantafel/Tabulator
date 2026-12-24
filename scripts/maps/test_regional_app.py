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
    want = "copernicus" if sc["id"] in ("coast-whistler", "coast-cypress", "cascades-baker") else "usgs"
    assert R.dem_source(sc, {**meta, **{c["id"]: {"region": "Canada"} for s2 in cfg["scenes"] if s2["region"] == "coast" for c in s2["chips"]}}) == want, sc["id"]
    # the live Wasatch scenes keep 3DEP (and their caches); the Coast scenes (Canadian chips) and Baker (scene says so) read Copernicus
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

# ONE-CHIP scenes (the Cascades and the Coast Mountains get a scene per resort; Brian, 2026-12-07). One chip -> one scale
# a = total / F_0(chip), Shepard weight 1 everywhere, the cap fades to NBM's own field beyond 25 km. Checked on the synthetic
# scene cut to one resort, and on every window the player can show.
gp1, dp1, L1, _ = R.synthetic(n_chips=1)
assert len(L1["resorts"]) == 1
rows1 = R.verify(gp1, dp1, L1)
assert len(rows1) == 5 and all(r["max_chip_residual_in"] < 1e-9 and len(r["scales"]) == 1 for r in rows1), rows1
H1, _m1, A1, G1 = LG.unpack(gp1, dp1, L1, len(L1["dates"]))
r0 = L1["resorts"][0]
for j, k in R.windows(len(L1["dates"])):
    t1 = [sum(r0["day_cm"][j:k + 1]) / R.CM_PER_IN]
    f1 = R.field_window(H1, A1, G1, L1, j, k, t1)
    assert "hidden" not in f1, f1
    assert abs(f1["F"][tuple(r0["chip"])] - t1[0]) < 1e-9                     # the chip equals the blend total exactly
    assert 0.5 <= f1["a"][0] <= 2.0 and np.isfinite(f1["F"]).all()
# the scale gate bites with one chip: a blend 3x what NBM's pattern supports is hidden, not drawn
tbig = [3.0 * sum(r0["day_cm"]) / R.CM_PER_IN]
fb = R.field_window(H1, A1, G1, L1, 0, 2, tbig)
assert "hidden" in fb and "outside 0.5-2" in fb["hidden"], fb
# ... and the anchor's own arithmetic for n = 1: weights are 1, a = total / (w F)(chip)
import regional_anchor as RA  # noqa: E402
Fs1 = np.full((1, 8, 9), 2.0)
Fs1[0, 3, 4] = 4.0
w1 = RA.shepard_weights([(4.5, 3.5)], *np.meshgrid(np.arange(9) + 0.5, np.arange(8) + 0.5))
assert np.allclose(w1, 1.0)
F1, a1, res1 = RA.anchored_field(Fs1, w1, [6.0], [(3, 4)])
assert abs(a1[0] - 1.5) < 1e-12 and abs(F1[3, 4] - 6.0) < 1e-12 and abs(res1[0]) < 1e-12 and abs(F1[0, 0] - 3.0) < 1e-12
try:
    RA.anchored_field(Fs1, w1, [20.0], [(3, 4)])                              # scale 5: outside 0.5-2
    raise AssertionError("a one-chip scale of 5 must be refused")
except SystemExit:
    pass
# a one-chip scene whose blend says 0 in while its profile and NBM's pattern say snow is hidden, never painted over the "0"
tz = R.field_window(H1, A1, G1, L1, 0, 2, [0.0])
assert "hidden" in tz and "blend has 0 in" in tz["hidden"], tz
r0z = copy.deepcopy(L1)
for d in r0z["dates"]:
    r0z["resorts"][0]["prof"]["cm"][d] = [0.0] * len(r0z["resorts"][0]["prof"]["z_kft"])     # the blend's profile is dry too
tz = R.field_window(H1, A1, G1, r0z, 0, 2, [0.0])
assert "hidden" not in tz and tz["F"][tuple(r0["chip"])] <= 1e-9, tz.get("hidden")

# gated regions: a scene of a region whose snowLevel is not passed / n/a is not built (the app never fetches it); include_pending builds it
gcfg = {"regions": {"a": {"snowLevel": "n/a", "scenes": ["a1"]}, "b": {"snowLevel": "pending", "scenes": ["b1"]},
                    "c": {"snowLevel": "passed", "scenes": ["c1"]}, "d": {"snowLevel": "failed", "scenes": ["d1"]}, "e": {"scenes": ["e1"]}, "f": {"snowLevel": "unscored", "scenes": ["f1"]}}}
assert [R.region_is_open(gcfg, {"id": i, "region": g}) for i, g in [("a1", "a"), ("b1", "b"), ("c1", "c"), ("d1", "d"), ("e1", "e"), ("f1", "f")]] == [True, False, True, False, False, True]
assert R.region_is_open(gcfg, {"id": "c1"}) and not R.region_is_open(gcfg, {"id": "b1"})     # region found through its scene list
real = R.load_scenes()
assert all(R.region_is_open(real, sc) == (real["regions"][sc["region"]]["snowLevel"] in ("n/a", "passed", "unscored")) for sc in real["scenes"])
# new resorts with no forecast yet: the scene is skipped up to its date, never after it; the range-sheet switch off skips too
_sc = {"region": "s", "awaits": ["new"], "awaitsUntil": "2026-12-27"}
_fc, _b = {"resorts": [{"id": "old"}]}, {"resorts": {"old": {}, "new": {}}}
assert R.awaiting(_sc, _fc, _b, "2026-12-27") == ["new"] and R.awaiting(_sc, _fc, _b, "2026-12-28") == []
assert R.awaiting(_sc, {"resorts": [{"id": "new"}]}, _b, "2026-12-24") == []
assert R.awaiting({"region": "s"}, _fc, _b, "2026-12-24") == []
_scfg = {"regions": {"s": {"sheetOf": "the Sierra"}, "t": {}}}
assert R.sheet_switch_off(_scfg, _sc, {}) and not R.sheet_switch_off(_scfg, _sc, {"radar.sierraSheetMaps": "on"}) and not R.sheet_switch_off(_scfg, {"region": "t"}, {})
print("regional_app tests passed")

# cap (optional, default None = today's field): F = min(F, cap * max chip total); it never binds at a chip; L["cap"] is the scene default
f0 = R.field_window(H, A, G, L, 0, 2, tot)
assert np.array_equal(f0["F"], R.field_window(H, A, G, L, 0, 2, tot, cap=None)["F"]), "default behaviour unchanged"
cap = 1.0
fc = R.field_window(H, A, G, L, 0, 2, tot, cap=cap)
assert fc["F"].max() <= cap * max(tot) + 1e-12 and (fc["F"] <= f0["F"] + 1e-12).all()
assert f0["F"].max() > cap * max(tot) + 1e-6, "the fixture's field must exceed the cap, or this test proves nothing"
for i, r_ in enumerate(L["resorts"]):
    assert abs(fc["F"][tuple(r_["chip"])] - tot[i]) < 1e-9, "a cap >= 1 never moves a chip"
Lc = {**L, "cap": 1.0}
assert np.array_equal(R.field_window(H, A, G, Lc, 0, 2, tot)["F"], fc["F"]) and np.array_equal(R.field_window(H, A, G, Lc, 0, 2, tot, cap=3.0)["F"], np.minimum(f0["F"], 3.0 * max(tot)))
assert "hidden" in R.field_window(H, A, G, L, 0, 2, tot, cap=0.5) and "hidden" in R.field_window(H, A, G, L, 0, 2, tot, cap=math.nan)

# the snow line fields are optional per chip: a chip without them (the Wasatch) packs, verifies and draws exactly as before
assert all("snow_line_m" not in r_["prof"] for r_ in L["resorts"])
print("regional_app line/cap tests passed")

# PARITY on the real blend file in the repo: for every chip of every scene, the map's profile at the chip's blend height is the sheet's
# number on every day (the check build_scene makes), and for a chip the NBM line covers the line the map draws (snow_line_m, line_src) is
# the sheet's own nbmLine / snowSrc, zero at every profile node below it. Wasatch chips carry no line fields.
import json  # noqa: E402
import anchor as AN  # noqa: E402
_pub = Path(R.ROOT) / "public"
_bl = json.loads((_pub / "blend-forecast.json").read_text())
_slr = json.loads((_pub / "slr.json").read_text())
_mid = json.loads((Path(R.ROOT) / "src" / "data" / "sf-elevations.json").read_text())
_scenes = json.loads((_pub / "regional" / "scenes.json").read_text())
_checked = _fallback = _nbm = _two_c_numeric = 0
for _sc in _scenes["scenes"]:
    for _c in _sc["chips"]:
        _rid, _z = _c["id"], float(_mid[_c["id"]])
        _days = [d["date"] for d in _bl["resorts"][_rid]["days"]]
        _meta = AN.height_profile_meta(_bl, _rid, _days, _z)
        _hs = AN.profile_heights(_z - 900, _z + 900, _z, extra_m=[m["snow_line_m"] for m in _meta.values() if m["line_src"] == "nbm"])
        _prof = AN.height_profile(_bl, _rid, _days, _slr, _z, _hs, nbm_ramp=True)
        for _d in _bl["resorts"][_rid]["days"]:
            _at = float(np.interp(_z, _hs, _prof[_d["date"]]))
            assert abs(_at - _d["snow"]) <= 0.02, (_rid, _d["date"], _at, _d["snow"])         # the chip equals the sheet
            _checked += 1
            if not _meta:
                assert "snowSrc" not in _d, _rid                                             # no line fields for a resort the line does not cover
                continue
            _m = _meta[_d["date"]]
            # what the app compares: the same source, and the same recorded line (a "2c" day keeps the numeric line it carries)
            assert _m["line_src"] == _d["snowSrc"] and _m["snow_line_m"] == (None if _d["nbmLine"] is None else round(_d["nbmLine"])), (_rid, _d["date"], _m, _d)
            _two_c_numeric += _d["snowSrc"] == "2c" and isinstance(_d["nbmLine"], (int, float))
            _nbm += _m["line_src"] == "nbm"
            _fallback += _m["line_src"] == "2c-fallback"
            if _m["line_src"] == "nbm":
                assert all(v == 0.0 for h_, v in zip(_hs, _prof[_d["date"]]) if h_ <= _m["snow_line_m"] and h_ < _z), (_rid, _d["date"])
assert _two_c_numeric > 0, "the real blend must contain 2c days WITH a numeric line, or this test proves nothing about them"
print(f"regional_app parity on the repo's blend file: {_two_c_numeric} 2c days carry a numeric line, compared equal; {_checked} chip-days equal the sheet, {_nbm} on NBM's line, {_fallback} on the 2 C fallback (flagged)")

# a scene with its own css frame (the square all-mountain still) gets a square grid; every other scene keeps the file's frame
_cfg = {"css": [402, 874], "dpr": 3}
assert R.grid_dims(_cfg) == R.grid_dims(_cfg, {"id": "x"}) == (201, 437, 38, 82)
assert R.grid_dims(_cfg, {"css": [402, 402]}) == (201, 201, 38, 38)
