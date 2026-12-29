"""The scorer on made-up winters: finds a planted gain, does not pass a null, refuses short or dirty data. No real reading is used."""
import csv
import json
from datetime import date, timedelta

import numpy as np
import pytest

import core
import held as H
import score_pairs as S

RANGES = ["Sierra", "Cascades", "Northern Rockies", "Wyoming", "Colorado"]
LEADS = [1, 2, 3, 4]


def world(tmp, seed=1, truth_slope=0.25, nbm=1.0, noise=0.10, winters=("2024-25", "2025-26"), drop_nbm=0.0, base_boards=True, guard_g=None, every=5):
    """6 pairs in each of 5 ranges; a 2-day storm every `every` days. ln(high/low) of the truth = truth_slope + storm noise.
    nbm = how much of it NBM's line knows (1 all, 0 none, -1 the wrong way)."""
    rng = np.random.default_rng(seed)
    pairs, stations, guard, boards = [], [], [], []
    for r in RANGES:
        for i in range(6):
            lo, hi = f"{r[:3]}{i}L", f"{r[:3]}{i}H"
            stations += [{"id": lo, "elev_m": 2000.0}, {"id": hi, "elev_m": 2600.0}]
            pairs.append({"id": f"{lo}~{hi}", "range": r, "low": lo, "high": hi, "km": 2.0 + 2 * i, "forward_only": False})
            guard += [{"id": lo, "tier": "below", "forward_only": False}, {"id": hi, "tier": "above", "forward_only": False}]
            boards.append({"id": f"B{r[:3]}{i}"})
    lists = {"pairs": pairs, "stations": stations, "guard": guard, "boards": boards}
    read, lines, gd = [], [], []
    for w in winters:
        a, b = (date.fromisoformat(S.RULES["winters"][w][k]) for k in ("from", "to"))
        ver = S.RULES["winters"][w]["nbm"]
        storm = {r: 0.0 for r in RANGES}
        for k in range((b - a).days + 1):
            d, wet = a + timedelta(days=k), k % every < 2
            if k % every == 0:
                storm = {r: truth_slope + rng.normal(0, noise) for r in RANGES}
            for p in pairs:
                s, mid = storm[p["range"]], 15.0 if wet else 0.0
                lo, hi = mid * np.exp(-s / 2 + rng.normal(0, .05)), mid * np.exp(s / 2 + rng.normal(0, .05))
                for st, v in ((p["low"], lo), (p["high"], hi)):
                    read.append([st, d, round(v, 3), round(v, 3), -3])
                sl = nbm * truth_slope
                bb = 20 * (np.exp(sl / 2) - np.exp(-sl / 2)) / 600
                line = core.Line(True, "", 20 - bb * 2300, bb, 1900, 2700, 2300)
                for L in LEADS:
                    if rng.random() >= drop_nbm:
                        lines.append([p["id"], d, L, ver, mid, 1, line.a, line.b, 1900, 2700, 2300] if wet else [p["id"], d, L, ver, 0, 0] + [""] * 5)
                if not wet:
                    continue
                for st, v, z in ((p["low"], lo, 2000), (p["high"], hi, 2600)):
                    g = float(core.factor(line, z)) if guard_g is None else guard_g
                    for L in LEADS:
                        gd.append([st, "snotel", d, L, 0, 15, g, 1, 1, round(v, 3), "", "", "", "cold"])
                if base_boards:
                    g = float(core.factor(line, 2000)) if guard_g is None else guard_g
                    f = 15 * (0.9 + 0.3 * rng.random())
                    for L in LEADS:
                        gd.append([f"B{p['low'][:-1]}", "board", d, L, 0, f, g, 1, 1, round(lo, 3), round(lo * f / 15 * .30, 2), round(f * .30, 2), round(f * g * .30, 2), "cold"])
    for name, head, rows in [("readings", "station date prec_gain_mm swe_gain_mm tmax_c", read),
                             ("lines", "pair date lead nbm_version water_mid_mm ok a b lo_m hi_m mid_m", lines),
                             ("guard", "station kind date lead paid water_mm g rho_live rho_fix obs_mm obs_snow_in live_snow_in fix_snow_in type", gd)]:
        with open(tmp / f"{name}.csv", "w", newline="") as f:
            csv.writer(f).writerows([head.split()] + rows)
    return lists


