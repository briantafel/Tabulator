"""The regional map as the APP draws it (pilot, 2026-12-01): per-day grids + one small index.json, and the numpy twin of the
app's arithmetic (src/lib/regionalField.js). Not wired into the app; flag regionalMap is off.

Reuses live_grid.py's conventions (8-bit RGB PNGs, 16-bit values, coarse per-day NBM parts, fine terrain grid) so the app reads
them with terrainField.readGrids. What is new is the field, which anchors SEVERAL resorts at once (regional_anchor.py):

  per day k (the window is days 0..k, the running total the animation shows):
    SA, SG   sums of the coarse parts A_d, G_d over the window (inches, inches per 1000 ft); H = terrain, thousands of feet
    N        blur( max(0, up(SA) + up(SG) * H), sigma )                   NBM's own terrain-adjusted field, unanchored
    n_i(H)   max(0, sum ref_a_i + sum ref_g_i * H)                          NBM's line at resort i's forecast point
    S_i(H)   the blend's snow at height H over the window (profile, linear between nodes, clamped), inches
    F_i      S_i(H) * clip((N + c) / (n_i(H) + c), 0, rho_max)
    w_j      Shepard weights, distance ** -3 to chip j (cell centres, metres), sum to 1
    a        solved so that sum_j w_j(chip i) a_j F_j(chip i) = blend total_i  (exact at every chip)
    Fanch    sum_j w_j a_j F_j
    c(d)     1 up to 25 km from the nearest chip, smoothstep to 0 at 35 km
    F        c * Fanch + (1 - c) * N

Everything is plain arithmetic; a NaN anywhere, a scale outside 0.5-2 on a day with colour, or a chip that misses its blend total by
more than 0.02 in raises (the app hides the section on the same conditions).

  python3 regional_live.py selftest OUTDIR     writes the small fixture the JS tests read (test/fixtures/regional-live/)
"""
from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path

import numpy as np
from scipy.ndimage import gaussian_filter

sys.path.insert(0, os.path.dirname(__file__))
import live_grid as LG  # noqa: E402
import regional_anchor as RA  # noqa: E402

CELL = 6                 # fine grid: 6 render px (3072 px frame -> 512 x 512 cells, ~210 m at 108 km)
CCELL = 32               # coarse grid: the per-day NBM parts (2.5 km native)
VERSION = 2              # live_grid file version (16-bit heights)
SIGMA_M = 60.0           # the static map's blur, in metres
RANGE_FLOOR_IN = 2.0     # the scale range test only runs once some chip total reaches the first colour step
CM_PER_IN = 2.54
TOL_IN = RA.TOL_IN


def solve_exact(A, totals):
    """Plain Gaussian elimination with partial pivoting: the same algorithm as the app's (regionalField.js solve)."""
    n = len(totals)
    M = [list(map(float, A[i])) + [float(totals[i])] for i in range(n)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(M[r][c]))
        if abs(M[p][c]) < 1e-12:
            raise RA.RegionalAnchorError("regional anchor: the chip system is singular")
        M[c], M[p] = M[p], M[c]
        for r in range(c + 1, n):
            f = M[r][c] / M[c][c]
            for k in range(c, n + 1):
                M[r][k] -= f * M[c][k]
    x = [0.0] * n
    for r in range(n - 1, -1, -1):
        x[r] = (M[r][n] - sum(M[r][k] * x[k] for k in range(r + 1, n))) / M[r][r]
    return np.array(x)


def prof_at(prof, dates, H_kft):
    """Sum over `dates` of the profile's cm / 2.54 at heights H (numpy.interp: linear, clamped). Twin of terrainField.profileAt."""
    zs = np.asarray(prof["z_kft"], float)
    S = np.sum([np.asarray(prof["cm"][d], float) for d in dates], axis=0) / CM_PER_IN
    return np.interp(H_kft, zs, S)


