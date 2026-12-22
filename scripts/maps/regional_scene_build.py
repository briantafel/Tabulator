#!/usr/bin/env python3
"""Geometry and relief for new regional-map scenes (Tahoe, Cascades, Coast Mountains), the way the Wasatch scenes were made.

  regional_scene_build.py geometry OUT --scenes tahoe-n,tahoe-s     frame + dots + gaps + safe-zone margins; no Blender, no NBM
  regional_scene_build.py render   OUT --scenes tahoe-n             the above plus ONE Blender relief render per scene (1206 x 2622 webp)
  regional_scene_build.py merge    FRAGMENT [--scenes-json PATH]    add the scenes of a scenes-fragment.json (and their region, snowLevel "pending") to scenes.json

It drives the pilot's portrait code (branch regional-map-pilot: scripts/maps/regional_map.py, regional_portrait.py, regional_anim.py),
which the workflow regional-scenes-build.yml overlays onto the checkout; nothing from the pilot is merged. The frame rule is the pilot's:
the narrowest portrait frame (0.25 km steps) in which every dot and its label sit in the safe zone (x 16-386, y 72-684 css px on the
402 x 874 frame) with the labels not overlapping, the dots snapped to the terrain height of the resort's blend height, the frame centre
moved 50 css px south (as Wasatch). Labels are laid out with a two-digit total ("99"), the widest they get. Frames over 100 km on the
long side are refused loudly (src/lib/regionalDraw.js MAX_FRAME_M); nothing is rendered for them.

A SINGLE-RESORT scene (the Cascades, the Coast Mountains: two resorts do not fit one frame under the 100 km cap there) does not search a
width. Its definition gives frame_width_km (13 km, so 28.3 km tall like the Wasatch scenes), the frame is centred on the resort (then
moved 50 css px south as above), and the layout must still put the dot and its label inside the safe zone or the scene is refused.
Its height must be 25-35 km (frame_problem). Range rule (claude/regional-map-range-rule-2026-12-06.md): 1+ resort per scene, and the
caption says a single-anchor pattern comes from NBM and terrain and is not scored.

Writes OUT/<scene>/geometry.json and OUT/scenes-fragment.json (scene entries in the shape of public/regional/scenes.json) and, for render,
OUT/<scene>/<scene>-relief.webp. Pure helpers (gaps, margins, the fragment) are unit-tested without the pilot (test_regional_scene_build.py)."""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))

CSS = (402, 874)
DPR = 3
SAFE_X = (16, 386)
SAFE_Y = (72, 684)
MAX_FRAME_KM = 100.0
MIN_DOT_GAP_CSS = 24.0
SHIFT_SOUTH_CSS = 50.0            # as the Wasatch scenes
LABEL_TOTAL_IN = 99               # label width: the widest total
SINGLE_KM = (25.0, 35.0)          # allowed height of a one-resort frame
SNOW_LEVEL_OPEN = ("passed", "n/a", "unscored")   # src/lib/regionalDraw.js SNOW_LEVEL_OPEN


def defs():
    return json.loads((HERE / "regional-west-scenes.json").read_text())["scenes"]


def dot_gaps(chips):
    """[(id_a, id_b, css px)] for every pair of dots, smallest first."""
    out = []
    for a in range(len(chips)):
        for b in range(a + 1, len(chips)):
            (xa, ya), (xb, yb) = chips[a]["dot_css"], chips[b]["dot_css"]
            out.append((chips[a]["id"], chips[b]["id"], round(math.hypot(xa - xb, ya - yb), 1)))
    return sorted(out, key=lambda g: g[2])


def safe_margins(chips, label_boxes_css=None):
    """Smallest distance (css px) from any dot (and label box, when given) to each edge of the safe zone; negative = outside."""
    xs = [c["dot_css"][0] for c in chips]
    ys = [c["dot_css"][1] for c in chips]
    boxes = list(label_boxes_css or [])
    x0 = min(xs + [b[0] for b in boxes]); x1 = max(xs + [b[2] for b in boxes])
    y0 = min(ys + [b[1] for b in boxes]); y1 = max(ys + [b[3] for b in boxes])
    return {"left": round(x0 - SAFE_X[0], 1), "right": round(SAFE_X[1] - x1, 1), "top": round(y0 - SAFE_Y[0], 1), "bottom": round(SAFE_Y[1] - y1, 1)}


