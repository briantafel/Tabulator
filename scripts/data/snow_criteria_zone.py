#!/usr/bin/env python3
"""One-off: every attribute of every HeavySnowCriteria2026 polygon at/around a point (why does a zone give 8 and not 12?).

    python3 scripts/data/snow_criteria_zone.py LAT LON [LAT LON ...]
Prints the layer's field list (with aliases, descriptions), then each polygon that contains the point or touches a
0.25 degree box around it, with all attributes and whether it contains the point.
"""
import json, sys, urllib.parse, urllib.request

LAYER = "https://services2.arcgis.com/C8EMgrsFcRFL6LrL/arcgis/rest/services/HeavySnowCriteria2026/FeatureServer/0"
UA = {"User-Agent": "tabulator/1.0 (+https://github.com/briantafel/tabulator)"}


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return json.load(r)


def q(**kw):
    return get(f"{LAYER}/query?" + urllib.parse.urlencode({"f": "json", "outFields": "*", "returnGeometry": "false", **kw}))


info = get(f"{LAYER}?f=json")
print("layer:", info.get("name"), "| description:", (info.get("description") or "")[:600])
print("fields:", [(f["name"], f.get("alias")) for f in info["fields"]])
print("copyright/notes:", (info.get("copyrightText") or "")[:300], "\n")
args = list(map(float, sys.argv[1:]))
for lat, lon in zip(args[::2], args[1::2]):
    print(f"## point {lat}, {lon}")
    inside = {json.dumps(f["attributes"], sort_keys=True) for f in q(geometry=f"{lon},{lat}", geometryType="esriGeometryPoint", inSR=4326).get("features", [])}
    box = f"{lon-0.25},{lat-0.25},{lon+0.25},{lat+0.25}"
    for f in q(geometry=box, geometryType="esriGeometryEnvelope", inSR=4326).get("features", []):
        a = json.dumps(f["attributes"], sort_keys=True)
        print(("CONTAINS POINT  " if a in inside else "nearby          ") + a)
    print()
