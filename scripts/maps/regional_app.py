#!/usr/bin/env python3
"""Regional snowfall map, as the APP draws it (switch radar.regionalMap; Brian's Figma 4261:515 / 4281:705, 2026-12-02).

Two halves:

1. BUILD (CI, terrain-refresh.yml job `regional`, every refresh): for each scene in public/regional/scenes.json write
   <scene>.json, <scene>-grid.png and <scene>-days.png (live_grid.py packing). The grids carry NBM's per-day snow parts
   (A_d inches, G_d inches per 1000 ft; 2.5 km NBM, terrain step from sketch.downscale_parts) on a coarse grid and the
   terrain H on the fine grid; the json carries, per resort chip, the blend's per-day snow, its per-day height profile
   (anchor.height_profile) and NBM's own line at the blend point. Nothing from Snow-Forecast is read.

2. TWIN (pure numpy, no network): the exact arithmetic the app runs (src/lib/regionalField.js + regionalDraw.js), so the
   JS can be held to it at 1e-6 on the same packed bytes (test/regional-app.test.js, fixtures from `selftest`):

   for the window of days j..k (the running total the player shows; j = the first day the phone's sheet shows):
     N      blur(max(0, up(sum A_d) + up(sum G_d) * H), sigma)                NBM's own terrain-adjusted field
     F_i    S_i(H) * clip((N + c) / (n_i(H) + c), 0, rho_max)                  resort i: the blend's snow at height H x NBM's pattern
     a      solved so the field equals each resort's blend total at its chip  (Gaussian elimination, exact)
     F      cap(d) * sum_j w_j a_j F_j + (1 - cap(d)) * N                     Shepard weights, distance ** -3; cap = 1 within 25 km
   Hidden, never guessed: a missing day, a NaN, a scale outside 0.5-2 once a chip reaches 2 in, a chip more than 0.02 in off.

   Drawing: marching squares (terrainContours.js) at the FIXED levels 2 4 8 12 18 24 32 in, Douglas-Peucker 0.15 cell
   (terrainLive.simplify), chip labels laid out beside their dots (Figma: right of the dot, flipped left at the right edge),
   contour numbers on each level's longest stretches INSIDE THE SAFE BAND (pilot fix b111d9e: never the full frame).

  python3 regional_app.py build OUTDIR [--scene ID ...] [--include-pending]     CI: needs NBM + 3DEP network, eccodes, rasterio
  python3 regional_app.py verify DIR                          twin on the packed files in DIR; exit 1 on any refusal
  python3 regional_app.py selftest OUTDIR                     synthetic fixture + expected twin output for the JS tests
"""
from __future__ import annotations

import io
import json
import math
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import live_grid as LG  # noqa: E402
import regional_anchor as RA  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SCENES = ROOT / "public" / "regional" / "scenes.json"
VERSION = 1
CELL = 6                  # fine grid: 6 render px = 2 css px (render = 3x the 402 x 874 css frame)
CCELL = 32                # coarse grid for the per-day NBM parts (2.5 km native)
SIGMA_M = 60.0            # the pilot's blur, metres
CM_PER_IN = 2.54
FT = 3.28084
LEVELS_IN = [2, 4, 8, 12, 18, 24, 32]
RANGE_FLOOR_IN = 2.0      # the 0.5-2 scale test runs once some chip total reaches the first colour step
SIMPLIFY = 0.15           # cells (terrainLive.SIMPLIFY)
EPS_M = RA.EPS_M
POWER = RA.WEIGHT_POWER

# ---------------------------------------------------------------- label constants (css px of the 402 x 874 frame; Figma 4261:516)
CHIP_FS = 13.0            # Inter Bold 13, #2b2f33, white halo 2.17
CHIP_DX = 5.4             # text starts 5.4 px from the dot centre (Brighton: dot 212.6, text 218)
CHIP_DY = -5.4            # text box centre 5.4 px above the dot centre (Figma: box 496-512, dot 509.4)
CHIP_H = 16.0             # text box height
CHIP_CHAR = 0.55          # Inter Bold advance per char x font size (Figma widths 0.48-0.55)
DOT_R = 3.4               # outer dot 6.73 px
NUM_FS = 9.63             # contour numbers: Inter Bold 9.63, #0d3fb0, white halo 1.7
NUM_PAD = 3.5             # clear of chips / other numbers by this
NUM_MIN_LEN = 60.0        # only stretches at least this long (css px) carry a number
NUM_PER_LEVEL = 3
NUM_FRACS = (0.5, 0.3, 0.7, 0.15, 0.85)
LADDER = [(1, 0), (-1, 0), (1, -14), (-1, -14), (1, 14), (-1, 14), (1, -28), (-1, -28), (1, 28), (-1, 28)]


class Refused(SystemExit):
    pass


# ================================================================= TWIN: field
def bilinear_up(c, gw, gh, cell, ccell):
    ch, cw = c.shape
    u = np.clip((np.arange(gw) + 0.5) * cell / ccell - 0.5, 0, cw - 1)
    v = np.clip((np.arange(gh) + 0.5) * cell / ccell - 0.5, 0, ch - 1)
    u0 = np.minimum(np.floor(u).astype(int), cw - 2 if cw > 1 else 0)
    v0 = np.minimum(np.floor(v).astype(int), ch - 2 if ch > 1 else 0)
    fu, fv = (u - u0)[None, :], (v - v0)[:, None]
    u1, v1 = np.minimum(u0 + 1, cw - 1), np.minimum(v0 + 1, ch - 1)
    a, b = c[np.ix_(v0, u0)], c[np.ix_(v0, u1)]
    cc, d = c[np.ix_(v1, u0)], c[np.ix_(v1, u1)]
    return (a * (1 - fu) + b * fu) * (1 - fv) + (cc * (1 - fu) + d * fu) * fv


