"""Compare official (permit/tenure) ski-area lines with the current map's lifts and runs. Side branch, not live.

    official_compare.py DATA_DIR RESULTS_CSV OUT_DIR utah UT_GEOJSON     rows + contact sheets (CC BY 4.0 data)
    official_compare.py DATA_DIR RESULTS_CSV - closed                    BC and Pitkin County: fetched into memory,
                                                                         numbers printed, no geometry written anywhere

DATA_DIR is the branch boundary-check-data, RESULTS_CSV the boundary check's (branch product-ux/boundary-check).
Lines and drops use the boundary check's own rule: a lift or run is dropped when under half its length is inside.
An official line is a permit or tenure line, not an inbounds or approved boundary."""
import contextlib, csv, io, json, math, re, sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, str(Path(__file__).parent))
import boundary as bnd  # noqa: E402
import boundary_check as bc  # noqa: E402
import official_boundaries_fetch as fetch  # noqa: E402

PITKIN = "https://maps.pitkincounty.com/arcgis/rest/services/Hosted/SkiAreas/FeatureServer"
CO = ["arapahoe-basin", "aspen-highlands", "breckenridge", "crested-butte", "steamboat", "telluride", "vail", "wolf-creek"]
BC = ["big-white", "cypress", "fernie", "kicking-horse", "kimberley", "panorama", "red-mountain", "revelstoke", "silverstar", "sun-peaks", "whistler", "whitewater"]
UT = ["alta", "brighton", "park-city", "powder-mountain", "snowbasin", "snowbird", "solitude"]
STOP = {"ski", "area", "resort", "mountain", "mount", "the"}
OFFICIAL, OSM, DROP, INK = (25, 95, 215), (235, 130, 0), (220, 30, 40), (35, 40, 48)


def features(fc, name_keys, status_key=None):
    """[{name, status, polys: [[outer, hole, ...]]}] from GeoJSON, points as (lat, lon)."""
    out = []
    for f in fc["features"]:
        g, p = f.get("geometry"), {k.lower(): v for k, v in f["properties"].items()}
        if not g:
            raise SystemExit(f"a feature has no geometry: {p}")
        polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        out.append(dict(name=next((str(p[k]) for k in name_keys if p.get(k)), "(unnamed)"), status=str(p.get(status_key) or "") if status_key else "",
                        polys=[[[(y, x) for x, y, *_ in ring] for ring in poly] for poly in polys]))
    return out


def inside(la, lo, feats):
    """Inside any feature; inside a feature = inside an odd number of one polygon's rings (so holes are out)."""
    c = np.zeros(la.shape, bool)
    for f in feats:
        for poly in f["polys"]:
            one = np.zeros(la.shape, bool)
            for ring in poly:
                one ^= bnd._inside(la, lo, ring)
            c |= one
    return c


def share(geom, feats):
    p = np.asarray(geom, float)
    if len(p) < 2:
        return float(inside(p[:, 0], p[:, 1], feats).mean())
    at = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(p, axis=0).T))])
    s = np.linspace(0, at[-1], 200)
    return float(inside(np.interp(s, at, p[:, 0]), np.interp(s, at, p[:, 1]), feats).mean())


def acres(feats, cell=12.0):
    """Union acres, holes taken out."""
    pts = np.array([q for f in feats for poly in f["polys"] for ring in poly for q in ring])
    (a0, o0), (a1, o1) = pts.min(0), pts.max(0)
    my, mx = 111132.0, 111320.0 * math.cos(math.radians((a0 + a1) / 2))
    w, h = int((o1 - o0) * mx / cell) + 2, int((a1 - a0) * my / cell) + 2
    total = np.zeros((h, w), bool)
    for f in feats:
        for poly in f["polys"]:
            one = np.zeros((h, w), bool)
            for ring in poly:
                im = Image.new("L", (w, h), 0)
                ImageDraw.Draw(im).polygon([((lo - o0) * mx / cell, (a1 - la) * my / cell) for la, lo in ring], fill=1)
                one ^= np.asarray(im) > 0
            total |= one
    return float(total.sum()) * cell * cell / bc.M2_AC


def norm(s):
    return re.sub(r"[^a-z0-9]", "", s.lower())


def match(resort_name, lifts, feats):
    """Official features belonging to a resort: named like it and holding some of its lifts, else holding a quarter of them."""
    total = sum(bc.length_m(l[1]) for l in lifts) or 1.0
    held = [sum(bc.length_m(l[1]) * share(l[1], [f]) for l in lifts) / total for f in feats]
    words = {w for w in re.findall(r"[a-z]{3,}", resort_name.lower())} - STOP
    named = [f for f, s in zip(feats, held) if s > 0.02 and (norm(resort_name) in norm(f["name"]) or words & set(re.findall(r"[a-z]{3,}", f["name"].lower())))]
    if named:
        return named, "name and overlap"
    over = [f for f, s in zip(feats, held) if s >= 0.25]
    return over, "overlap only (name differs)" if over else "no official feature holds its lifts"


