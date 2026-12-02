#!/usr/bin/env python3
"""Portrait frame, label layout and layered outputs (no network, no Blender):  python3 scripts/maps/test_regional_portrait.py
  * the frame width search at the real resort positions of both scenes: 402:874, every dot and label 16 css px clear of every edge,
    no overlaps, deterministic, a label flips left of its dot when it would run off the right edge;
  * a synthetic scene end to end through the portrait grid: per-day running totals equal the blend, the last day equals the static
    map, labels and numbers stay inside, the SVG carries real <text> elements and the bands, the layer PNGs have the portrait size,
    the composite carries no legend/caption, the captioned one does."""
import json
import math
import re
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).parent))
import regional_anim as AN  # noqa: E402
import regional_map as RM  # noqa: E402
import regional_portrait as P  # noqa: E402
import regional_scenes as SC  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
assert (P.PW, P.PH) == (1206, 2622) and P.PW * 874 == P.PH * 402
assert abs(P.S(RM.SIZES["chip"]) - 39.0) < 1e-9 and abs(P.S(RM.SIZES["chip"]) / P.DPR - 13.0) < 1e-9     # chip text is 13 css px
assert RM.SIZES["chip"] == 54 and RM.SIZES["contour"] == 40, "the square maps' sizes are settled"

ids = ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"]
res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
tot = dict(zip(ids, [18, 19, 20, 20, 16, 16, 16]))
rs = [{"id": i, "name": res[i]["name"], "lat": res[i]["nws"][0], "lon": res[i]["nws"][1], "totalIn": tot[i], "totalCm": tot[i] * 2.54} for i in ids]
NAMES = json.loads((ROOT / "scripts/maps/regional-regions.json").read_text())["wasatch"]["sceneNames"]

flipped_seen = False
for s in SC.scenes_for({"resorts": rs}, NAMES):
    rec, name = s["members"], s["name"]
    lat_c, lon_c = (min(r["lat"] for r in rec) + max(r["lat"] for r in rec)) / 2, (min(r["lon"] for r in rec) + max(r["lon"] for r in rec)) / 2
    w = P.search_width(rec, name, lon_c, lat_c)
    assert w % P.STEP_M == 0 and 3000 <= w <= 40000, w
    # the next narrower width must NOT fit (the width is the smallest)
    assert P.try_layout(P.plain_dots(rec, lon_c, lat_c, w - P.STEP_M), name) is None, "a narrower frame also fits"
    dots = P.plain_dots(rec, lon_c, lat_c, w)
    placed, boxes = P.try_layout(dots, name)
    again, _ = P.try_layout(dots, name)
    assert placed == again, "layout is not deterministic"
    res_b = P.reserved_portrait(P.PW, P.PH, name)
    RM.check_layout([(f"label {p[0]}", p[6]) for p in placed] + [(f"reserved {i}", r) for i, r in enumerate(res_b)])
    for p in placed:
        x0, y0, x1, y1 = p[6]
        assert P.EDGE_PX <= x0 and x1 <= P.PW - P.EDGE_PX and 72 * 3 <= y0 and y1 <= (874 - 190) * 3, (name, p[0], p[6])
        assert abs((x1 - x0) - 0.62 * 39 * len(p[0])) < 1e-6          # label size never shrinks
        flipped_seen |= p[5] == "end"
    for _, x, y, _ in dots:
        assert P.EDGE_PX <= x <= P.PW - P.EDGE_PX and 72 * 3 <= y <= (874 - 190) * 3
    # a label that would run off the right edge is flipped, never clipped: put a dot 40 px from the right edge
    far = [(f"Powder Mountain 16\"", P.PW - 90.0, 1300.0)]
    pl, _ = RM.place_chips(far, P.PW, 39.0, P.reserved_portrait(P.PW, P.PH, name), bounds=P.safe_bounds(), k=P.KP)
    assert pl[0][5] == "end" and pl[0][6][2] <= P.PW - P.EDGE_PX
