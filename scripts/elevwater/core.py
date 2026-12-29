"""Water that changes with height: the arithmetic of claude/prereg-elevation-water-2026-12-28.md (test id ewg-1), section 2.

NOT LIVE. Nothing the app, the blend or the maps run imports this file. It is the reference the extractor, the scorer and (only
after a verdict and Brian's yes) the map builder must match. Plain arithmetic, numpy only, constants from ewg-1.json.

    P(h)   = A + B h                    NBM liquid against height, weighted straight line over the cells near a point
    g(h)   = limit((P(h*) + c) / (P(mid*) + c))     the water factor, exactly 1 at mid
    rho    = clip((P_x + c) / (P(h*) + c))          NBM's WATER at the pixel over the same line at the pixel's height

Why rho is made of water here. Today's rho is NBM SNOW over NBM's snow line, and that line's slope is forced to >= 0
(sketch.py downscale_parts). When snow or water falls with height the line is flat, so rho still carries the fall, and g would
count it a second time (0.72 at the top becomes about 0.56, 1.28 at the base about 1.58). With the same line under g and rho,
    g(h) x rho = (P_x + c) / (P(mid*) + c)
whatever the sign of B: the line cancels, so height is counted once, by construction (until a limit binds).

Missing is never zero: a NaN raises. "No fit" is a Line with ok False, and then g = 1."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path

import numpy as np

RULES = json.loads(Path(__file__).with_name("ewg-1.json").read_text())
FT_PER_M = 3.28084


class Missing(ValueError):
    """An input that should be there is not. The caller drops the case (test) or falls back loudly (app); never zero."""


@dataclass(frozen=True)
class Line:
    ok: bool
    why: str = ""
    a: float = 0.0          # mm at height 0
    b: float = 0.0          # mm per metre, either sign
    lo_m: float = 0.0       # lowest and highest cell height used in the fit: the line is held flat outside them
    hi_m: float = 0.0
    mid_m: float = 0.0
    cells: int = 0

    def held(self, h_m):
        return np.clip(np.asarray(h_m, float), self.lo_m, self.hi_m)

    def water(self, h_m):
        return np.maximum(0.0, self.a + self.b * self.held(h_m))


def fit_line(cell_h_m, cell_mm, dist_km, mid_m, rules=RULES["arithmetic"]) -> Line:
    """The day's line round one point. cell_mm = NBM water of the day per cell; dry cells stay in, and B may be negative."""
    h, p, d = (np.asarray(x, float) for x in (cell_h_m, cell_mm, dist_km))
    near = d <= rules["radius_km"]
    h, p, d = h[near], p[near], d[near]
    if not (np.isfinite(h).all() and np.isfinite(p).all()):
        raise Missing("NBM water or cell height is missing near the point")
    if (p < 0).any():
        raise ValueError("negative NBM water")
    if len(h) < rules["min_cells"]:
        return Line(False, "too few cells", mid_m=mid_m, cells=len(h))
    w = np.exp(-d ** 2 / (2 * rules["sigma_km"] ** 2))
    hm, pm = np.average(h, weights=w), np.average(p, weights=w)
    var = np.average((h - hm) ** 2, weights=w)
    if var * (FT_PER_M / 1000) ** 2 < rules["min_height_var_kft2"]:
        return Line(False, "too flat", mid_m=mid_m, cells=len(h))
    b = float(np.average((h - hm) * (p - pm), weights=w) / var)
    line = Line(True, "", float(pm - b * hm), b, float(h.min()), float(h.max()), float(mid_m), len(h))
    if float(line.water(mid_m)) < rules["min_mid_water_mm"]:
        return Line(False, "too dry at mid", mid_m=mid_m, cells=len(h))
    return line


def factor(line: Line, h_m, rules=RULES["arithmetic"]):
    """g at heights h. 1 everywhere for an unfitted day; exactly 1 at mid always."""
    h = np.asarray(h_m, float)
    if not line.ok:
        return np.ones_like(h)
    c, (lo, hi) = rules["soften_mm"], rules["g_limits"]
    return np.clip((line.water(h) + c) / (line.water(line.mid_m) + c), lo, hi)


def water_pattern(line: Line, base_mm, cell_h_m, h_m, rules=RULES["arithmetic"]):
    """rho at pixels: base_mm = NBM's water field smoothed to the pixels, cell_h_m = the cell heights smoothed the same way,
    h_m = the pixels' own heights. The step from cell height to pixel height uses the same line, in either direction."""
    if not line.ok:
        raise ValueError("no line: an unfitted day keeps today's snow pattern, it has no water pattern")
    base, z, h = (np.asarray(x, float) for x in (base_mm, cell_h_m, h_m))
    if not (np.isfinite(base).all() and np.isfinite(z).all() and np.isfinite(h).all()):
        raise Missing("water field, cell height or terrain is missing")
    c = rules["soften_mm"]
    field = np.maximum(0.0, base + line.b * (line.held(h) - line.held(z)))
    return np.clip((field + c) / (line.water(h) + c), 0.0, rules["rho_max"])