def solve_exact(A, b):
    """Gaussian elimination with partial pivoting, step for step as regionalField.js solveExact."""
    n = len(b)
    M = [list(map(float, A[i])) + [float(b[i])] for i in range(n)]
    for c in range(n):
        p = c
        for r in range(c + 1, n):
            if abs(M[r][c]) > abs(M[p][c]):
                p = r
        if abs(M[p][c]) < 1e-12:
            raise Refused("the chip system is singular")
        M[c], M[p] = M[p], M[c]
        for r in range(c + 1, n):
            f = M[r][c] / M[c][c]
            for k in range(c, n + 1):
                M[r][k] -= f * M[c][k]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        s = M[r][n]
        for k in range(r + 1, n):
            s -= M[r][k] * x[k]
        x[r] = s / M[r][r]
    return x


def field_window(H, A, G, L, j, k, totals_in, cap=None):
    """The anchored field for the window of days j..k (inclusive). totals_in: each resort's blend total over the window,
    inches (the app passes its sheet's numbers). Returns dict(F, N, a, res) or dict(hidden=reason).
    cap (default None = today's behaviour): after the solve F = min(F, cap * max(totals_in)), cap >= 1 so it can never bind at a
    chip pixel (a chip's field value is its own total <= max); it only lowers crest and between-chip values. L["cap"] is the
    scene's own default when the argument is None; absent = no cap."""
    from scipy.ndimage import gaussian_filter
    n_days = len(L["dates"])
    if not (0 <= j <= k < n_days):
        return {"hidden": f"no window {j}-{k} in the map"}
    gh, gw = H.shape
    R = L["resorts"]
    days = L["dates"][j:k + 1]
    SA = sum(A[i] for i in range(j, k + 1))
    SG = sum(G[i] for i in range(j, k + 1))
    NF = np.maximum(0.0, bilinear_up(SA, gw, gh, L["cell"], L["ccell"]) + bilinear_up(SG, gw, gh, L["cell"], L["ccell"]) * H)
    N = gaussian_filter(NF, L["sigma"], mode="reflect", truncate=4.0)
    Fs = []
    for r in R:
        cms = [r["prof"]["cm"].get(d) for d in days]
        if any(not isinstance(c, list) or len(c) != len(r["prof"]["z_kft"]) for c in cms):
            return {"hidden": f"the height profile of {r['id']} lacks a day"}
        S = np.zeros(len(r["prof"]["z_kft"]))
        for c in cms:
            S = S + np.asarray(c, float)
        S = S / CM_PER_IN
        ra = sum(r["ref_a"][j:k + 1])
        rg = sum(r["ref_g"][j:k + 1])
        nl = np.maximum(0.0, ra + rg * H)
        Fi = np.interp(H, r["prof"]["z_kft"], S) * np.minimum(L["rho_max"], np.maximum(0.0, (N + L["rho_c"]) / (nl + L["rho_c"])))
        Fs.append(Fi)
    cm = L["cell_m"]
    m = len(R)
    px = [(r["chip"][1] + 0.5) * cm for r in R]
    py = [(r["chip"][0] + 0.5) * cm for r in R]
    at = [tuple(r["chip"]) for r in R]
    t = np.asarray(totals_in, float)
    if t.shape != (m,) or not np.isfinite(t).all():
        return {"hidden": "a chip has no blend total"}
    live = t > 1e-9

    def weights(x, y):
        w = np.array([max(math.hypot(x - px[q], y - py[q]), EPS_M) ** -POWER for q in range(m)])
        return w / w.sum()
    a = np.ones(m)
    if live.any():
        sel = [i for i in range(m) if live[i]]
        M = []
        for i in sel:
            w = weights(px[i], py[i])
            M.append([w[q] * Fs[q][at[i]] for q in sel])
        try:
            sol = solve_exact(M, [t[i] for i in sel])
        except Refused as e:
            return {"hidden": str(e.code)}
        for q, i in enumerate(sel):
            a[i] = sol[q]
        if t.max() >= RANGE_FLOOR_IN and any(a[i] < RA.A_RANGE[0] or a[i] > RA.A_RANGE[1] for i in sel):
            return {"hidden": f"scales {', '.join(f'{v:.2f}' for v in a)} are outside 0.5-2: the blend and NBM's pattern disagree too much"}
    ys, xs = (np.arange(gh) + 0.5) * cm, (np.arange(gw) + 0.5) * cm
    X, Y = np.meshgrid(xs, ys)
    D = np.stack([np.maximum(np.hypot(X - px[q], Y - py[q]), EPS_M) for q in range(m)])
    W = D ** -POWER
    S = W.sum(0)
    Fa = np.zeros_like(H)
    for q in range(m):
        Fa = Fa + (W[q] / S) * a[q] * Fs[q]
    c = RA.cap_weight(D.min(0), L["near_m"], L["fade_m"])
    F = c * Fa + (1 - c) * N
    res = np.array([F[at[i]] - t[i] for i in range(m)])
    for i in range(m):
        if not np.isfinite(F[at[i]]):
            return {"hidden": "the field has missing values"}
        if live[i] and abs(res[i]) > L["tol_in"]:
            return {"hidden": f"{R[i]['id']}: the map has {F[at[i]]:.2f} in, the blend {t[i]:.2f} in"}
        if not live[i] and F[at[i]] > RA.ZERO_CHIP_MAX_IN:
            return {"hidden": f"{R[i]['id']}: the blend has 0 in but the map {F[at[i]]:.2f} in"}
    if not np.isfinite(F).all():
        return {"hidden": "the field has missing values"}
    cap = L.get("cap") if cap is None else cap
    if cap is not None:
        if not (isinstance(cap, (int, float)) and math.isfinite(cap) and cap >= 1.0):
            return {"hidden": f"cap {cap!r} is not a number >= 1"}
        F = np.minimum(F, cap * float(t.max()))
    return {"F": F, "N": N, "a": a, "res": res}


