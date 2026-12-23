"""Boundary check (side branch, not live): would each resort's OpenSkiMap ski-area polygon work as its map boundary?

    boundary_check.py DATA_DIR OUT_DIR       (DATA_DIR = the boundary-check-data branch: the cut OpenSkiMap exports)

For every mapped resort it reproduces the current map's inputs with terrain_pilot.py's own rules (ski area and its
fallbacks, crop, operating lifts, run-traced outline), then tests the polygon with boundary.py's rules. Writes
results.csv, summary.md, rings/<id>.json and contact sheets. Draws no map and writes nothing under scripts/maps/boundaries."""
import collections, contextlib, csv, gzip, io, json, math, re, sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.ndimage import binary_fill_holes, label as cc_label

sys.path.insert(0, str(Path(__file__).parent))
import boundary as bnd  # noqa: E402
import resort_map as rm  # noqa: E402
import terrain_pilot as tp  # noqa: E402

ROOT = rm.ROOT
M2_AC = 4046.86
# Screening thresholds: they only decide which resorts to look at first. Every ring still needs an eye.
MAX_DROP = 0.05                 # share of run or lift LENGTH dropped
RATIO = (0.90, 1.5)             # polygon acres / run-traced acres
MAX_LOST = 0.10                 # share of today's coloured terrain the new map would no longer colour
MAX_OVERLAP = 0.05              # share of the polygon shared with another downhill ski area
MIN_VERTS = 20
UNSERVED = 3                    # runs today's "no lift near" rule leaves off that the polygon would bring back


def load(data):
    out = {}
    for k in ("ski_areas", "lifts", "runs"):
        with gzip.open(Path(data) / f"{k}.geojson.gz", "rt") as f:
            out[k] = json.load(f)["features"]
    return out


def bbox_of(g):
    pts = [p for r in rm.rings_of(g) for p in r] or ([(g["coordinates"][1], g["coordinates"][0])] if g and g.get("type") == "Point" else [])
    if not pts:
        return None
    a = np.array(pts)
    return a[:, 0].min(), a[:, 0].max(), a[:, 1].min(), a[:, 1].max()


def length_m(g):
    a = np.asarray(g, float)
    if len(a) < 2:
        return 0.0
    k = math.cos(math.radians(a[0, 0]))
    return float(np.hypot(np.diff(a[:, 0]) * 111320, np.diff(a[:, 1]) * 111320 * k).sum())


def inside_share(geom, rings):
    """bnd.share_inside for one or more rings (inside = inside any of them)."""
    if len(rings) == 1:
        return bnd.share_inside(geom, rings[0])
    p = np.asarray(geom, float)
    seg = np.hypot(*np.diff(p, axis=0).T)
    at = np.concatenate([[0], np.cumsum(seg)])
    s = np.linspace(0, at[-1], 200)
    la, lo = np.interp(s, at, p[:, 0]), np.interp(s, at, p[:, 1])
    c = np.zeros(la.shape, bool)
    for r in rings:
        c |= bnd._inside(la, lo, r)
    return float(c.mean())


def split(features, rings, names=()):
    kept, dropped = [], []
    for f in features:
        (kept if f[0].get("name") in names or inside_share(f[1], rings) >= bnd.MIN_INSIDE else dropped).append(f)
    return kept, dropped


def fill(mask, rings, g):
    for r in rings:
        mask = bnd.fill(mask, r, g)
    return mask