def test_planted_gain_passes_and_far_is_then_read(tmp_path):
    r = S.run(S.load(tmp_path, world(tmp_path)))
    assert r["near"]["main"] == "PASS", r["near"]["why"]
    assert r["near"]["gain"]["low"] > 0 and r["far"]["main"] == "PASS"
    assert r["near"]["allowed"] == {"above": "on, labelled estimate", "below": "on"}, r["near"]["low_boards"]


def test_the_long_term_ratio_is_only_a_reference(tmp_path):
    lists = world(tmp_path)
    (tmp_path / "climo.csv").write_text("pair,ratio\n" + "".join(f"{p['id']},{np.exp(0.6)}\n" for p in lists["pairs"]))
    r = S.run(S.load(tmp_path, lists))["near"]
    assert r["main"] == "PASS" and r["gain_over_climo"]["low"] > 0


def test_a_line_that_knows_nothing_true_does_not_pass(tmp_path):
    r = S.run(S.load(tmp_path, world(tmp_path, truth_slope=0.0001, nbm=2500.0)))    # truth flat, NBM says +0.25
    assert r["near"]["main"] == "FAIL" and "far" not in r
    assert r["near"]["allowed"] == {"above": "off", "below": "off"}


def test_wrong_way_line_fails(tmp_path):
    assert S.run(S.load(tmp_path, world(tmp_path, nbm=-1.0)))["near"]["main"] == "FAIL"


def test_flat_truth_and_flat_line_is_uninformative(tmp_path):
    assert S.run(S.load(tmp_path, world(tmp_path, nbm=0.0)))["near"]["main"] == "UNINFORMATIVE"


def test_overshoot_fails_even_when_the_direction_is_right(tmp_path):
    r = S.run(S.load(tmp_path, world(tmp_path, truth_slope=0.15, nbm=2.6)))["near"]
    assert r["main"] == "FAIL" and any("overshoot" in w for w in r["why"])


def test_too_few_weeks_is_uninformative_and_no_gain_is_shown(tmp_path):
    r = S.run(S.load(tmp_path, world(tmp_path, every=21)))["near"]
    assert r["main"] == "UNINFORMATIVE" and "gain" not in r and r["counts"]["2025-26"]["short"]


