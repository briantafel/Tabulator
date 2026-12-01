"""Anchor a REGIONAL snow field to several resorts' blend totals at once (pilot, 2026-12-01).

The one-resort map (anchor.py + terrain_pilot.anchor_apply, Jackson Hole first) makes
        F(x) = S(H(x)) * rho(x)
  S(H)  the blend's own snow at height H over the sheet's days (anchor.height_profile: its rain line and snow ratio),
  rho   NBM's local pattern: clip((N + c) / (n(H) + c), 0, RHO_MAX), N = NBM's terrain-downscaled field,
        n(H) = NBM's own line at the blend point.
A region has several resorts, each with its own profile and NBM line, so each gets its own F_i and the map is their
distance-weighted blend (Shepard, weights sum to 1):
        F(x) = sum_j w_j(x) * a_j * F_j(x)
The a_j are solved so that the field at each chip's pixel equals that resort's blend total EXACTLY (n x n linear system,
n = chips). a_j should sit near 1 (the profile and pattern already agree with the blend); if one is outside
A_RANGE the blend and NBM's pattern disagree too much to draw one honest map, and this fails loudly. Plain arithmetic,
no model, every number goes into the output json.

Missing data is never zero: a NaN anywhere raises. A chip with a zero total is not a constraint (its F_j is 0); the field
at its pixel must then stay under ZERO_CHIP_MAX_IN, else we fail rather than draw colour over a "0"."""
from __future__ import annotations

import numpy as np

RHO_C_IN = 0.5          # same as anchor.RHO_C_IN
RHO_MAX = 1.5           # same as anchor.RHO_MAX
A_RANGE = (0.5, 2.0)    # allowed per-resort scale from the exact solve
WEIGHT_POWER = 3.0      # Shepard exponent: sharper than 2 so a neighbour 2 km away does not wash out a resort
TOL_IN = 0.02           # the solved field at a chip pixel must be within this of the blend total
ZERO_CHIP_MAX_IN = 1.0
CAP_NEAR_M = 25_000.0   # within this of the nearest chip the field is the anchored blend of resorts
CAP_FADE_M = 10_000.0   # then it fades over this much to NBM's own terrain-adjusted field (no anchoring)
EPS_M = 1.0             # metres, floor on the distance so a pixel on a chip does not divide by zero


class RegionalAnchorError(SystemExit):
    pass


def shepard_weights(chip_xy_m, X_m, Y_m, power=WEIGHT_POWER):
    """(n, *X.shape) weights summing to 1 over n, inverse distance ** power. Positions in metres."""
    d = np.stack([np.hypot(X_m - x, Y_m - y) for x, y in chip_xy_m])
    w = 1.0 / np.maximum(d, EPS_M) ** power
    return w / w.sum(0, keepdims=True)


def local_field(S_in_at_H, N, n_line, c=RHO_C_IN, rho_max=RHO_MAX):
    """One resort's field: the blend's snow at each pixel's height times NBM's local pattern (anchor.py's rule)."""
    rho = np.clip((N + c) / (n_line + c), 0.0, rho_max)
    return S_in_at_H * rho


def solve_scales(A_matrix, totals):
    """a such that A a = totals, for chips with a non-zero total; zero-total chips take a = 1 (they pin nothing)."""
    totals = np.asarray(totals, float)
    live = totals > 1e-9
    a = np.ones(len(totals))
    if live.any():
        A = np.asarray(A_matrix, float)[np.ix_(live, live)]
        if np.linalg.cond(A) > 1e8:
            raise RegionalAnchorError("regional anchor: the chip system is singular (two chips on one pixel?)")
        a[live] = np.linalg.solve(A, totals[live])
    return a


