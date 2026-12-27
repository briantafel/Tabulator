"""Cut Big Sky's ski-area ring back to the OFFICIAL line near Dakota 3 (Brian 2026-12-27).

Run by hand (needs shapely, which CI does not install):  python3 scripts/maps/big_sky_dakota_cut.py
It always starts from the untouched OSM ring ("ring_osm" in boundaries/big-sky.json) and the fitted official line
("official_line"), and rewrites "ring" there and public/terrain3d/boundary.json (the 3D viewer), so the two stay one ring.

Why: the ring is OSM way 1254863688. Along the stretch from the summit gate to Dakota 3's west side it sits up to ~420 m
outside the yellow Ski Area Boundary on the official 2026-27 South Face map (Dakota Bowl, Hanging Valley and Wyoming Bowl,
printed "BACKCOUNTRY! USE EXTREME CAUTION"). The official line has no published coordinates; "official_line" is the painted
yellow path (the PDF's vector path, not a hand trace) put on the DEM by a camera fit to OSM lifts and runs. See that block for
the fit residuals and clearances. The line is aimed margin_m INWARD so fit error tends to remove ground rather than keep it; the achieved clearance is smaller (see result).
Named runs and lifts that the official map draws inside the line ("protect") are kept whole.
"""
import json
import math
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon
from shapely.ops import split

ROOT = Path(__file__).resolve().parents[2]
RING_FILE = ROOT / "scripts/maps/boundaries/big-sky.json"
VIEWER_FILE = ROOT / "public/terrain3d/boundary.json"
OSM_FILE = ROOT / "public/terrain3d/osm_bigsky.json"
RE, LAT0, LON0 = 6378137.0, 45.2775, -111.4506
CF = math.cos(math.radians(LAT0))
M0 = RE * math.log(math.tan(math.pi / 4 + math.radians(LAT0) / 2))


def to_xy(lat, lon):
    """Viewer frame (metres east, north of Lone Peak), as public/terrain3d/index.html uses."""
    m = RE * math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))
    return RE * math.radians(lon - LON0) * CF, (m - M0) * CF


def to_ll(x, y):
    return (math.degrees(2 * math.atan(math.exp((y / CF + M0) / RE)) - math.pi / 2), math.degrees(x / (RE * CF)) + LON0)


def apply_cut(old, ol, ring_ll, prot_names, osm):
    """Cut `old` (a shapely polygon in the viewer frame) back to the fitted official line `ol`, aimed ol["margin_m"] inward
    (0 = exactly to the line). Named runs and lifts in `prot_names` are kept whole. Returns the cut polygon."""
    line = LineString([to_xy(*p) for p in ol["line"]])
    margin = ol["margin_m"]
    if margin:
        inward = Point(to_xy(*ol["inward_probe"]))
        off = line.offset_curve(margin)
        if not off.distance(inward) < line.distance(inward):
            off = line.offset_curve(-margin)
        pts = list(off.coords)
        if math.dist(pts[0], line.coords[0]) > math.dist(pts[-1], line.coords[0]):
            pts.reverse()
    else:
        pts = list(line.coords)

    def extend(a, b, length):
        n = math.dist(a, b)
        return (b[0] + (b[0] - a[0]) / n * length, b[1] + (b[1] - a[1]) / n * length)

    end_len = ol.get("extend_m", 400)
    ext = extend(pts[-5], pts[-1], end_len)
    if "top_vertex" in ol:
        head = to_xy(*ring_ll[ol["top_vertex"]])          # the ring vertex where the cut starts (summit corner)
    else:
        head = extend(pts[4], pts[0], end_len)             # both ends run out past the ring so the split is clean
    parts = list(split(old, LineString([head] + pts + [ext])).geoms)
    keep = max(parts, key=lambda p: p.area)
    removed = old.difference(keep)
    prot = []
    for w in osm:
        t = w.get("tags", {})
        if t.get("name") in prot_names and w.get("geometry"):
            xy = [to_xy(g["lat"], g["lon"]) for g in w["geometry"]]
            area = t.get("area") == "yes" and len(xy) > 3
            prot.append(Polygon(xy).buffer(0) if area else LineString(xy).buffer(ol.get("protect_buffer_m", 15)))
    from shapely.ops import unary_union
    gone = removed.difference(unary_union(prot)).buffer(-3).buffer(3)   # drop slivers narrower than 6 m
    new = old.difference(gone)
    if new.geom_type != "Polygon":      # zero-area filaments where old ring vertices touch the cut
        big = max(new.geoms, key=lambda g: g.area)
        assert sorted(g.area for g in new.geoms)[:-1] < [1] * (len(new.geoms) - 1), [g.area for g in new.geoms]
        new = big
    return new


