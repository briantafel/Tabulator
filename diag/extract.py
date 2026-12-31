import json, sys, ijson
OID = json.load(open("src/data/resort-elevations.json"))["resorts"]["northstar"]["osm_id"]
out = {"osm_id": OID, "features": []}
for kind in ("ski_areas", "lifts", "runs"):
    n = 0
    with open(f"{sys.argv[1]}/{kind}.geojson", "rb") as f:
        for ft in ijson.items(f, "features.item", use_float=True):
            p = ft.get("properties") or {}
            ids = [p.get("id")] if kind == "ski_areas" else [(a.get("properties") or {}).get("id") for a in p.get("skiAreas") or []]
            if OID in ids and ft.get("geometry"):
                n += 1
                out["features"].append({"kind": kind, "name": p.get("name"), "type": p.get("liftType") or p.get("uses"), "status": p.get("status"), "geometry": ft["geometry"]})
    print(f"OpenSkiMap {kind}: {n} features for {OID}")
    if n == 0:
        sys.exit(f"no {kind} for the Northstar ski area id: stop")
json.dump(out, open("diag/terrain.json", "w"))
