"""Regional snowfall map PILOT (2026-12-01): the resort "Snow by terrain" look, for a whole region.

  python3 regional_map.py relief OUTDIR [--region wasatch-cottonwoods] [--px 3072]      (BLENDER required; cacheable)
  python3 regional_map.py snow   OUTDIR --facts facts.json [--region ...] [--px 3072]    (relief from OUTDIR/RELIEF_CACHE)
  python3 regional_map.py all    OUTDIR --facts facts.json ...
  python3 regional_map.py selftest OUTDIR                                              (synthetic world, no network, no Blender)

Two stages, kept apart on purpose:
  relief  plaster Blender render of the region's square frame. Depends only on the terrain, the frame and the render
          recipe (terrain_pilot.relief_fp), never on the forecast, so it is rendered once and reused (RELIEF_CACHE).
  snow    the forecast overlay composited on that relief: anchored snow field, fixed-scale bands and lines, resort chips,
          legend, caption. This is what is redone for every new run.

Look = the resort maps (terrain_pilot.py): white plaster at 2.0x vertical exaggeration, one blue ramp (multiply, 0.85),
colour only where snow >= the scale's first step, halo text, no run network. FIXED scale for every regional map
(FIXED_LEVELS_IN, 2..32 in), never stretched per region.
Snow = NBM 2.5 km over the sheet's days, terrain-downscaled (sketch.downscale), anchored to the Tabulator blend's resort
totals (regional_anchor.py: the blend's own snow at each height x NBM's local pattern, solved to be exact at the chips).
Blend and public NBM only. Snow-Forecast data is never read.

NOT SCORED: the terrain downscale has not been verified against SNOTEL. This is a visual pilot, not an accuracy claim.
Failures are loud: FAILED.txt, non-zero exit, no PNG.
"""
from __future__ import annotations

import argparse
import base64
import io
import json
import math
import os
import re
import sys
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter, map_coordinates

sys.path.insert(0, os.path.dirname(__file__))
import regional_anchor as RA  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
FT = 3.28084
CM_PER_IN = 2.54

# ---- look / judgment constants (all in one place) --------------------------------------------------------------------
FIXED_LEVELS_IN = [2, 4, 8, 12, 18, 24, 32]      # band edges, inches; ramp colour k starts at FIXED_LEVELS_IN[k]. Same for every region.
RAMP = ["#c9dcf2", "#9fc0ea", "#6f9fe0", "#3f7bd6", "#1d5ccc", "#0d3fb0", "#06268a"]   # = terrain_pilot.RAMP
INK = "#2b2f33"
LINE_BLUE = "#0d3fb0"
EXAG = 2.0
FRAME_PAD = 1.025               # frame side = the bbox's longer side x this
MARGIN_M = 1500.0               # heightmap context beyond the frame
SNAP_RADIUS_M = 2000.0          # a chip may move this far from its forecast point to sit at the blend's own height
NBM_MAX_AGE_H = 30.0            # NBM cycle older than this: fail (cycles come every 6-12 h)
BLEND_MAX_AGE_H = 36.0          # = src/lib/ours.js MAX_AGE_H
CAPTION = "NOAA NBM • Tabulator terrain-adjusted"
CAPTION_FLAT = "NOAA NBM • not terrain-adjusted"
SIZES = dict(chip=54, contour=40, legend=38, caption=38, note=30, line=3.2, marker=14)   # px at 3072 wide; scaled by px/3072


def log(*a):
    print(*a, flush=True)


def regions():
    return json.loads((Path(__file__).with_name("regional-regions.json")).read_text())


def utcnow():
    return datetime.now(timezone.utc)


# ---------------------------------------------------------------- geometry
def frame_for(bbox):
    """Square frame (W, S, E, N) around the bbox: side = longer side x FRAME_PAD, centred. Returns (fbox, side_m)."""
    W, S, E, N = bbox
    lat_c, lon_c = (S + N) / 2, (W + E) / 2
    k = math.cos(math.radians(lat_c))
    side_m = max((N - S) * 111320.0, (E - W) * 111320.0 * k) * FRAME_PAD
    return box_for(lon_c, lat_c, side_m), side_m


def box_for(lon_c, lat_c, side_m):
    k = math.cos(math.radians(lat_c))
    return (lon_c - side_m / 2 / (111320 * k), lat_c - side_m / 2 / 111320, lon_c + side_m / 2 / (111320 * k), lat_c + side_m / 2 / 111320)


def dem_at(dem, lon0, lat1, res, lats, lons):
    """Native DEM -> a (len(lats), len(lons)) grid, bilinear (the native DEM is finer than the grid)."""
    rows = ((lat1 - lats) / res - 0.5).astype("float32")
    cols = ((lons - lon0) / res - 0.5).astype("float32")
    r = np.broadcast_to(rows[:, None], (len(lats), len(lons)))
    c = np.broadcast_to(cols[None, :], (len(lats), len(lons)))
    return map_coordinates(dem, [r, c], order=1, mode="nearest").astype("float64")


