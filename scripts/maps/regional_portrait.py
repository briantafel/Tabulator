#!/usr/bin/env python3
"""Portrait scenes (pilot, 2026-12-01): one scene's map in a PHONE-FULLSCREEN frame, aspect 402:874, rendered at 3x = 1206 x 2622 px,
as layered assets for Figma and, later, the app. Same data, same blend anchoring, same colour scale and same relief renderer as the
square scenes; only the frame changes.

  python3 regional_portrait.py OUTDIR --scene-facts scene-N-facts.json --region wasatch-p1

Frame rule (general, nothing set by hand per scene):
  * the frame is as NARROW as it can be (0.25 km steps) while every chip dot and its label sit fully inside, 16 css px (48 px) clear
    of the left, right, top and bottom edge, with no label touching another label, a dot, or the caption / day-label blocks;
  * the label ladder (regional_map.place_chips) puts a label right of its dot, flips it LEFT when it would run off the right edge,
    and only then moves it out on a leader line; the layout is deterministic and collision-free or the run fails;
  * height = width x 874/402, centred on the chips' bounding box (the snow is everywhere; the chips are what is read);
  * labels keep the square maps' look at phone scale: chip text 13 css px (39 px at 3x), contour numbers 29 css-px-equivalent
    (the square maps' 54 : 40 ratio), dot, line widths and legend scaled by the same factor.
The relief is a SQUARE render (one renderer) of the frame's height with its middle columns kept; the snow field is solved directly on
the portrait grid. Per day Dec 1..5 (running total, as the animation): day-MMDD-composite.png (relief + bands + contours + contour
numbers + chips, nothing else), -labels.png (transparent), -bands-contours.png (transparent, bands normal blend 85 %),
-bands-multiply.png (transparent, opaque ramp colours: set the Figma layer to Multiply at 85 % for the exact look), -vectors.svg
(bands, contours, contour numbers and chips; every label a real <text>). Plus relief.png, final-captioned.png (Dec 5 with the legend,
caption, scene name and day label), scene.gif, far-corner crops and scene.json. Same assertions as the square scenes: the last day's
field equals the static map (1e-6 in), the chips equal the blend, the solved scales stay within 0.5-2. Not scored against SNOTEL."""
from __future__ import annotations

import argparse
import io
import json
import math
import os
import sys
import time
import traceback
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
import regional_anchor as RA  # noqa: E402
import regional_anim as RN  # noqa: E402
import regional_map as RM  # noqa: E402

CSS_W, CSS_H, DPR = 402, 874, 3
PW, PH = CSS_W * DPR, CSS_H * DPR
KP = 39.0 / RM.SIZES["chip"]            # the square maps' sizes x KP: chip text is 13 css px at 3x
EDGE_PX = 16 * DPR                      # 16 css px clear of every edge
SAFE_TOP_CSS = 72                       # header + scene dots cover y < 72 css px of the 402x874 screen
SAFE_BOTTOM_CSS = 190                   # tabs 33 + card 120 + 15 margin + 22 breathing room: nothing below y = 874 - 190 = 684
SAFE_TOP_PX, SAFE_BOTTOM_PX = SAFE_TOP_CSS * DPR, SAFE_BOTTOM_CSS * DPR
STEP_M = 250.0
CENTRE_SHIFT_SOUTH_CSS = 0.0            # move the frame centre SOUTH by this many css px (content moves up on screen); set by --shift-south-css
FIXED_WIDTH_M = None                    # when set (--fixed-width-km) the width is not searched: it must fit, else the run fails
FONT = 'font-family="Inter, Helvetica, Arial, sans-serif"'
S = lambda v: v * KP  # noqa: E731


def box_wh(lon_c, lat_c, w_m, h_m):
    k = math.cos(math.radians(lat_c))
    return (lon_c - w_m / 2 / (111320 * k), lat_c - h_m / 2 / 111320, lon_c + w_m / 2 / (111320 * k), lat_c + h_m / 2 / 111320)


# ---------------------------------------------------------------- caption geometry (the labels keep out of it)
def caption_geometry(pw, ph):
    """(legend_top, sw_w, text_bottom): the legend swatches and caption block, bottom-left, ending EDGE_PX above the bottom edge."""
    n_lines = 4                                   # caption, running total, NBM + blend, pilot note
    h = S(26) + S(RM.SIZES["legend"]) * 0.95 + S(RM.SIZES["legend"]) * 1.35 + S(RM.SIZES["caption"]) * 1.35 + S(RM.SIZES["note"]) * 1.35 * (n_lines - 1)
    top = ph - EDGE_PX - h
    return top, S(120), ph - EDGE_PX


def safe_bounds(pw=PW, ph=PH):
    """Where every dot AND its whole label box must lie (px): 16 css px from left/right, below the header, above the bottom card."""
    return (EDGE_PX, SAFE_TOP_PX, pw - EDGE_PX, ph - SAFE_BOTTOM_PX)


def reserved_portrait(pw, ph, scene):
    """Boxes the labels keep out of: the scene name / day label (top left). The legend and caption sit in the bottom UI zone, outside the safe band."""
    out = []
    wname = 0.6 * S(RM.SCENE_FONT) * len(scene)
    wday = 0.62 * S(120) * 8
    out.append((0, 0, EDGE_PX + max(wname, wday, 0.58 * S(40) * 40) + 20, S(RM.DAY_DROP) + S(130) + S(56) * 2 + S(20)))
    return out