def baseline(rid, r, elev, data, by_bbox):
    """Today's map inputs. Returns a dict, or raises SystemExit with the pipeline's own sentence."""
    rm.EXTRA_IDS.clear()
    pt = r.get("nws") or r.get("latlon")
    local = {}

    def stream(kind):
        yield from (data[kind] if kind == "ski_areas" else local[kind])
    rm.stream_features = stream

    def near(kind, la0, la1, lo0, lo1):
        b = by_bbox[kind]
        hit = (b[:, 1] >= la0) & (b[:, 0] <= la1) & (b[:, 3] >= lo0) & (b[:, 2] <= lo1)
        return [data[kind][i] for i in np.where(hit)[0]]

    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        rings, area_name = rm.ski_area(r, elev.get("osm_id"), elev.get("osm_name") or r.get("name"))
        oid = elev.get("osm_id") or ("fallback" if rm.EXTRA_IDS else None)
        pts = np.array([p for ring in rings for p in ring])
        la0, la1, lo0, lo1 = pts[:, 0].min(), pts[:, 0].max(), pts[:, 1].min(), pts[:, 1].max()
        lat_c, lon_c = (la0 + la1) / 2, (lo0 + lo1) / 2
        k = math.cos(math.radians(lat_c))
        half_km = max((la1 - la0) * 111.32, (lo1 - lo0) * 111.32 * k) / 2 + 0.45

        def get():
            crop = (lon_c - half_km / (111.32 * k), lat_c - half_km / 111.32, lon_c + half_km / (111.32 * k), lat_c + half_km / 111.32)
            for kind in ("lifts", "runs"):
                local[kind] = near(kind, crop[1], crop[3], crop[0], crop[2])
            return (crop,) + rm.lifts_runs(crop, oid)
        crop, lifts, runs = get()
        for _ in range(3):
            allp = np.array(pts.tolist() + [p for f in (lifts + runs) for p in f[1]])
            a0, a1, o0, o1 = allp[:, 0].min(), allp[:, 0].max(), allp[:, 1].min(), allp[:, 1].max()
            need = max((a1 - a0) * 111.32, (o1 - o0) * 111.32 * k) / 2 + 0.45
            if need <= half_km * 1.01:
                break
            lat_c, lon_c = (a0 + a1) / 2, (o0 + o1) / 2
            k = math.cos(math.radians(lat_c))
            half_km = need
            crop, lifts, runs = get()
    lifts = [l for l in lifts if l[0].get("status") in (None, "operating")]
    text = log.getvalue()
    point_only = "is a point, no outline" in text
    fallback = "by distance only" if "by distance only" in text else "by name" if "matched by name and distance" in text else ""
    ids = set(rm.EXTRA_IDS) if fallback else {elev.get("osm_id")}
    tagged = sum(1 for f in runs if rm.member_of(f[0], oid)) == len(runs) if oid else False
    return dict(rings=[] if point_only else rings, area_name=area_name, ids=ids - {None}, fallback=fallback, point_only=point_only,
                crop=crop, lifts=lifts, runs=runs, tagged=tagged)


def grid_for(crop, width=1800):
    lat = (crop[1] + crop[3]) / 2
    h = int(round(width * (crop[3] - crop[1]) / ((crop[2] - crop[0]) * math.cos(math.radians(lat)))))
    return tp.Grid(crop, width, h), (crop[3] - crop[1]) * 111320.0 / h


def measure(b, rings, names=()):
    """Acres and drops for a candidate boundary against today's runs and lifts."""
    g, m = grid_for(b["crop"])
    ac = lambda mask: float(mask.sum()) * m * m / M2_AC  # noqa: E731
    with contextlib.redirect_stdout(io.StringIO()):
        pruned, unserved = tp.prune_runs(b["runs"], b["lifts"], g, m)
        now, _t = tp.trace_outline(pruned, g, m)
    kept_l, out_l = split(b["lifts"], rings, names)
    kept_r, out_r = split(b["runs"], rings)
    poly = fill(np.zeros((g.h, g.w), bool), rings, g)
    if kept_r:
        with contextlib.redirect_stdout(io.StringIO()):
            try:
                new, _t = tp.trace_outline(kept_r, g, m)
            except SystemExit:
                new = np.zeros_like(poly)
    else:
        new = np.zeros_like(poly)
    new = fill(new, rings, g)
    served = {id(f) for f in pruned}
    back = [f for f in kept_r if id(f) not in served]     # left off today as out of reach of any lift; a ring file brings them back
    tl = lambda fs: sum(length_m(f[1]) for f in fs)  # noqa: E731
    return dict(back=back, g=g, m=m, now=now, new=new, poly=poly, kept_l=kept_l, out_l=out_l, kept_r=kept_r, out_r=out_r,
                poly_ac=ac(poly), now_ac=ac(now), new_ac=ac(new), lost_ac=ac(now & ~new), gained_ac=ac(new & ~now),
                drop_run_n=len(out_r) / max(1, len(b["runs"])), drop_run_len=tl(out_r) / max(1.0, tl(b["runs"])),
                drop_lift_n=len(out_l) / max(1, len(b["lifts"])), drop_lift_len=tl(out_l) / max(1.0, tl(b["lifts"])))