def build(cfg):
    ring_ll = [tuple(p) for p in cfg["ring_osm"]]
    old_xy = [to_xy(*p) for p in ring_ll]
    old = Polygon(old_xy)
    osm = json.loads(OSM_FILE.read_text())["elements"]
    west = cfg["official_line"]
    new = apply_cut(old, west, ring_ll, west["protect"], osm)
    south = cfg.get("official_line_south")
    if south:                                                     # second cut: the south edge below Dakota 3, NO margin
        new = apply_cut(new, south, ring_ll, west["protect"], osm)
    return old, new, ring_ll, old_xy


def thin(new, old_xy, tol):
    """Douglas-Peucker on the NEW stretches only: every vertex of the OSM ring is kept as it was, so the rest of the ring is untouched."""
    old = {(round(x, 2), round(y, 2)) for x, y in old_xy}
    pts = list(new.exterior.coords)[:-1]
    fixed = [(round(x, 2), round(y, 2)) in old for x, y in pts]
    start = fixed.index(True)
    pts, fixed = pts[start:] + pts[:start], fixed[start:] + fixed[:start]
    out, i = [], 0
    while i < len(pts):
        if fixed[i]:
            out.append(pts[i])
            i += 1
            continue
        j = i
        while j < len(pts) and not fixed[j]:
            j += 1
        run = [out[-1]] + pts[i:j] + [pts[j % len(pts)]]
        out += list(LineString(run).simplify(tol).coords)[1:-1]
        i = j
    return out + [out[0]]


def clearance(cfg, old, new):
    """How far each NEW stretch really sits from its fitted official line, sampled every 5 m (a margin is only the aim; protected
    runs and the straight leg to the summit corner bring it closer; the south cut has margin 0 by design). Whole metres, min rounded down."""
    lines = {"west": LineString([to_xy(*p) for p in cfg["official_line"]["line"]])}
    if cfg.get("official_line_south"):
        lines["south"] = LineString([to_xy(*p) for p in cfg["official_line_south"]["line"]])
    stretch = new.exterior.difference(old.exterior.buffer(0.7))
    d = {k: [] for k in lines}
    for g in getattr(stretch, "geoms", [stretch]):
        for k in range(int(g.length / 5) + 1):
            pt = g.interpolate(k * 5.0)
            near = min(lines, key=lambda n: lines[n].distance(pt))
            d[near].append(lines[near].distance(pt))
    out = {}
    for n, v in d.items():
        v.sort()
        if v:
            q = lambda f: round(v[int(f * (len(v) - 1))])  # noqa: E731
            out[n] = {"min": math.floor(v[0]), "p10": q(0.1), "median": q(0.5), "p90": q(0.9), "stretch_m": len(v) * 5}
    return out


def main():
    cfg = json.loads(RING_FILE.read_text())
    old, new, ring_ll, old_xy = build(cfg)
    new = Polygon(thin(new, old_xy, cfg["official_line"]["simplify_m"]))
    exact = {(round(x), round(y)): ll for (x, y), ll in zip(old_xy, ring_ll)}
    ring, viewer = [], []
    for x, y in list(new.exterior.coords):
        k = min(exact, key=lambda q: math.dist(q, (x, y)))
        if math.dist(k, (x, y)) < 0.6:
            ring.append(list(exact[k]))
            viewer += [k[0], k[1]]
        else:
            la, lo = to_ll(x, y)
            ring.append([round(la, 6), round(lo, 6)])
            viewer += [round(x), round(y)]
    cfg["ring"] = ring
    cl = clearance(cfg, old, new)
    cfg["official_line"]["result"] = {"removed_ha_total": round((old.area - new.area) / 1e4, 1), "ring_points": len(ring),
                                      "clearance_to_fitted_line_m": cl["west"]}
    if "south" in cl:
        cfg["official_line_south"]["result"] = {"clearance_to_fitted_line_m": cl["south"]}
    RING_FILE.write_text(json.dumps(cfg))
    VIEWER_FILE.write_text(json.dumps(viewer))
    print("removed ha", round((old.area - new.area) / 1e4, 1), "ring points", len(ring))


if __name__ == "__main__":
    main()
