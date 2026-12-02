#!/usr/bin/env python3
"""Regional anchor rules (no network, no Blender):  python3 scripts/maps/test_regional_anchor.py"""
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import regional_anchor as R  # noqa: E402

rng = np.random.default_rng(3)
h = w = 120
px_m = 100.0
Y, X = np.mgrid[0:h, 0:w] * px_m
H = 2000 + 15 * (X / px_m) + 300 * np.sin(Y / 1500)           # metres: rises to the east
chips = [(30, 30), (60, 90), (95, 50), (20, 100)]
xy = [(j * px_m, i * px_m) for i, j in chips]
W_ = R.shepard_weights(xy, X, Y)
assert np.allclose(W_.sum(0), 1.0), "weights sum to 1"
for k, (i, j) in enumerate(chips):
    assert W_[k][i, j] > 0.999, "a chip's own weight is ~1 on its pixel"

# local fields: the blend's profile (here linear in height) times a NBM pattern that differs from the profile
N = 10 + 6 * np.sin(X / 2500) + rng.normal(0, 0.3, X.shape)                 # inches
totals = np.array([14.0, 22.0, 9.5, 30.0])
Fs = []
for k, t in enumerate(totals):
    S = t * (1 + 0.0006 * (H - H[chips[k]]))                                 # S(z at chip) = t exactly
    n_line = 10 + 0.2 * (H - H[chips[k]]) / 100.0
    Fs.append(R.local_field(S, N, n_line))
F, a, res = R.anchored_field(Fs, W_, totals, chips)
assert np.abs(res).max() < 1e-9, f"exact at the chips, got {res}"
assert 0.5 < a.min() and a.max() < 2.0, a
assert np.isfinite(F).all() and F.min() >= 0
print("exact at chips: max |field - blend| =", f"{np.abs(res).max():.2e} in; scales a =", np.round(a, 3).tolist())

# a pattern that disagrees 4x with the blend must fail loudly, not draw a plausible map
bad = [f * (4.0 if k == 0 else 1.0) for k, f in enumerate(Fs)]
try:
    R.anchored_field(bad, W_, totals, chips)
    raise AssertionError("a 4x disagreement must raise")
except R.RegionalAnchorError:
    pass

# NaN is never zero
nan = [f.copy() for f in Fs]
nan[1][5, 5] = np.nan
try:
    R.anchored_field(nan, W_, totals, chips)
    raise AssertionError("NaN must raise")
except R.RegionalAnchorError:
    pass

# a zero-total chip is not a constraint, but colour over a "0" is refused
t0 = totals.copy(); t0[2] = 0.0
Fs0 = list(Fs); Fs0[2] = Fs[2] * 0.0
try:
    F0, a0, r0 = R.anchored_field(Fs0, W_, t0, chips)
    assert F0[chips[2]] <= R.ZERO_CHIP_MAX_IN
    print("zero chip pixel reads", round(float(F0[chips[2]]), 2), "in (under the colour floor)")
except R.RegionalAnchorError as e:
    print("zero chip refused loudly:", e)

# snapping: moves to the pixel nearest the blend's height within the radius, not beyond it
i, j, z, d = R.snap_to_height(H, (60, 60), float(H[60, 70]), px_m, radius_m=1500)
assert d <= 1500 and abs(z - H[60, 70]) <= abs(H[60, 60] - H[60, 70]) + 1e-6
i2, j2, z2, d2 = R.snap_to_height(H, (60, 60), 99999.0, px_m, radius_m=500)
assert d2 <= 500, "never leaves the radius, whatever the target height"

# distance cap: anchored near the chips, NBM's own field far away, smooth between, chips stay exact
d = R.distance_to_chips_m(F.shape, chips, px_m)
c = R.cap_weight(d)
assert np.all(c[d <= R.CAP_NEAR_M] == 1.0) and np.all(c[d >= R.CAP_NEAR_M + R.CAP_FADE_M] == 0.0)
assert np.all(np.diff(R.cap_weight(np.linspace(0, 60000, 500))) <= 1e-12), "monotone"
Fc, cw = R.apply_cap(F, N, d)
for k, (i, j) in enumerate(chips):
    assert abs(Fc[i, j] - totals[k]) < 1e-9, "the cap must not move a chip"
assert np.allclose(Fc[cw == 0], N[cw == 0]) and np.allclose(Fc[cw == 1], F[cw == 1])
print("cap: share unanchored", round(float((cw == 0).mean()), 3))
print("ok")
