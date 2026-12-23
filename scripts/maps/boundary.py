"""Real ski-area boundaries (Brian 2026-12-22: colour the whole inbounds area, not just the space round the runs).

A resort with scripts/maps/boundaries/<id>.json ({"ring": [[lat, lon], ...]}) is drawn to that line: runs and lifts
mostly outside it are not the resort's (at Big Sky, the private club next door) and are dropped, and everything inside
it is terrain. "keep" names a lift to draw although it is mostly outside (Big Sky's One and Only gondola, Brian
2026-12-23); the colouring still stops at the ring. A resort without a file is unchanged (outline traced from its runs). Check each new ring by eye first."""
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

DIR = Path(__file__).with_name("boundaries")
MIN_INSIDE = 0.5      # share of a run's or lift's length that must lie inside


def load(rid):
    p = DIR / f"{rid}.json"
    return [tuple(q) for q in json.loads(p.read_text())["ring"]] if p.exists() else None


def keep(rid):
    """Names drawn even though mostly outside the ring (the file's "keep" list)."""
    p = DIR / f"{rid}.json"
    return set(json.loads(p.read_text()).get("keep", [])) if p.exists() else set()


def _inside(la, lo, ring):
    """Even-odd test for arrays of points."""
    c = np.zeros(la.shape, bool)
    for (a1, o1), (a2, o2) in zip(ring, ring[1:] + ring[:1]):
        if a1 != a2:
            c ^= ((a1 > la) != (a2 > la)) & (lo < o1 + (o2 - o1) * (la - a1) / (a2 - a1))
    return c


def share_inside(geom, ring):
    """Share of a line's length inside the ring (sampled evenly along it, so sparse lift geometry counts fairly)."""
    p = np.asarray(geom, float)
    if len(p) < 2:
        return float(_inside(p[:, 0], p[:, 1], ring).mean())
    seg = np.hypot(*np.diff(p, axis=0).T)
    at = np.concatenate([[0], np.cumsum(seg)])
    s = np.linspace(0, at[-1], 200)
    return float(_inside(np.interp(s, at, p[:, 0]), np.interp(s, at, p[:, 1]), ring).mean())


def drawn(name, on_terrain, names):
    """The terminal check (terrain_pilot.py): a kept name is drawn even with a terminal off the coloured terrain."""
    return on_terrain or name in names


def split(features, ring, names=()):
    """(kept, dropped) of the (props, geom, extra) tuples from resort_map.lifts_runs."""
    kept, dropped = [], []
    for f in features:
        (kept if f[0].get("name") in names or share_inside(f[1], ring) >= MIN_INSIDE else dropped).append(f)
    return kept, dropped


def fill(mask, ring, g):
    """The mask with everything inside the ring added (g.P(lat, lon) -> pixels)."""
    canvas = Image.new("L", (g.w, g.h), 0)
    ImageDraw.Draw(canvas).polygon([g.P(la, lo) for la, lo in ring], fill=255)
    return mask | (np.asarray(canvas) > 0)