# ================================================================= TWIN: marching squares (terrainContours.js, line for line)
def contour_rings(F, w, h, t):
    """F flat (row-major, h x w). Rings as flat [x0, y0, x1, y1, ...] lists in cell units (cell i centred at i + 0.5)."""
    W, Hh = w + 2, h + 2
    P = np.full(W * Hh, -np.inf)
    Fv = np.asarray(F, float).reshape(h, w)
    P.reshape(Hh, W)[1:h + 1, 1:w + 1] = Fv
    P = P.tolist()
    a1, a2, ex, ey, touched = {}, {}, {}, {}, []

    def hE(X, Y):
        return 2 * (Y * W + X)

    def vE(X, Y):
        return 2 * (Y * W + X) + 1

    def place(e, X0, Y0, X1, Y1, v0, v1):
        f = (t - v0) / (v1 - v0) if math.isfinite(v0) and math.isfinite(v1) else 0.5
        ex[e] = X0 - 0.5 + f * (X1 - X0)
        ey[e] = Y0 - 0.5 + f * (Y1 - Y0)

    def link(p, q):
        if p not in a1:
            a1[p] = q
            touched.append(p)
        else:
            a2[p] = q
        if q not in a1:
            a1[q] = p
            touched.append(q)
        else:
            a2[q] = p
    for Y in range(Hh - 1):
        for X in range(W - 1):
            o = Y * W + X
            va, vb, vc, vd = P[o], P[o + 1], P[o + W + 1], P[o + W]
            ia, ib, ic, id_ = va >= t, vb >= t, vc >= t, vd >= t
            if ia == ib == ic == id_:
                continue
            c = (8 if ia else 0) | (4 if ib else 0) | (2 if ic else 0) | (1 if id_ else 0)
            T, B, L_, R_ = hE(X, Y), hE(X, Y + 1), vE(X, Y), vE(X + 1, Y)
            if ia != ib:
                place(T, X, Y, X + 1, Y, va, vb)
            if id_ != ic:
                place(B, X, Y + 1, X + 1, Y + 1, vd, vc)
            if ia != id_:
                place(L_, X, Y, X, Y + 1, va, vd)
            if ib != ic:
                place(R_, X + 1, Y, X + 1, Y + 1, vb, vc)
            if c in (1, 14):
                link(L_, B)
            elif c in (2, 13):
                link(B, R_)
            elif c in (3, 12):
                link(L_, R_)
            elif c in (4, 11):
                link(T, R_)
            elif c in (6, 9):
                link(T, B)
            elif c in (7, 8):
                link(T, L_)
            elif c in (5, 10):
                mid = (va + vb + vc + vd) / 4 >= t
                if c == 10:
                    if mid:
                        link(T, R_); link(L_, B)  # noqa: E702
                    else:
                        link(T, L_); link(B, R_)  # noqa: E702
                elif mid:
                    link(T, L_); link(B, R_)  # noqa: E702
                else:
                    link(T, R_); link(L_, B)  # noqa: E702
    rings, seen = [], set()
    for e in touched:
        if e in seen:
            continue
        pts, prev, cur = [], -1, e
        while cur >= 0 and cur not in seen:
            seen.add(cur)
            pts += [ex[cur], ey[cur]]
            n1 = a1.get(cur, -1)
            nx = n1 if n1 != prev else a2.get(cur, -1)
            prev, cur = cur, nx
        if len(pts) >= 6:
            rings.append(pts)
    return rings


def split_at_frame(ring, w, h):
    def on(x, y):
        return (1 if x <= 0 else 2 if x >= w else 0) | (4 if y <= 0 else 8 if y >= h else 0)
    n = len(ring) // 2

    def edge(i):
        j = (i + 1) % n
        return (on(ring[2 * i], ring[2 * i + 1]) & on(ring[2 * j], ring[2 * j + 1])) != 0
    start = -1
    for i in range(n):
        if edge(i):
            start = (i + 1) % n
            break
    if start < 0:
        return [ring + ring[:2]]
    out, cur = [], []
    for s in range(n):
        i = (start + s) % n
        if not cur:
            cur += [ring[2 * i], ring[2 * i + 1]]
        if edge(i):
            if len(cur) >= 4:
                out.append(cur)
            cur = []
            continue
        j = (i + 1) % n
        cur += [ring[2 * j], ring[2 * j + 1]]
    if len(cur) >= 4:
        out.append(cur)
    return out


def simplify(pts, tol=SIMPLIFY):
    n = len(pts) // 2
    if n < 3:
        return list(pts)
    keep = [0] * n
    keep[0] = keep[n - 1] = 1
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b <= a + 1:
            continue
        ax, ay = pts[2 * a], pts[2 * a + 1]
        dx, dy = pts[2 * b] - ax, pts[2 * b + 1] - ay
        L = math.hypot(dx, dy)
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            px_, py_ = pts[2 * i] - ax, pts[2 * i + 1] - ay
            d = math.hypot(px_, py_) if L == 0 else abs(dx * py_ - dy * px_) / L
            if d > best:
                best, bi = d, i
        if best > tol:
            keep[bi] = 1
            stack += [(a, bi), (bi, b)]
    out = []
    for i in range(n):
        if keep[i]:
            out += [pts[2 * i], pts[2 * i + 1]]
    return out


def poly_len(p):
    return sum(math.hypot(p[i] - p[i - 2], p[i + 1] - p[i - 1]) for i in range(2, len(p), 2))


def draw_geometry(F, gw, gh, css_per_cell):
    """Bands and lines for one field, in css px. levels: the fixed levels below the field's max.
    Returns {levels, bands: {level: [ring css]}, lines: {level: [polyline css]}}."""
    Ff = np.asarray(F, float).ravel()
    mx = float(Ff.max())
    lv = [l for l in LEVELS_IN if l < mx]
    bands, lines = {}, {}
    for t in lv:
        rings = contour_rings(Ff, gw, gh, t)
        bands[t] = [[v * css_per_cell for v in simplify(r)] for r in rings]
        polys = [p for r in rings for p in split_at_frame(r, gw, gh) if len(p) >= 8]
        lines[t] = [[v * css_per_cell for v in simplify(p)] for p in polys]
    return {"levels": lv, "bands": bands, "lines": lines, "max_in": mx}


# ================================================================= TWIN: labels
def est_width(text, fs):
    return CHIP_CHAR * fs * len(text)


def hit(a, b, pad):
    return not (a[2] + pad <= b[0] or a[0] - pad >= b[2] or a[3] + pad <= b[1] or a[1] - pad >= b[3])


