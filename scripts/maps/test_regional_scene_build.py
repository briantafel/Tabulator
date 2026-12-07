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
assert m == {"left": 4.0, "right": 186.0, "top": 18.0, "bottom": 284.0}, m
assert B.safe_margins([{"id": "x", "dot_css": [10.0, 700.0]}])["left"] == -6.0     # outside is negative

# the definitions agree with the read-out table and with resorts.json
root = Path(__file__).resolve().parents[2]
rl = json.loads((root / "src/data/resorts.json").read_text())
rl = rl.get("resorts", rl)
ids = {r["id"] for r in (rl if isinstance(rl, list) else rl.values())}
outlook = (root / "src/lib/outlook.js").read_text()
for sid, d in B.defs().items():
    assert d["resorts"] and set(d["resorts"]) <= ids, sid
    for rid in d["resorts"]:
        line = next(ln for ln in outlook.splitlines() if ln.strip().startswith((f"{rid}:", f'"{rid}":')))
        assert f'"{d["readoutKey"]}"' in line, f'{rid} is not in the "{d["readoutKey"]}" section of RANGES'
e = B.scene_entry("tahoe-n", B.defs()["tahoe-n"], (-120.5, 39.0, -120.0, 39.9), (44750.0, 97292.3), [{"id": "a", "name": "A", "dot_css": [1.0, 2.0]}])
assert e["relief"] == "tahoe-n-relief.webp" and e["region"] == "tahoe" and e["frame_m"] == [44750.0, 97292.3]
print("regional_scene_build tests passed")