assert flipped_seen, "no label flipped left in either scene (Park City / Powder Mountain sit on the east side)"
assert P.try_layout(P.plain_dots([{**rs[0], "name": "X" * 60}], lon_c, lat_c, 4000.0), "x") is None      # a label that cannot fit is refused

# ---- synthetic scene through the portrait grid
W = AN.synthetic_world()
rec = W["rec"]
dem_fn = lambda LA, LO: (1500 + 1100 * np.exp(-((LO + 111.62) / 0.08) ** 2 - ((LA - 40.60) / 0.07) ** 2) + 500 * np.exp(-((LO + 111.52) / 0.07) ** 2 - ((LA - 40.64) / 0.05) ** 2))   # noqa: E731
res_deg = 0.0004
lon0, lat1 = W["fbox"][0], W["fbox"][3]
la = lat1 - (np.arange(int(0.428 / res_deg)) + 0.5) * res_deg
lo = lon0 + (np.arange(int(0.59 / res_deg)) + 0.5) * res_deg
LA, LO = np.meshgrid(la, lo, indexing="ij")
pack = (dem_fn(LA, LO), lon0, lat1, res_deg)
lat_c, lon_c = (min(r["lat"] for r in rec) + max(r["lat"] for r in rec)) / 2, (min(r["lon"] for r in rec) + max(r["lon"] for r in rec)) / 2
w_m = P.search_width(rec, "Cottonwoods + Park City", lon_c, lat_c, dem_pack=pack, start_m=3000.0, stop_m=30000.0)
fbox, h_m, dem_f, px_m, ij = P.frame_on_grid(pack, rec, lon_c, lat_c, w_m)
assert abs(h_m / w_m - 874 / 402) < 1e-12 and dem_f.shape == (1311, 603)
frames = AN.build_frames(W["A"], rec, W["bl"], W["slr"], W["samples"], dem_f, fbox, max(1.0, 60.0 / px_m), px_m)
Fs, _, chip_s, _, _, _, _ = RM.build_field(W["A"], rec, W["bl"], W["slr"], W["samples"][-1], dem_f, fbox, max(1.0, 60.0 / px_m), px_m)
AN.assert_final_equals_static(frames, Fs, chip_s, [r["totalIn"] for r in rec])
assert {r["id"]: tuple(p) for r, p in zip(rec, frames[-1]["chip_ij"])} == ij, "the frame search's snapped pixels differ from the field's"