def layout_chips(chips, bounds, fs=CHIP_FS):
    """chips [{id, label, x, y}] dot centres in screen px; bounds (x0, y0, x1, y1) the safe band. Figma rule: the label right of
    its dot, flipped left when it would leave the band, then up / down in 14 px steps. Returns ([{id, x, y, anchor, box}], ok)."""
    k = fs / CHIP_FS
    dots = [[c["x"] - DOT_R - 1, c["y"] - DOT_R - 1, c["x"] + DOT_R + 1, c["y"] + DOT_R + 1] for c in chips]
    boxes, out, ok = [], [], True
    for i, c in enumerate(chips):
        w = est_width(c["label"], fs)
        pick = None
        for side, dy in LADDER:
            ty = c["y"] + (CHIP_DY + dy) * k
            if side > 0:
                tx = c["x"] + CHIP_DX * k
                box = [tx, ty - CHIP_H * k / 2, tx + w, ty + CHIP_H * k / 2]
            else:
                tx = c["x"] - CHIP_DX * k
                box = [tx - w, ty - CHIP_H * k / 2, tx, ty + CHIP_H * k / 2]
            if box[0] < bounds[0] or box[2] > bounds[2] or box[1] < bounds[1] or box[3] > bounds[3]:
                continue
            if any(hit(box, b, 1) for b in boxes) or any(hit(box, d, 1) for q, d in enumerate(dots) if q != i):
                continue
            pick = {"id": c["id"], "x": tx, "y": ty, "anchor": "start" if side > 0 else "end", "box": box}
            break
        if pick is None:
            ok = False
            tx, ty = c["x"] + CHIP_DX * k, c["y"] + CHIP_DY * k
            pick = {"id": c["id"], "x": tx, "y": ty, "anchor": "start", "box": [tx, ty - CHIP_H * k / 2, tx + w, ty + CHIP_H * k / 2]}
        boxes.append(pick["box"])
        out.append(pick)
    return out, ok


def layout_numbers(lines, taken, bounds, fs=NUM_FS, min_len=NUM_MIN_LEN):
    """Contour numbers: per level (ascending), the longest stretches first, at most NUM_PER_LEVEL a level, one per stretch,
    at the first of NUM_FRACS that keeps the number inside the SAFE BAND and clear of chips and other numbers."""
    taken = [list(b) for b in taken]
    out = []
    for lv in sorted(lines):
        polys = sorted(lines[lv], key=lambda p: -poly_len(p))
        n = 0
        for p in polys:
            if n >= NUM_PER_LEVEL or poly_len(p) < min_len:
                break
            npts = len(p) // 2
            txt = f'{lv}"'
            tw = 0.6 * fs * len(str(lv)) + fs * 0.5
            for fr in NUM_FRACS:
                q = int(npts * fr)
                x, y = p[2 * q], p[2 * q + 1]
                b = [x - tw / 2, y - fs * 0.55, x + tw / 2, y + fs * 0.55]
                if not (bounds[0] < b[0] and b[2] < bounds[2] and bounds[1] < b[1] and b[3] < bounds[3]):
                    continue
                if any(hit(b, t_, NUM_PAD) for t_ in taken):
                    continue
                taken.append(b)
                out.append({"level": lv, "text": txt, "x": x, "y": y})
                n += 1
                break
    return out


def chip_label(name, total_in):
    return f'{name} {int(math.floor(total_in + 0.5))}"'


def scene_drawing(L, F, totals_in, css_per_cell, bounds, scale=1.0):
    """Everything for one day at screen scale `scale` (1 = the 402 x 874 css frame)."""
    geo = draw_geometry(F, L["gw"], L["gh"], css_per_cell * scale)
    chips = []
    for i, r in enumerate(L["resorts"]):
        x = (r["chip"][1] + 0.5) * css_per_cell * scale
        y = (r["chip"][0] + 0.5) * css_per_cell * scale
        chips.append({"id": r["id"], "label": chip_label(r["name"], totals_in[i]), "x": x, "y": y})
    placed, ok = layout_chips(chips, bounds)
    taken = [p["box"] for p in placed] + [[c["x"] - DOT_R, c["y"] - DOT_R, c["x"] + DOT_R, c["y"] + DOT_R] for c in chips]
    nums = layout_numbers(geo["lines"], taken, bounds)
    return {**geo, "chips": chips, "placed": placed, "layout_ok": ok, "numbers": nums}


# ================================================================= packing
def make_index(H_kft, Ad, Gd, resorts, dates, scene, cell_m, extra):
    gh, gw = H_kft.shape
    grid_png, days_png, qm = LG.pack(H_kft, np.ones((gh, gw), bool), Ad, Gd)
    ch, cw = Ad[0].shape
    idx = {"v": VERSION, "scene": scene["id"], "region": scene["region"], "grid": f"{scene['id']}-grid.png", "days": f"{scene['id']}-days.png",
           "w": gw * CELL, "h": gh * CELL, "cell": CELL, "gw": gw, "gh": gh, "ccell": CCELL, "cw": cw, "ch": ch, **qm,
           "dates": list(dates), "cell_m": round(cell_m, 6), "sigma": round(SIGMA_M / cell_m, 6),
           "rho_c": RA.RHO_C_IN, "rho_max": RA.RHO_MAX, "near_m": RA.CAP_NEAR_M, "fade_m": RA.CAP_FADE_M,
           "levels_in": LEVELS_IN, "a_range": list(RA.A_RANGE), "tol_in": RA.TOL_IN, "resorts": resorts, **extra}
    return grid_png, days_png, idx


def windows(n):
    """The windows the app can show: from the first or second day (the phone may already be a day further on), every end."""
    return [(j, k) for j in range(min(2, n)) for k in range(j, n)]


def verify(grid_png, days_png, L):
    """Run the twin on the PACKED bytes for every window the app can show; refuse loudly if any is hidden."""
    H, _m, A, G = LG.unpack(grid_png, days_png, L, len(L["dates"]))
    rows = []
    for j, k in windows(len(L["dates"])):
        tot = [sum(r["day_cm"][j:k + 1]) / CM_PER_IN for r in L["resorts"]]
        f = field_window(H, A, G, L, j, k, tot)
        if "hidden" in f:
            raise Refused(f"{L['scene']} window {L['dates'][j]}..{L['dates'][k]}: {f['hidden']}")
        rows.append({"from": L["dates"][j], "to": L["dates"][k], "scales": [round(float(v), 4) for v in f["a"]],
                     "max_chip_residual_in": round(float(np.abs(f["res"]).max()), 9), "max_in": round(float(f["F"].max()), 2),
                     "chips_in": [int(math.floor(v + 0.5)) for v in tot]})
    return rows


