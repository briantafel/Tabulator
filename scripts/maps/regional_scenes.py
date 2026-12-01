#!/usr/bin/env python3
"""Split a region into SCENES (pilot, 2026-12-01): group the region's resorts by single linkage with a gap threshold, each cluster
gets its own square frame (cluster bounding box + margin, centred), so a map is zoomed on one cluster instead of spanning 90 km.

  python3 regional_scenes.py FACTS.json OUTDIR [--gap-km 25]

Writes OUTDIR/scenes.json (the clusters, frames, order) and OUTDIR/scene-N-facts.json (the region's facts narrowed to one cluster:
same dates, window, issue times and blend stamp; `resorts` is the cluster; `title` and `scene_name` name it) and prints the scene ids.
General rule, nothing hand-set per region: single linkage (a resort joins a cluster if it is within gap_km of any member). Scenes
are ordered by their best blend total, biggest first (the best bet leads), ties south to north. Names: regional-regions.json
`sceneNames` (key = the member ids, sorted, joined by ",") else the member names, e.g. "Snowbird, Alta + 3 more"."""
from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

GAP_KM = 25.0


def dist_km(a, b):
    k = math.cos(math.radians((a[0] + b[0]) / 2))
    return math.hypot((a[0] - b[0]) * 111.32, (a[1] - b[1]) * 111.32 * k)


def cluster_points(points, gap_km=GAP_KM):
    """points [(lat, lon)] -> list of clusters (lists of indices), single linkage with `gap_km`. Deterministic: members ascending."""
    n = len(points)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    for i in range(n):
        for j in range(i + 1, n):
            if dist_km(points[i], points[j]) <= gap_km:
                parent[find(i)] = find(j)
    groups = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    return sorted(groups.values(), key=lambda g: g[0])


def scene_name(members, names_cfg):
    key = ",".join(sorted(r["id"] for r in members))
    if key in names_cfg:
        return names_cfg[key]
    ms = sorted(members, key=lambda r: -r["lat"])
    return ms[0]["name"] if len(ms) == 1 else f'{ms[0]["name"]}, {ms[1]["name"]}' + (f" + {len(ms) - 2} more" if len(ms) > 2 else "")


def scenes_for(facts, names_cfg=None, gap_km=GAP_KM):
    import regional_map as RM
    rs = facts["resorts"]
    groups = cluster_points([(r["lat"], r["lon"]) for r in rs], gap_km)
    out = []
    for g in groups:
        members = [rs[i] for i in g]
        fbox, side_m = RM.frame_for_points([(r["lat"], r["lon"]) for r in members])
        out.append({"members": members, "fbox": fbox, "side_m": side_m, "best_in": max(r["totalIn"] for r in members),
                    "lat": sum(r["lat"] for r in members) / len(members), "name": scene_name(members, names_cfg or {})})
    out.sort(key=lambda s: (-max(r["totalCm"] for r in s["members"]), s["lat"]))
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("facts"); ap.add_argument("out"); ap.add_argument("--gap-km", type=float, default=GAP_KM)
    ap.add_argument("--region", default="wasatch")
    a = ap.parse_args()
    facts = json.loads(Path(a.facts).read_text())
    cfg = json.loads((Path(__file__).parent / "regional-regions.json").read_text()).get(a.region, {})
    sc = scenes_for(facts, cfg.get("sceneNames", {}), a.gap_km)
    out = Path(a.out); out.mkdir(parents=True, exist_ok=True)
    info = []
    for n, s in enumerate(sc, 1):
        sid = f"{a.region}-s{n}"
        f = {**facts, "resorts": s["members"], "title": s["name"], "scene_name": s["name"], "scene_id": sid, "scene_index": n}
        (out / f"scene-{n}-facts.json").write_text(json.dumps(f, indent=1))
        info.append({"id": sid, "index": n, "name": s["name"], "resorts": [r["id"] for r in s["members"]], "frame_km": round(s["side_m"] / 1000, 2),
                     "frame_bbox_lonlat": [round(v, 5) for v in s["fbox"]], "best_total_in": s["best_in"]})
    (out / "scenes.json").write_text(json.dumps({"gap_km": a.gap_km, "margin_km": __import__("regional_map").FRAME_MARGIN_KM, "scenes": info}, indent=1))
    print(" ".join(i["id"] for i in info))


if __name__ == "__main__":
    main()