def frame_problem(frame_m, chips):
    """Why a scene cannot go into scenes.json, or None. The same two rules as sceneShapeProblem in src/lib/regionalDraw.js."""
    if max(frame_m) / 1000.0 > MAX_FRAME_KM:
        return f"frame {max(frame_m) / 1000:.1f} km on the long side is over the {MAX_FRAME_KM:.0f} km limit"
    if len(chips) == 1 and not SINGLE_KM[0] <= max(frame_m) / 1000.0 <= SINGLE_KM[1]:
        return f"a one-resort frame is {max(frame_m) / 1000:.1f} km tall, outside {SINGLE_KM[0]:.0f}-{SINGLE_KM[1]:.0f} km"
    g = dot_gaps(chips)
    if g and g[0][2] < MIN_DOT_GAP_CSS:
        return f"{g[0][0]} and {g[0][1]} are {g[0][2]} css px apart (min {MIN_DOT_GAP_CSS:.0f})"
    return None


def scene_entry(sid, d, bbox, frame_m, chips):
    e = {"id": sid, "region": d["region"], "title": d["title"], "tab": d["tab"], "relief": f"{sid}-relief.webp",
         "bbox_lonlat": [round(v, 6) for v in bbox], "frame_m": [round(frame_m[0], 1), round(frame_m[1], 1)], "chips": chips}
    if d.get("dem"):
        e["dem"] = d["dem"]            # regional_app.dem_source honours it
    return e


def region_entry(d, scene_ids):
    """A region of scenes.json. snowLevel is ALWAYS "pending" here: only a person turns a rain-mixed range on (regionGate)."""
    return {"readoutKey": d["readoutKey"], "title": d["regionTitle"], "snowLevel": "pending", "scenes": list(scene_ids), "still": scene_ids[0] if scene_ids else None}


def merge(fragment, scenes_json, defs_=None):
    """Add the fragment's scenes (and their regions) to the scenes.json dict, in place. Existing scenes are replaced by id; a new
    region is added gated (pending); an existing region keeps its snowLevel. Returns the dict."""
    D = defs_ if defs_ is not None else defs()
    for e in fragment:
        scenes_json["scenes"] = [s for s in scenes_json["scenes"] if s["id"] != e["id"]] + [e]
        rid, rg = e["region"], scenes_json["regions"]
        if rid not in rg:
            rg[rid] = region_entry(D[e["id"]], [])  # scenes list filled just below
        if e["id"] not in rg[rid]["scenes"]:
            rg[rid]["scenes"].append(e["id"])
        if rg[rid].get("still") not in rg[rid]["scenes"]:
            rg[rid]["still"] = rg[rid]["scenes"][0]
    return scenes_json


# ---------------------------------------------------------------- the pilot-driven part (Actions only)
SF_MID = json.loads((ROOT / "src" / "data" / "sf-elevations.json").read_text())


def resort_rows(sid, d):
    import anchor as AN
    rl = json.loads((ROOT / "src" / "data" / "resorts.json").read_text())
    rl = rl.get("resorts", rl)
    meta = {r["id"]: r for r in (rl if isinstance(rl, list) else rl.values()) if isinstance(r, dict) and "id" in r}
    fc = json.loads((Path(os.environ.get("ANCHOR_PUBLIC", ROOT / "public")) / "forecast.json").read_text())
    rows = []
    for rid in d["resorts"]:
        m = meta[rid]
        lat, lon = m.get("nws") or m.get("latlon")
        try:
            z_m = AN.mid_elevation_m(fc, rid)
        except SystemExit:
            # a resort the Snow-Forecast scrape has no row for yet (Mt. Hood, added 2026-12-21): its mid height is the same number
            # (src/data/sf-elevations.json is what the blend fetches at). Said loudly; a resort in neither file still fails.
            z_m = SF_MID.get(rid)
            if not isinstance(z_m, (int, float)) or z_m <= 0:
                raise
            print(f"NOTE {rid}: not in forecast.json, mid height {z_m} m from src/data/sf-elevations.json")
            z_m = float(z_m)
        rows.append({"id": rid, "name": m["name"], "lat": lat, "lon": lon, "z_m": z_m, "totalIn": LABEL_TOTAL_IN,
                     "region": m.get("region")})
    return rows