# ---------------------------------------------------------------- stage 1: relief (cacheable)
def stage_relief(region, out, px):
    import terrain_pilot as tp
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    cfg = regions()[region]
    fbox, side_m = frame_for(cfg["bbox"])
    lat_c, lon_c = (fbox[1] + fbox[3]) / 2, (fbox[0] + fbox[2]) / 2
    region_m = side_m + 2 * MARGIN_M
    rbox = box_for(lon_c, lat_c, region_m)
    m_px = side_m / px
    t0 = time.time()
    dem, lon0, lat1, res, dem_info = tp.load_dem_native(rbox, lat_c, lon_c, fine=False, rid=region)
    hn = int(round(px * region_m / side_m))
    hlat = rbox[3] - (np.arange(hn) + 0.5) * (rbox[3] - rbox[1]) / hn
    hlon = rbox[0] + (np.arange(hn) + 0.5) * (rbox[2] - rbox[0]) / hn
    z = dem_at(dem, lon0, lat1, res, hlat, hlon)
    if not np.isfinite(z).all():
        raise SystemExit("relief: terrain has missing values; refusing")
    zmin, zmax = float(z.min()), float(z.max())
    h16 = np.round((z - zmin) / (zmax - zmin) * 65535).astype("uint16")
    hm_png = out / f"{region}-heightmap16.png"
    Image.fromarray(h16).save(hm_png, optimize=False)
    meta = {"id": region, "region_m": region_m, "frame_m": side_m, "px": px, "z_min": zmin, "z_max": zmax, "exag": EXAG,
            "light": tp.LIGHTS, "exposure": tp.EXPOSURE, "samples": int(os.environ.get("SAMPLES", "48")),
            # grain and bump sized per rendered pixel, as the resort maps do (noise ~0.2 px, bump 0.0005 km per 1.7 m px)
            "noise_scale": 5.0 / (m_px / 1000.0), "bump_distance": 0.0005 * m_px / 1.7,
            "mesh_base": 256, "render_levels": 3, "viewport_levels": 1, "levels": tp.LEVELS, "tiles": 2 if px >= 2048 else 1}
    fp = tp.relief_fp(h16, meta)
    got = tp.relief_from_cache(region, fp, h16, px, meta)
    if got:
        relief, st, bl = got
        bl.setdefault("blender_wall_s", 0)
    else:
        bl = tp.run_blender(hm_png, meta, out / region)
        relief, st = tp.level(tp.stitch(out / region, px))
    log(f"relief levels: clipped {st['clipped_pct']:.3f}%, darkest 1% at {st['darkest1pct_grey_pct']:.1f}% grey, median {st['median_value']:.0f}")
    buf = io.BytesIO(); Image.fromarray(relief).save(buf, "PNG", optimize=True)
    tp.relief_to_cache(region, fp, buf.getvalue(), st, bl)
    (out / f"{region}-relief.png").write_bytes(buf.getvalue())
    info = {"fp": fp, "frame_bbox_lonlat": [round(v, 6) for v in fbox], "frame_km": round(side_m / 1000, 3), "px": px,
            "m_per_px": round(m_px, 2), "dem": dem_info, "relief": {**st, "exaggeration": EXAG, "exposure": tp.EXPOSURE,
            "heightmap_px": hn, "mesh_vertex_spacing_m": round(region_m / (meta["mesh_base"] * 2 ** meta["render_levels"]), 2)},
            "blender": bl, "reused": bl.get("reused"), "relief_s": round(time.time() - t0)}
    (out / f"{region}-relief.json").write_text(json.dumps(info, indent=1, default=float))
    return relief, info


# ---------------------------------------------------------------- stage 2: the forecast inputs
def load_inputs(facts):
    """Everything from the blend and the sheet's days, re-derived independently of the facts script and checked against it."""
    import anchor as A
    pub = Path(os.environ.get("ANCHOR_PUBLIC", ROOT / "public"))
    fc = json.loads((pub / "forecast.json").read_text())
    bl = json.loads((pub / "blend-forecast.json").read_text())
    slr = json.loads((pub / "slr.json").read_text())
    t = datetime.fromisoformat(str(bl.get("fetchedAt") or bl.get("generatedAt")).replace("Z", "+00:00"))
    age_h = (utcnow() - t).total_seconds() / 3600
    if age_h > BLEND_MAX_AGE_H:
        raise SystemExit(f"the blend is {age_h:.1f} h old (limit {BLEND_MAX_AGE_H:.0f} h): not drawing a map")
    if bl.get("generatedAt") != facts["issued"]["blendGeneratedAt"]:
        raise SystemExit(f"facts were made from blend {facts['issued']['blendGeneratedAt']}, the blend file is {bl.get('generatedAt')}")
    return A, fc, bl, slr, age_h


def chips_in_frame(facts, fbox):
    inside, outside = [], []
    for r in facts["resorts"]:
        (inside if fbox[0] <= r["lon"] <= fbox[2] and fbox[1] <= r["lat"] <= fbox[3] else outside).append(r)
    if not inside:
        raise SystemExit("no resort of this region lies inside the frame")
    return inside, outside


def anchor_inputs(A, fc, bl, slr, chips, facts):
    """Per chip: the sheet's dates and blend total re-derived with anchor.py, and checked against the facts file."""
    from datetime import datetime as dt
    from zoneinfo import ZoneInfo
    tzs = {r["tz"] for r in chips}
    if len(tzs) != 1:
        raise SystemExit(f"resorts in more than one time zone {tzs}: one NBM window cannot serve them")
    tz = tzs.pop()
    today = dt.now(ZoneInfo(tz)).date()
    rec = []
    for r in chips:
        dates = A.sheet_dates(fc, r["id"], today)
        if dates != facts["dates"] or dates != r["dates"]:
            raise SystemExit(f"{r['id']}: the sheet's days {dates} differ from the read-out window {facts['dates']}")
        cm = A.blend_total_cm(bl, r["id"], dates)
        if abs(cm - r["totalCm"]) > 0.01:
            raise SystemExit(f"{r['id']}: blend total {cm} cm != facts {r['totalCm']} cm")
        want_in = int(math.floor(cm / CM_PER_IN + 0.5))
        if want_in != r["totalIn"]:
            raise SystemExit(f"{r['id']}: chip {r['totalIn']} in != round(blend {cm} cm)")
        rec.append({**r, "dates": dates, "total_cm": cm, "total_in": cm / CM_PER_IN, "z_m": A.mid_elevation_m(fc, r["id"])})
    start, end = A.window_utc(rec[0]["dates"], tz)
    return rec, tz, start, end


