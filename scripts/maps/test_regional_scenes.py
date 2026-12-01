#!/usr/bin/env python3
"""Scene rule (no network):  python3 scripts/maps/test_regional_scenes.py
Single linkage with a gap threshold, a square frame per cluster (bbox + margin, centred), scene order, names, per-scene facts."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_map as RM  # noqa: E402
import regional_scenes as S  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
res = {r["id"]: r for r in json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]}
ids = ["snowbird", "alta", "brighton", "solitude", "park-city", "snowbasin", "powder-mountain"]
tot = dict(zip(ids, [18, 19, 20, 20, 16, 16, 16]))
rs = [{"id": i, "name": res[i]["name"], "lat": res[i]["nws"][0], "lon": res[i]["nws"][1], "totalIn": tot[i], "totalCm": tot[i] * 2.54} for i in ids]
NAMES = json.loads((ROOT / "scripts/maps/regional-regions.json").read_text())["wasatch"]["sceneNames"]

# clustering: the Wasatch falls into the Cottonwoods + Park City cluster and the northern pair
sc = S.scenes_for({"resorts": rs}, NAMES)
assert [[r["id"] for r in s["members"]] for s in sc] == [["snowbird", "alta", "brighton", "solitude", "park-city"], ["snowbasin", "powder-mountain"]], sc
assert [s["name"] for s in sc] == ["Cottonwoods + Park City", "Northern Wasatch"]
assert S.cluster_points([(r["lat"], r["lon"]) for r in rs]) == [[0, 1, 2, 3, 4], [5, 6]]

# single linkage: a chain of 20 km gaps is one cluster although its ends are 40 km apart; a 26 km gap splits at 25 km
chain = [(40.0, -111.0), (40.18, -111.0), (40.36, -111.0)]
assert S.cluster_points(chain, 25) == [[0, 1, 2]]
assert S.cluster_points(chain, 15) == [[0], [1], [2]]
assert len(S.cluster_points([(40.0, -111.0), (40.0 + 26 / 111.32, -111.0)], 25)) == 2
assert S.cluster_points([(40.0, -111.0)], 25) == [[0]]

# frames: square, centred on the cluster's bbox, at least the margin from every resort on all four sides
assert RM.FRAME_MARGIN_KM >= 8.0
for s in sc:
    W, Sb, E, N = s["fbox"]
    import math
    lat_c = (Sb + N) / 2
    k = math.cos(math.radians(lat_c))
    w_m, h_m = (E - W) * 111320 * k, (N - Sb) * 111320
    assert abs(w_m - h_m) < 60 and abs(w_m - s["side_m"]) < 60, (w_m, h_m, s["side_m"])
    lats, lons = [r["lat"] for r in s["members"]], [r["lon"] for r in s["members"]]
    assert abs((min(lats) + max(lats)) / 2 - lat_c) < 1e-6 and abs((min(lons) + max(lons)) / 2 - (W + E) / 2) < 1e-6, "centred on the bbox"
    for r in s["members"]:
        for d in ((r["lat"] - Sb) * 111320, (N - r["lat"]) * 111320, (r["lon"] - W) * 111320 * k, (E - r["lon"]) * 111320 * k):
            assert d >= RM.FRAME_MARGIN_KM * 1000 - 50, (r["id"], d)
    print(f'  {s["name"]}: {len(s["members"])} resorts, frame {s["side_m"] / 1000:.1f} km, {s["side_m"] / 3072:.1f} m/px at 3072 px')

# a single-resort cluster still gets a frame (margin all round); names fall back to the members
one = S.scenes_for({"resorts": [rs[5]]})
assert len(one) == 1 and abs(one[0]["side_m"] - 2 * RM.FRAME_MARGIN_KM * 1000) < 1 and one[0]["name"] == "Snowbasin"
assert S.scene_name(rs[:3], {}) == "Brighton, Snowbird + 1 more" or S.scene_name(rs[:3], {}).endswith("+ 1 more")

# order: the best blend total leads (here the Cottonwoods cluster, 20 in vs 16 in), then south to north
flip = [{**r, "totalCm": (60.0 if r["id"] == "powder-mountain" else r["totalCm"])} for r in rs]
assert [s["name"] for s in S.scenes_for({"resorts": flip}, NAMES)] == ["Northern Wasatch", "Cottonwoods + Park City"]
print("ok")