def field_day(H, A, G, idx, L, k):
    """The map's field for the window days 0..k, from the (quantised) grids exactly as the app has them. Returns
    (F, N, a, residual_in) with F on the fine grid."""
    gh, gw = H.shape
    days = L["dates"][:k + 1]
    SA, SG = sum(A[i] for i in range(k + 1)), sum(G[i] for i in range(k + 1))
    NF = np.maximum(0.0, LG.bilinear_up(SA, gw, gh, L["cell"], L["ccell"]) + LG.bilinear_up(SG, gw, gh, L["cell"], L["ccell"]) * H)
    N = gaussian_filter(NF, L["sigma"], mode="reflect", truncate=4.0)
    cell_m = L["cell_m"]
    ys, xs = (np.arange(gh) + 0.5) * cell_m, (np.arange(gw) + 0.5) * cell_m
    X, Y = np.meshgrid(xs, ys)
    R = L["resorts"]
    Fs = []
    for r in R:
        n_line = np.maximum(0.0, sum(r["ref_a"][:k + 1]) + sum(r["ref_g"][:k + 1]) * H)
        rho = np.clip((N + L["rho_c"]) / (n_line + L["rho_c"]), 0.0, L["rho_max"])
        Fs.append(prof_at(r["prof"], days, H) * rho)
    pos = [((r["chip"][1] + 0.5) * cell_m, (r["chip"][0] + 0.5) * cell_m) for r in R]
    D = np.stack([np.maximum(np.hypot(X - x, Y - y), RA.EPS_M) for x, y in pos])
    W = D ** -RA.WEIGHT_POWER
    W = W / W.sum(0, keepdims=True)
    totals = np.array([r["totals_cm"][k] / CM_PER_IN for r in R])
    chip = [tuple(r["chip"]) for r in R]
    for Fi in Fs:
        if not np.isfinite(Fi).all():
            raise RA.RegionalAnchorError("regional field: a local field has missing values; refusing")
    live = totals > 1e-9
    a = np.ones(len(R))
    if live.any():
        M = np.array([[W[j][chip[i]] * Fs[j][chip[i]] for j in range(len(R))] for i in range(len(R))])
        sel = np.where(live)[0]
        a[sel] = solve_exact(M[np.ix_(sel, sel)], totals[sel])
    if live.any() and totals.max() >= RANGE_FLOOR_IN and (a[live].min() < RA.A_RANGE[0] or a[live].max() > RA.A_RANGE[1]):
        raise RA.RegionalAnchorError(f"regional field: per-resort scale {np.round(a, 3).tolist()} outside {RA.A_RANGE} on day {k}")
    Fanch = sum(W[j] * a[j] * Fs[j] for j in range(len(R)))
    c = RA.cap_weight(D.min(0), L["near_m"], L["fade_m"])
    F = c * Fanch + (1.0 - c) * N
    res = np.array([F[chip[i]] - totals[i] for i in range(len(R))])
    for i in range(len(R)):
        if totals[i] > 1e-9 and abs(res[i]) > TOL_IN:
            raise RA.RegionalAnchorError(f"regional field: day {k}, {R[i]['id']}: field {F[chip[i]]:.3f} in vs blend {totals[i]:.3f} in")
        if totals[i] <= 1e-9 and F[chip[i]] > RA.ZERO_CHIP_MAX_IN:
            raise RA.RegionalAnchorError(f"regional field: day {k}, {R[i]['id']}: blend 0 in but field {F[chip[i]]:.2f} in")
    if not np.isfinite(F).all():
        raise RA.RegionalAnchorError("regional field: missing values in the result")
    return F, N, a, res


def make_dataset(H_kft, Ad, Gd, resorts, dates, side_m, px, meta_extra):
    """H_kft (gh, gw); Ad, Gd lists (ch, cw) of the day's coarse parts; resorts [{id, name, lat, lon, chip (i, j), z_kft, ref_a, ref_g,
    prof, totals_cm (running, one per day), chip_in (rounded running)}]. Returns (grid_png, days_png, index)."""
    gh, gw = H_kft.shape
    mask = np.ones((gh, gw), bool)
    grid_png, days_png, qm = LG.pack(H_kft, mask, Ad, Gd)
    cw, ch = Ad[0].shape[1], Ad[0].shape[0]
    cell_m = side_m / gw
    index = {"v": VERSION, "grid": "wasatch-grid.png", "days": "wasatch-days.png", "w": px, "h": px, "cell": CELL, "gw": gw, "gh": gh,
             "ccell": CCELL, "cw": cw, "ch": ch, **qm, "dates": list(dates), "cell_m": round(cell_m, 4),
             "frame_km": round(side_m / 1000, 3), "m_per_px": round(side_m / px, 3),
             "sigma": round(SIGMA_M / cell_m, 6), "rho_c": RA.RHO_C_IN, "rho_max": RA.RHO_MAX, "near_m": RA.CAP_NEAR_M, "fade_m": RA.CAP_FADE_M,
             "levels_in": [2, 4, 8, 12, 18, 24, 32], "colour_floor_in": RANGE_FLOOR_IN, "a_range": list(RA.A_RANGE), "tol_in": TOL_IN,
             "resorts": resorts, **meta_extra}
    return grid_png, days_png, index