def nbm_pattern(A, tz, start, end, wide, W_PX_):
    """NBM's snow over the window as the terrain-downscaled sampler (terrain_pilot machinery, one total for the window)."""
    import terrain_pilot as tp
    import sketch as sk
    tp.set_box(wide, W_PX_)
    run, lat, lon, total, blocks = sk.latest_nbm_snow(leads_for=lambda cycle: A.nbm_leads(cycle, start, end))
    age_h = (utcnow() - run).total_seconds() / 3600
    if age_h > NBM_MAX_AGE_H:
        raise SystemExit(f"the newest usable NBM cycle ({run:%Y-%m-%d %HZ}) is {age_h:.1f} h old (limit {NBM_MAX_AGE_H:.0f} h): not drawing a map")
    to_in = sk.nbm_interp(lat, lon)
    tin = to_in(total)
    dem_w = tp.dem_wide(wide, sk.W_PX, sk.H_PX, rid="regional")
    fine_w, grad_w = sk.downscale(dem_w, lat, lon, total, to_in)
    info = {"caption": CAPTION}
    grad_w = tp._usable_grad(grad_w, info)
    if "terrain_adjusted" in info:
        info["caption"] = CAPTION_FLAT
    sample = tp._sampler(fine_w, grad_w, dem_w, wide)
    log(f"NBM {run:%Y-%m-%d %HZ} ({age_h:.1f} h old), {len(blocks)} blocks over the window; box max {float(tin.max()):.1f} in")
    return sample, {"nbm_cycle": run.isoformat(), "nbm_age_h": round(age_h, 1), "blocks": [b[0] for b in blocks],
                    "nbm_box_max_in": round(float(tin.max()), 2), "caption": info["caption"],
                    "terrain_adjusted": info.get("terrain_adjusted", True)}


# ---------------------------------------------------------------- the anchored field (pure given its inputs)
def build_field(A, rec, bl, slr, sample, dem_f, fbox, sig_px, px_m, check_range=True):
    sn_h, sn_w = dem_f.shape
    s_lat = fbox[3] - (np.arange(sn_h) + 0.5) * (fbox[3] - fbox[1]) / sn_h
    s_lon = fbox[0] + (np.arange(sn_w) + 0.5) * (fbox[2] - fbox[0]) / sn_w
    LA, LO = np.meshgrid(s_lat, s_lon, indexing="ij")
    N = gaussian_filter(sample(LA, LO, dem_f), sig_px)
    H_kft = dem_f * FT / 1000.0
    Fs, prof_rec, chip_ij, snaps = [], [], [], []
    for r in rec:
        hs_m = A.profile_heights(float(dem_f.min()), float(dem_f.max()), r["z_m"])
        prof = A.height_profile(bl, r["id"], r["dates"], slr, r["z_m"], hs_m)
        hs_kft = [h * FT / 1000.0 for h in hs_m]
        S_in = np.sum([prof[d] for d in r["dates"]], axis=0) / CM_PER_IN
        at_mid = float(np.interp(r["z_m"] * FT / 1000.0, hs_kft, S_in))
        if abs(at_mid - r["total_in"]) > 0.01:
            raise SystemExit(f"{r['id']}: height profile at the blend's height is {at_mid:.3f} in, blend {r['total_in']:.3f} in; refusing")
        n_line = sample(np.full_like(dem_f, r["lat"]), np.full_like(dem_f, r["lon"]), dem_f)     # NBM's own line at the blend point
        Fs.append(RA.local_field(A.interp_profile(hs_kft, S_in, H_kft), N, n_line))
        prof_rec.append({"id": r["id"], "profile_in": [round(float(S_in.min()), 2), round(float(S_in.max()), 2)], "at_blend_height_in": round(at_mid, 3)})
        i0 = int(np.clip((fbox[3] - r["lat"]) / (fbox[3] - fbox[1]) * sn_h, 0, sn_h - 1))
        j0 = int(np.clip((r["lon"] - fbox[0]) / (fbox[2] - fbox[0]) * sn_w, 0, sn_w - 1))
        i, j, z_here, d = RA.snap_to_height(dem_f, (i0, j0), r["z_m"], px_m, SNAP_RADIUS_M)
        chip_ij.append((i, j))
        snaps.append({"id": r["id"], "moved_m": round(d), "terrain_height_m": round(z_here), "blend_height_m": round(r["z_m"])})
    if len(set(chip_ij)) != len(chip_ij):
        raise SystemExit(f"two chips snapped to one pixel: {chip_ij}")
    Y, X = np.mgrid[0:sn_h, 0:sn_w] * px_m
    W_ = RA.shepard_weights([(j * px_m, i * px_m) for i, j in chip_ij], X, Y)
    totals = np.array([r["total_in"] for r in rec])
    F, a, res = RA.anchored_field(Fs, W_, totals, chip_ij, check_range=check_range)
    if not np.isfinite(F).all():
        raise SystemExit("anchored field has missing values")
    return F, N, chip_ij, snaps, prof_rec, a, res


# ---------------------------------------------------------------- drawing
def band_color_index(level):
    return FIXED_LEVELS_IN.index(level)