def anchored_field(Fs, weights, totals, chip_ij, check_range=True):
    """Fs (n, h, w) local fields, weights (n, h, w), totals (n,) blend totals in inches, chip_ij [(row, col)] pixel of each
    chip. check_range=False skips the A_RANGE test (the animation's first days, when every total is under the colour scale's
    first step and nothing is coloured); the exact solve and the tolerance checks always run. Returns (F, a, residual) with F the region's field and residual[i] = F[chip i] - totals[i] (inches)."""
    Fs, weights = np.asarray(Fs, float), np.asarray(weights, float)
    if not (np.isfinite(Fs).all() and np.isfinite(weights).all()):
        raise RegionalAnchorError("regional anchor: a local field has missing values; refusing (missing is not zero)")
    n = len(totals)
    wF = weights * Fs                                                    # (n, h, w): w_j F_j
    A = np.array([[wF[j][chip_ij[i]] for j in range(n)] for i in range(n)])   # A[i, j] = w_j(chip i) F_j(chip i)
    a = solve_scales(A, totals)
    live = np.asarray(totals) > 1e-9
    if check_range and live.any() and (a[live].min() < A_RANGE[0] or a[live].max() > A_RANGE[1]):
        raise RegionalAnchorError(f"regional anchor: per-resort scale {np.round(a, 2).tolist()} outside {A_RANGE}: the blend and "
                                  "NBM's pattern disagree too much here to draw one anchored map")
    F = np.tensordot(a, wF, axes=1)
    res = np.array([F[chip_ij[i]] - totals[i] for i in range(n)])
    for i, t in enumerate(totals):
        if t > 1e-9 and abs(res[i]) > TOL_IN:
            raise RegionalAnchorError(f"regional anchor: field at chip {i} is {F[chip_ij[i]]:.3f} in, blend {t:.3f} in")
        if t <= 1e-9 and F[chip_ij[i]] > ZERO_CHIP_MAX_IN:
            raise RegionalAnchorError(f"regional anchor: chip {i} has a 0 in blend total but the field there is {F[chip_ij[i]]:.2f} in")
    return F, a, res


def snap_to_height(H_m, ij0, z_m, px_m, radius_m=2000.0, dist_weight=0.02):
    """The pixel within radius_m of ij0 whose terrain height is closest to z_m (the blend's own height), a small penalty
    per metre of distance so it stays near the resort's point. The chip sits there, so the colour under it is the
    terrain at the height its number is for. Returns (i, j, height there, distance m)."""
    r = int(round(radius_m / px_m))
    i0, j0 = ij0
    a0, a1, b0, b1 = max(0, i0 - r), min(H_m.shape[0], i0 + r + 1), max(0, j0 - r), min(H_m.shape[1], j0 + r + 1)
    sub = H_m[a0:a1, b0:b1]
    ii, jj = np.mgrid[a0:a1, b0:b1]
    d = np.hypot(ii - i0, jj - j0) * px_m
    cost = np.abs(sub - z_m) + dist_weight * d
    cost = np.where(d <= radius_m, cost, np.inf)
    k = np.unravel_index(int(np.argmin(cost)), cost.shape)
    return int(ii[k]), int(jj[k]), float(sub[k]), float(d[k])


def cap_weight(d_m, near_m=CAP_NEAR_M, fade_m=CAP_FADE_M):
    """Weight of the anchored field at distance d_m from the NEAREST chip: 1 up to near_m, then a smoothstep down to 0 at
    near_m + fade_m. Far interior terrain is then NBM's own terrain-adjusted field, not a distance-weighted mix of resorts
    that are 40+ km away (2026-12-01: the blend across ~80 km has no support). The chips are at d = 0, so they stay exact."""
    t = np.clip((np.asarray(d_m, float) - near_m) / fade_m, 0.0, 1.0)
    return 1.0 - t * t * (3.0 - 2.0 * t)


def distance_to_chips_m(shape, chip_ij, px_m):
    from scipy.ndimage import distance_transform_edt
    m = np.ones(shape, bool)
    for i, j in chip_ij:
        m[i, j] = False
    return distance_transform_edt(m) * px_m


def apply_cap(F, N, d_m):
    """c * anchored + (1 - c) * NBM's field N, c = cap_weight(distance to the nearest chip). Returns (field, c)."""
    c = cap_weight(d_m)
    return c * F + (1.0 - c) * N, c