def geometry(sid, d, out):
    import regional_portrait as P
    import terrain_pilot as tp
    P.CENTRE_SHIFT_SOUTH_CSS = SHIFT_SOUTH_CSS
    rec = resort_rows(sid, d)
    # one-resort scenes: a fixed width (no search); every other scene searches the narrowest fit
    P.FIXED_WIDTH_M = d["frame_width_km"] * 1000.0 if d.get("frame_width_km") else None
    # the pilot reads the relief's terrain by the frame centre (3DEP only inside the US); a Canadian resort, or a scene that says
    # "dem": "copernicus" (its terrain read reaches across 49 N, where 3DEP has no tiles), reads Copernicus like regional_app.dem_source
    tp.NON_US = d.get("dem") == "copernicus" or any(r.get("region") == "Canada" for r in rec)
    pl = P.plan_frame(rec, d["title"], f"{sid}-geo")
    placed, _ = P.try_layout(P.dots_for(rec, pl["ij"], P.PW / (P.PW // 2)), d["title"])
    names = {r["id"]: r["name"] for r in rec}
    by_label = {f'{r["name"]} {LABEL_TOTAL_IN}"': r["id"] for r in rec}
    chips, boxes = [], []
    for p in placed:
        rid = by_label[p[0]]
        chips.append({"id": rid, "name": names[rid], "dot_css": [round(p[1] / DPR, 1), round(p[2] / DPR, 1)]})
        boxes.append([v / DPR for v in p[6]])
    frame_m = [pl["w_m"], pl["h_m"]]
    rep = {"scene": sid, "resort_label_boxes_css": [[round(v, 1) for v in b] for b in boxes], "frame_km": [round(frame_m[0] / 1000, 2), round(frame_m[1] / 1000, 2)], "bbox_lonlat": [round(v, 6) for v in pl["fbox"]],
           "dots": {c["id"]: c["dot_css"] for c in chips}, "gaps_css_px": dot_gaps(chips), "safe_margins_css_px": safe_margins(chips, boxes),
           "dem": pl["dem_info"]["source"], "dem_margins_km": pl["dem_margins_km"], "problem": frame_problem(frame_m, chips)}
    Path(out, sid).mkdir(parents=True, exist_ok=True)
    (Path(out) / sid / "geometry.json").write_text(json.dumps(rep, indent=1))
    print("GEOMETRY " + json.dumps(rep))
    return rep, scene_entry(sid, d, pl["fbox"], frame_m, chips), pl


def render(sid, d, out, pl):
    import numpy as np
    from PIL import Image
    import regional_map as RM
    import regional_portrait as P
    sdir = Path(out) / sid
    fsq = RM.box_for(pl["lon_c"], pl["lat_centre"], pl["h_m"])
    relief_sq, info = RM.stage_relief(sid, sdir, P.PH, None, frame=(fsq, pl["h_m"]))
    c0 = (P.PH - P.PW) // 2
    relief = np.ascontiguousarray(relief_sq[:, c0:c0 + P.PW])
    img = Image.fromarray(relief)
    assert img.size == (CSS[0] * DPR, CSS[1] * DPR), img.size
    img.save(sdir / f"{sid}-relief.webp", "WEBP", quality=82, method=6)
    print(f"RELIEF {sid}: {(sdir / f'{sid}-relief.webp').stat().st_size / 1e3:.0f} kB, blender {info['blender'].get('blender_wall_s')} s, reused {info.get('reused')}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["geometry", "render", "merge"])
    ap.add_argument("out", help="output directory (geometry, render) or the scenes-fragment.json to merge")
    ap.add_argument("--scenes")
    ap.add_argument("--scenes-json", default=str(ROOT / "public" / "regional" / "scenes.json"))
    a = ap.parse_args()
    if a.mode == "merge":
        sj = json.loads(Path(a.scenes_json).read_text())
        merged = merge(json.loads(Path(a.out).read_text()), sj)
        Path(a.scenes_json).write_text(json.dumps(merged, indent=1) + "\n")
        print("merged:", ", ".join(s["id"] for s in merged["scenes"]))
        return
    if not a.scenes:
        ap.error("--scenes is required")
    D = defs()
    frags, bad = [], []
    for sid in a.scenes.split(","):
        try:
            rep, entry, pl = geometry(sid, D[sid], a.out)
            if rep["problem"]:
                bad.append(f"{sid}: {rep['problem']}")
                print(f"::error::{sid} not usable: {rep['problem']}")
                continue
            if a.mode == "render":
                render(sid, D[sid], a.out, pl)
            frags.append(entry)          # only a scene that got this far (in render mode: with its relief) goes into the fragment
        except BaseException as e:   # noqa: BLE001
            if isinstance(e, SystemExit) and e.code in (0, None):
                raise
            bad.append(f"{sid}: {e}")
            print(f"::error::{sid} failed: {e}\n{traceback.format_exc()}")
    (Path(a.out) / "scenes-fragment.json").write_text(json.dumps(frags, indent=1))
    if bad:
        sys.exit("not built: " + "; ".join(bad))


if __name__ == "__main__":
    main()
