"""Cut the three OpenSkiMap exports down to what the boundary check needs (side branch only, nothing live).

    boundary_subset.py OSM_DIR OUT_DIR

Keeps every ski_areas feature (the name fallback searches them all), and the lifts and runs near any mapped resort
(public/terrain/index.json): within DLAT/DLON of its point or of its OpenSkiMap area. Exits non-zero if a file is empty."""
import gzip, json, sys
from pathlib import Path

import ijson

ROOT = Path(__file__).resolve().parents[2]
DLAT, DLON = 0.25, 0.4


def coords(g):
    stack = [(g or {}).get("coordinates")]
    while stack:
        c = stack.pop()
        if not c:
            continue
        if isinstance(c[0], (int, float)):
            yield c[1], c[0]
        else:
            stack.extend(c)


def main(src, out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    ids = [k for k in json.loads((ROOT / "public/terrain/index.json").read_text()) if not k.startswith("_")]
    res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
    elev = json.loads((ROOT / "src/data/resort-elevations.json").read_text())["resorts"]
    boxes = []
    for i in ids:
        pt = res[i].get("nws") or res[i].get("latlon")
        if pt:
            boxes.append((pt[0] - DLAT, pt[0] + DLAT, pt[1] - DLON, pt[1] + DLON))
    wanted = {elev.get(i, {}).get("osm_id") for i in ids} - {None}
    counts = {}
    for kind in ("ski_areas", "lifts", "runs"):
        n = 0
        with open(Path(src) / f"{kind}.geojson", "rb") as f, gzip.open(out / f"{kind}.geojson.gz", "wt") as w:
            w.write('{"type":"FeatureCollection","features":[')
            for ft in ijson.items(f, "features.item", use_float=True):
                pts = list(coords(ft.get("geometry")))
                if kind == "ski_areas":
                    if ft["properties"].get("id") in wanted and pts:
                        las, los = [p[0] for p in pts], [p[1] for p in pts]
                        boxes.append((min(las) - 0.1, max(las) + 0.1, min(los) - 0.15, max(los) + 0.15))
                elif not any(a <= la <= b and c <= lo <= d for la, lo in pts[:: max(1, len(pts) // 40)] for a, b, c, d in boxes):
                    continue
                w.write(("," if n else "") + json.dumps(ft, separators=(",", ":")))
                n += 1
            w.write("]}")
        if not n:
            sys.exit(f"{kind}: nothing kept")
        counts[kind] = n
        print(f"{kind}: kept {n} features, {(out / f'{kind}.geojson.gz').stat().st_size / 1e6:.1f} MB gzipped")
    (out / "counts.json").write_text(json.dumps(counts))


if __name__ == "__main__":
    main(*sys.argv[1:3])
