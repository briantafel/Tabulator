"""Pull every Big Sky run, lift and glade-like feature from OpenStreetMap and report what is there.
Output: out/osm_bigsky.json (raw tags+geometry), out/report.md (names, counts, gaps)."""
import json, sys, time, urllib.request, urllib.parse, os, collections
BB = "45.2455,-111.4659,45.3161,-111.3555"
Q = f"""[out:json][timeout:120];(
way["piste:type"]({BB});relation["piste:type"]({BB});
way["aerialway"]({BB});
way["natural"="wood"]["name"]({BB});way["landuse"="forest"]["name"]({BB});
way["name"~"glade|trees|forest|meadow|woods|park",i]({BB});
);out tags geom;"""
EPS = ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter",
       "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]
js = None
for attempt in range(3):
    for ep in EPS:
        try:
            req = urllib.request.Request(ep, data=("data=" + urllib.parse.quote(Q)).encode(), method="POST")
            with urllib.request.urlopen(req, timeout=150) as r:
                js = json.load(r); print("ok", ep, len(js.get("elements", []))); break
        except Exception as e:
            print("fail", ep, e)
    if js: break
    time.sleep(20)
if not js:
    sys.exit("FAILED: no Overpass endpoint answered (loud on purpose)")
os.makedirs("out", exist_ok=True)
json.dump(js, open("out/osm_bigsky.json", "w"))
E = js["elements"]
def kind(t):
    if "aerialway" in t: return "lift"
    if "piste:type" in t: return "piste:" + t["piste:type"]
    return "other-named"
cnt = collections.Counter(kind(e.get("tags", {})) for e in E)
runs = [e for e in E if e.get("tags", {}).get("piste:type") == "downhill"]
named = sorted({e["tags"].get("name", "") for e in runs if e["tags"].get("name")})
unnamed = sum(1 for e in runs if not e["tags"].get("name"))
areas = [e for e in runs if e["tags"].get("area") == "yes" or e["type"] == "relation"]
glade_tag = [e for e in E if any("glade" in str(v).lower() or "glade" in k.lower() for k, v in e.get("tags", {}).items())]
other = sorted({(e["tags"].get("name"), kind(e["tags"])) for e in E if kind(e["tags"]) == "other-named"})
L = ["# OSM Big Sky audit", "", f"elements: {len(E)}  counts: {dict(cnt)}",
     f"downhill ways/relations: {len(runs)} (named {len(named)}, unnamed {unnamed}, area/relation {len(areas)})",
     f"features with 'glade' in a tag or key: {len(glade_tag)}", "", "## Named downhill runs"] + [f"- {n}" for n in named] + \
    ["", "## Other named features (woods/forest/park/trees/etc.)"] + [f"- {n} [{k}]" for n, k in other]
open("out/report.md", "w").write("\n".join(L)); print("\n".join(L)[:4000])