def test_missing_nbm_drops_the_pair_storm_and_is_never_flat(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    full = S.pair_storms(D, "2025-26", [1])[0]
    x = full[0]
    del D["lines"][x["pair"], date.fromordinal(x["day"]), 1]
    less, possible, usable = S.pair_storms(D, "2025-26", [1])
    assert len(less) == len(full) - 1 and usable == possible - 1
    assert (x["pair"], x["day"]) not in {(y["pair"], y["day"]) for y in less}


def test_unfitted_day_is_scored_as_ratio_one(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    D["lines"] = {k: (w, core.Line(False, "x")) for k, (w, _) in D["lines"].items()}
    ps = S.pair_storms(D, "2025-26", [1, 2, 3])[0]
    assert {f for x in ps for f in x["fix"]} == {0.0} and {S.gain(x) for x in ps} == {0.0}


def test_missing_reading_drops(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    n = len(S.pair_storms(D, "2025-26", [1])[0])
    x = S.pair_storms(D, "2025-26", [1])[0][0]
    D["obs"][x["pair"].split("~")[0], date.fromordinal(x["day"])]["prec"] = None
    assert len(S.pair_storms(D, "2025-26", [1])[0]) == n - 1


def test_what_is_printed_beside_the_verdict(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    k = next(k for k, (w, ln) in D["lines"].items() if ln.ok and k[2] == 1 and k[1].year == 2026)
    D["lines"][k] = (15.0, core.Line(False, "x"))
    for r in D["guard"]:
        r["rho_live"] = 1.5
    r = S.run(D)["near"]
    p = r["printed_only"]
    assert sum(p["source_share"].values()) == pytest.approx(1) and p["source_share"]["flat: no-fit"] == pytest.approx(1 / p["pair_day_leads"])
    assert p["g_limit_binds"] == 0 and set(p["by_range"]) == set(RANGES)
    assert [p["by_distance_km"][b]["pairs"] for b in ("0-5", "5-10", "10-15")] == [10, 15, 5]
    assert r["tiers"]["above"]["binds"] == {"g": 0.0, "rho_live": 1.0, "rho_fix": 0.0}


def test_limits_that_bind_are_counted(tmp_path):
    p = S.run(S.load(tmp_path, world(tmp_path, truth_slope=1.6)))["near"]["printed_only"]
    assert p["g_limit_binds"] == 1.0


def test_brier_is_the_error_rate():
    s = S.skill([12, 12, 0, 0, 0], [12, 0, 12, 0, 0], 10)
    assert s["brier"] == pytest.approx(2 / 5) and s["csi"] == pytest.approx(1 / 3)


def test_boards_harm_at_6_in_alone_turns_below_mid_off(tmp_path):
    """4 in unchanged by hand, 6 in lost: that is a harm (amendment of 2026-12-28)."""
    D = S.load(tmp_path, world(tmp_path))
    for r in D["guard"]:
        if r["kind"] == "board":
            big = r["date"].toordinal() % 3 > 0
            r["obs_snow_in"], r["live_snow_in"], r["fix_snow_in"] = (7, 7, 5) if big else (1, 5, 1)
    L = S.low_boards(D, "2025-26", [1, 2, 3])
    assert L["status"] == "harm" and any("CSI at 6" in w for w in L["why"]) and not any("CSI at 4" in w for w in L["why"])


def test_no_boards_means_below_mid_is_preview_only(tmp_path):
    r = S.run(S.load(tmp_path, world(tmp_path, base_boards=False)))["near"]
    assert r["main"] == "PASS" and r["low_boards"]["status"] == "not checked" and r["allowed"]["below"] == "preview only"


def test_thin_tier_is_not_checked_not_passed(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    keep = {r["station"] for r in D["guard"] if D["tier"].get(r["station"]) == "above"}
    D["guard"] = [r for r in D["guard"] if r["station"] not in keep]
    r = S.run(D)["near"]
    assert r["tiers"]["above"]["status"] == "not checked" and r["allowed"]["above"] == "preview only"


def test_the_printed_samples_are_the_ones_the_score_uses(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    c, (t, dropped), L = S.guard_counts(D, "2025-26", [1, 2, 3]), S.tiers(D, "2025-26", [1, 2, 3]), S.low_boards(D, "2025-26", [1, 2, 3])
    for k in t:
        assert {x: c["tiers"][k][x] for x in ("rows", "events", "event_weeks")} == {x: t[k][x] for x in ("rows", "events", "event_weeks")}
        assert bool(c["tiers"][k]["short"]) == (t[k]["status"] == "not checked")
    assert c["tiers"]["mid"]["short"] and c["guard_rows_dropped"] == dropped
    assert {x: c["low_boards"][x] for x in ("rows", "dropped", "boards", "event_weeks", "discordant")} == {x: L[x] for x in ("rows", "dropped", "boards", "event_weeks", "discordant")}
    assert bool(c["low_boards"]["short"]) == (L["status"] == "not checked")
    assert c["cold_pillow"]["range_storms"] == S.evaluate(D, [1, 2, 3])["cold_pillow"]["range_storms"] > 0


def test_a_pair_without_a_gauge_is_named(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    assert S.pairs_left_out(D, "2025-26", [1, 2, 3]) == {}
    p = D["pairs"][0]
    for (st, _), o in D["obs"].items():
        if st == p["high"]:
            o["prec"] = None
    got = S.pairs_left_out(D, "2025-26", [1, 2, 3])
    assert list(got) == [p["id"]]
    x = got[p["id"]]
    assert x["days_without_gauge_high"] == x["days"] == 181 and x["days_without_gauge_low"] == 0
    assert x["storms_usable"] == x["storms_with_both_gauges"] == 0 < x["storms"] == x["storms_with_nbm"]


def test_guard_harm_and_a_wetter_top_both_stop_it(tmp_path):
    lists = world(tmp_path)
    D = S.load(tmp_path, lists)
    for r in D["guard"]:
        r["g"] = 1.4 if D["tier"].get(r["station"]) == "below" else r["g"]
    assert S.run(D)["near"]["main"] == "FAIL"
    D = S.load(tmp_path, lists)
    for r in D["guard"]:
        r["rho_fix"] = 1.3
    r = S.run(D)["near"]
    assert r["main"] == "FAIL" and any("wetter above mid" in w for w in r["why"])


def test_drier_than_the_gauge_becoming_less_dry_is_not_a_wet_bias(tmp_path):
    D = S.load(tmp_path, world(tmp_path))
    for r in D["guard"]:
        r["water_mm"] *= 0.7
    t = S.tiers(D, "2025-26", [1, 2, 3])[0]["above"]
    assert t["map"]["log_bias_live"] < 0 and t["map"]["wet_rise"] == 0


def test_null_range_excludes_zero_about_as_rarely_as_it_should():
    """300 made-up nulls, 20 weeks, storms in a week sharing half their noise: wholly above 0 should be near 2.5%."""
    rng, n, hit = np.random.default_rng(7), 300, 0
    day = np.repeat(np.arange(20) * 7, 3) + np.tile([0, 2, 4], 20)
    for _ in range(n):
        v = rng.normal(0, 1, 20).repeat(3) + rng.normal(0, 1, 60)
        hit += S.mean_range(v, day)["low"] > 0
    assert hit / n < 0.05


def test_storms_merge_one_dry_day_and_stop_at_five(tmp_path):
    D = S.load(tmp_path, world(tmp_path, every=3))            # wet, wet, dry, ...: one endless storm, cut in fives
    st = S.storms(D, "Sierra", "2025-26")
    assert max(map(len, st)) == 5 and st[0][-1] + timedelta(days=1) == st[1][0]


@pytest.mark.parametrize("gain,other,want", [(-6, 0, None), (-2, 0, 0.0), (160, 20, None), (160, 120, 160.0), (160, None, None), (None, 3, None)])
def test_qc(gain, other, want):
    assert S.qc_gain(gain, other) == want


def test_dirty_tables_are_refused(tmp_path):
    lists = world(tmp_path)
    g = (tmp_path / "guard.csv").read_text().split("\n")
    p = g[1].split(",")
    p[4] = "1"
    (tmp_path / "guard.csv").write_text("\n".join([g[0], ",".join(p)] + g[2:]))
    with pytest.raises(SystemExit, match="paid"):
        S.load(tmp_path, lists)
    x = (tmp_path / "lines.csv").read_text()
    (tmp_path / "lines.csv").write_text(x.replace("v4.3", "v5.0", 1))
    with pytest.raises(SystemExit, match="never mixed"):
        S.load(tmp_path, lists)
    x = (tmp_path / "readings.csv").read_text().split("\n")
    (tmp_path / "readings.csv").write_text("\n".join(x[:2] + [x[1]] + x[2:]))
    with pytest.raises(SystemExit, match="twice"):
        S.load(tmp_path, lists)


def test_command_line_counts_by_default_and_scores_once(tmp_path, monkeypatch, capsys):
    (tmp_path / "lists.json").write_text(json.dumps(world(tmp_path)))
    base = ["x", str(tmp_path), "--lists", str(tmp_path / "lists.json")]
    monkeypatch.setattr("sys.argv", base)
    S.main()
    shown = capsys.readouterr().out
    assert "gain" not in shown and "ratio" not in shown and "event_weeks" in shown
    assert not any(w in shown for w in ("csi", "pod", "bias", "brier", "error", "harm", "log_", "gauge_gain"))
    assert all(w in shown for w in ("low_boards", "discordant", "cold_pillow", "pairs with no usable storm"))
    (tmp_path / "counts.txt").write_text(shown)
    H.check_minimums(tmp_path / "counts.txt")                  # still reads the main counts, which come first
    out = tmp_path / "result.json"
    monkeypatch.setattr("sys.argv", base + ["--score", "--out", str(out)])
    S.main()
    assert json.loads(out.read_text())["near"]["main"] == "PASS"
    with pytest.raises(SystemExit, match="one scoring run"):
        S.main()
    monkeypatch.setattr("sys.argv", base + ["--forward"])
    if date.today().isoformat() < "2027-05-01":
        with pytest.raises(SystemExit, match="not before"):
            S.main()