def outside(lines, feats):
    out = [f for f in lines if share(f[1], feats) < bnd.MIN_INSIDE]
    total = sum(bc.length_m(f[1]) for f in lines) or 1.0
    return out, round(len(out) / max(1, len(lines)), 3), round(sum(bc.length_m(f[1]) * (1 - share(f[1], feats)) for f in lines) / total, 3)


def baselines(data_dir, ids):
    data = bc.load(data_dir)
    by_bbox = {k: np.array([bc.bbox_of(f.get("geometry")) or (999, -999, 999, -999) for f in v], float) for k, v in data.items()}
    root = bc.ROOT
    res = {r["id"]: r for r in json.loads((root / "src/data/resorts.json").read_text())["resorts"]}
    elev = json.loads((root / "src/data/resort-elevations.json").read_text())["resorts"]
    for rid in ids:
        with contextlib.redirect_stdout(io.StringIO()):
            b = bc.baseline(rid, res[rid], elev.get(rid, {}), data, by_bbox)
        yield rid, res[rid].get("name", rid), b


def row_for(rid, name, b, feats, old, how):
    out_l, ln, ll = outside(b["lifts"], feats) if feats else ([], "", "")
    out_r, rn, rl = outside(b["runs"], feats) if feats else ([], "", "")
    polys = [p for f in feats for p in f["polys"]]
    return dict(resort=rid, official_names="; ".join(f["name"] + (f" [{f['status']}]" if f["status"] else "") for f in feats), matched_by=how,
                official_acres=round(acres(feats)) if feats else "", osm_acres=old["polygon_acres"], traced_acres=old["traced_acres"],
                polygons=len(polys) or "", holes=sum(len(p) - 1 for p in polys) if feats else "",
                lifts=len(b["lifts"]), lifts_outside=len(out_l) if feats else "", lifts_outside_share=ln, lift_length_outside_share=ll,
                runs=len(b["runs"]), runs_outside=len(out_r) if feats else "", runs_outside_share=rn, run_length_outside_share=rl,
                named_lifts_dropped="; ".join(f[0].get("name") for f in out_l if f[0].get("name")),
                osm_lifts_dropped=old["lifts_dropped"], osm_runs_dropped=old["runs_dropped"], osm_named_lifts_dropped=old["lifts_dropped_names"])


def tile(rid, name, b, feats, ring_file, row):
    W, H = 1080, 1240
    t = Image.new("RGB", (W, H), "white")
    d = ImageDraw.Draw(t)
    d.text((24, 14), name, fill=INK, font=bc.font(46, True))
    d.text((24, 74), f"official {row['official_acres']:,} ac / OpenSkiMap {row['osm_acres'] or 'none'} ac / map now {row['traced_acres']} ac", fill=INK, font=bc.font(30))
    d.text((24, 116), f"outside official line: {row['lifts_outside']} of {row['lifts']} lifts, {row['runs_outside']} of {row['runs']} runs", fill=DROP, font=bc.font(30))
    rings = json.loads(ring_file.read_text()) if ring_file.exists() else {}
    osm = rings.get("rings") or ([rings["ring"]] if "ring" in rings else [])
    g, m = bc.grid_for(b["crop"])
    pts = [g.P(la, lo) for fs in (b["runs"], b["lifts"]) for f in fs for la, lo in f[1]]
    pts += [g.P(la, lo) for f in feats for p in f["polys"] for r in p for la, lo in r] + [g.P(la, lo) for r in osm for la, lo in r]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    side = max(max(xs) - min(xs), max(ys) - min(ys)) * 1.06
    ox, oy = (max(xs) + min(xs)) / 2 - side / 2, (max(ys) + min(ys)) / 2 - side / 2
    size = 1040
    f = size * 2 / side
    P = lambda la, lo: ((g.P(la, lo)[0] - ox) * f, (g.P(la, lo)[1] - oy) * f)  # noqa: E731
    im = Image.new("RGB", (size * 2, size * 2), "white")
    q = ImageDraw.Draw(im)
    line = lambda p, c, w: q.line([P(*x) for x in p], fill=c, width=w, joint="curve")  # noqa: E731
    for x in b["runs"]:
        line(x[1], DROP if share(x[1], feats) < bnd.MIN_INSIDE else (150, 155, 165), 3)
    for x in b["lifts"]:
        out = share(x[1], feats) < bnd.MIN_INSIDE
        line(x[1], DROP if out else INK, 13 if out else 6)
    for r in osm:
        line(r + r[:1], OSM, 8)
    for x in feats:
        for poly in x["polys"]:
            for r in poly:
                line(r + r[:1], OFFICIAL, 8)
    t.paste(im.resize((size, size), Image.LANCZOS), (20, 170))
    return t