def contour_paths(F, scale, sigma):
    """(lines, fill) at the FIXED levels only: lines [(level, ['M x,y L ...'])], fill [(level, 'M ... Z ...')] in frame px.
    Fill colour is chosen by the level's value, never by its position in a stretched list."""
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    sm = gaussian_filter(F, sigma) if sigma else F
    lv = [l for l in FIXED_LEVELS_IN if l < sm.max()]
    fig = plt.figure()
    ax = fig.add_axes([0, 0, 1, 1])
    lines, fill = [], []

    def fmt(seg):
        return "M" + " L".join(f"{(x + 0.5) * scale:.1f},{(y + 0.5) * scale:.1f}" for x, y in seg)
    if lv:
        cs = ax.contour(sm, levels=lv)
        for level_, segs in zip(cs.levels, cs.allsegs):
            lines.append((int(level_), [fmt(s) for s in segs if len(s) >= 12]))
        csf = ax.contourf(sm, levels=lv + [1e6])
        for i, level_ in enumerate(lv):
            fill.append((level_, " ".join(fmt(p) + " Z" for p in csf.get_paths()[i].to_polygons(closed_only=True) if len(p) >= 4)))
    plt.close(fig)
    return lines, fill


def parse_path(d):
    return [tuple(map(float, q.strip("ML Z").split(","))) for q in d.replace(" Z", "").split(" L") if "," in q]


def halo(x, y, txt, attrs, sw):
    bare = re.sub(r'\s*fill="[^"]*"', "", attrs)
    return [f'<text x="{x:.1f}" y="{y:.1f}" {bare} fill="#ffffff" stroke="#ffffff" stroke-width="{sw:.1f}" stroke-linejoin="round">{txt}</text>',
            f'<text x="{x:.1f}" y="{y:.1f}" {attrs}>{txt}</text>']


def overlaps(b, boxes, pad=6):
    return any(not (b[2] + pad < o[0] or b[0] - pad > o[2] or b[3] + pad < o[1] or b[1] - pad > o[3]) for o in boxes)


def place_chips(chips_px, px, fs):
    """chips_px [(label, x, y)] -> [(label, x, y, tx, ty, anchor, box)]: text beside its marker, the first free spot of a
    ladder of offsets (leader line when it had to move away). Strongest chip first (caller sorts)."""
    mk = SIZES["marker"] * px / 3072
    boxes = [(x - mk - 4, y - mk - 4, x + mk + 4, y + mk + 4) for _, x, y in chips_px]
    out = []
    for label, x, y in chips_px:
        w, h = 0.60 * fs * len(label), fs * 1.05
        cands = []
        for r in (1.7, 3.2, 5.0, 7.2):
            d = r * mk
            cands += [(d, 0, "start"), (-d, 0, "end"), (d * 0.9, -d * 0.9, "start"), (-d * 0.9, -d * 0.9, "end"),
                      (d * 0.9, d * 0.9, "start"), (-d * 0.9, d * 0.9, "end"), (0, -d - h * 0.4, "middle"), (0, d + h * 0.9, "middle")]
        pick = None
        for dx, dy, anc in cands:
            tx, ty = x + dx, y + dy
            x0 = tx if anc == "start" else tx - w if anc == "end" else tx - w / 2
            box = (x0, ty - h * 0.55, x0 + w, ty + h * 0.45)
            if box[0] < 8 or box[2] > px - 8 or box[1] < 8 or box[3] > px - 8:
                continue
            if overlaps(box, boxes):
                continue
            pick = (tx, ty, anc, box, math.hypot(dx, dy) > 2.4 * mk)
            break
        if pick is None:
            raise SystemExit(f"no free place for the chip '{label}': refusing to draw overlapping labels")
        boxes.append(pick[3])
        out.append((label, x, y, *pick))
    return out, boxes