def neighbours(b, m, data, by_bbox):
    """Other downhill ski areas sharing ground with the candidate polygon: [(name, acres, rings)]."""
    W, S, E, N = b["crop"]
    bb = by_bbox["ski_areas"]
    hit = (bb[:, 1] >= S) & (bb[:, 0] <= N) & (bb[:, 3] >= W) & (bb[:, 2] <= E)
    out = []
    for i in np.where(hit)[0]:
        f = data["ski_areas"][i]
        p = f["properties"]
        if p.get("id") in b["ids"] or "downhill" not in (p.get("activities") or []):
            continue
        rings = [r for r in rm.rings_of(f["geometry"]) if len(r) > 2]
        if not rings:
            continue
        g = m["g"]
        over = float((fill(np.zeros((g.h, g.w), bool), rings, g) & m["poly"]).sum()) * m["m"] ** 2 / M2_AC
        if over >= 5:
            out.append((p.get("name") or "(unnamed)", over, rings))
    return sorted(out, key=lambda x: -x[1])


def font(sz, bold=False):
    for p in (f"/usr/share/fonts/truetype/dejavu/DejaVuSans{'-Bold' if bold else ''}.ttf",):
        if Path(p).exists():
            return ImageFont.truetype(p, sz)
    return ImageFont.load_default(sz)


TW, TH, HEAD = 540, 690, 150
INK, RED, ORANGE, BLUE = (35, 40, 48), (220, 30, 40), (235, 140, 0), (25, 95, 215)
PURPLE = (150, 50, 190)


