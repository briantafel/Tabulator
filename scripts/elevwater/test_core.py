"""g and rho on made-up mountains (no real data). Height must be counted once: g x rho within 5% of the true water ratio."""
import numpy as np
import pytest

import core as C

MID, TOL = 2500.0, 0.05


def mountain(slope_mm_per_m, at_mid=20.0, n=9, dx=2.5):
    """9 x 9 NBM cells (2.5 km) on a ridge from 1,900 to 3,100 m; pixels up to 150 m off their cell's height."""
    x, y = np.meshgrid((np.arange(n) - n // 2) * dx, (np.arange(n) - n // 2) * dx)
    z = 2500 + 600 * np.cos(x / (n // 2 * dx) * np.pi)
    p = np.maximum(0, at_mid + slope_mm_per_m * (z - MID))
    return z.ravel(), p.ravel(), np.hypot(x, y).ravel()


def product(slope, off=0.0):
    z, p, d = mountain(slope)
    line = C.fit_line(z, p, d, MID)
    assert line.ok
    near = d <= 10
    z, p = z[near], p[near]
    h = np.clip(z + off, line.lo_m, line.hi_m)
    c = 1.27
    true = (20 + slope * (h - MID) + c) / (20 + c)
    return line, h, C.factor(line, h) * C.water_pattern(line, p, z, h), true, z, p


@pytest.mark.parametrize("off", [0.0, 150.0, -150.0])
@pytest.mark.parametrize("slope", [0.01, -0.01], ids=["rising", "falling"])
def test_height_is_counted_once(slope, off):
    line, h, got, true, *_ = product(slope, off)
    assert np.sign(line.b) == np.sign(slope)
    assert np.abs(got / true - 1).max() < TOL


def test_rain_at_the_base_does_not_leak_into_the_pattern():
    """NBM's snow is 0 low down (rain) while its water rises steadily. The snow pattern would empty the base a second time."""
    line, h, got, true, z, p = product(0.01)
    assert np.abs(got / true - 1).max() < TOL
    snow = np.where(z < 2300, 0.0, p * np.clip((z - 2300) / 300, 0, 1))      # rain below 2,300 m, mixed to 2,600 m
    sline = np.polyval(np.polyfit(z, snow, 1), z)
    old = np.clip((snow + 1.27) / (np.maximum(0, sline) + 1.27), 0, 1.5)
    assert np.abs(C.factor(line, z) * old / true - 1).max() > 0.20           # so the test can see the fault


def test_todays_snow_pattern_would_double_count_a_fall():
    """The verifier's case: snow slope held at 0 while water falls. 1.28 / 0.72 become about 1.6 / 0.5."""
    line, h, got, true, z, p = product(-0.01)
    old = np.clip((p + 1.27) / (20 + 1.27), 0, 1.5)
    bad = C.factor(line, z) * old
    base, top = z.argmin(), z.argmax()
    assert bad[base] > 1.5 and true[base] == pytest.approx(1.28, abs=0.01)
    assert bad[top] < 0.56 and true[top] == pytest.approx(0.72, abs=0.01)
    assert np.abs(got / true - 1).max() < TOL


def test_across_the_hill_pattern_survives():
    z, p, d = mountain(0.01)
    x = np.tile((np.arange(9) - 4) * 2.5, 9)
    y = np.repeat((np.arange(9) - 4) * 2.5, 9)
    p = p * (1 + 0.02 * y)
    line, near = C.fit_line(z, p, d, MID), d <= 10
    got = (C.factor(line, z) * C.water_pattern(line, p, z, z))[near]
    true = ((p + 1.27) / (line.water(MID) + 1.27))[near]
    assert np.abs(got / true - 1).max() < TOL and x.size == p.size


def test_one_at_mid_and_flat_past_the_cells():
    line = C.fit_line(*mountain(0.01), MID)
    assert float(C.factor(line, MID)) == 1.0
    assert C.factor(line, 9000.0) == C.factor(line, line.hi_m) and C.factor(line, 0.0) == C.factor(line, line.lo_m)


def test_worked_example_of_the_text():
    line = C.Line(True, "", 20 - 0.01 * MID, 0.01, 1900, 3100, MID, 50)
    assert np.round(C.factor(line, [1900, MID, 3100]), 2).tolist() == [0.72, 1.0, 1.28]


def test_unfitted_days_are_flat_and_say_why():
    z, p, d = mountain(0.01)
    for line, why in [(C.fit_line(z, p * 0.05, d, MID), "too dry at mid"), (C.fit_line(z * 0 + 2500, p, d, MID), "too flat"),
                      (C.fit_line(z[:5], p[:5], d[:5] * 0, MID), "too few cells")]:
        assert not line.ok and line.why == why and (C.factor(line, [1900, 3100]) == 1).all()


def test_dry_at_mid_is_judged_at_mid_not_on_average():
    """Wet summits must not rescue a day whose line is under 2.5 mm at mid (verifier change 2)."""
    z, _, d = mountain(0)
    p = 3.0 + 0.003 * (z - MID)
    assert p[d <= 10].mean() > 2.5 and C.fit_line(z, p, d, 2200.0).why == "too dry at mid"


def test_missing_raises():
    z, p, d = mountain(0.01)
    p[40] = np.nan
    with pytest.raises(C.Missing):
        C.fit_line(z, p, d, MID)


def test_limits():
    line = C.Line(True, "", 20 - 0.1 * MID, 0.1, 1900, 3100, MID, 50)
    assert C.factor(line, [1900, 3100]).tolist() == [0.5, 2.0]