scene = "Cottonwoods + Park City"
dots = P.dots_for(rec, ij, 2.0)
reserved = P.reserved_portrait(P.PW, P.PH, scene)
bounds = P.safe_bounds()
placed, boxes = RM.place_chips([(a, b, c) for a, b, c, _ in dots], P.PW, P.S(54), reserved, bounds=bounds, k=P.KP)
anchors = {d[3]["id"]: p for d, p in zip(dots, placed)}
order_ids = [d[3]["id"] for d in dots]
relief = np.full((P.PH, P.PW, 3), 150, dtype="uint8")
for k in (0, 4):
    parts, drawn = P.day_layers(frames[k]["F"], frames[k]["rec"], anchors, order_ids, [], boxes, P.PW, P.PH, scene, bounds, reserved)
    assert {c["id"] for c in drawn} == {r["id"] for r in rec}
    assert all(c["label"] == f'{next(r for r in frames[k]["rec"] if r["id"] == c["id"])["name"]} {c["int_in"]}"' for c in drawn)
    svg = P.svg_doc(P.PW, P.PH, parts["bands_svg"], parts["contours"], parts["numbers"], parts["chips"])
    texts = re.findall(r"<text[^>]*>([^<]*)</text>", svg)
    assert all(any(c["label"] == t for t in texts) for c in drawn), "chip labels are not <text> elements"
    assert svg.count("<text") >= 2 * len(drawn) and "<path" in svg and "font-family" in svg
    if k == 4:
        assert 'id="band-' in svg and "mix-blend-mode:multiply" in svg
    comp = P.composite(relief, parts, P.PW, P.PH)
    assert comp.size == (P.PW, P.PH)
    cap = P.caption_parts(P.PW, P.PH, [("NOAA NBM • Tabulator terrain-adjusted", 38, 700), ("Running total Dec 1–5", 30, 500),
                                      ("NBM Dec 1 12:00Z  ·  Tabulator blend Dec 1 12:00Z", 30, 500), ("Visual pilot. The terrain downscale is NOT yet scored against SNOTEL.", 30, 500)],
                          scene, AN.day_text(frames[k]["rec"], k, W["dates"]))
    capped = P.composite(relief, parts, P.PW, P.PH, extra=cap)
    top, _, bottom = P.caption_geometry(P.PW, P.PH)
    assert top >= bounds[3], "legend block must sit in the bottom UI zone"
    # the plain composite has nothing in the legend block's area; the captioned one does
    blk = (slice(int(top), int(bottom)), slice(P.EDGE_PX, P.PW - P.EDGE_PX))
    a_, b_ = np.asarray(comp)[blk].astype(int), np.asarray(capped)[blk].astype(int)
    assert np.abs(a_ - b_).max() > 40, "captioned version shows no legend/caption"
    assert np.abs(np.asarray(comp)[blk].astype(int) - 150).max() < 120, "legend leaked into the plain composite"
    # no legend swatch colour (the ramp's opaque blue) in the plain composite's legend block when no band reaches it
    lay = P.png_of(P.svg_doc(P.PW, P.PH, parts["numbers"], parts["chips"]), P.PW, P.PH)
    assert lay.getchannel("A").getbbox() is not None and lay.getchannel("A").getextrema()[0] == 0, "labels layer is not transparent"
    for c in drawn:       # drawn labels inside the 16 css px margin
        x0, y0, x1, y1 = c["label_box_px"]
        assert bounds[0] <= x0 and x1 <= bounds[2] and bounds[1] <= y0 and y1 <= bounds[3], c
# the per-day running totals: the first day has no band >= 2 in or it is a real frame, never a missing one
assert [len(fr["rec"]) for fr in frames] == [5] * 5
far = P.far_stats(frames[-1]["F"], frames[-1]["chip_ij"], px_m)
assert far["max_any_pixel_km"] >= far["mean_km"] > 0 and set(far["corner_km"]) == {"top_left", "top_right", "bottom_left", "bottom_right"}
txt = P.readme_text(scene, P.PW, P.PH, w_m, h_m, w_m / P.PW, far, ["park-city"], [], 0.0, "- x", {"a": 300.0})
assert "Blend radius cap not enabled" in txt and "NOT scored against SNOTEL" in txt
print("ok: portrait frame search, label layout (flip-left), synthetic portrait scene and layered outputs")
src = (Path(__file__).parent / "regional_portrait.py").read_text()
assert "bounds = (EDGE_PX, EDGE_PX, pw - EDGE_PX, ph - EDGE_PX)" not in src, "run_scene must lay out with the safe band, not the full frame"
assert src.count("safe_bounds(pw, ph)") >= 3

# the frame centre moves south by 50 css px: the same chips sit 150 px (50 css px) HIGHER, x unchanged
rec_t = [{**rs[5], "name": "A"}, {**rs[6], "name": "B"}]
base = P.plain_dots(rec_t, -111.8, 41.3, 15750.0)
P.CENTRE_SHIFT_SOUTH_CSS = 50.0
moved = P.plain_dots(rec_t, -111.8, 41.3, 15750.0)
P.CENTRE_SHIFT_SOUTH_CSS = 0.0
for (_, x0, y0, _), (_, x1, y1, _) in zip(base, moved):
    assert abs(x0 - x1) < 0.05 and abs((y0 - y1) - 150.0) < 1e-6, (y0, y1)
