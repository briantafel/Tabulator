#!/usr/bin/env python3
"""Pure helpers of regional_scene_build.py (no pilot code, no network)."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_scene_build as B  # noqa: E402

chips = [{"id": "a", "name": "A", "dot_css": [20.0, 100.0]}, {"id": "b", "name": "B", "dot_css": [44.0, 100.0]}, {"id": "c", "name": "C", "dot_css": [200.0, 400.0]}]
g = B.dot_gaps(chips)
assert g[0] == ("a", "b", 24.0) and len(g) == 3, g
assert B.frame_problem([40000, 87000], chips) is None                       # 24.0 px is allowed, 87 km is under the limit
assert "over the 100 km" in B.frame_problem([40000, 100001], chips)
chips[1]["dot_css"] = [43.0, 100.0]
assert "23.0 css px" in B.frame_problem([40000, 87000], chips)
m = B.safe_margins(chips, [[20, 90, 120, 110]])
assert m == {"left": 4.0, "right": 186.0, "top": 18.0, "bottom": 170.0}, m
assert B.safe_margins([{"id": "x", "dot_css": [10.0, 700.0]}])["left"] == -6.0     # outside is negative

# the definitions agree with the read-out table and with resorts.json
root = Path(__file__).resolve().parents[2]
rl = json.loads((root / "src/data/resorts.json").read_text())
rl = rl.get("resorts", rl)
ids = {r["id"] for r in (rl if isinstance(rl, list) else rl.values())}
outlook = (root / "src/lib/outlook.js").read_text()
for sid, d in B.defs().items():
    assert d["resorts"] and set(d["resorts"]) <= ids, sid
    lines = [next(ln for ln in outlook.splitlines() if ln.strip().startswith((f"{rid}:", f'"{rid}":'))) for rid in d["resorts"]]
    hits = [f'"{d["readoutKey"]}"' in ln for ln in lines]
    # Central Sierra has one resort of its own (Bear Valley): its map carries the neighbour Kirkwood too (the area, not one resort)
    assert any(hits) if sid == "sierra-central" else all(hits), f'{sid} is not in the "{d["readoutKey"]}" section of RANGES'
e = B.scene_entry("tahoe-n", B.defs()["tahoe-n"], (-120.5, 39.0, -120.0, 39.9), (44750.0, 97292.3), [{"id": "a", "name": "A", "dot_css": [1.0, 2.0]}])
assert e["relief"] == "tahoe-n-relief.webp" and e["region"] == "tahoe" and e["frame_m"] == [44750.0, 97292.3]

# one-resort scenes (Cascades, Coast Mountains): no dot pair to test, but the frame height must be 25-35 km
one = [{"id": "w", "name": "W", "dot_css": [201.0, 387.0]}]
assert B.dot_gaps(one) == [] and B.frame_problem([13000.0, 28263.7], one) is None
assert "one-resort frame" in B.frame_problem([13000.0, 36000.0], one) and "one-resort frame" in B.frame_problem([8000.0, 17400.0], one)
assert B.frame_problem([44500.0, 96753.7], chips[:1]) is not None            # a two-resort-sized frame is not a one-resort frame
assert B.safe_margins(one, [[206.0, 380.0, 290.0, 394.0]]) == {"left": 185.0, "right": 96.0, "top": 308.0, "bottom": 176.0}
D = B.defs()
single = {k: v for k, v in D.items() if len(v["resorts"]) == 1}
assert sorted(single) == ["cascades-bachelor", "cascades-baker", "cascades-crystal", "cascades-stevens", "co-steamboat", "co-telluride", "co-vail", "co-wolfcreek", "coast-cypress", "coast-whistler", "ne-jay", "ne-whiteface", "nm-santafe", "nm-taos", "rockies-bigsky", "rockies-sunvalley", "rockies-whitefish"], sorted(single)
for sid, d in single.items():
    assert 12.0 <= d["frame_width_km"] <= 16.0 and 25.0 <= d["frame_width_km"] * 874 / 402 <= 35.0, sid      # 13 km -> 28.3 km
assert D["cascades-baker"]["dem"] == "copernicus"
assert D["cascades-hood"]["resorts"] == ["mt-hood-meadows", "timberline", "mt-hood-skibowl"] and D["cascades-hood"]["region"] == "cascades" and "frame_width_km" not in D["cascades-hood"]  # 3 resorts: narrowest-frame search
assert {D[k]["region"] for k in single} == {"coast", "cascades", "northeast", "rockies-north", "rockies-central", "rockies-south", "rockies-sheet-montana"}
assert [k for k in D if D[k]["region"] == "coast"] == ["coast-whistler", "coast-cypress"]
# merge: new regions arrive gated (pending), the Wasatch is untouched, an existing region keeps its switch, a scene is replaced by id
sj = {"regions": {"wasatch": {"readoutKey": "the Wasatch", "title": "Wasatch", "snowLevel": "n/a", "scenes": ["w1"], "still": "w1"}},
      "scenes": [{"id": "w1", "region": "wasatch"}]}
frag = [B.scene_entry("coast-whistler", D["coast-whistler"], (-123.0, 50.0, -122.9, 50.2), (13000.0, 28263.7), one),
        B.scene_entry("cascades-baker", D["cascades-baker"], (-121.7, 48.7, -121.6, 48.9), (13000.0, 28263.7), one)]
B.merge(frag, sj, D)
assert sj["regions"]["wasatch"]["snowLevel"] == "n/a" and sj["regions"]["coast"]["snowLevel"] == "pending" and sj["regions"]["cascades"]["snowLevel"] == "pending"
assert sj["regions"]["coast"]["scenes"] == ["coast-whistler"] and sj["regions"]["coast"]["still"] == "coast-whistler"
assert sj["regions"]["coast"]["readoutKey"] == "the Coast Mountains" and sj["regions"]["cascades"]["title"] == "Cascades"
assert [s for s in sj["scenes"] if s["id"] == "cascades-baker"][0]["dem"] == "copernicus"
# the all-mountain still: square, every resort, never a tab, never changes the region's switch or its own still
T = D["tahoe-all"]
assert T["still_only"] and sorted(T["resorts"]) == sorted(D["tahoe-n"]["resorts"] + D["tahoe-s"]["resorts"])
sq = [{"id": "a", "name": "A", "dot_css": [100.0, 40.0]}, {"id": "b", "name": "B", "dot_css": [220.0, 362.0]}]
assert B.still_problem([90000.0, 90000.0], sq) is None
assert "square" in B.still_problem([90000.0, 96000.0], sq)
assert "31 css px from the edge" in B.still_problem([90000.0, 90000.0], [sq[0], {"id": "b", "name": "B", "dot_css": [371.0, 200.0]}])
assert "over the 100 km" in B.still_problem([101000.0, 101000.0], sq)
ts = {"regions": {"tahoe": {"snowLevel": "unscored", "scenes": ["tahoe-n"], "still": "tahoe-n"}}, "scenes": [{"id": "tahoe-n", "region": "tahoe"}]}
w = B.scene_entry("tahoe-all", T, (-120.6, 38.6, -119.6, 39.4), (90000.0, 90000.0), sq)
assert w["stillOnly"] is True and w["css"] == [402, 402]
B.merge([w], ts, D)
assert ts["regions"]["tahoe"] == {"snowLevel": "unscored", "scenes": ["tahoe-n"], "still": "tahoe-n", "wideStill": "tahoe-all"}

sj["regions"]["coast"]["snowLevel"] = "passed"
B.merge(frag[:1], sj, D)                                                     # again: replaced, not duplicated; the switch stays
assert [s["id"] for s in sj["scenes"]].count("coast-whistler") == 1 and sj["regions"]["coast"]["snowLevel"] == "passed"
assert sj["regions"]["coast"]["scenes"] == ["coast-whistler"]
print("regional_scene_build tests passed")