def compose(out, region, relief, F, fbox, side_m, chip_ij, rec, facts, snow_info, extra, px, selftest=False,
            svg=True, window_text=None, day=None):
    """relief (px, px, 3) + the anchored field F -> layered SVG, vectors SVG (svg=True). Returns (drawn chips, final PIL image);
    the caller saves the picture. window_text / day: the animation's per-frame caption and day label ((big, small) text)."""
    import cairosvg
    sn = F.shape[0]
    sc = px / sn
    k = px / 3072.0
    s = lambda v: v * k  # noqa: E731
    lines, fill = contour_paths(F, sc, 1.2)
    log(f"contour levels drawn: {[l for l, _ in fill]}")
    ramp_for = {l: RAMP[band_color_index(l)] for l in FIXED_LEVELS_IN}
    head = ('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
            'xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" '
            f'width="{px}" height="{px}" viewBox="0 0 {px} {px}" font-family="Inter, Helvetica, Arial, sans-serif">')

    def layer(name, body):
        return [f'<g id="{name}" inkscape:groupmode="layer" inkscape:label="{name}">'] + body + ["</g>"]
    fill_layer = layer("snow fill (multiply, fixed 2-32 in scale)", ['<g style="mix-blend-mode:multiply" opacity="0.85">'] + [
        f'<path d="{d}" fill="{ramp_for[l]}" fill-rule="evenodd"/>' for l, d in fill if d] + ["</g>"])
    over = layer("snow lines", [f'<path d="{" ".join(ds)}" fill="none" stroke="{LINE_BLUE}" stroke-opacity="0.75" stroke-width="{s(SIZES["line"]):.2f}" '
                                f'stroke-linejoin="round"/>' for l, ds in lines if ds])
    # chips first (so contour labels avoid them)
    chips_px = []
    order = sorted(range(len(rec)), key=lambda i: -rec[i]["totalIn"])
    for i in order:
        r = rec[i]; ci, cj = chip_ij[i]
        chips_px.append((f'{r["name"]} {r["totalIn"]}"', (cj + 0.5) * sc, (ci + 0.5) * sc, r))
    fs = s(SIZES["chip"])
    placed, boxes = place_chips([(a, b, c) for a, b, c, _ in chips_px], px, fs)
    chip_body, drawn = [], []
    for (label, x, y, tx, ty, anc, box, leader), (_, _, _, r) in zip(placed, chips_px):
        if leader:
            chip_body.append(f'<path d="M{x:.1f},{y:.1f} L{tx:.1f},{ty:.1f}" stroke="{INK}" stroke-width="{s(2):.1f}" fill="none"/>')
        chip_body.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{s(SIZES["marker"]):.1f}" fill="#ffffff" stroke="{INK}" stroke-width="{s(3):.1f}"/>')
        chip_body.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{s(5):.1f}" fill="{INK}"/>')
        chip_body += halo(tx, ty, label,
                          f'font-size="{fs:.1f}" font-weight="700" fill="{INK}" text-anchor="{anc}" dominant-baseline="middle"', s(9))
        drawn.append({"id": r["id"], "label": label, "int_in": r["totalIn"]})
    # contour labels: one or two per fixed level, on its longest stretches, away from chips and each other
    lab_body, taken = [], list(boxes)
    cf = s(SIZES["contour"])
    for level, ds in lines:
        segs = sorted((parse_path(d) for d in ds), key=len, reverse=True)[:2]
        for seg in segs:
            if len(seg) < 40:
                continue
            for frac in (0.5, 0.3, 0.7):
                x, y = seg[int(len(seg) * frac)]
                tw = 0.6 * cf * len(str(level)) + cf * 0.5
                b = (x - tw / 2, y - cf * 0.55, x + tw / 2, y + cf * 0.55)
                if 20 < x < px - 20 and 20 < y < px - 20 and not overlaps(b, taken, 10):
                    taken.append(b)
                    lab_body += halo(x, y, f'{level}"', f'font-size="{cf:.1f}" font-weight="600" fill="{LINE_BLUE}" text-anchor="middle" dominant-baseline="middle"', s(7))
                    break
    over += layer("contour labels", lab_body)
    over += layer("resort chips", chip_body)
    # legend + caption, bottom-left
    sw_w, x0, y0 = s(120), s(60), px - s(60) - s(30) * 1.6 - s(SIZES["note"]) * 3.4 - s(SIZES["caption"]) * 1.3 - s(SIZES["legend"]) * 2.0
    leg = [f'<g>']
    for i, l in enumerate(FIXED_LEVELS_IN):
        mult = [0.93 * (1 - 0.85 + 0.85 * int(ramp_for[l][j:j + 2], 16) / 255) for j in (1, 3, 5)]
        col = "#%02x%02x%02x" % tuple(int(255 * m) for m in mult)
        xx = x0 + i * sw_w
        leg.append(f'<rect x="{xx:.1f}" y="{y0:.1f}" width="{sw_w:.1f}" height="{s(26):.1f}" fill="{col}" stroke="{INK}" stroke-opacity="0.5" stroke-width="{s(1.5):.1f}"/>')
    leg.append("</g>")
    ly = y0 + s(26) + s(SIZES["legend"]) * 0.95
    for i, l in enumerate(FIXED_LEVELS_IN):
        lab = f'{l}"' + ("+" if i == len(FIXED_LEVELS_IN) - 1 else "")
        leg += halo(x0 + i * sw_w, ly, lab, f'font-size="{s(SIZES["legend"]):.1f}" font-weight="600" fill="{INK}" text-anchor="middle" dominant-baseline="middle"', s(7))
    d0, d1 = facts["window"]["from"], facts["window"]["to"]
    cy = ly + s(SIZES["legend"]) * 1.35
    cap_lines = [(snow_info["caption"], SIZES["caption"], 700, 0.95),
                 (f'{window_text or "Snow over " + fmt_window(d0, d1)}  ·  NBM {fmt_cycle(snow_info["nbm_cycle"])}  ·  Tabulator blend {fmt_cycle(facts["issued"]["blendFetchedAt"])}', SIZES["note"], 500, 0.85),
                 ("Visual pilot. The terrain downscale is NOT yet scored against SNOTEL.", SIZES["note"], 500, 0.85)]
    if selftest:
        cap_lines.append(("SELFTEST: synthetic terrain and numbers, not a forecast", SIZES["note"], 700, 1.0))
    for text, size, wt, op in cap_lines:
        leg += halo(x0, cy, text, f'font-size="{s(size):.1f}" font-weight="{wt}" fill="{INK}" dominant-baseline="middle"', s(7))
        cy += s(size) * 1.35
    over += layer("legend and caption", leg)
    if day:
        dl = []
        dl += halo(s(60), s(130), day[0], f'font-size="{s(120):.1f}" font-weight="700" fill="{INK}" dominant-baseline="auto"', s(12))
        for n_, t_ in enumerate(day[1:]):
            dl += halo(s(64), s(130) + s(56) * (n_ + 1), t_, f'font-size="{s(40):.1f}" font-weight="600" fill="{INK}" dominant-baseline="auto"', s(8))
        over += layer("day label", dl)

    rbuf = io.BytesIO(); Image.fromarray(relief).save(rbuf, "PNG", optimize=True)
    b64 = base64.b64encode(rbuf.getvalue()).decode()
    img_layer = layer("relief (raster)", [f'<image width="{px}" height="{px}" xlink:href="data:image/png;base64,{b64}"/>'])
    if svg:
        (out / f"{region}.svg").write_text("\n".join([head] + img_layer + fill_layer + over + ["</svg>"]))
        (out / f"{region}-vectors.svg").write_text("\n".join([head] + fill_layer + over + ["</svg>"]))
    fpng = cairosvg.svg2png(bytestring="\n".join([head] + fill_layer + ["</svg>"]).encode(), output_width=px, output_height=px)
    Fa = np.asarray(Image.open(io.BytesIO(fpng)).convert("RGBA")).astype("float32") / 255.0
    kk = 0.85 * Fa[..., 3:4]
    comp = (relief.astype("float32") / 255.0 * (1 - kk + kk * Fa[..., :3]) * 255).clip(0, 255).astype("uint8")
    vpng = cairosvg.svg2png(bytestring="\n".join([head] + over + ["</svg>"]).encode(), output_width=px, output_height=px)
    final = Image.alpha_composite(Image.fromarray(comp).convert("RGBA"), Image.open(io.BytesIO(vpng)).convert("RGBA")).convert("RGB")
    return drawn, final