def verify_and_twin(grid_png, days_png, index, static=None, out_dir=None):
    """Run the twin on the PACKED bytes for every day; check what the app will check; write the twin fields (for the JS parity
    test) when out_dir is given. Returns a report dict."""
    n = len(index["dates"])
    H, _mask, A, G = LG.unpack(grid_png, days_png, index, n)
    rep = {"days": []}
    for k in range(n):
        F, N, a, res = field_day(H, A, G, None, index, k)
        rep["days"].append({"date": index["dates"][k], "scales": [round(float(x), 4) for x in a], "max_abs_chip_residual_in": round(float(np.abs(res).max()), 6),
                            "field_max_in": round(float(F.max()), 3), "field_min_in": round(float(F.min()), 3),
                            "chips_in": [round(float(F[tuple(r["chip"])]), 3) for r in index["resorts"]]})
        if out_dir is not None:
            (Path(out_dir) / f"regional-twin-day{k}.f64").write_bytes(F.astype("<f8").tobytes())     # float64: the parity check is 1e-6 in
        if static is not None and k == n - 1:
            rep["final_vs_static"] = compare_static(F, static, index)
    return rep


def compare_static(F_app, static_F, index):
    """The final day vs the static map's field (finer grid, un-quantised inputs): resample the static field to the app's cell
    centres (bilinear) and compare. Differences come from the cell size, the 16-bit packing and the coarse parts; reported, not hidden."""
    from scipy.ndimage import map_coordinates
    gh, gw = F_app.shape
    sn = static_F.shape[0]
    cc = (np.arange(gw) + 0.5) / gw * sn - 0.5
    rr = (np.arange(gh) + 0.5) / gh * sn - 0.5
    S = map_coordinates(static_F, [np.broadcast_to(rr[:, None], (gh, gw)), np.broadcast_to(cc[None, :], (gh, gw))], order=1, mode="nearest")
    d = np.abs(S - F_app)
    col = np.maximum(S, F_app) >= RANGE_FLOOR_IN
    return {"max_in": round(float(d.max()), 3), "p99_in": round(float(np.percentile(d, 99)), 3), "mean_in": round(float(d.mean()), 4),
            "p99_in_where_coloured": round(float(np.percentile(d[col], 99)), 3) if col.any() else 0.0,
            "median_in_where_coloured": round(float(np.median(d[col])), 3) if col.any() else 0.0,
            "static_range_in": [round(float(S.min()), 2), round(float(S.max()), 2)], "app_range_in": [round(float(F_app.min()), 2), round(float(F_app.max()), 2)]}


def synthetic(gw=64, ndays=3):
    """A small world for tests: terrain, per-day NBM parts, three resorts with blend profiles. Deterministic."""
    px = gw * CELL
    side_m = 90_000.0
    cell_m = side_m / gw
    ys, xs = (np.arange(gw) + 0.5) / gw, (np.arange(gw) + 0.5) / gw
    X, Y = np.meshgrid(xs, ys)
    H_m = 1800 + 900 * np.exp(-((X - 0.5) ** 2 + (Y - 0.45) ** 2) / 0.05) + 250 * np.sin(9 * X) * np.cos(7 * Y) + 300 * Y
    H_kft = H_m * 3.28084 / 1000
    cw = math.ceil(px / CCELL)
    cx = (np.arange(cw) + 0.5) * CCELL / px
    CX, CY = np.meshgrid(cx, cx)
    dates = [f"2026-12-0{d + 1}" for d in range(ndays)]
    Ad, Gd = [], []
    for d in range(ndays):
        base = 0.4 + 0.7 * d + 0.6 * np.sin(3 * CX + d) * np.cos(2 * CY)
        grad = 0.9 + 0.4 * np.cos(2 * CX - d) + 0.1 * d
        Gd.append(np.maximum(grad, 0.05))
        Ad.append(np.maximum(base, 0.1) - Gd[-1] * 6.0)        # so that A + G * 6 kft ~ the base amount
    chips_xy = [(0.30, 0.62), (0.52, 0.38), (0.72, 0.60)]
    z_kft = np.linspace(5.0, 11.0, 13)
    resorts = []
    for q, (fx, fy) in enumerate(chips_xy):
        i, j = int(fy * gw), int(fx * gw)
        ref_a, ref_g = [], []
        for d in range(ndays):
            ref_a.append(round(float(np.interp(fy, cx, np.array([np.interp(fx, cx, row) for row in Ad[d]]))), 6))
            ref_g.append(round(float(np.interp(fy, cx, np.array([np.interp(fx, cx, row) for row in Gd[d]]))), 6))
        cm_day = [1.5 + 2.0 * d * (1 + 0.1 * q) for d in range(ndays)]
        prof = {"z_kft": [round(float(z), 5) for z in z_kft],
                "cm": {dates[d]: [round(float(max(0.0, cm_day[d] * (1 + 0.35 * (z - float(H_kft[i, j]))))), 4) for z in z_kft] for d in range(ndays)}}
        run = np.cumsum(cm_day)
        resorts.append({"id": f"r{q}", "name": f"Resort {q}", "lat": 40 + fy, "lon": -111 + fx, "chip": [i, j], "z_kft": round(float(H_kft[i, j]), 5),
                        "ref_a": ref_a, "ref_g": ref_g, "prof": prof,
                        "totals_cm": [round(float(v), 4) for v in run], "chip_in": [int(math.floor(v / CM_PER_IN + 0.5)) for v in run]})
    return H_kft, Ad, Gd, resorts, dates, side_m, px


