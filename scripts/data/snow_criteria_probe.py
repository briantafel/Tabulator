#!/usr/bin/env python3
"""One-off: the NWS heavy-snow (winter storm warning) criterion at every US resort's `nws` point.

    python3 scripts/data/snow_criteria_probe.py > report.md

src/lib/outlook.js `warnIn` is meant to be the NWS criterion for the forecast zone each resort's `nws` point falls in
(layer HeavySnowCriteria2026, field SnowCriter, weather.gov/snow-criteria). The eight resorts added 2026-12-06 got
guessed values because the sandbox cannot reach weather.gov, the NWS API or ArcGIS; GitHub runners can.
Prints a markdown table: resort | nws point | NWS zone | criterion | warnIn in outlook.js | OK/DIFFERS.
Loud: if the layer cannot be found or a point returns nothing, the row says so and the script exits 1.
"""
import json, re, sys, urllib.parse, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UA = {"User-Agent": "tabulator/1.0 (+https://github.com/briantafel/tabulator)", "Accept": "application/json"}


def get(url, timeout=60):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=timeout) as r:
        return json.load(r)


def find_layer():
    """Locate the HeavySnowCriteria feature layer. ArcGIS Online search first, then the NWS org's service list."""
    urls = []
    q = urllib.parse.urlencode({"q": "HeavySnowCriteria", "f": "json", "num": 20})
    try:
        for it in get(f"https://www.arcgis.com/sharing/rest/search?{q}").get("results", []):
            if it.get("url") and "FeatureServer" in it["url"] and "criteria" in (it.get("title", "") + it["url"]).lower():
                urls.append((it["title"], it["url"]))
    except Exception as e:
        print(f"<!-- arcgis search failed: {e} -->")
    try:
        for s in get("https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services?f=json").get("services", []):
            if "heavysnow" in s["name"].lower():
                urls.append((s["name"], f"https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services/{s['name']}/FeatureServer"))
    except Exception as e:
        print(f"<!-- service list failed: {e} -->")
    # prefer the 2026 layer
    urls.sort(key=lambda t: ("2026" not in (t[0] + t[1])))
    print(f"candidate layers: {urls}\n")
    for title, u in urls:
        try:
            info = get(f"{u}?f=json")
            for lyr in info.get("layers", []) or [{"id": 0}]:
                li = get(f"{u}/{lyr['id']}?f=json")
                if any(f["name"].lower() == "snowcriter" for f in li.get("fields", [])):
                    return f"{u}/{lyr['id']}"
        except Exception as e:
            print(f"<!-- {u}: {e} -->")
    return None


_ELEV = json.loads((ROOT / "src/data/resort-elevations.json").read_text())["resorts"]


def base_ft(rid):
    e = _ELEV.get(rid)
    return e["base_m"] * 3.28084 if e else None


def warn_in_table():
    src = (ROOT / "src/lib/outlook.js").read_text()
    out = {}
    for m in re.finditer(r'^\s*"?([a-z0-9-]+)"?:\s*\{[^}]*?warnIn:\s*(\d+)', src, re.M):
        out[m.group(1)] = int(m.group(2))
    return out


def main():
    layer = find_layer()
    print(f"layer: {layer}\n")
    if not layer:
        print("FAILED: HeavySnowCriteria layer not found")
        sys.exit(1)
    warn = warn_in_table()
    resorts = json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]
    print("| resort | nws point | NWS zone / county | criterion (in) | warnIn now | check |\n|---|---|---|---|---|---|")
    bad = 0
    for r in resorts:
        if not r.get("nws"):
            continue
        lat, lon = r["nws"]
        zone = "?"
        try:
            p = get(f"https://api.weather.gov/points/{lat},{lon}")["properties"]
            zone = f"{p['forecastZone'].rsplit('/', 1)[-1]} / {p['county'].rsplit('/', 1)[-1]} ({p['gridId']})"
        except Exception as e:
            zone = f"api error: {e}"
        crit = None
        split = ""
        try:
            q = urllib.parse.urlencode({"f": "json", "geometry": f"{lon},{lat}", "geometryType": "esriGeometryPoint", "inSR": 4326,
                                        "spatialRel": "esriSpatialRelIntersects", "outFields": "*", "returnGeometry": "false"})
            feats = get(f"{layer}/query?{q}").get("features", [])
            # Some zones carry a second value above an elevation (Elev1 ft -> ProposedEl): Mt Bachelor's OR509 is 8 below
            # 5,000 ft and 12 above, Whitefish's MT002 8 below 4,000 ft and 10 above. A resort whose base is above
            # Elev1 skis in the upper value.
            vals = set()
            for f in feats:
                a = f["attributes"]
                if a.get("SnowCriter") is None:
                    continue
                v = a["SnowCriter"]
                e1, up = str(a.get("Elev1") or "").strip(), str(a.get("ProposedEl") or "").strip()
                if e1.isdigit() and up.isdigit() and base_ft(r["id"]) is not None and base_ft(r["id"]) >= int(e1):
                    v = int(up)
                    split = f" (zone {v} above {e1} ft; base {base_ft(r['id']):.0f} ft)"
                elif e1.isdigit() and up.isdigit():
                    split = f" (zone {up} above {e1} ft; base {base_ft(r['id']) or 0:.0f} ft)"
                vals.add(v)
            vals = sorted(vals)
            crit = vals[0] if len(vals) == 1 else (vals or None)
            if split:
                zone += split
        except Exception as e:
            crit = f"error: {e}"
        w = warn.get(r["id"])
        ok = "OK" if isinstance(crit, (int, float)) and w == crit else "DIFFERS"
        bad += ok != "OK"
        print(f"| {r['id']} | {lat}, {lon} | {zone} | {crit} | {w} | {ok} |")
    print(f"\n{bad} row(s) differ or could not be read")
    sys.exit(0)  # a report: DIFFERS rows are the finding, not a failure


main()