# ================================================================= BUILD (CI)
def log(*a):
    print(*a, flush=True)


def load_scenes():
    return json.loads(SCENES.read_text())


def grid_dims(cfg, scene=None):
    """The scene's own css frame when it has one (the square all-mountain still), else the file's portrait frame."""
    css = (scene or {}).get("css") or cfg["css"]
    pw, ph = css[0] * cfg["dpr"], css[1] * cfg["dpr"]
    return math.ceil(pw / CELL), math.ceil(ph / CELL), math.ceil(pw / CCELL), math.ceil(ph / CCELL)


US_BOX = (24.0, 49.0, -125.0, -66.0)   # S, N, W, E: USGS 3DEP 1/3 arc-sec is used only for frames wholly inside this


def dem_source(scene, resorts_meta=None):
    """'usgs' (3DEP 1/3 arc-sec, 10 m) or 'copernicus' (GLO-30, 30 m DSM). A scene may say "dem" itself. Otherwise 3DEP only
    when the whole frame is inside the conterminous-US box AND no chip is a Canadian resort (the 49th parallel alone cannot
    tell a frame that reaches across the border, e.g. Baker's, from one that does not); everything else reads Copernicus,
    which covers both sides of the border. The live resort maps make the same split (terrain_pilot._load_dem_native_net)."""
    if scene.get("dem") in ("usgs", "copernicus"):
        return scene["dem"]
    W_, S_, E_, N_ = scene["bbox_lonlat"]
    s, n, w, e = US_BOX
    inside = s < S_ and N_ < n and w < W_ and E_ < e
    canadian = any((resorts_meta or {}).get(c["id"], {}).get("region") == "Canada" for c in scene.get("chips", []))
    return "usgs" if inside and not canadian else "copernicus"


def terrain_on_grid(scene, gw, gh, cache, source=None):
    """H (m) at the fine cells' centres over the scene's bbox, area-averaged from USGS 3DEP 1/3 arc-sec (US) or Copernicus
    GLO-30 (outside it, dem_source). Static per scene: cached as <scene>-regional-H.npz (key = bbox + grid, + the DEM when it is
    Copernicus, so the existing US caches stay valid) so a refresh reads the network only the first time.
    Copernicus is a surface model (tree tops, ~10-25 m over forest) at 30 m: coarser than 3DEP, but the field is drawn on cells of
    ~65-250 m and NBM's own grid is 2.5 km, so the difference is below what the map resolves. Open-sea tiles (Howe Sound,
    Georgia Strait) are absent in GLO-30 and read as 0 m, and the log says so."""
    source = source or dem_source(scene)
    if source not in ("usgs", "copernicus"):
        raise Refused(f"{scene['id']}: unknown DEM source {source!r}")
    W_, S_, E_, N_ = scene["bbox_lonlat"]
    k = {"v": 1, "bbox": scene["bbox_lonlat"], "g": [gw, gh]}
    if source == "copernicus":
        k["dem"] = "copernicus"
    key = json.dumps(k)
    f = Path(cache) / f"{scene['id']}-regional-H.npz" if cache else None
    if f is not None and f.exists():
        with np.load(f, allow_pickle=False) as d:
            if str(d["key"]) == key:
                log(f"{scene['id']}: terrain from the cache")
                return d["H"].astype("float64")
    import terrain_pilot as tp
    from rasterio.enums import Resampling
    from scipy.ndimage import map_coordinates
    pad = 0.01
    box = (W_ - pad, S_ - pad, E_ + pad, N_ + pad)
    if source == "usgs":
        res = 1 / 10800
        z = tp.retry(lambda: tp.merge_tiles(tp.tiles_usgs(box), box, res, Resampling.average, False), "regional DEM (3DEP)")
    else:
        res = 1 / 3600
        z = tp.retry(lambda: tp.merge_tiles(tp.tiles_cop(box), box, res, Resampling.average, True), "regional DEM (Copernicus)")
    H = sample_grid(z, box, res, (W_, S_, E_, N_), gw, gh, map_coordinates)
    if not np.isfinite(H).all():
        raise Refused(f"{scene['id']}: terrain has missing values; refusing")
    log(f"{scene['id']}: terrain {source} {H.min():.0f}-{H.max():.0f} m")
    if f is not None:
        f.parent.mkdir(parents=True, exist_ok=True)
        np.savez_compressed(f, H=H.astype("float32"), key=key)
    return H.astype("float32").astype("float64")


def sample_grid(z, box, res, bbox, gw, gh, map_coordinates=None):
    """The DEM raster z (north-up, top-left at (box[0], box[3]), `res` degrees per pixel) at the gw x gh fine cells' centres."""
    if map_coordinates is None:
        from scipy.ndimage import map_coordinates
    W_, S_, E_, N_ = bbox
    lats = N_ - (np.arange(gh) + 0.5) * (N_ - S_) / gh
    lons = W_ + (np.arange(gw) + 0.5) * (E_ - W_) / gw
    rows = ((box[3] - lats) / res - 0.5)
    cols = ((lons - box[0]) / res - 0.5)
    return map_coordinates(z, [np.broadcast_to(rows[:, None], (gh, gw)), np.broadcast_to(cols[None, :], (gh, gw))], order=1, mode="nearest")


_NBM = {}