def selftest(out):
    out = Path(out); out.mkdir(parents=True, exist_ok=True)
    H, Ad, Gd, resorts, dates, side_m, px = synthetic()
    gp, dp, index = make_dataset(H, Ad, Gd, resorts, dates, side_m, px, {"blend": {"generatedAt": "2026-12-01T11:20:55.637Z"}, "nbm_cycle": "2026-12-01T12:00:00+00:00"})
    rep = verify_and_twin(gp, dp, index, None, out)
    (out / "grid.png").write_bytes(gp)
    (out / "days.png").write_bytes(dp)
    (out / "index.json").write_text(json.dumps(index))
    exp = {"dates": dates, "days": rep["days"]}
    for k in range(len(dates)):
        F = np.frombuffer((out / f"regional-twin-day{k}.f64").read_bytes(), "<f8")
        exp["days"][k]["F"] = [float(x) for x in F]
    (out / "expected.json").write_text(json.dumps(exp))
    for k in range(len(dates)):
        (out / f"regional-twin-day{k}.f64").unlink()
    for d in rep["days"]:
        print(" ", d["date"], "scales", d["scales"], "max chip residual", d["max_abs_chip_residual_in"], "in")
    print("regional_live selftest ok")


def export_real(out, region, facts, rec, bl, slr, A, fbox, side_m, dem_fn, ctx, static_F, relief_png, px, nbm, tz):
    """The Wasatch dataset from the run's own inputs: per-day coarse parts (NBM, terrain_pilot.per_day_snow), the DEM on the app grid,
    the blend's height profiles, chips snapped to the blend's height on the APP grid. Writes out/app/ and returns the report."""
    import terrain_pilot as tp
    import regional_anim as RN
    from PIL import Image
    FT = 3.28084
    out = Path(out) / "app"
    out.mkdir(parents=True, exist_ok=True)
    dates = rec[0]["dates"]
    gw = px // CELL
    cell_m = side_m / gw
    lat_of = lambda y_px: fbox[3] - y_px / px * (fbox[3] - fbox[1])          # noqa: E731
    lon_of = lambda x_px: fbox[0] + x_px / px * (fbox[2] - fbox[0])          # noqa: E731
    fy, fx = LG.centres(gw, CELL), LG.centres(gw, CELL)
    H_m = dem_fn(lat_of(fy), lon_of(fx))
    if H_m.shape != (gw, gw) or not np.isfinite(H_m).all():
        raise SystemExit("regional live: the terrain grid has missing values; refusing")
    H_kft = H_m * FT / 1000.0
    _s, _i, parts = tp.per_day_snow({"A": A, "dates": dates, "tz": tz}, ctx["cycle"], ctx["lat"], ctx["lon"], ctx["blocks"], ctx["to_in"],
                                    ctx["dem_w"], ctx["wide"], {})
    cw = math.ceil(px / CCELL)
    cx = LG.centres(cw, CCELL)
    q = np.stack(np.meshgrid(lat_of(cx), lon_of(cx), indexing="ij"), -1)
    Ad = [f(q) for f in parts["A"]]
    Gd = [f(q) for f in parts["G"]]
    cum = RN.cumulative_recs(A, rec, bl)
    resorts, taken = [], set()
    for r in rec:
        i0 = int(np.clip((fbox[3] - r["lat"]) / (fbox[3] - fbox[1]) * gw, 0, gw - 1))
        j0 = int(np.clip((r["lon"] - fbox[0]) / (fbox[2] - fbox[0]) * gw, 0, gw - 1))
        i, j, z_here, d_snap = RA.snap_to_height(H_m, (i0, j0), r["z_m"], cell_m, 2000.0)
        if (i, j) in taken:
            raise SystemExit(f"two chips snapped to one cell: {r['id']}")
        taken.add((i, j))
        hs_m = A.profile_heights(float(H_m.min()), float(H_m.max()), r["z_m"])
        prof = A.height_profile(bl, r["id"], dates, slr, r["z_m"], hs_m)
        hs_kft = [float(h) * FT / 1000.0 for h in hs_m]
        pt = np.array([[r["lat"], r["lon"]]])
        ref_a = [round(float(f(pt)[0]), 6) for f in parts["A"]]
        ref_g = [round(float(f(pt)[0]), 6) for f in parts["G"]]
        totals_cm, chip_in = [], []
        for k in range(len(dates)):
            rk = next(x for x in cum[k] if x["id"] == r["id"])
            totals_cm.append(round(float(rk["total_cm"]), 4))
            chip_in.append(int(rk["totalIn"]))
        prof_out = {"z_kft": [round(h, 5) for h in hs_kft], "cm": {d: [round(float(v), 4) for v in prof[d]] for d in dates}}
        for k in range(len(dates)):       # the profile at the blend's height must be the blend's running total
            S = sum(np.asarray(prof_out["cm"][d]) for d in dates[:k + 1]) / CM_PER_IN
            at_mid = float(np.interp(r["z_m"] * FT / 1000.0, hs_kft, S))
            if abs(at_mid - totals_cm[k] / CM_PER_IN) > 0.01:
                raise SystemExit(f"{r['id']}: profile at the blend's height is {at_mid:.3f} in on day {k}, the blend's running total {totals_cm[k] / CM_PER_IN:.3f} in; refusing")
        resorts.append({"id": r["id"], "name": r["name"], "lat": round(r["lat"], 5), "lon": round(r["lon"], 5), "chip": [i, j],
                        "chip_moved_m": round(d_snap), "z_kft": round(r["z_m"] * FT / 1000.0, 5), "ref_a": ref_a, "ref_g": ref_g, "prof": prof_out,
                        "totals_cm": totals_cm, "chip_in": chip_in})
    issued = facts["issued"]
    extra = {"region": region, "title": facts["title"], "relief": f"{region}-relief.webp", "relief_px": px,
             "blend": {"generatedAt": issued["blendGeneratedAt"], "fetchedAt": issued["blendFetchedAt"]},
             "nbm_cycle": nbm["nbm_cycle"], "caption": nbm["caption"], "frame_bbox_lonlat": [round(v, 6) for v in fbox],
             "terrain_adjusted": nbm.get("terrain_adjusted", True)}
    gp, dp, index = make_dataset(H_kft, Ad, Gd, resorts, dates, side_m, px, extra)
    index["grid"], index["days"] = f"{region}-grid.png", f"{region}-days.png"
    rep = verify_and_twin(gp, dp, index, static_F, out)
    (out / index["grid"]).write_bytes(gp)
    (out / index["days"]).write_bytes(dp)
    im = Image.open(relief_png).convert("RGB")
    im.save(out / index["relief"], "WEBP", quality=78, method=6)
    (out / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    sizes = {"grid_png_kb": round(len(gp) / 1e3, 1), "days_png_kb": round(len(dp) / 1e3, 1), "index_json_kb": round((out / "index.json").stat().st_size / 1e3, 1),
             "relief_webp_kb": round((out / index["relief"]).stat().st_size / 1e3, 1)}
    sizes["grids_plus_index_kb"] = round(sizes["grid_png_kb"] + sizes["days_png_kb"] + sizes["index_json_kb"], 1)
    rep["sizes"] = sizes
    rep["chips"] = [{k: r[k] for k in ("id", "chip", "chip_moved_m", "chip_in", "totals_cm")} for r in resorts]
    (out / "app-report.json").write_text(json.dumps(rep, indent=1))
    print("regional app dataset:", json.dumps(sizes), "\n  final vs static:", rep.get("final_vs_static"))
    return rep


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "selftest":
        selftest(sys.argv[2])
    else:
        raise SystemExit(__doc__)