def fmt_cycle(iso):
    t = datetime.fromisoformat(str(iso).replace("Z", "+00:00")).astimezone(timezone.utc)
    return f"{t:%b} {t.day} {t:%H:%M}Z"


def fmt_window(a, b):
    da, db = datetime.fromisoformat(a), datetime.fromisoformat(b)
    return f"{da:%b} {da.day}–{db.day}" if da.month == db.month else f"{da:%b} {da.day} – {db:%b} {db.day}"


# ---------------------------------------------------------------- stage 2 driver
def stage_snow(region, out, facts, relief, px):
    t0 = time.time()
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    cfg = regions()[region]
    fbox, side_m = frame_for(cfg["bbox"])
    A, fc, bl, slr, blend_age_h = load_inputs(facts)
    chips, outside = chips_in_frame(facts, fbox)
    rec, tz, start, end = anchor_inputs(A, fc, bl, slr, chips, facts)
    log(f"chips on the map: {[(r['name'], r['totalIn']) for r in rec]}; paragraph quotes but not mapped: {[r['name'] for r in outside]}")
    wide = (fbox[0] - 0.16, fbox[1] - 0.12, fbox[2] + 0.16, fbox[3] + 0.12)
    sample, nbm = nbm_pattern(A, tz, start, end, wide, 1400)
    import terrain_pilot as tp
    lat_c, lon_c = (fbox[1] + fbox[3]) / 2, (fbox[0] + fbox[2]) / 2
    rbox = box_for(lon_c, lat_c, side_m + 2 * MARGIN_M)
    dem, lon0, lat1, res, dem_info = tp.load_dem_native(rbox, lat_c, lon_c, fine=False, rid=region)
    sn = px // 2
    s_lat = fbox[3] - (np.arange(sn) + 0.5) * (fbox[3] - fbox[1]) / sn
    s_lon = fbox[0] + (np.arange(sn) + 0.5) * (fbox[2] - fbox[0]) / sn
    dem_f = dem_at(dem, lon0, lat1, res, s_lat, s_lon)
    px_m = side_m / sn
    F, N, chip_ij, snaps, prof_rec, a, residual = build_field(A, rec, bl, slr, sample, dem_f, fbox, max(1.0, 60.0 / px_m), px_m)
    return finish(out, region, facts, relief, rec, outside, F, N, chip_ij, snaps, prof_rec, a, residual, fbox, side_m,
                  nbm, dem_info, px, time.time() - t0, blend_age_h)


def finish(out, region, facts, relief, rec, outside, F, N, chip_ij, snaps, prof_rec, a, residual, fbox, side_m, nbm, dem_info, px, secs, blend_age_h, selftest=False):
    log(f"field {F.min():.1f}-{F.max():.1f} in; NBM pattern field {N.min():.1f}-{N.max():.1f} in; scales a={np.round(a, 2).tolist()}")
    drawn, final = compose(out, region, relief, F, fbox, side_m, chip_ij, rec, facts, nbm, {}, px, selftest)
    final.save(out / f"{region}.png", optimize=True)
    final.resize((1024, 1024), Image.LANCZOS).save(out / f"{region}-1024.png")
    # ---- verification, from the numbers actually drawn
    chip_rows = []
    for i, r in enumerate(rec):
        d = next(x for x in drawn if x["id"] == r["id"])
        shown = int(re.search(r'(\d+)"$', d["label"]).group(1))
        chip_rows.append({"id": r["id"], "name": r["name"], "chip_in": shown,
                          "blend_total_in_exact": round(r["total_in"], 3), "blend_total_cm": r["total_cm"],
                          "chip_vs_round_blend": shown - int(math.floor(r["total_in"] + 0.5)),
                          "chip_vs_blend_exact_in": round(shown - r["total_in"], 3),
                          "field_at_chip_in": round(float(F[chip_ij[i]]), 3), "field_minus_blend_in": round(float(residual[i]), 4),
                          "scale_a": round(float(a[i]), 3), **snaps[i], **prof_rec[i]})
    para = {x["name"]: x for x in facts["paragraph"]["check"]}
    mx_round = max(abs(c["chip_vs_round_blend"]) for c in chip_rows)
    mx_exact = max(abs(c["chip_vs_blend_exact_in"]) for c in chip_rows)
    mx_field = max(abs(c["field_minus_blend_in"]) for c in chip_rows)
    info = {
        "region": region, "title": facts["title"], "selftest": selftest, "px": px, "frame_km": round(side_m / 1000, 3),
        "frame_bbox_lonlat": [round(v, 6) for v in fbox], "caption": nbm["caption"],
        "issued": {**facts["issued"], "nbm_cycle": nbm["nbm_cycle"], "nbm_age_h_at_render": nbm["nbm_age_h"], "blend_age_h_at_render": round(blend_age_h, 2),
                   "rendered_at": utcnow().isoformat()},
        "window": facts["window"], "scale_in": {"levels": FIXED_LEVELS_IN, "ramp": RAMP, "fixed": True},
        "chips": chip_rows, "not_mapped_but_in_paragraph_region": [{"name": r["name"], "total_in": r["totalIn"], "why": "outside the frame"} for r in outside],
        "verification": {
            "max_abs_chip_minus_rounded_blend_total_in": mx_round,
            "max_abs_chip_minus_exact_blend_total_in": round(mx_exact, 3),
            "max_abs_field_at_chip_minus_blend_in": round(mx_field, 4),
            "read": "chip text vs the blend's total (rounded the way the read-out rounds); the exact blend total; and the drawn snow field at the chip's pixel vs the exact blend total",
            "paragraph_status": facts["paragraph"]["status"], "paragraph_check": facts["paragraph"]["check"],
        },
        "method": {"snow": "NBM 6 h ASNOW summed over the sheet's local days, terrain-downscaled (sketch.downscale), pattern only",
                   "amount": "Tabulator blend (blend-forecast.json) at every height (anchor.height_profile) x NBM local pattern, per resort, Shepard-weighted, scales solved exact at the chips (regional_anchor.py)",
                   "snow_forecast_data": "never read", "scored": "NO: the terrain downscale is not scored against SNOTEL yet; visual pilot"},
        "nbm": nbm, "dem": dem_info, "field_range_in": [round(float(F.min()), 1), round(float(F.max()), 1)],
        "seconds": round(secs),
    }
    (out / f"{region}.json").write_text(json.dumps(info, indent=1, default=float))
    (out / "facts.json").write_text(json.dumps(facts, indent=1))
    write_readme(out, region, info, facts)
    log(f"chips vs blend: max |chip - rounded blend| = {mx_round}; max |chip - exact blend| = {mx_exact:.3f} in; max |field at chip - blend| = {mx_field:.4f} in")
    return info