def picture(b, m, nb, rings, size):
    """The comparison picture: today's coloured terrain grey, candidate ring blue, dropped lines red."""
    g = m["g"]
    pts = [g.P(la, lo) for fs in (b["runs"], b["lifts"]) for f in fs for la, lo in f[1]] + [g.P(*p) for r in rings for p in r]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    side = max(max(xs) - min(xs), max(ys) - min(ys)) * 1.08
    ox, oy = (max(xs) + min(xs)) / 2 - side / 2, (max(ys) + min(ys)) / 2 - side / 2
    S = size * 2
    f = S / side
    base = np.full((g.h, g.w, 3), 255, np.uint8)
    base[m["now"]] = (208, 210, 214)
    im = Image.fromarray(base).crop((int(ox), int(oy), int(ox + side), int(oy + side)))
    # outside the source array crop() pads black: paint that white
    arr = np.array(im); arr[(arr == 0).all(-1)] = 255
    im = Image.fromarray(arr).resize((S, S))
    d = ImageDraw.Draw(im)
    P = lambda la, lo: ((g.P(la, lo)[0] - ox) * f, (g.P(la, lo)[1] - oy) * f)  # noqa: E731
    line = lambda pts_, c, w: d.line([P(*p) for p in pts_], fill=c, width=w, joint="curve")  # noqa: E731
    for _n, _a, rr in nb:
        for r in rr:
            seq = r + r[:1]
            for a, c in zip(seq, seq[1:]):
                (x0, y0), (x1, y1) = P(*a), P(*c)
                n = max(1, int(math.hypot(x1 - x0, y1 - y0) // 14))
                for i in range(0, n, 2):
                    d.line([(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n), (x0 + (x1 - x0) * (i + 1) / n, y0 + (y1 - y0) * (i + 1) / n)], fill=ORANGE, width=4)
    for fs, c, w in ((m["kept_r"], (90, 96, 105), 2), (m["out_r"], RED, 4), (m.get("back", []), PURPLE, 4)):
        for x in fs:
            line(x[1] + (x[1][:1] if x[2] else []), c, w)
    for fs, c, w in ((m["kept_l"], INK, 4), (m["out_l"], RED, 9)):
        for x in fs:
            line(x[1], c, w)
            for p in (x[1][0], x[1][-1]):
                px, py = P(*p)
                d.ellipse([px - w, py - w, px + w, py + w], fill=c)
    for r in rings:
        line(r + r[:1], BLUE, 6)
    return im.resize((size, size), Image.LANCZOS)


def wrap(d, text, f, width):
    text = re.sub(r"[\u3000-\u9fff\uff00-\uffef]+[ ]?", "", text)      # the sheet's font has no Japanese glyphs; names stay in the CSV
    text = re.sub(r"(: |, )(?:, )+", r"\1", text)
    out, cur = [], ""
    for w in text.split():
        t = (cur + " " + w).strip()
        if d.textlength(t, font=f) > width and cur:
            out.append(cur); cur = w
        else:
            cur = t
    return out + [cur]


def tile(row, b, m, nb, rings):
    t = Image.new("RGB", (TW, TH), "white")
    d = ImageDraw.Draw(t)
    d.text((12, 8), row["name"][:32], fill=INK, font=font(30, True))
    y = 48
    if not rings:
        d.text((12, y), "No usable polygon", fill=RED, font=font(26, True))
        for ln in wrap(d, row["why"], font(22), TW - 24):
            y += 34
            d.text((12, y), ln, fill=INK, font=font(22))
    if b is not None:
        if rings:
            d.text((12, y), f"polygon {row['polygon_acres']:,} ac / map now {row['traced_acres']:,} ac", fill=INK, font=font(22))
            d.text((12, y + 28), f"dropped: runs {row['runs_dropped']} of {row['runs']}, lifts {row['lifts_dropped']} of {row['lifts']}", fill=RED if row["runs_dropped"] or row["lifts_dropped"] else INK, font=font(22))
            yy = y + 58
            for ln in wrap(d, row["why"] or "no screen tripped", font(19), TW - 24)[:3]:
                d.text((12, yy), ln, fill=(100, 70, 0), font=font(19)); yy += 24
        t.paste(picture(b, m, nb, rings, 500), (20, 180))
    d.rectangle([0, 0, TW - 1, TH - 1], outline=(190, 190, 190))
    return t


def sheets(tiles, title, stem, out):
    paths = []
    n = 6
    pages = math.ceil(len(tiles) / n)
    for p in range(pages):
        chunk = tiles[p * n:(p + 1) * n]
        s = Image.new("RGB", (TW * 2, HEAD + TH * math.ceil(len(chunk) / 2)), "white")
        d = ImageDraw.Draw(s)
        d.text((20, 14), f"{title}  ({p + 1}/{pages})", fill=INK, font=font(34, True))
        d.line([(20, 82), (70, 82)], fill=BLUE, width=7); d.text((80, 70), "candidate boundary", fill=INK, font=font(22))
        d.rectangle([340, 72, 390, 94], fill=(208, 210, 214)); d.text((400, 70), "coloured on the map now", fill=INK, font=font(22))
        d.line([(720, 82), (770, 82)], fill=RED, width=7); d.text((780, 70), "would be dropped", fill=INK, font=font(22))
        d.line([(20, 120), (70, 120)], fill=INK, width=5); d.text((80, 108), "lift", fill=INK, font=font(22))
        d.line([(150, 120), (200, 120)], fill=(90, 96, 105), width=2); d.text((210, 108), "run", fill=INK, font=font(22))
        for x in range(340, 390, 16):
            d.line([(x, 120), (x + 9, 120)], fill=ORANGE, width=5)
        d.text((400, 108), "another ski area", fill=INK, font=font(22))
        d.line([(720, 120), (770, 120)], fill=PURPLE, width=5); d.text((780, 108), "run brought back", fill=INK, font=font(22))
        for i, t in enumerate(chunk):
            s.paste(t, ((i % 2) * TW, HEAD + (i // 2) * TH))
        path = out / f"{stem}-{p + 1:02d}.png"
        s.save(path)
        paths.append(path)
    return paths


def main(data_dir, out_dir):
    out = Path(out_dir)
    (out / "sheets").mkdir(parents=True, exist_ok=True)
    (out / "rings").mkdir(exist_ok=True)
    data = load(data_dir)
    by_bbox = {k: np.array([bbox_of(f.get("geometry")) or (999, -999, 999, -999) for f in v], float) for k, v in data.items()}
    ids = [k for k in json.loads((ROOT / "public/terrain/index.json").read_text()) if not k.startswith("_")]
    res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
    elev = json.loads((ROOT / "src/data/resort-elevations.json").read_text())["resorts"]
    area_by_id = {f["properties"].get("id"): f for f in data["ski_areas"]}
    rows, tiles, drawn = [], {}, {}
    for n, rid in enumerate(ids):
        r, e = res[rid], elev.get(rid, {})
        row = dict(id=rid, name=r.get("name", rid), category="", why="", osm_id=e.get("osm_id") or "", osm_name="", fallback="", geometry="", sources="",
                   rings="", holes="", vertices="", m_per_vertex="", polygon_acres="", traced_acres="", ratio="", new_coloured_acres="",
                   lost_acres="", gained_acres="", runs="", runs_dropped="", run_drop_share_n="", run_drop_share_len="",
                   lifts="", lifts_dropped="", lift_drop_share_n="", lift_drop_share_len="", lifts_dropped_names="", unserved_runs_added="", neighbours="", has_approved_ring="")
        b = m = None
        nb, rings, why = [], [], []
        try:
            b = baseline(rid, r, e, data, by_bbox)
        except SystemExit as ex:
            row.update(category="no usable polygon", why=str(ex.code))
        if b is not None:
            rings = b["rings"]
            row.update(osm_name=b["area_name"] or "", fallback=b["fallback"], has_approved_ring="yes" if bnd.load(rid) else "")
            geoms = [area_by_id[i] for i in b["ids"] if i in area_by_id]
            row["geometry"] = "+".join(sorted({f["geometry"]["type"] for f in geoms}))
            row["sources"] = "+".join(sorted({s.get("type", "?") for f in geoms for s in f["properties"].get("sources") or []}))
            if not rings:
                row.update(category="no usable polygon", why="OpenSkiMap maps this resort as a point only", geometry="Point")
                m = measure(b, [[(0, 0), (0, 1e-9), (1e-9, 0)]])   # for the picture only: nothing is inside
                m.update(kept_l=b["lifts"], out_l=[], kept_r=b["runs"], out_r=[])
            else:
                m = measure(b, rings, bnd.keep(rid))
                nb = neighbours(b, m, data, by_bbox)
                holes = sum(len(f["geometry"]["coordinates"]) - 1 if f["geometry"]["type"] == "Polygon" else sum(len(p) - 1 for p in f["geometry"]["coordinates"])
                            for f in geoms if f["geometry"]["type"] in ("Polygon", "MultiPolygon"))
                verts = sum(len(x) - (x[0] == x[-1]) for x in rings)
                per = sum(length_m(x + x[:1]) for x in rings)
                ratio = m["poly_ac"] / max(1.0, m["now_ac"])
                named = [l[0].get("name") for l in m["out_l"] if l[0].get("name")]
                row.update(rings=len(rings), holes=holes, vertices=verts, m_per_vertex=round(per / verts), polygon_acres=round(m["poly_ac"]),
                           traced_acres=round(m["now_ac"]), ratio=round(ratio, 2), new_coloured_acres=round(m["new_ac"]),
                           lost_acres=round(m["lost_ac"]), gained_acres=round(m["gained_ac"]), runs=len(b["runs"]), runs_dropped=len(m["out_r"]),
                           run_drop_share_n=round(m["drop_run_n"], 3), run_drop_share_len=round(m["drop_run_len"], 3), lifts=len(b["lifts"]),
                           lifts_dropped=len(m["out_l"]), lift_drop_share_n=round(m["drop_lift_n"], 3), lift_drop_share_len=round(m["drop_lift_len"], 3),
                           lifts_dropped_names="; ".join(named), unserved_runs_added=len(m["back"]), neighbours="; ".join(f"{a} ({c:,.0f} ac)" for a, c, _ in nb))
                if b["fallback"]:
                    why.append(f"stored OpenSkiMap id not used: area found {b['fallback']}")
                if named:
                    why.append("named lifts dropped: " + ", ".join(named[:4]) + (f" +{len(named) - 4}" if len(named) > 4 else ""))
                if m["drop_lift_len"] > MAX_DROP and not named:
                    why.append(f"{m['drop_lift_len']:.0%} of lift length dropped")
                if m["drop_run_len"] > MAX_DROP:
                    why.append(f"{m['drop_run_len']:.0%} of run length dropped")
                if m["lost_ac"] > MAX_LOST * m["now_ac"]:
                    why.append(f"loses {m['lost_ac']:,.0f} ac now coloured")
                if ratio < RATIO[0]:
                    why.append("polygon smaller than the terrain")
                if ratio > RATIO[1]:
                    why.append(f"polygon {ratio:.1f}x the terrain coloured now")
                if len(m["back"]) >= UNSERVED:
                    why.append(f"brings back {len(m['back'])} runs left off today because no lift reaches them")
                if len(rings) > 1:
                    why.append(f"{len(rings)} separate rings (boundary.py takes one)")
                if nb and sum(a for _, a, _r in nb) > MAX_OVERLAP * m["poly_ac"]:
                    why.append("overlaps " + ", ".join(a for a, _, _r in nb[:2]))
                if verts < MIN_VERTS:
                    why.append(f"only {verts} vertices")
                row.update(category="suspect" if why else "likely good", why="; ".join(why))
                (out / "rings" / f"{rid}.json").write_text(json.dumps({
                    "source": f"OpenSkiMap ski_areas {' '.join(sorted(b['ids']))} (OpenStreetMap contributors, ODbL). CANDIDATE: not checked by eye, not approved.",
                    **({"ring": [[round(a, 6), round(o, 6)] for a, o in rings[0]]} if len(rings) == 1 else
                       {"rings": [[[round(a, 6), round(o, 6)] for a, o in x] for x in rings]})}))
        rows.append(row)
        row["_ids"] = tuple(sorted(b["ids"])) if b is not None else ()
        drawn[rid] = (b, m, nb, rings)
        print(f"{n + 1}/{len(ids)} {rid}: {row['category']}  {row['why']}", flush=True)

        if rid == "big-sky" and b is not None:
            control(b, bnd.load(rid), rings, bnd.keep(rid), out)

    # two resorts whose candidate is the same OpenSkiMap area would both be coloured over the whole shared domain
    used = collections.defaultdict(list)
    for x in rows:
        if x["category"] != "no usable polygon":
            used[x["_ids"]].append(x["id"])
    for x in rows:
        same = [i for i in used.get(x.get("_ids"), []) if i != x["id"]]
        if same:
            x["category"] = "suspect"
            x["why"] = "; ".join(filter(None, [x["why"], "same polygon as " + ", ".join(same)]))
        if x["id"] == "big-sky":
            x["category"], x["why"] = "approved (control)", "Approved ring already live; screens it trips: " + x["why"]
        x.pop("_ids", None)
    for x in rows:
        tiles[x["id"]] = tile(x, *drawn[x["id"]])

    def severity(x):
        return max(float(x["run_drop_share_len"] or 0), float(x["lift_drop_share_len"] or 0), float(x["lost_acres"] or 0) / max(1, float(x["traced_acres"] or 1)))
    order = {"no usable polygon": 0, "suspect": 1, "likely good": 2, "approved (control)": 3}
    rows.sort(key=lambda x: (order[x["category"]], -severity(x), x["name"]))
    with open(out / "results.csv", "w", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0]), extrasaction="ignore")
        w.writeheader(); w.writerows(rows)
    counts = collections.Counter(x["category"] for x in rows)
    for cat, stem, title in (("likely good", "1-likely-good", "Likely good"), ("suspect", "2-suspect", "Suspect"), ("no usable polygon", "3-no-polygon", "No usable polygon")):
        picked = [tiles[x["id"]] for x in rows if x["category"] == cat]
        if picked:
            sheets(picked, f"{title}: {len(picked)} resorts", stem, out / "sheets")
    meta = json.loads((Path(data_dir) / "meta.json").read_text())
    (out / "summary.md").write_text(f"Boundary check of {len(rows)} mapped resorts; OpenSkiMap fetched by run {meta['run']}.\n\n"
                                    + "".join(f"- {k}: {v}\n" for k, v in counts.items()))
    print(dict(counts))


def control(b, approved, rings, names, out):
    """Big Sky: the approved ring against OpenSkiMap's polygon."""
    a, o = measure(b, [approved], names), measure(b, rings, names)
    only_a, only_o = a["poly"] & ~o["poly"], o["poly"] & ~a["poly"]
    ac = lambda x: float(x.sum()) * a["m"] ** 2 / M2_AC  # noqa: E731
    lines = []
    for label, x in (("approved", a), ("OpenSkiMap", o)):
        lines.append(f"{label}: {x['poly_ac']:,.0f} ac; drops {len(x['out_r'])} of {len(b['runs'])} runs, {len(x['out_l'])} of {len(b['lifts'])} lifts"
                     f" ({', '.join(l[0].get('name') or 'unnamed' for l in x['out_l']) or 'none'})")
    lines.append(f"shared {ac(a['poly'] & o['poly']):,.0f} ac; only approved {ac(only_a):,.0f} ac; only OpenSkiMap {ac(only_o):,.0f} ac")
    (out / "big-sky-control.txt").write_text("\n".join(lines) + "\n")
    s = Image.new("RGB", (1080, 1280), "white")
    d = ImageDraw.Draw(s)
    d.text((20, 14), "Big Sky control", fill=INK, font=font(34, True))
    y = 64
    for ln in lines:
        for w in wrap(d, ln, font(21), 1040):
            d.text((20, y), w, fill=INK, font=font(21)); y += 28
    for ln in ("Blue = the approved ring. OpenSkiMap's polygon lies under it (same line).", "Red = dropped by either one."):
        d.text((20, y + 4), ln, fill=INK, font=font(21)); y += 28
    s.paste(picture(b, {**o, "kept_l": o["kept_l"]}, [("OpenSkiMap", 0, rings)], [approved], 1000), (40, 260))
    s.save(out / "sheets" / "0-big-sky-control.png")
    print("\n".join(lines))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