# ---------------------------------------------------------------- frame search
def label_text(r):
    return f'{r["name"]} {r["totalIn"]}"'


def dots_for(rec, ij_by_id, sc):
    """Final-day labels (the widest the day labels get), strongest first, at the chips' pixels (render px)."""
    order = sorted(range(len(rec)), key=lambda i: -rec[i]["totalIn"])
    return [(label_text(rec[i]), (ij_by_id[rec[i]["id"]][1] + 0.5) * sc, (ij_by_id[rec[i]["id"]][0] + 0.5) * sc, rec[i]) for i in order]


def try_layout(dots, scene, pw=PW, ph=PH):
    """True and the placement when every dot + label fits the portrait frame (see the module note)."""
    mk = S(RM.SIZES["marker"])
    res = reserved_portrait(pw, ph, scene)
    b0 = safe_bounds(pw, ph)
    for _, x, y, _ in dots:
        if not (b0[0] + mk <= x <= b0[2] - mk and b0[1] + mk <= y <= b0[3] - mk):
            return None
        if any(b[0] <= x + mk and x - mk <= b[2] and b[1] <= y + mk and y - mk <= b[3] for b in res):
            return None
    try:
        return RM.place_chips([(a, b, c) for a, b, c, _ in dots], pw, S(RM.SIZES["chip"]), res, bounds=b0, k=KP)
    except SystemExit:
        return None


def eff_lat(lat_c, w_m, pw=PW):
    """Frame centre latitude: the chips' centre moved south by CENTRE_SHIFT_SOUTH_CSS css px at this width."""
    return lat_c - CENTRE_SHIFT_SOUTH_CSS * DPR * (w_m / pw) / 111320.0


def plain_dots(rec, lon_c, lat_c, w_m, pw=PW, ph=PH):
    lat_c = eff_lat(lat_c, w_m, pw)
    mpp, k = w_m / pw, math.cos(math.radians(lat_c))
    order = sorted(range(len(rec)), key=lambda i: -rec[i]["totalIn"])
    return [(label_text(rec[i]), pw / 2 + (rec[i]["lon"] - lon_c) * 111320 * k / mpp, ph / 2 - (rec[i]["lat"] - lat_c) * 111320 / mpp, rec[i]) for i in order]


def frame_on_grid(dem_pack, rec, lon_c, lat_c, w_m, pw=PW, ph=PH):
    """The portrait frame of width w_m: its field grid (half the render px), terrain, and each chip's snapped pixel (as build_field)."""
    dem, lon0, lat1, res = dem_pack
    h_m = w_m * ph / pw
    lat_c = eff_lat(lat_c, w_m, pw)
    fbox = box_wh(lon_c, lat_c, w_m, h_m)
    sn_w, sn_h = pw // 2, ph // 2
    s_lat = fbox[3] - (np.arange(sn_h) + 0.5) * (fbox[3] - fbox[1]) / sn_h
    s_lon = fbox[0] + (np.arange(sn_w) + 0.5) * (fbox[2] - fbox[0]) / sn_w
    dem_f = RM.dem_at(dem, lon0, lat1, res, s_lat, s_lon)
    px_m = w_m / sn_w
    ij = {}
    for r in rec:
        i0 = int(np.clip((fbox[3] - r["lat"]) / (fbox[3] - fbox[1]) * sn_h, 0, sn_h - 1))
        j0 = int(np.clip((r["lon"] - fbox[0]) / (fbox[2] - fbox[0]) * sn_w, 0, sn_w - 1))
        i, j, _, _ = RA.snap_to_height(dem_f, (i0, j0), r["z_m"], px_m, RM.SNAP_RADIUS_M)
        ij[r["id"]] = (i, j)
    return fbox, h_m, dem_f, px_m, ij