def write_readme(out, region, info, facts):
    v = info["verification"]
    banner = ""
    if v["paragraph_status"] == "MISMATCH":
        banner = ("> **The committed read-out paragraph does NOT match these chips.** `public/editorial-ours.json` was written from "
                  "Snow-Forecast's numbers (`scripts/write-readout.js` does not drop past days before `applySnowfall`, so while "
                  "`forecast.json` still lists yesterday every resort stays on Snow-Forecast). The chips are the blend's totals, "
                  "which is what the app shows. Mismatches: " + "; ".join(f"{c['name']} paragraph {c['quoted']}″ vs blend {c['chip']}″" for c in v["paragraph_check"] if c["ok"] is False) + ".\n\n")
    rows = "\n".join(f"| {c['name']} | {c['chip_in']}″ | {c['blend_total_in_exact']} | {c['field_at_chip_in']} | {c['moved_m']} m | {c['scale_a']} |" for c in info["chips"])
    (out / "README.md").write_text(f"""# Regional snowfall map pilot: {info['title']}

{'**SELFTEST: synthetic terrain and numbers. Not a forecast.**' + chr(10) + chr(10) if info['selftest'] else ''}{banner}**Visual pilot, not an accuracy claim.** The terrain downscale is **not scored against SNOTEL yet**; nothing here shows the map is
more accurate than NBM or the blend. Not wired into the app.

- Render: `{region}.png` (square {info['px']} px, {info['frame_km']} km), `{region}.svg` (layered: relief raster, snow fill, lines, labels, chips, legend), `{region}-vectors.svg`, `{region}-relief.png`, `{region}.json` (every number below), `facts.json`.
- Caption: **{info['caption']}**
- Window: {facts['window']['from']} to {facts['window']['to']} (the read-out's days). NBM cycle {info['issued']['nbm_cycle']}; Tabulator blend fetched {info['issued']['blendFetchedAt']} (generated {info['issued']['blendGeneratedAt']}); forecast.json {info['issued']['forecastJson']}; read-out written {info['issued']['readoutGeneratedAt']}.
- Colour scale: fixed {FIXED_LEVELS_IN[0]}″ to {FIXED_LEVELS_IN[-1]}″ (edges {FIXED_LEVELS_IN}), identical for every region. Nothing is coloured under {FIXED_LEVELS_IN[0]}″.
- Data: Tabulator blend + public NOAA NBM only. Snow-Forecast data is never read.

## Anchoring and the check

Each chip prints the blend's total for that resort over the window (what the app shows). The snow field is the blend's own snow at each
height times NBM's local pattern, per resort, blended by distance and solved so the drawn field at each chip's pixel equals that resort's blend total.
A chip may sit up to {int(SNAP_RADIUS_M)} m from the resort's forecast point, at the pixel whose terrain height is nearest the blend's own height, so the colour under it is the height its number is for.

- max |chip - rounded blend total|: **{v['max_abs_chip_minus_rounded_blend_total_in']}″**
- max |chip - exact blend total|: **{v['max_abs_chip_minus_exact_blend_total_in']}″** (rounding only)
- max |drawn field at the chip's pixel - exact blend total|: **{v['max_abs_field_at_chip_minus_blend_in']}″** (before contours are smoothed for drawing)

| Resort | chip | blend (in) | field at chip (in) | chip moved | scale a |
|---|---|---|---|---|---|
{rows}

Not mapped (outside the frame) but named in the paragraph's region: {', '.join(x['name'] + ' ' + str(x['total_in']) + chr(8243) for x in info['not_mapped_but_in_paragraph_region']) or 'none'}.

## Not verified

The terrain downscale vs SNOTEL; NBM's pattern vs observed snow; the blend's accuracy; any claim this map beats another source.
""")


