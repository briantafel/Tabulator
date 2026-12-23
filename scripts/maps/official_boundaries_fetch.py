"""Fetch official ski-area boundary layers (side branch, not live; Brian approved the pull 2026-12-23).

    official_boundaries_fetch.py OUT_DIR

OUT_DIR holds what the branch official-boundaries-data already has; a source fetched within FRESH_DAYS is kept and not
asked again. Files are saved as received. Geometry is saved only when the source's own licence text allows
redistribution (the repo is public); otherwise only the metadata is kept. A source that fails is recorded in
manifest.json under its name and the script exits 1. A 401/403 is reported, never worked around."""
import datetime, hashlib, html, io, json, re, sys, time, urllib.error, urllib.parse, urllib.request, zipfile
from pathlib import Path

FRESH_DAYS = 30
UA = {"User-Agent": "ski-boundary-fetch/1.0"}
BC_LAYER = "https://delivery.maps.gov.bc.ca/arcgis/rest/services/mpcm/bcgwpub/MapServer/20"
BC_CKAN = "https://catalogue.data.gov.bc.ca/api/3/action/"
BC_ID = "c5b1f47a-518a-4815-88c1-cd3c0245e727"
UT_LAYER = "https://services1.arcgis.com/99lidPhWCzftIe9K/ArcGIS/rest/services/SkiAreaBoundaries/FeatureServer/0"
UT_LICENCE = "https://gis.utah.gov/documentation/policy/license/"
CO_PAGE = "https://www.fs.usda.gov/Internet/FSE_DOCUMENTS/stelprdb5145325.htm"
EDW = "https://apps.fs.usda.gov/arcx/rest/services/EDW"
AGOL = "https://www.arcgis.com/sharing/rest/"
RESTRICTED = re.compile(r"(not|n't|no)\b[^.]{0,60}\b(redistribut|reproduc|copied|shared)|prohibit|proprietary|confidential|all rights reserved", re.I)


def get(url, params=None):
    if params:
        url += "?" + urllib.parse.urlencode(params)
    for attempt in (1, 2, 3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=90) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code < 500 or attempt == 3:
                raise RuntimeError(f"HTTP {e.code} from {url}") from None
            print(f"HTTP {e.code} (try {attempt} of 3): {url}", flush=True)
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            if attempt == 3:
                raise RuntimeError(f"{e} from {url}") from None
            print(f"{e} (try {attempt} of 3): {url}", flush=True)
        time.sleep(20 * attempt)


def getj(url, params=None):
    d = json.loads(get(url, params))
    if isinstance(d, dict) and d.get("error"):
        raise RuntimeError(f"error in the answer from {url}: {d['error']}")
    return d


def save(out, name, data):
    p = out / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data if isinstance(data, bytes) else json.dumps(data, ensure_ascii=False, indent=1).encode())
    return {"file": name, "bytes": p.stat().st_size, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}


def arcgis_geojson(layer):
    """Every feature of an ArcGIS layer as WGS84 GeoJSON; the count must match the server's own count."""
    want = getj(layer + "/query", {"where": "1=1", "returnCountOnly": "true", "f": "json"})["count"]
    feats = []
    while len(feats) < want:
        page = getj(layer + "/query", {"where": "1=1", "outFields": "*", "outSR": 4326, "resultOffset": len(feats), "resultRecordCount": 200, "f": "geojson"})
        if not page.get("features"):
            break
        feats += page["features"]
    if len(feats) != want or not want:
        raise RuntimeError(f"{layer}: got {len(feats)} features, server counts {want}")
    return {"type": "FeatureCollection", "features": feats}


def ckan(rec):
    keys = ("id", "name", "title", "license_title", "license_url", "record_publish_date", "record_last_modified", "metadata_modified", "object_name", "notes")
    d = {k: rec.get(k) for k in keys}
    d["object_names"] = sorted({r.get("object_name") for r in rec.get("resources") or [] if r.get("object_name")})
    return d


def bc_tenure(out):
    rec = ckan(getj(BC_CKAN + "package_show", {"id": BC_ID})["result"])
    layer = getj(BC_LAYER, {"f": "json"})
    files = [save(out, "bc/tenure_catalogue.json", rec), save(out, "bc/tenure_layer.json", layer)]
    licence = rec.get("license_title") or ""
    if not licence.startswith("Open Government Licence"):
        return dict(url=BC_LAYER, licence=licence, published=False, files=files, why="catalogue licence is not an Open Government Licence: geometry not saved")
    fc = arcgis_geojson(BC_LAYER)
    files.append(save(out, "bc/tenure.geojson", fc))
    return dict(url=BC_LAYER, catalogue=f"https://catalogue.data.gov.bc.ca/dataset/{BC_ID}", licence=licence, published=True, features=len(fc["features"]),
                record_published=rec.get("record_publish_date"), record_modified=rec.get("record_last_modified"), files=files)


def bc_search(out):
    """Listing only: what else BC publishes that could hold Controlled Recreation Areas."""
    found = {}
    for q in ('"controlled recreation area"', "ski resort", "alpine ski", "mountain resort"):
        for rec in getj(BC_CKAN + "package_search", {"q": q, "rows": 40})["result"]["results"]:
            found.setdefault(rec["id"], dict(ckan(rec), query=q))
    return dict(url=BC_CKAN + "package_search", published=True, hits=len(found), files=[save(out, "bc/catalogue_search.json", list(found.values()))])


