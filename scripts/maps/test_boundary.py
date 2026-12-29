import numpy as np

import boundary as B

RING = [(0, 0), (0, 10), (10, 10), (10, 0)]


class G:
    w = h = 20

    def P(self, la, lo):
        return lo, la


assert B.load("no-such-resort") is None
assert len(B.load("big-sky")) == 200
assert B.share_inside([(2, 2), (8, 8)], RING) == 1.0
assert B.share_inside([(20, 20), (30, 30)], RING) == 0.0
assert 0.15 < B.share_inside([(5, 5), (5, 30)], RING) < 0.25       # by length, not by vertex
kept, dropped = B.split([({"name": "in"}, [(1, 1), (2, 2)], 0), ({"name": "out"}, [(50, 50), (60, 60)], 0)], RING)
assert [k[0]["name"] for k in kept] == ["in"] and [d[0]["name"] for d in dropped] == ["out"]
m = np.zeros((20, 20), bool)
m[15, 15] = True
f = B.fill(m, RING, G())
assert f[5, 5] and f[15, 15] and not f[18, 2]
assert B.keep("big-sky") == {"One and Only"} and B.keep("no-such-resort") == set()
kept, dropped = B.split([({"name": "out"}, [(50, 50), (60, 60)], 0)], RING, {"out"})
assert len(kept) == 1 and not dropped
assert B.drawn("One and Only", False, B.keep("big-sky")) and not B.drawn("x", False, set()) and B.drawn("x", True, set())
print("boundary ok")

# Big Sky cut back to the official line near Dakota 3 (Brian 2026-12-27): see big_sky_dakota_cut.py and the "official_line" block
import json  # noqa: E402
from pathlib import Path  # noqa: E402

cfg = json.loads((B.DIR / "big-sky.json").read_text())
new_ring, osm_ring = B.load("big-sky"), [tuple(p) for p in cfg["ring_osm"]]
assert len(osm_ring) == 131 and new_ring != osm_ring and cfg["official_line"]["result"]["clearance_to_fitted_line_m"]["min"] >= 10
osm = json.loads((Path(__file__).resolve().parents[2] / "public/terrain3d/osm_bigsky.json").read_text())["elements"]


def share(w, ring):
    return B.share_inside([(p["lat"], p["lon"]) for p in w["geometry"]], ring)


lines = [w for w in osm if w.get("geometry") and len(w["geometry"]) > 1 and w.get("tags", {}).get("area") != "yes"]
dropped_new = {w["id"] for w in lines if share(w, new_ring) < B.MIN_INSIDE}
dropped_old = {w["id"] for w in lines if share(w, osm_ring) < B.MIN_INSIDE}
# the only lines the cut drops are the two unnamed expert OSM ways that cross Dakota Bowl / Hanging Valley
assert dropped_new - dropped_old == {1461982321, 1461982322}, dropped_new - dropped_old
assert not dropped_old - dropped_new
# no named run or lift (other than those two unnamed ways) changes status; the One and Only keep rule still works
named = {w["id"] for w in lines if w["tags"].get("name")}
assert not (named & (dropped_new ^ dropped_old))
assert B.keep("big-sky") == {"One and Only"}
# ground the official map prints as backcountry is out; Dakota 3 top is in (la, lo from the viewer frame)
assert B.share_inside([(45.2708, -111.4537), (45.2709, -111.4537)], new_ring) == 1.0
assert B.share_inside([(45.2735, -111.4590), (45.2736, -111.4590)], new_ring) == 0.0 and B.share_inside([(45.2735, -111.4590), (45.2736, -111.4590)], osm_ring) == 1.0
# south edge: cut exactly to the fitted line, NO margin (Brian 2026-12-27); no named run or lift loses or gains status
south = cfg["official_line_south"]
assert south["margin_m"] == 0 and "NO MARGIN" in south["what"] and south["result"]["clearance_to_fitted_line_m"]["min"] == 0
assert B.share_inside([(45.2622089, -111.454335), (45.2623, -111.454335)], new_ring) == 1.0     # Dakota 3 bottom terminal stays inside
named_status = {w["id"]: (share(w, new_ring) >= B.MIN_INSIDE) == (share(w, osm_ring) >= B.MIN_INSIDE) for w in lines if w["tags"].get("name")}
assert all(named_status.values()), [i for i, ok in named_status.items() if not ok]
print("big sky official-line cut ok")

# pinned OpenSkiMap areas: Meadows and Skibowl must never share one again (2026-12-24)
from pinned_areas import PINNED_AREAS  # noqa: E402
assert PINNED_AREAS["mt-hood-meadows"] != PINNED_AREAS["mt-hood-skibowl"]
