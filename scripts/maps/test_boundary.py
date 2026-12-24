import numpy as np

import boundary as B

RING = [(0, 0), (0, 10), (10, 10), (10, 0)]


class G:
    w = h = 20

    def P(self, la, lo):
        return lo, la


assert B.load("no-such-resort") is None
assert len(B.load("big-sky")) == 131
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

# pinned OpenSkiMap areas: Meadows and Skibowl must never share one again (2026-12-24)
from pinned_areas import PINNED_AREAS  # noqa: E402
assert PINNED_AREAS["mt-hood-meadows"] != PINNED_AREAS["mt-hood-skibowl"]