def sheets(tiles, out):
    pages = math.ceil(len(tiles) / 2)
    for n in range(pages):
        chunk = tiles[n * 2:n * 2 + 2]
        s = Image.new("RGB", (1080, 190 + 1240 * len(chunk)), "white")
        d = ImageDraw.Draw(s)
        d.text((24, 12), f"Utah: official line vs OpenSkiMap ({n + 1}/{pages})", fill=INK, font=bc.font(38, True))
        for i, (c, label) in enumerate(((OFFICIAL, "official (UGRC, simplified)"), (OSM, "OpenSkiMap"), (DROP, "outside official"), (INK, "lift"))):
            x, y = 24 + (i % 2) * 520, 72 + (i // 2) * 40
            d.line([(x, y + 16), (x + 60, y + 16)], fill=c, width=9)
            d.text((x + 74, y), label, fill=INK, font=bc.font(28))
        d.text((24, 154), "UGRC SGID, CC BY 4.0, lines unchanged. (c) OpenStreetMap contributors, ODbL.", fill=INK, font=bc.font(24))
        for i, t in enumerate(chunk):
            s.paste(t, (0, 190 + i * 1240))
        s.save(out / f"utah-{n + 1:02d}.png")


def run(data_dir, results, ids, feats, out=None, rings_dir=None):
    old = {r["id"]: r for r in csv.DictReader(open(results))}
    rows, tiles = [], []
    for rid, name, b in baselines(data_dir, ids):
        hit, how = match(name, b["lifts"], feats)
        live = [f for f in hit if "propos" not in f["status"].lower()]
        row = row_for(rid, name, b, live, old[rid], how)
        planned = [f for f in hit if f not in live]
        row["proposed_names"] = "; ".join(f["name"] for f in planned)
        row["proposed_acres"] = round(acres(planned)) if planned else ""
        rows.append(row)
        print("ROW " + json.dumps(row, ensure_ascii=False), flush=True)
        if out and live:
            tiles.append(tile(rid, name, b, live, rings_dir / f"{rid}.json", row))
    if out:
        with open(out / "utah.csv", "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=list(rows[0]))
            w.writeheader(); w.writerows(rows)
        sheets(tiles, out)


def closed(data_dir, results):
    """BC (catalogue licence "Access Only") and Pitkin County: nothing of the geometry is written or printed."""
    failed = []
    try:
        fc = fetch.arcgis_geojson(fetch.BC_LAYER)
        bcf = features(fc, ("resort_name",), "project_status")
        print(f"BC tenure: {len(bcf)} features; PROJECT_STATUS counts {({s: sum(f['status'] == s for f in bcf) for s in sorted({f['status'] for f in bcf})})}")
        print("BC resort names: " + "; ".join(sorted({f["name"] for f in bcf})))
        run(data_dir, results, BC, bcf)
    except (Exception, SystemExit) as e:
        failed.append("bc")
        print(f"::error::BC comparison failed: {e}", flush=True)
    try:
        svc = fetch.getj(PITKIN, {"f": "json"})
        item = fetch.getj(fetch.AGOL + "content/items/" + svc["serviceItemId"], {"f": "json"}) if svc.get("serviceItemId") else {}
        layers = svc["layers"]
        meta = fetch.getj(f"{PITKIN}/{layers[0]['id']}", {"f": "json"})
        print("PITKIN service: " + json.dumps({k: svc.get(k) for k in ("serviceDescription", "copyrightText", "serviceItemId")}))
        print("PITKIN layer: " + json.dumps({k: meta.get(k) for k in ("name", "description", "copyrightText", "editingInfo")}))
        print("PITKIN item: " + json.dumps({k: item.get(k) for k in ("title", "licenseInfo", "modified", "accessInformation")}))
        pk = features(fetch.arcgis_geojson(f"{PITKIN}/{layers[0]['id']}"), ("name", "skiarea", "ski_area", "label"))
        print("PITKIN names: " + "; ".join(f["name"] for f in pk))
        run(data_dir, results, ["aspen-highlands"], pk)
    except (Exception, SystemExit) as e:
        failed.append("pitkin")
        print(f"::error::Pitkin County comparison failed: {e}", flush=True)
    try:  # listing only: do other Colorado counties publish a ski-area layer?
        for county in ("Summit", "Eagle", "Routt", "San Miguel", "Gunnison", "Mineral", "Clear Creek"):
            for r in fetch.getj(fetch.AGOL + "search", {"q": f'ski AND "{county} County" AND type:"Feature Service"', "num": 100, "f": "json"})["results"]:
                if re.search(r"ski.?(area|resort)", r["title"], re.I):
                    print(f"COUNTY {county} | {r['title']} | {r['owner']} | {r['url']}")
    except Exception as e:
        failed.append("county search")
        print(f"::error::county search failed: {e}", flush=True)
    if failed:
        sys.exit("failed: " + ", ".join(failed))


if __name__ == "__main__":
    data_dir, results, out_dir, mode, *rest = sys.argv[1:]
    if mode == "closed":
        closed(data_dir, results)
    else:
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        run(data_dir, results, UT, features(json.loads(Path(rest[0]).read_text()), ("name",)), out, Path(results).parent / "rings")