# ---------------------------------------------------------------- self test: synthetic world, no network
def selftest(out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    region = "selftest"
    px = 1024
    fbox = (-111.97, 40.436, -111.38, 40.864)
    side_m = 47600.0
    sn = px // 2
    s_lat = fbox[3] - (np.arange(sn) + 0.5) * (fbox[3] - fbox[1]) / sn
    s_lon = fbox[0] + (np.arange(sn) + 0.5) * (fbox[2] - fbox[0]) / sn
    LA, LO = np.meshgrid(s_lat, s_lon, indexing="ij")
    rng = np.random.default_rng(5)
    base = gaussian_filter(rng.normal(0, 1, LA.shape), 14)
    dem = 1500 + 1100 * np.exp(-((LO + 111.62) / 0.08) ** 2 - ((LA - 40.60) / 0.07) ** 2) + 500 * np.exp(-((LO + 111.52) / 0.07) ** 2 - ((LA - 40.64) / 0.05) ** 2) + 160 * base
    # relief for the selftest only: numpy hillshade (the real map uses Blender)
    gy, gx = np.gradient(dem * 2.0, side_m / sn)
    shade = np.clip(0.72 + 0.28 * (-gx * 0.7 + gy * 0.7) / 1.2, 0.5, 1.0)
    relief_s = np.stack([shade * 255 * 0.99, shade * 255 * 0.995, shade * 255], -1).astype("uint8")
    relief = np.asarray(Image.fromarray(relief_s).resize((px, px), Image.LANCZOS))

    class A_:   # the pieces of anchor.py that stage_snow would use, over a tiny synthetic blend
        pass
    import anchor as A
    chips = [("snowbird", "Snowbird", 40.582, -111.6562, 2858, 45.7), ("alta", "Alta", 40.58, -111.63, 2986, 47.0),
             ("brighton", "Brighton", 40.592, -111.585, 2934, 51.9), ("solitude", "Solitude", 40.612, -111.598, 2746, 49.6),
             ("park-city", "Park City", 40.638, -111.528, 2574, 40.7)]
    dates = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"]
    bl = {"resorts": {}}
    rec = []
    for rid, name, la, lo, z, cm in chips:
        w = np.array([0.1, 0.1, 0.05, 0.55, 0.2]) * cm
        bl["resorts"][rid] = {"days": [{"date": d, "snow": round(float(v), 2), "water": round(float(v) / 12.0 * 10, 2), "t": -6.0, "lead": i} for i, (d, v) in enumerate(zip(dates, w))]}
        rec.append({"id": rid, "name": name, "lat": la, "lon": lo, "tz": "America/Denver", "z_m": float(z), "dates": dates,
                    "total_cm": round(float(w.sum()), 2), "total_in": float(w.sum()) / 2.54, "totalIn": int(math.floor(float(w.sum()) / 2.54 + 0.5)),
                    "totalCm": round(float(w.sum()), 2)})
    slr = {"a": 14.0, "b": -0.6, "clamp": [5, 25]}

    def sample(LA_, LO_, dem_m):    # NBM-like: a smooth regional blob + height term
        return np.clip(9 + 5 * np.exp(-((LO_ + 111.6) / 0.15) ** 2) + 3.0 * (dem_m * FT / 1000.0 - 6.0), 0, None)
    px_m = side_m / sn
    F, N, chip_ij, snaps, prof_rec, a, res = build_field(A, rec, bl, slr, sample, dem, fbox, 2.0, px_m)
    facts = {"title": "SELFTEST", "window": {"from": dates[0], "to": dates[-1]}, "issued": {"blendFetchedAt": "2026-12-01T11:11:17Z", "blendGeneratedAt": "x",
             "forecastJson": "x", "readoutGeneratedAt": "x"}, "paragraph": {"status": "n/a", "check": []}}
    nbm = {"caption": CAPTION, "nbm_cycle": "2026-12-01T00:00:00+00:00", "nbm_age_h": 0.0}
    info = finish(out, region, facts, relief, rec, [], F, N, chip_ij, snaps, prof_rec, a, res, fbox, side_m, nbm, {"selftest": True}, px, 0, 0.0, selftest=True)
    assert info["verification"]["max_abs_chip_minus_rounded_blend_total_in"] == 0
    assert info["verification"]["max_abs_field_at_chip_minus_blend_in"] < RA.TOL_IN
    log("selftest ok")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=["relief", "snow", "all", "selftest"])
    ap.add_argument("out")
    ap.add_argument("--region", default="wasatch-cottonwoods")
    ap.add_argument("--facts")
    ap.add_argument("--px", type=int, default=3072)
    a = ap.parse_args()
    out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    try:
        if a.stage == "selftest":
            selftest(out)
            return
        relief = None
        if a.stage in ("relief", "all"):
            relief, _ = stage_relief(a.region, out, a.px)
        if a.stage in ("snow", "all"):
            if not a.facts:
                raise SystemExit("--facts is required for the snow stage")
            facts = json.loads(Path(a.facts).read_text())
            if relief is None:
                p = out / f"{a.region}-relief.png"
                if not p.exists():
                    raise SystemExit(f"no relief at {p}: run the relief stage first")
                relief = np.asarray(Image.open(p).convert("RGB"))
                if relief.shape != (a.px, a.px, 3):
                    raise SystemExit(f"relief is {relief.shape}, expected {(a.px, a.px, 3)}")
            stage_snow(a.region, out, facts, relief, a.px)
    except BaseException as e:   # noqa: BLE001  (SystemExit included: any failure is written down, loudly)
        if isinstance(e, SystemExit) and e.code in (0, None):
            raise
        (out / "FAILED.txt").write_text(f"{type(e).__name__}: {e}\n\n{traceback.format_exc()}")
        for stale in (f"{a.region}.png", f"{a.region}-1024.png", f"{a.region}.svg", f"{a.region}-vectors.svg"):
            (out / stale).unlink(missing_ok=True)       # never leave a picture next to a failure
        print(f"FAILED: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