def ut_attribution(out):
    """CC BY 4.0 asks for credit and UGRC's disclaimer, unmodified, beside any republished copy."""
    page = (out / "ut/licence_page.html").read_text(errors="replace")
    text = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", re.sub(r"(?s)<(script|style).*?</\1>", "", page))))
    m = re.search(r"The data, including but not limited to.*?discontinue use of the data\.", text)
    if not m:
        raise RuntimeError("UGRC disclaimer text not found on the licence page")
    return save(out, "ut/ATTRIBUTION.txt", ("Ski area boundaries: Utah Geospatial Resource Center (UGRC), SGID, licensed CC BY 4.0 "
                "(https://creativecommons.org/licenses/by/4.0/). Saved as served; no changes.\n\n" + m.group(0) + "\n").encode())


def utah(out):
    layer = getj(UT_LAYER, {"f": "json"})
    files = [save(out, "ut/layer.json", layer), save(out, "ut/licence_page.html", get(UT_LICENCE))]
    item = getj(AGOL + "content/items/" + layer["serviceItemId"], {"f": "json"}) if layer.get("serviceItemId") else {}
    files.append(save(out, "ut/item.json", item))
    terms = re.sub(r"<[^>]+>", " ", item.get("licenseInfo") or "")
    page = (out / "ut/licence_page.html").read_text(errors="replace")
    if "Attribution 4.0" not in page or RESTRICTED.search(terms):
        return dict(url=UT_LAYER, licence=terms, published=False, files=files, why="CC BY 4.0 not confirmed on the UGRC licence page, or the item's own terms restrict: geometry not saved")
    fc = arcgis_geojson(UT_LAYER)
    files.append(save(out, "ut/ski_areas.geojson", fc))
    files.append(ut_attribution(out))
    return dict(url=UT_LAYER, licence="CC BY 4.0 (UGRC default, " + UT_LICENCE + ")", item_terms=terms.strip(), item_modified=item.get("modified"),
                data_edited=(layer.get("editingInfo") or {}).get("dataLastEditDate"), published=True, features=len(fc["features"]), files=files)


def colorado_usfs_2009(out):
    page = get(CO_PAGE)
    files = [save(out, "co/usfs_r2_page.html", page)]
    links = sorted({urllib.parse.urljoin(CO_PAGE, h) for h in re.findall(r'href="([^"]+\.zip)"', page.decode("latin-1"), re.I)})
    if not links:
        raise RuntimeError(f"no .zip link on {CO_PAGE}")
    out_files, terms = [], re.sub(r"<[^>]+>", " ", page.decode("latin-1"))
    for url in links:
        data = get(url)
        z = zipfile.ZipFile(io.BytesIO(data))
        terms += " ".join(re.sub(r"<[^>]+>", " ", z.read(n).decode("latin-1")) for n in z.namelist() if n.lower().endswith((".xml", ".txt", ".htm", ".html")))
        out_files.append((url, data, z.namelist()))
    hit = RESTRICTED.search(terms)
    if hit:
        return dict(url=CO_PAGE, published=False, files=files, why=f"terms text reads as restricted near: {terms[max(0, hit.start() - 200):hit.end() + 200]!r}")
    for url, data, names in out_files:
        files.append(dict(save(out, "co/" + url.rsplit("/", 1)[1], data), url=url, members=names))
    return dict(url=CO_PAGE, licence="US Forest Service (federal) dataset; its own terms text is in the page and zip saved here", published=True, files=files)


def colorado_search(out):
    """Listing only: a newer official layer than 2009, from the Forest Service's own services and ArcGIS Online."""
    edw = [s["name"] for s in getj(EDW, {"f": "json"})["services"]]
    hits = {}
    for q in ('title:"ski area" AND (boundary OR boundaries OR permit)', 'title:"ski resort" AND boundaries AND colorado', '"ski area boundary" "forest service"'):
        for r in getj(AGOL + "search", {"q": q, "num": 100, "f": "json"})["results"]:
            hits[r["id"]] = {k: r.get(k) for k in ("id", "title", "owner", "type", "url", "created", "modified", "snippet", "licenseInfo", "accessInformation", "contentStatus")}
    return dict(url=EDW, published=True, hits=len(hits), files=[save(out, "co/search.json", {"edw_services": edw, "arcgis_online": list(hits.values())})])


SOURCES = {"bc_tenure": bc_tenure, "bc_search": bc_search, "utah": utah, "co_usfs_2009": colorado_usfs_2009, "co_search": colorado_search}


def main(out_dir):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    path = out / "manifest.json"
    man = json.loads(path.read_text()) if path.exists() else {}
    failed = []
    if (out / "ut/ski_areas.geojson").exists() and not (out / "ut/ATTRIBUTION.txt").exists():
        ut_attribution(out)
    for name, fn in SOURCES.items():
        old = man.get(name, {})
        if re.search(r"HTTP 40[13] ", old.get("error", "")):
            print(f"::warning::{name}: refused on {old['at']} ({old['error']}); not asked again")
            continue
        if old.get("ok") and time.time() - old["fetched"] < FRESH_DAYS * 86400:
            print(f"{name}: held copy from {old['at']} is under {FRESH_DAYS} days old, not asked again")
            continue
        now = dict(fetched=int(time.time()), at=datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"))
        try:
            man[name] = dict(now, ok=True, **fn(out))
            print(f"{name}: ok {json.dumps({k: v for k, v in man[name].items() if k not in ('files', 'item_terms')})}", flush=True)
        except Exception as e:  # every source is tried; each failure is named and the run goes red
            man[name] = dict(now, ok=False, error=f"{type(e).__name__}: {e}")
            failed.append(name)
            print(f"::error::{name} failed: {type(e).__name__}: {e}", flush=True)
        path.write_text(json.dumps(man, ensure_ascii=False, indent=1))
    if failed:
        sys.exit("failed sources: " + ", ".join(failed))


if __name__ == "__main__":
    main(sys.argv[1])