def build_scene(scene, cfg, out, pub, resorts_meta, now):
    import anchor as AN
    import sketch as sk
    import terrain_pilot as tp
    from zoneinfo import ZoneInfo
    t0 = time.time()
    fc = json.loads((pub / "forecast.json").read_text())
    bl = json.loads((pub / "blend-forecast.json").read_text())
    slr = json.loads((pub / "slr.json").read_text())
    gw, gh, cw, ch = grid_dims(cfg, scene)
    W_, S_, E_, N_ = scene["bbox_lonlat"]
    cell_m = scene["frame_m"][0] / gw
    tzs = {resorts_meta[c["id"]]["tz"] for c in scene["chips"]}
    if len(tzs) != 1:
        raise Refused(f"{scene['id']}: resorts in more than one time zone {tzs}")
    tz = tzs.pop()
    today = datetime.now(ZoneInfo(tz)).date()
    dates = None
    for c in scene["chips"]:
        ds = AN.sheet_dates(fc, c["id"], today)
        if dates is None:
            dates = ds
        elif ds != dates:
            raise Refused(f"{scene['id']}: {c['id']} has days {ds}, the others {dates}")
    start, end = AN.window_utc(dates, tz)
    H_m = terrain_on_grid(scene, gw, gh, os.environ.get("DEM_CACHE"), dem_source(scene, resorts_meta))
    H_kft = H_m * FT / 1000.0
    # NBM per-day parts over a box around the frame (terrain_pilot.build_snow's NBM branch)
    wide = (W_ - 0.16, S_ - 0.12, E_ + 0.16, N_ + 0.12)
    tp.set_box(wide, 1400)
    key = (start.isoformat(), end.isoformat())
    if key not in _NBM:              # the scenes of one region share a window: read NBM's blocks once
        _NBM[key] = sk.latest_nbm_snow(leads_for=lambda cyc: AN.nbm_leads(cyc, start, end))
    run, lat, lon, total, blocks = _NBM[key]
    age_h = (now - run).total_seconds() / 3600
    to_in = sk.nbm_interp(lat, lon)
    dem_w = tp.dem_wide(wide, sk.W_PX, sk.H_PX, rid=f"{scene['id']}-regional")
    info = {}
    _s, info, parts = tp.per_day_snow({"A": AN, "dates": dates, "tz": tz}, run, lat, lon, blocks, to_in, dem_w, wide, info)
    render_w, render_h = gw * CELL, gh * CELL
    lat_of = lambda y: N_ - y / render_h * (N_ - S_)          # noqa: E731
    lon_of = lambda x: W_ + x / render_w * (E_ - W_)          # noqa: E731
    cxs, cys = (np.arange(cw) + 0.5) * CCELL, (np.arange(ch) + 0.5) * CCELL
    q = np.stack(np.meshgrid(lat_of(cys), lon_of(cxs), indexing="ij"), -1)
    Ad = [f(q) for f in parts["A"]]
    Gd = [f(q) for f in parts["G"]]
    resorts = []
    for c in scene["chips"]:
        rid = c["id"]
        meta = resorts_meta[rid]
        la, lo = meta.get("nws") or meta.get("latlon")
        z_m = AN.mid_elevation_m(fc, rid)
        i = int(c["dot_css"][1] * cfg["dpr"] // CELL)
        jx = int(c["dot_css"][0] * cfg["dpr"] // CELL)
        if not (0 <= i < gh and 0 <= jx < gw):
            raise Refused(f"{rid}: chip outside the frame")
        # the sheet's NBM snow line per day (resorts the line covers only; the Wasatch gets {} and its json is unchanged)
        meta_l = AN.height_profile_meta(bl, rid, dates, z_m)
        hs_m = AN.profile_heights(float(H_m.min()), float(H_m.max()), z_m,
                                  extra_m=[m_["snow_line_m"] for m_ in meta_l.values() if m_["line_src"] == "nbm"])
        prof = AN.height_profile(bl, rid, dates, slr, z_m, hs_m, nbm_ramp=True)
        for d_, m_ in meta_l.items():
            if m_["line_src"] == "2c-fallback":
                log(f"::warning title=regional map: {rid} {d_} on the 2 C rule::NBM had no snow line for this resort-day; the sheet uses the 2 C rule, so the map does too (flagged in the scene json)")
        hs_kft = [round(h * FT / 1000.0, 6) for h in hs_m]
        day_cm = []
        bdays = {d["date"]: d.get("snow") for d in (bl.get("resorts", {}).get(rid) or {}).get("days", [])}
        for d in dates:
            v = bdays.get(d)
            if not isinstance(v, (int, float)):
                raise Refused(f"{rid}: the blend has no snow on {d} (missing is not zero)")
            day_cm.append(float(v))
            at_mid = float(np.interp(z_m * FT / 1000.0, hs_kft, np.asarray(prof[d], float)))
            if abs(at_mid - v) > 0.02:
                raise Refused(f"{rid} {d}: the height profile at the blend's height is {at_mid:.3f} cm, the blend {v} cm")
        pt = np.array([[la, lo]])
        resorts.append({"id": rid, "name": c["name"], "chip": [i, jx], "z_kft": round(z_m * FT / 1000.0, 6),
                        "chip_z_kft": round(float(H_kft[i, jx]), 4),
                        "ref_a": [round(float(f(pt)[0]), 6) for f in parts["A"]], "ref_g": [round(float(f(pt)[0]), 6) for f in parts["G"]],
                        "prof": {"z_kft": hs_kft, "cm": {d: [round(float(v), 4) for v in prof[d]] for d in dates},
                                 **({"snow_line_m": {d: meta_l[d]["snow_line_m"] for d in dates}, "line_src": {d: meta_l[d]["line_src"] for d in dates},
                                     "t2c_line_m": {d: meta_l[d]["t2c_line_m"] for d in dates}} if meta_l else {})}, "day_cm": day_cm})
    extra = {"tz": tz, "nbm_cycle": run.isoformat(), "nbm_age_h_at_build": round(age_h, 2), "flat_days": info.get("flat_days", []),
             "caption": info.get("caption"), "blend": {"generatedAt": bl.get("generatedAt"), "fetchedAt": bl.get("fetchedAt")},
             "built_at": now.isoformat(timespec="seconds"), "bbox_lonlat": scene["bbox_lonlat"], "relief": scene["relief"],
             "source": "NOAA NBM 6 h snow (pattern) x Tabulator blend (amounts); no paid data"}
    gp, dp, L = make_index(H_kft, Ad, Gd, resorts, dates, scene, cell_m, extra)
    rows = verify(gp, dp, L)
    out.mkdir(parents=True, exist_ok=True)
    (out / L["grid"]).write_bytes(gp)
    (out / L["days"]).write_bytes(dp)
    (out / f"{scene['id']}.json").write_text(json.dumps(L, separators=(",", ":")))
    log(f"{scene['id']}: NBM {run:%Y-%m-%d %HZ} ({age_h:.1f} h), days {dates[0]}..{dates[-1]}, {time.time() - t0:.0f} s; "
        f"grid {len(gp) / 1e3:.0f} kB, days {len(dp) / 1e3:.0f} kB")
    for r in rows:
        log(f"   {r['from']}..{r['to']}: chips {r['chips_in']} in, scales {r['scales']}, max {r['max_in']} in, residual {r['max_chip_residual_in']}")
    return {"scene": scene["id"], "dates": dates, "nbm_cycle": run.isoformat(), "windows": rows}


SNOW_LEVEL_OPEN = ("passed", "n/a", "unscored")        # src/lib/regionalDraw.js SNOW_LEVEL_OPEN: the regions the app draws


def region_is_open(cfg, scene):
    """False for a scene of a region whose snow-level check has not passed (the app never fetches it, regionGate)."""
    regions = cfg.get("regions", {})
    rid = scene.get("region") or next((k for k, v in regions.items() if scene["id"] in v.get("scenes", [])), None)
    return regions.get(rid, {}).get("snowLevel") in SNOW_LEVEL_OPEN


def awaiting(scene, forecast, blend, today):
    """The scene's new resorts (scenes.json "awaits") that the sheet or the blend does not carry yet, up to "awaitsUntil"
    (YYYY-MM-DD). After that date the list is empty, so the build runs and fails loudly like any other scene."""
    if not scene.get("awaits") or today > scene.get("awaitsUntil", ""):
        return []
    have = {r.get("id") for r in forecast.get("resorts", [])} & set(blend.get("resorts", {}))
    return [r for r in scene["awaits"] if r not in have]


def sheet_switch_off(cfg, scene, flags):
    """True for a scene of a range-sheet-only region while radar.sierraSheetMaps is off site-wide: no phone fetches it."""
    rg = cfg.get("regions", {}).get(scene.get("region"), {})
    return bool(rg.get("sheetOf")) and flags.get("radar.sierraSheetMaps", "off") not in ("preview", "on")


def build(out, only=None, include_pending=False):
    """Build every scene the app can show. A scene of a gated (pending) region is skipped, so a range that is off costs no run time and
    cannot fail the hourly publish; include_pending (or REGIONAL_INCLUDE_PENDING=1, the workflow's dry-run input) builds them anyway."""
    include_pending = include_pending or os.environ.get("REGIONAL_INCLUDE_PENDING") == "1"
    cfg = load_scenes()
    pub = Path(os.environ.get("ANCHOR_PUBLIC", ROOT / "public"))
    rm = json.loads((ROOT / "src" / "data" / "resorts.json").read_text())
    rl = rm.get("resorts", rm) if isinstance(rm, dict) else rm
    meta = {r["id"]: r for r in (rl if isinstance(rl, list) else rl.values()) if isinstance(r, dict) and "id" in r}
    now = datetime.now(timezone.utc)
    out = Path(out)
    report, failed = [], []
    flags = json.loads((pub / "flags.json").read_text())
    forecast = json.loads((pub / "forecast.json").read_text())
    blend = json.loads((pub / "blend-forecast.json").read_text())
    for scene in cfg["scenes"]:
        if only and scene["id"] not in only:
            continue
        if sheet_switch_off(cfg, scene, flags):
            log(f"{scene['id']}: radar.sierraSheetMaps is off: not built")
            continue
        wait = awaiting(scene, forecast, blend, now.date().isoformat())
        if wait:
            log(f"::notice title=regional map::{scene['id']}: not built, {', '.join(wait)} not in the forecast yet (fails from after {scene['awaitsUntil']})")
            continue
        if not include_pending and not region_is_open(cfg, scene):
            log(f"{scene['id']}: region is gated off (snowLevel not passed): not built")
            continue
        try:
            report.append(build_scene(scene, cfg, out, pub, meta, now))
        except SystemExit as e:
            log(f"::error::{scene['id']}: {e.code}")
            failed.append(scene["id"])
            for p in out.glob(f"{scene['id']}*"):
                p.unlink()
    (out / "regional-report.json").write_text(json.dumps({"built": report, "failed": failed}, indent=1))
    if failed:
        raise SystemExit(f"regional scenes failed: {' '.join(failed)}")


def verify_dir(d):
    d = Path(d)
    bad = 0
    for j in sorted(d.glob("*.json")):
        L = json.loads(j.read_text())
        if not isinstance(L, dict) or "scene" not in L:
            continue
        try:
            rows = verify((d / L["grid"]).read_bytes(), (d / L["days"]).read_bytes(), L)
            print(L["scene"], "ok:", len(rows), "windows")
        except SystemExit as e:
            print("REFUSED", e.code, file=sys.stderr)
            bad += 1
    if bad:
        sys.exit(1)


# ================================================================= selftest fixture for the JS tests
def synthetic(gw=60, gh=130, ndays=3, n_chips=3):
    cfg = {"css": [gw * CELL / 3, gh * CELL / 3], "dpr": 3}
    side_w, side_h = 4000.0 * gw / 20, 4000.0 * gh / 20
    cell_m = side_w / gw
    ys, xs = (np.arange(gh) + 0.5) / gh, (np.arange(gw) + 0.5) / gw
    X, Y = np.meshgrid(xs, ys)
    H_m = 1900 + 800 * np.exp(-((X - 0.5) ** 2 + (Y - 0.5) ** 2) / 0.04) + 200 * np.sin(7 * X) * np.cos(9 * Y) + 250 * Y
    H_kft = H_m * FT / 1000
    cw, ch = math.ceil(gw * CELL / CCELL), math.ceil(gh * CELL / CCELL)
    cx, cy = (np.arange(cw) + 0.5) / cw, (np.arange(ch) + 0.5) / ch
    CX, CY = np.meshgrid(cx, cy)
    dates = [f"2026-12-0{d + 1}" for d in range(ndays)]
    Ad, Gd = [], []
    for d in range(ndays):
        G_ = np.maximum(0.8 + 0.5 * np.cos(2 * CX - d) * np.sin(3 * CY), 0.05)
        base = 1.0 + 2.5 * d + 1.2 * np.sin(3 * CX + d) * np.cos(2 * CY)
        Gd.append(G_)
        Ad.append(np.maximum(base, 0.1) - G_ * 6.5)
    chips = [("r0", "Al", 0.20, 0.55), ("r1", "Bo", 0.55, 0.40), ("r2", "Cy", 0.70, 0.66)][:n_chips]
    resorts = []
    for q, (rid, name, fx, fy) in enumerate(chips):
        i, j = int(fy * gh), int(fx * gw)
        z = float(H_kft[i, j])
        zs = np.linspace(5.5, 10.5, 11)
        day_cm = [round(2.0 + 9.0 * d * (1 + 0.15 * q), 4) for d in range(ndays)]
        cm = {dates[d]: [round(float(max(0.0, day_cm[d] * (1 + 0.3 * (zz - z)))), 4) for zz in zs] for d in range(ndays)}
        # exact at the blend's height: put z in the profile
        zs_l = sorted(set([round(float(v), 6) for v in zs] + [round(z, 6)]))
        cm = {dates[d]: [round(float(max(0.0, day_cm[d] * (1 + 0.3 * (zz - z)))), 4) for zz in zs_l] for d in range(ndays)}
        ra = [round(float(np.interp(fy, cy, [np.interp(fx, cx, row) for row in Ad[d]])), 6) for d in range(ndays)]
        rg = [round(float(np.interp(fy, cy, [np.interp(fx, cx, row) for row in Gd[d]])), 6) for d in range(ndays)]
        resorts.append({"id": rid, "name": name, "chip": [i, j], "z_kft": round(z, 6), "ref_a": ra, "ref_g": rg,
                        "prof": {"z_kft": zs_l, "cm": cm}, "day_cm": day_cm})
    scene = {"id": "synthetic", "region": "test"}
    gp, dp, L = make_index(H_kft, Ad, Gd, resorts, dates, scene, cell_m,
                           {"tz": "America/Denver", "nbm_cycle": "2026-12-01T12:00:00+00:00", "blend": {"generatedAt": "2026-12-01T11:00:00.000Z"},
                            "built_at": "2026-12-01T13:00:00+00:00", "relief": "none"})
    return gp, dp, L, cfg


def selftest(out):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    gp, dp, L, cfg = synthetic()
    (out / L["grid"]).write_bytes(gp)
    (out / L["days"]).write_bytes(dp)
    (out / "index.json").write_text(json.dumps(L))
    H, _m, A, G = LG.unpack(gp, dp, L, len(L["dates"]))
    css_per_cell = CELL / 3
    bounds = [4, 8, L["gw"] * css_per_cell - 4, L["gh"] * css_per_cell - 8]
    exp = {"bounds": bounds, "css_per_cell": css_per_cell, "windows": []}
    for j, k in windows(len(L["dates"])):
        tot = [sum(r["day_cm"][j:k + 1]) / CM_PER_IN for r in L["resorts"]]
        f = field_window(H, A, G, L, j, k, tot)
        if "hidden" in f:
            raise SystemExit(f"selftest: window {j}-{k} hidden: {f['hidden']}")
        d = scene_drawing(L, f["F"], tot, css_per_cell, bounds)
        exp["windows"].append({"j": j, "k": k, "totals_in": tot, "F": [round(float(v), 10) for v in f["F"].ravel()], "a": [float(v) for v in f["a"]],
                               "levels": d["levels"], "bands": {str(t): d["bands"][t] for t in d["levels"]},
                               "lines": {str(t): d["lines"][t] for t in d["levels"]}, "placed": d["placed"], "layout_ok": d["layout_ok"],
                               "numbers": d["numbers"]})
        print(f"  window {j}-{k}: scales {np.round(f['a'], 3).tolist()}, levels {d['levels']}, numbers {len(d['numbers'])}, layout ok {d['layout_ok']}")
    # ONE-chip scene (Cascades, Coast Mountains: a scene per resort): the same grids with only the first resort; the JS twin is held to it
    L1 = dict(L, resorts=L["resorts"][:1])
    exp["single"] = {"resort": L1["resorts"][0]["id"], "windows": []}
    for j, k in windows(len(L["dates"])):
        tot = [sum(L1["resorts"][0]["day_cm"][j:k + 1]) / CM_PER_IN]
        f = field_window(H, A, G, L1, j, k, tot)
        if "hidden" in f:
            raise SystemExit(f"selftest: one-chip window {j}-{k} hidden: {f['hidden']}")
        d = scene_drawing(L1, f["F"], tot, css_per_cell, bounds)
        exp["single"]["windows"].append({"j": j, "k": k, "totals_in": tot, "F": [round(float(v), 10) for v in f["F"].ravel()], "a": [float(v) for v in f["a"]],
                                         "levels": d["levels"], "placed": d["placed"], "layout_ok": d["layout_ok"]})
        print(f"  one-chip window {j}-{k}: scale {np.round(f['a'], 3).tolist()}, levels {d['levels']}, layout ok {d['layout_ok']}")
    # the optional field cap: the twin's output with cap=1.0 (binding on the fixture: its field exceeds the largest chip total) and cap=1.5
    exp["cap"] = []
    for cp in (1.0, 1.5):
        for j, k in windows(len(L["dates"])):
            tot = [sum(r["day_cm"][j:k + 1]) / CM_PER_IN for r in L["resorts"]]
            f = field_window(H, A, G, L, j, k, tot, cap=cp)
            if "hidden" in f:
                raise SystemExit(f"selftest: cap {cp} window {j}-{k} hidden: {f['hidden']}")
            exp["cap"].append({"cap": cp, "j": j, "k": k, "totals_in": tot, "F": [round(float(v), 10) for v in f["F"].ravel()]})
    (out / "expected.json").write_text(json.dumps(exp))
    print("regional_app selftest ok")


if __name__ == "__main__":
    a = sys.argv[1:]
    if len(a) >= 2 and a[0] == "build":
        only = [x for x in a[a.index("--scene") + 1:] if x != "--include-pending"] if "--scene" in a else None
        build(a[1], only, "--include-pending" in a)
    elif len(a) == 2 and a[0] == "verify":
        verify_dir(a[1])
    elif len(a) == 2 and a[0] == "selftest":
        selftest(a[1])
    else:
        raise SystemExit(__doc__)