def search_width(rec, scene, lon_c, lat_c, dem_pack=None, start_m=3000.0, stop_m=60000.0):
    """Smallest width (STEP_M steps) at which the layout works. Without a DEM: chips at their forecast points (a first estimate);
    with one: at their snapped pixels (the real thing)."""
    w = start_m
    while w <= stop_m:
        if dem_pack is None:
            ok = try_layout(plain_dots(rec, lon_c, lat_c, w), scene)
        else:
            _, _, _, px_m, ij = frame_on_grid(dem_pack, rec, lon_c, lat_c, w)
            ok = try_layout(dots_for(rec, ij, PW / (PW // 2)), scene)
        if ok:
            return w
        w += STEP_M
    raise SystemExit(f"portrait frame: no width up to {stop_m / 1000:.0f} km fits every chip and label; refusing")


# ---------------------------------------------------------------- drawing
def grp(name, body):
    return f'<g id="{name}">' + "".join(body) + "</g>"


def svg_doc(pw, ph, *parts):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{pw}" height="{ph}" viewBox="0 0 {pw} {ph}" {FONT}>' + "".join(parts) + "</svg>")


def png_of(svg, pw, ph):
    import cairosvg
    return Image.open(io.BytesIO(cairosvg.svg2png(bytestring=svg.encode(), output_width=pw, output_height=ph))).convert("RGBA")


def day_layers(F, rec_k, anchors, order_ids, extra_taken, boxes, pw, ph, scene, bounds, reserved):
    """SVG parts for one day. anchors: id -> placed row (fixed positions from the final-day layout). Returns (parts, chip records)."""
    sc = pw / F.shape[1]
    lines, fill = RM.contour_paths(F, sc, 1.2)
    ramp_for = {l: RM.RAMP[RM.band_color_index(l)] for l in RM.FIXED_LEVELS_IN}
    bands_plain = grp("bands", [f'<path id="band-{l}in" d="{d}" fill="{ramp_for[l]}" fill-rule="evenodd"/>' for l, d in fill if d])
    bands_svg = ('<g id="bands" style="mix-blend-mode:multiply" opacity="0.85">' + "".join(f'<path id="band-{l}in" d="{d}" fill="{ramp_for[l]}" fill-rule="evenodd"/>' for l, d in fill if d) + "</g>")
    contours = grp("contours", [f'<path id="contour-{l}in" d="{" ".join(ds)}" fill="none" stroke="{RM.LINE_BLUE}" stroke-opacity="0.75" '
                                f'stroke-width="{S(RM.SIZES["line"]):.2f}" stroke-linejoin="round"/>' for l, ds in lines if ds])
    by_id = {r["id"]: r for r in rec_k}
    chip_body, drawn = [], []
    for rid in order_ids:
        r = by_id[rid]
        _, x, y, tx, ty, anc, box, leader = anchors[rid]
        label = label_text(r)
        moved = math.hypot(tx - x, ty - y)
        body = []
        if leader:
            body.append(f'<path d="M{x:.1f},{y:.1f} L{tx:.1f},{ty:.1f}" stroke="#ffffff" stroke-width="{S(6.4):.1f}" stroke-linecap="round" fill="none"/>')
            body.append(f'<path d="M{x:.1f},{y:.1f} L{tx:.1f},{ty:.1f}" stroke="{RM.INK}" stroke-width="{S(3.2):.1f}" stroke-linecap="round" fill="none"/>')
        body.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{S(RM.SIZES["marker"]):.1f}" fill="#ffffff" stroke="{RM.INK}" stroke-width="{S(3):.1f}"/>')
        body.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{S(5):.1f}" fill="{RM.INK}"/>')
        body += RM.halo(tx, ty, label, f'{FONT} font-size="{S(RM.SIZES["chip"]):.1f}" font-weight="700" fill="{RM.INK}" text-anchor="{anc}" dominant-baseline="middle"', S(9))
        chip_body.append(f'<g id="chip-{rid}">' + "".join(body) + "</g>")
        drawn.append({"id": rid, "label": label, "int_in": r["totalIn"], "dot_px": [round(x, 1), round(y, 1)], "dot_css": [round(x / DPR, 1), round(y / DPR, 1)],
                      "text_anchor_px": [round(tx, 1), round(ty, 1)], "text_anchor": anc, "label_side": "left of the dot (flipped)" if anc == "end" else "right of the dot" if anc == "start" else "above/below the dot",
                      "label_moved_px": round(moved, 1), "leader": bool(leader), "label_box_px": [round(v, 1) for v in box]})
    chips = grp("resort-chips", chip_body)
    # contour numbers: on each level's longest stretches, clear of chips, leaders, the caption blocks, the edge and each other
    cf = S(RM.SIZES["contour"])
    taken, nums = list(boxes) + list(extra_taken) + list(reserved), []
    for level, ds in lines:
        for seg in sorted((RM.parse_path(d) for d in ds), key=len, reverse=True)[:3]:
            if len(seg) < 40:
                continue
            for frac in (0.5, 0.3, 0.7, 0.15, 0.85):
                x, y = seg[int(len(seg) * frac)]
                tw = 0.6 * cf * len(str(level)) + cf * 0.5
                b = (x - tw / 2, y - cf * 0.55, x + tw / 2, y + cf * 0.55)
                if bounds[0] < b[0] and b[2] < bounds[2] and bounds[1] < b[1] and b[3] < bounds[3] and not RM.overlaps(b, taken, 10 * KP):
                    taken.append(b)
                    nums += RM.halo(x, y, f'{level}"', f'{FONT} font-size="{cf:.1f}" font-weight="600" fill="{RM.LINE_BLUE}" text-anchor="middle" dominant-baseline="middle"', S(7))
                    break
    numbers = grp("contour-numbers", nums)
    return {"bands_plain": bands_plain, "bands_svg": bands_svg, "contours": contours, "numbers": numbers, "chips": chips, "levels": [l for l, _ in fill]}, drawn


def caption_parts(pw, ph, cap_lines, scene, day):
    top, sw_w, _ = caption_geometry(pw, ph)
    ramp_for = {l: RM.RAMP[RM.band_color_index(l)] for l in RM.FIXED_LEVELS_IN}
    x0, y0 = EDGE_PX, top
    leg = []
    for i, l in enumerate(RM.FIXED_LEVELS_IN):
        mult = [0.93 * (1 - 0.85 + 0.85 * int(ramp_for[l][j:j + 2], 16) / 255) for j in (1, 3, 5)]
        col = "#%02x%02x%02x" % tuple(int(255 * m) for m in mult)
        leg.append(f'<rect x="{x0 + i * sw_w:.1f}" y="{y0:.1f}" width="{sw_w:.1f}" height="{S(26):.1f}" fill="{col}" stroke="{RM.INK}" stroke-opacity="0.5" stroke-width="{S(1.5):.1f}"/>')
    ly = y0 + S(26) + S(RM.SIZES["legend"]) * 0.95
    for i, l in enumerate(RM.FIXED_LEVELS_IN):
        leg += RM.halo(x0 + (i + 0.5) * sw_w, ly, f'{l}"' + ("+" if i == len(RM.FIXED_LEVELS_IN) - 1 else ""),
                       f'{FONT} font-size="{S(RM.SIZES["legend"]):.1f}" font-weight="600" fill="{RM.INK}" text-anchor="middle" dominant-baseline="middle"', S(7))
    cy = ly + S(RM.SIZES["legend"]) * 1.35
    for text, size, wt in cap_lines:
        if 0.58 * S(size) * len(text) > pw - 2 * EDGE_PX:
            raise SystemExit(f"caption line too wide for the portrait frame: {text!r}")
        leg += RM.halo(x0, cy, text, f'{FONT} font-size="{S(size):.1f}" font-weight="{wt}" fill="{RM.INK}" dominant-baseline="middle"', S(7))
        cy += S(size) * 1.35
    t = RM.halo(EDGE_PX, S(RM.SCENE_FONT) * 1.15, scene, f'{FONT} font-size="{S(RM.SCENE_FONT):.1f}" font-weight="700" fill="{RM.INK}" dominant-baseline="auto"', S(9))
    dy0 = S(RM.DAY_DROP)
    t += RM.halo(EDGE_PX, S(130) + dy0, day[0], f'{FONT} font-size="{S(120):.1f}" font-weight="700" fill="{RM.INK}" dominant-baseline="auto"', S(12))
    for n_, t_ in enumerate(day[1:]):
        t += RM.halo(EDGE_PX + 4, S(130) + dy0 + S(56) * (n_ + 1), t_, f'{FONT} font-size="{S(40):.1f}" font-weight="600" fill="{RM.INK}" dominant-baseline="auto"', S(8))
    return grp("legend-and-caption", leg) + grp("scene-and-day", t)


def composite(relief, parts, pw, ph, extra=""):
    """relief x bands (multiply, 85 %) + contours + contour numbers + chips (+ legend/caption/title when extra)."""
    fa = np.asarray(png_of(svg_doc(pw, ph, parts["bands_plain"]), pw, ph)).astype("float32") / 255.0
    kk = 0.85 * fa[..., 3:4]
    comp = (relief.astype("float32") / 255.0 * (1 - kk + kk * fa[..., :3]) * 255).clip(0, 255).astype("uint8")
    over = png_of(svg_doc(pw, ph, parts["contours"], parts["numbers"], parts["chips"], extra), pw, ph)
    return Image.alpha_composite(Image.fromarray(comp).convert("RGBA"), over).convert("RGB")


# ---------------------------------------------------------------- the scene
def plan_frame(rec0, scene, region, pw=PW, ph=PH):
    """Width (searched, or FIXED_WIDTH_M), the DEM it is read from, the snapped chip pixels, and how far the DEM reaches past the frame."""
    lats, lons = [r["lat"] for r in rec0], [r["lon"] for r in rec0]
    lat_c, lon_c = (min(lats) + max(lats)) / 2, (min(lons) + max(lons)) / 2          # the chips' bounding box centre
    w_est = FIXED_WIDTH_M or search_width(rec0, scene, lon_c, lat_c)
    cover_w = w_est + 4000.0
    lat_cov = eff_lat(lat_c, cover_w, pw)
    cover = RM.box_for(lon_c, lat_cov, cover_w * ph / pw + 2 * RM.MARGIN_M)
    dem, lon0, lat1, res, dem_info = RM.load_dem(cover, lat_cov, lon_c, region + "-search")
    pack = (dem, lon0, lat1, res)
    if FIXED_WIDTH_M:
        w_m = FIXED_WIDTH_M
        _, _, _, _, ij0 = frame_on_grid(pack, rec0, lon_c, lat_c, w_m)
        if try_layout(dots_for(rec0, ij0, pw / (pw // 2)), scene) is None:
            raise SystemExit(f"the fixed width {w_m / 1000:.2f} km does not fit every dot and label in the safe band")
    else:
        w_m = search_width(rec0, scene, lon_c, lat_c, dem_pack=pack, start_m=max(3000.0, w_est - 3000.0), stop_m=cover_w)
    fbox, h_m, dem_f, px_m, ij = frame_on_grid(pack, rec0, lon_c, lat_c, w_m)
    k = math.cos(math.radians(lat_cov))
    margins_km = {"west": (fbox[0] - cover[0]) * 111320 * k / 1000, "east": (cover[2] - fbox[2]) * 111320 * k / 1000,
                  "south": (fbox[1] - cover[1]) * 111320 / 1000, "north": (cover[3] - fbox[3]) * 111320 / 1000}
    if min(margins_km.values()) < 1.0:
        raise SystemExit(f"the frame comes within {min(margins_km.values()):.2f} km of the edge of the terrain read: {margins_km}")
    centre_lat = (fbox[1] + fbox[3]) / 2
    return {"lat_c_chips": lat_c, "lon_c": lon_c, "lat_centre": centre_lat, "w_m": w_m, "h_m": h_m, "fbox": fbox, "dem_f": dem_f, "px_m": px_m, "ij": ij,
            "dem_info": dem_info, "w_est": w_est, "dem_margins_km": {k_: round(v, 2) for k_, v in margins_km.items()},
            "centre_shift_south_km": round((lat_c - centre_lat) * 111320 / 1000, 3), "cover_w": cover_w}


def far_stats(F, chip_ij, px_m):
    """How far each pixel is from the nearest chip (whole portrait frame; the coloured part on the final day)."""
    d_m = RA.distance_to_chips_m(F.shape, chip_ij, px_m)
    coloured = F >= RM.RM_FIRST
    ry, rx = np.unravel_index(int(np.argmax(d_m)), d_m.shape)
    sn_h, sn_w = d_m.shape
    return {"max_any_pixel_km": round(float(d_m.max()) / 1000, 2), "max_coloured_pixel_km_final_day": round(float(d_m[coloured].max()) / 1000, 2) if coloured.any() else None,
            "farthest_pixel_render_px": [int(rx * 2), int(ry * 2)], "mean_km": round(float(d_m.mean()) / 1000, 2),
            "corner_km": {n: round(float(d_m[j, i]) / 1000, 2) for n, (j, i) in {"top_left": (0, 0), "top_right": (0, sn_w - 1), "bottom_left": (sn_h - 1, 0), "bottom_right": (sn_h - 1, sn_w - 1)}.items()},
            "share_of_frame_over_5km": round(float((d_m > 5000).mean()), 3), "share_of_frame_over_10km": round(float((d_m > 10000).mean()), 3),
            "share_of_frame_over_20km": round(float((d_m > 20000).mean()), 3),
            "blend_radius_cap": "NOT enabled: the field is the anchored blend everywhere (Shepard weights over this scene's chips)"}


def readme_text(scene, pw, ph, w_m, h_m, mpp, far, flipped, leaders, diff, sizes, dot_y=None):
    return f"""# {scene}, portrait {pw} x {ph} px (402 x 874 css at 3x)

Visual pilot. **The terrain downscale is NOT scored against SNOTEL**; no accuracy claim. Blend + public NBM only; Snow-Forecast data is never read.

- Frame {w_m / 1000:.2f} x {h_m / 1000:.2f} km, {mpp:.2f} m per px ({mpp * DPR:.1f} m per css px), centred on the chips' bounding box.
- Farthest pixel from any chip: {far['max_any_pixel_km']} km (corners {far['corner_km']}); share of the frame over 10 km: {far['share_of_frame_over_10km']:.0%}, over 20 km: {far['share_of_frame_over_20km']:.0%}. Blend radius cap not enabled.
- Safe zones (css px on 402x874): top {SAFE_TOP_CSS} reserved (header + scene dots), bottom {SAFE_BOTTOM_CSS} reserved (tabs + card + margin), 16 left/right. Every dot and its whole label box lies in y {SAFE_TOP_CSS} to {CSS_H - SAFE_BOTTOM_CSS}; dot y (css): {dot_y}. Terrain and bands run full bleed behind the UI; `debug-safe-band.png` shows the band.
- Labels flipped left of their dot: {flipped or 'none'}; on a leader line: {leaders or 'none'}.
- Final frame equals the static map to {diff:.1e} in; chips equal the blend.
- `day-MMDD-composite.png` relief + bands + contours + numbers + chips, nothing else; `-labels.png`; `-bands-contours.png` (bands as 85 % normal blend);
  `-bands-multiply.png` (opaque ramp colours: Figma layer set to Multiply, 85 % opacity gives the exact composite look); `-vectors.svg` (bands, contours, numbers, chips; real text).
  `relief.png` no snow, no labels. `final-captioned.png` and `scene.gif` carry the legend, caption, scene name and day label. `far-corner-*.png`, `debug-safe-band.png`, `scene.json`.
- Fonts: Inter if installed (the Actions runner installs it), else a sans fallback.

{sizes}
"""


def run_scene(out, region, facts_path, pw=PW, ph=PH):
    t0 = time.time()
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    facts = json.loads(Path(facts_path).read_text())
    scene = facts["scene_name"]
    dates = facts["dates"]
    A, fc, bl, slr, blend_age_h = RM.load_inputs(facts)
    rec0, tz, start, end = RM.anchor_inputs(A, fc, bl, slr, facts["resorts"], facts)
    pl = plan_frame(rec0, scene, region, pw, ph)
    w_m, h_m, fbox, dem_f, px_m, ij, w_est, dem_info = pl["w_m"], pl["h_m"], pl["fbox"], pl["dem_f"], pl["px_m"], pl["ij"], pl["w_est"], pl["dem_info"]
    lon_c, lat_c = pl["lon_c"], pl["lat_centre"]
    mpp = w_m / pw
    RM.log(f"{scene}: portrait frame {w_m / 1000:.2f} x {h_m / 1000:.2f} km, {mpp:.2f} m per render px ({px_m:.2f} m per field px), estimate from points {w_est / 1000:.2f} km")
    chips, outside = RM.chips_in_frame(facts, fbox)
    if outside:
        raise SystemExit(f"resorts outside the portrait frame: {[r['name'] for r in outside]}")
    # 2. relief: a SQUARE render of the frame's height, middle columns kept
    fsq = RM.box_for(lon_c, lat_c, h_m)
    relief_sq, rinfo = RM.stage_relief(region, out, ph, facts, frame=(fsq, h_m))
    c0 = (ph - pw) // 2
    relief = np.ascontiguousarray(relief_sq[:, c0:c0 + pw])
    Image.fromarray(relief).save(out / "relief.png", optimize=True)
    # 3. per-day anchored fields on the portrait grid; the last must equal the static map
    wide = (fbox[0] - 0.16, fbox[1] - 0.12, fbox[2] + 0.16, fbox[3] + 0.12)
    samples, flats, nbm = RN.nbm_day_samples(A, tz, start, end, wide, dates)
    sig = max(1.0, 60.0 / px_m)
    frames = RN.build_frames(A, rec0, bl, slr, samples, dem_f, fbox, sig, px_m)
    Fs, _, chip_s, snaps_s, _, _, _ = RM.build_field(A, rec0, bl, slr, samples[-1], dem_f, fbox, sig, px_m)
    diff = RN.assert_final_equals_static(frames, Fs, chip_s, [r["totalIn"] for r in rec0])
    for fr in frames:
        if {rid: tuple(p) for rid, p in zip([r["id"] for r in rec0], fr["chip_ij"])} != {k: tuple(v) for k, v in ij.items()}:
            raise SystemExit("a day's chip pixel differs from the frame search's snapped pixel")
    RM.log(f"final frame == static map: max |field difference| {diff:.2e} in")
    last = frames[-1]
    # 4. distance to the nearest chip over the whole frame
    far = far_stats(last["F"], last["chip_ij"], px_m)
    sn_h, sn_w = last["F"].shape
    # 5. labels laid out once, from the final day's (widest) text; the same positions every day
    sc = pw / sn_w
    dots = dots_for(rec0, {rid: ij[rid] for rid in ij}, sc)
    reserved = reserved_portrait(pw, ph, scene)
    bounds = safe_bounds(pw, ph)          # chip labels AND contour numbers stay in the safe band
    placed, boxes = RM.place_chips([(a, b, c) for a, b, c, _ in dots], pw, S(RM.SIZES["chip"]), reserved, bounds=bounds, k=KP)
    anchors = {d[3]["id"]: p for d, p in zip(dots, placed)}
    order_ids = [d[3]["id"] for d in dots]
    taken_extra = []
    for rid in order_ids:
        _, x, y, tx, ty, anc, box, leader = anchors[rid]
        if leader:
            n_ = max(2, int(math.hypot(tx - x, ty - y) / 12))
            taken_extra += [(x + (tx - x) * q / n_ - 8, y + (ty - y) * q / n_ - 8, x + (tx - x) * q / n_ + 8, y + (ty - y) * q / n_ + 8) for q in range(n_ + 1)]
    # 6. per-day outputs
    day_rows, gif_frames, drawn_last = [], [], None
    for k, fr in enumerate(frames):
        parts, drawn = day_layers(fr["F"], fr["rec"], anchors, order_ids, taken_extra, boxes, pw, ph, scene, bounds, reserved)
        nm = f"{dates[k][5:7]}{dates[k][8:10]}"
        comp = composite(relief, parts, pw, ph)
        comp.save(out / f"day-{nm}-composite.png", optimize=True)
        png_of(svg_doc(pw, ph, parts["numbers"], parts["chips"]), pw, ph).save(out / f"day-{nm}-labels.png", optimize=True)
        png_of(svg_doc(pw, ph, '<g opacity="0.85">' + parts["bands_plain"] + "</g>", parts["contours"]), pw, ph).save(out / f"day-{nm}-bands-contours.png", optimize=True)
        png_of(svg_doc(pw, ph, parts["bands_plain"]), pw, ph).save(out / f"day-{nm}-bands-multiply.png", optimize=True)
        (out / f"day-{nm}-vectors.svg").write_text(svg_doc(pw, ph, parts["bands_svg"], parts["contours"], parts["numbers"], parts["chips"]))
        info_cap = RM.CAPTION_FLAT if flats[k] else RM.CAPTION
        run_t = ("Running total " + RM.fmt_window(dates[0], dates[k])) if k else "Snow on " + RM.fmt_window(dates[0], dates[0]).split("–")[0]
        cap_lines = [(info_cap, RM.SIZES["caption"], 700), (run_t, RM.SIZES["note"], 500),
                     (f'NBM {RM.fmt_cycle(nbm["nbm_cycle"])}  ·  Tabulator blend {RM.fmt_cycle(facts["issued"]["blendFetchedAt"])}', RM.SIZES["note"], 500),
                     ("Visual pilot. The terrain downscale is NOT yet scored against SNOTEL.", RM.SIZES["note"], 500)]
        cap = caption_parts(pw, ph, cap_lines, scene, RN.day_text(fr["rec"], k, dates))
        capped = composite(relief, parts, pw, ph, extra=cap)
        if k == len(frames) - 1:
            capped.save(out / "final-captioned.png", optimize=True)
            drawn_last = drawn
        gif_frames.append(capped.resize((pw // 2, ph // 2), Image.LANCZOS))
        day_rows.append({"date": dates[k], "contour_levels_drawn": parts["levels"], "under_colour_floor": fr["under_floor"], "not_terrain_adjusted": flats[k],
                         "chips": [{"id": r["id"], "name": r["name"], "running_chip_in": r["totalIn"], "running_in_exact": round(r["total_in"], 3), "running_cm": round(r["total_cm"], 2),
                                    "increment_in": round(r["inc_in"], 3), "field_at_chip_in": round(float(fr["F"][fr["chip_ij"][i]]), 3), "scale_a": round(float(fr["a"][i]), 3)}
                                   for i, r in enumerate(fr["rec"])]})
        RM.log(f"{dates[k]}: " + ", ".join(f'{r["name"]} {r["totalIn"]}"' for r in fr["rec"]))
    pal = [im.quantize(colors=128, method=Image.MEDIANCUT, dither=Image.FLOYDSTEINBERG) for im in gif_frames]
    dur = [500] * len(pal)
    dur[-1] += 2000
    pal[0].save(out / "scene.gif", save_all=True, append_images=pal[1:], duration=dur, loop=0, optimize=True, disposal=1)
    dbg = Image.open(out / f"day-{dates[-1][5:7]}{dates[-1][8:10]}-composite.png").convert("RGBA")
    shade = Image.new("RGBA", dbg.size, (0, 0, 0, 0))
    from PIL import ImageDraw
    dr = ImageDraw.Draw(shade)
    dr.rectangle((0, 0, pw, SAFE_TOP_PX), fill=(220, 0, 0, 110))
    dr.rectangle((0, ph - SAFE_BOTTOM_PX, pw, ph), fill=(220, 0, 0, 110))
    dr.rectangle((0, 0, EDGE_PX, ph), fill=(220, 0, 0, 70))
    dr.rectangle((pw - EDGE_PX, 0, pw, ph), fill=(220, 0, 0, 70))
    for c in drawn_last:
        dr.rectangle(tuple(c["label_box_px"]), outline=(0, 160, 0, 255), width=3)
    Image.alpha_composite(dbg, shade).convert("RGB").save(out / "debug-safe-band.png", optimize=True)
    # 7. the farthest corners, as they look (final day, no caption)
    final_comp = Image.open(out / f"day-{dates[-1][5:7]}{dates[-1][8:10]}-composite.png")
    for name, _ in sorted(far["corner_km"].items(), key=lambda kv: -kv[1])[:2]:
        x0 = 0 if "left" in name else pw - 600
        y0 = 0 if "top" in name else ph - 600
        final_comp.crop((x0, y0, x0 + 600, y0 + 600)).save(out / f"far-corner-{name}.png", optimize=True)
    info = {"region": region, "scene": scene, "render_px": [pw, ph], "css_px": [CSS_W, CSS_H], "dpr": DPR,
            "frame": {"width_km": round(w_m / 1000, 3), "height_km": round(h_m / 1000, 3), "width_m": round(w_m, 1), "height_m": round(h_m, 1),
                      "m_per_render_px": round(mpp, 3), "m_per_css_px": round(mpp * DPR, 2), "m_per_field_px": round(px_m, 3),
                      "bbox_lonlat_west_south_east_north": [round(v, 6) for v in fbox], "centre_lonlat": [round(lon_c, 6), round(lat_c, 6)], "centre_shift_south_css": CENTRE_SHIFT_SOUTH_CSS, "centre_shift_south_km": pl["centre_shift_south_km"], "dem_margins_km": pl["dem_margins_km"],
                      "centred_on": "the chips' bounding box (forecast points), not on the snow",
                      "rule": "narrowest width in 0.25 km steps with every chip, dot and label inside and 48 px (16 css px) clear of each edge, no label overlap; height = width x 874/402",
                      "width_from_forecast_points_km": round(w_est / 1000, 2)},
            "safe_zones_css_px": {"screen": [CSS_W, CSS_H], "top_reserved": SAFE_TOP_CSS, "bottom_reserved": SAFE_BOTTOM_CSS, "left_right_margin": 16,
                                  "dots_and_labels_must_lie_in_y": [SAFE_TOP_CSS, CSS_H - SAFE_BOTTOM_CSS], "dot_y_css": {c["id"]: c["dot_css"][1] for c in drawn_last},
                                  "label_box_y_css": {c["id"]: [round(c["label_box_px"][1] / DPR, 1), round(c["label_box_px"][3] / DPR, 1)] for c in drawn_last}},
            "sizes_at_3x_px": {"chip_text": round(S(RM.SIZES["chip"]), 1), "contour_number": round(S(RM.SIZES["contour"]), 1), "dot_radius": round(S(RM.SIZES["marker"]), 1),
                               "css_equivalent": {"chip_text": round(S(RM.SIZES["chip"]) / DPR, 1), "contour_number": round(S(RM.SIZES["contour"]) / DPR, 1)}},
            "distance_to_nearest_chip": far, "chips": drawn_last, "chip_snaps": last["snaps"], "days": day_rows,
            "verification": {"final_frame_vs_static_max_abs_in": diff, "limit_in": RN.FINAL_TOL_IN,
                             "max_abs_field_at_chip_minus_blend_in": round(float(np.abs(last["res"]).max()), 6), "scales_last_day": [round(float(x), 3) for x in last["a"]],
                             "scale_limits": list(RA.A_RANGE), "blend_diag": dict(RM.LAST_BLEND_DIAG)},
            "issued": {**facts["issued"], "nbm_cycle": nbm["nbm_cycle"], "nbm_age_h_at_render": nbm["nbm_age_h"], "blend_age_h_at_render": round(blend_age_h, 2),
                       "rendered_at": RM.utcnow().isoformat()},
            "dem": dem_info, "relief": {k_: rinfo["relief"][k_] for k_ in ("clipped_pct", "mesh_vertex_spacing_m")},
            "method": {"amount": "blend per-day snow, height profile summed over days <= k; no Snow-Forecast data", "pattern": "NBM 6 h blocks summed over local days <= k, terrain-downscaled",
                       "scored": "NO: not scored against SNOTEL; visual pilot"}, "seconds": round(time.time() - t0)}
    (out / "scene.json").write_text(json.dumps(info, indent=1, default=float))
    flipped = [c["id"] for c in drawn_last if c["text_anchor"] == "end"]
    leaders = [c["id"] for c in drawn_last if c["leader"]]
    sizes = "\n".join(f"- `{p.name}` {p.stat().st_size / 1e3:.0f} kB" for p in sorted(out.glob("*")) if p.suffix in (".png", ".svg", ".gif", ".json"))
    (out / "README.md").write_text(readme_text(scene, pw, ph, w_m, h_m, mpp, far, flipped, leaders, diff, sizes, {c['id']: c['dot_css'][1] for c in drawn_last}))
    RM.log(f"portrait scene done in {info['seconds']} s")
    return info


def geometry_only(out, region, facts_path, pw=PW, ph=PH):
    """Frame + dot + label geometry and the safe-band check alone: no Blender, no NBM, no relief. Prints the numbers, writes geometry.json,
    and fails loudly when a dot or label box lies outside the safe band or the frame leaves the DEM it was searched on."""
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    facts = json.loads(Path(facts_path).read_text())
    scene = facts["scene_name"]
    A, fc, bl, slr, _ = RM.load_inputs(facts)
    rec0, tz, start, end = RM.anchor_inputs(A, fc, bl, slr, facts["resorts"], facts)
    pl = plan_frame(rec0, scene, region, pw, ph)
    w_m, h_m, fbox, dem_f, px_m, ij = pl["w_m"], pl["h_m"], pl["fbox"], pl["dem_f"], pl["px_m"], pl["ij"]
    placed, _ = try_layout(dots_for(rec0, ij, pw / (pw // 2)), scene)
    b = safe_bounds(pw, ph)
    rows = []
    for p in placed:
        ok = b[0] <= p[6][0] and p[6][2] <= b[2] and b[1] <= p[6][1] and p[6][3] <= b[3] and b[1] <= p[2] <= b[3]
        rows.append({"label": p[0], "dot_css": [round(p[1] / DPR, 1), round(p[2] / DPR, 1)], "label_box_y_css": [round(p[6][1] / DPR, 1), round(p[6][3] / DPR, 1)],
                     "side": p[5], "leader": bool(p[7]), "inside_safe_band": bool(ok)})
        if not ok:
            raise SystemExit(f"outside the safe band: {rows[-1]}")
    d_m = RA.distance_to_chips_m(dem_f.shape, list(ij.values()), px_m)
    sh, sw = d_m.shape
    far = {"max_pixel_to_nearest_chip_km": round(float(d_m.max()) / 1000, 2), "corner_km": {n: round(float(d_m[j, i]) / 1000, 2) for n, (j, i) in {"TL": (0, 0), "TR": (0, sw - 1), "BL": (sh - 1, 0), "BR": (sh - 1, sw - 1)}.items()}}
    g = {"scene": scene, "dates": facts["dates"], "window_note": facts.get("windowNote"), "frame_on_dem": True, "centre_shift_south_css": CENTRE_SHIFT_SOUTH_CSS, "centre_shift_south_km": pl["centre_shift_south_km"], "dem_margins_km": pl["dem_margins_km"], **far, "width_km": round(w_m / 1000, 3), "height_km": round(h_m / 1000, 3), "m_per_px": round(w_m / pw, 3), "dem_cover_height_km": round(pl["cover_w"] * ph / pw / 1000, 2),
         "safe_band_css_y": [SAFE_TOP_CSS, CSS_H - SAFE_BOTTOM_CSS], "chips": rows}
    (out / "geometry.json").write_text(json.dumps(g, indent=1))
    print("GEOMETRY " + json.dumps(g))
    return g


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--scene-facts", required=True)
    ap.add_argument("--region", required=True)
    ap.add_argument("--geometry-only", action="store_true")
    ap.add_argument("--shift-south-css", type=float, default=0.0)
    ap.add_argument("--fixed-width-km", type=float, default=None)
    a = ap.parse_args()
    global CENTRE_SHIFT_SOUTH_CSS, FIXED_WIDTH_M
    CENTRE_SHIFT_SOUTH_CSS = a.shift_south_css
    FIXED_WIDTH_M = a.fixed_width_km * 1000.0 if a.fixed_width_km else None
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    try:
        (geometry_only if a.geometry_only else run_scene)(out, a.region, a.scene_facts)
    except BaseException as e:   # noqa: BLE001
        if isinstance(e, SystemExit) and e.code in (0, None):
            raise
        (out / "FAILED.txt").write_text(f"{type(e).__name__}: {e}\n\n{traceback.format_exc()}")
        for stale in list(out.glob("day-*")) + [out / "final-captioned.png", out / "scene.gif", out / "scene.json", out / "relief.png"]:
            Path(stale).unlink(missing_ok=True)
        print(f"FAILED: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
