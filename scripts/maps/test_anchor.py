"""python3 scripts/maps/test_anchor.py"""
import sys
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import anchor as A  # noqa: E402

FC = {"resorts": [{"id": "jh", "elevation": {"mid": 2554}, "days": [
    {"date": "2026-11-21"}, {"date": "2026-11-22"}, {"date": "2026-11-23"}, {"date": "2026-11-24"},
    {"date": "2026-11-25"}, {"date": "2026-11-26"}, {"date": "2026-11-27", "projected": True}]}]}
BL = {"resorts": {"jh": {"days": [{"date": f"2026-11-{d}", "snow": s} for d, s in
                                  [(21, 9), (22, 0.2), (23, 1.2), (24, 0), (25, 0), (26, 4.1), (27, 12.3)]]}}}


def raises(f):
    try:
        f()
    except SystemExit:
        return True
    return False


def test():
    ds = A.sheet_dates(FC, "jh", date(2026, 11, 22))
    assert ds == ["2026-11-22", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26"], ds   # past day and projected day out
    assert A.blend_total_cm(BL, "jh", ds) == 5.5
    assert raises(lambda: A.blend_total_cm(BL, "jh", ds + ["2026-11-28"]))                     # all or nothing
    assert A.mid_elevation_m(FC, "jh") == 2554
    assert raises(lambda: A.mid_elevation_m({"resorts": [{"id": "jh"}]}, "jh"))
    a, b = A.window_utc(ds, "America/Denver")
    assert a == datetime(2026, 11, 22, 7, tzinfo=timezone.utc) and b == datetime(2026, 11, 27, 7, tzinfo=timezone.utc)
    l00 = A.nbm_leads(datetime(2026, 11, 22, 0, tzinfo=timezone.utc), a, b)
    assert l00[0] == 12 and l00[-1] == 126 and len(l00) == 20, l00                          # 20 x 6 h = the 5 days
    l12 = A.nbm_leads(datetime(2026, 11, 22, 12, tzinfo=timezone.utc), a, b)
    assert l12[0] == 6 and l12[-1] == 114, l12                                               # hours before the cycle: none
    k = A.scale(1.0, 5.5)
    assert abs(k * 1.0 - 5.5 / 2.54) < 1e-9
    assert A.scale(0.0, 0.0) == 0.0
    assert raises(lambda: A.scale(0.05, 5.5))                                                # blend snow, NBM none: refuse
    assert A.scale(0.07, 1.2) is None and A.scale(0.0, 2.4) is None                           # no pattern, under 1 in: flat at the total
    assert raises(lambda: A.scale(0.07, 2.6))                                                # no pattern, 1.02 in: still refuse
    assert A.label(ds) == "Nov 22–26"
    assert A.label(["2026-11-29", "2026-12-03"]) == "Nov 29 – Dec 3"
    # height profile (2026-11-23): the blend's own snow at each height; at mid exactly the sheet's number
    slr = {"a": 11.5, "b": -0.36, "clamp": [5, 25], "region_of": {}, "regions": {},
           "warm": {"t": [-0.5, 0.5, 1.5], "r": [11.0, 7.0, 4.0], "promote": {"1-3": True, "4-7": False}}}
    bl = {"resorts": {"w": {"days": [{"date": "2026-11-24", "lead": 1, "water": 66.3, "t": 0.1, "snow": 58.3}]}}}
    hs = [675.0, 1480.0, 2260.0]
    pr = A.height_profile(bl, "w", ["2026-11-24"], slr, 1480.0, hs)["2026-11-24"]
    assert pr[1] == 58.3, pr                                   # mid: the sheet's number, untouched
    assert pr[0] == 0.0, pr                                    # +5.3 C at the base: rain
    r_top = 11.5 - 0.36 * (0.1 - 0.0065 * 780)                 # -4.97 C, colder than the warm cap range
    r_mid = min(11.5 - 0.036, 7.0 + (11.0 - 7.0) * (0.5 - 0.1))  # warm cap at +0.1 C = 8.6
    assert abs(pr[2] - round(58.3 * r_top / r_mid, 3)) < 1e-9, pr
    rain_mid = {"resorts": {"w": {"days": [{"date": "2026-11-24", "lead": 1, "water": 20.0, "t": 3.0, "snow": 0.0}]}}}
    pm = A.height_profile(rain_mid, "w", ["2026-11-24"], slr, 1480.0, hs)["2026-11-24"]
    assert pm[1] == 0.0 and pm[2] > 0, pm                       # rain at mid, snow at the summit
    assert A.ratio(2.5, A.line_for(slr, "w"), 1) == 0.0 and A.ratio(0.0, A.line_for(slr, "w"), 5) == 11.5   # 4-7 uncapped
    bad = {**slr, "hourly": {"promote": {"1-3": True}}}
    assert raises(lambda: A.height_profile(bl, "w", ["2026-11-24"], bad, 1480.0, hs))      # daily rule only: refuse loudly
    assert raises(lambda: A.height_profile({"resorts": {"w": {"days": [{"date": "2026-11-24", "snow": 1}]}}}, "w",
                                           ["2026-11-24"], slr, 1480.0, hs))               # no water/t: refuse
    # NBM snow line veto (forecast.nbmSnowLine): the sheet shows 0 at mid (mid below the line) but the map keeps snow above the line.
    vd = {"date": "2026-11-24", "lead": 1, "water": 20.0, "t": -1.0, "snow": 0.0, "snow2c": 9.0, "nbmLine": 1800, "snowSrc": "nbm"}
    hs2 = [675.0, 1480.0, 1800.0, 2260.0]
    pv = A.height_profile({"resorts": {"w": {"days": [vd]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2)["2026-11-24"]
    assert pv[0] == 0.0 and pv[1] == 0.0, pv                    # at and below mid: 0, the sheet's number
    assert pv[2] > 0 and pv[3] > 0, pv                          # default path: at and above the line, water x ratio there (a cliff, as always)
    assert pv[2] == round(20.0 * A.ratio(-1.0 - 0.0065 * 320, A.line_for(slr, "w"), 1) / 10, 3), pv
    pr_ = A.height_profile({"resorts": {"w": {"days": [vd]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2, nbm_ramp=True)["2026-11-24"]
    assert pr_[2] == 0.0 and pr_[3] == round(20.0 * A.ratio(-1.0 - 0.0065 * 780, A.line_for(slr, "w"), 1) / 10, 3), pr_   # regional: 0 AT the line, full 460 m above
    for k in ("nbmLine", "snowSrc"):                            # no NBM fields (flag off) or a fallback day: today's output
        plain = {kk: v for kk, v in vd.items() if kk != k}
        plain["snow"] = 9.0
        po = A.height_profile({"resorts": {"w": {"days": [plain]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2)["2026-11-24"]
        assert po[1] == 9.0 and po[0] < po[1] < po[3], po
    fb = {**vd, "snow": 9.0, "snowSrc": "2c-fallback"}
    assert A.height_profile({"resorts": {"w": {"days": [fb]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2)["2026-11-24"][1] == 9.0
    nb_above = {**vd, "nbmLine": 1200, "snow": 9.0}             # mid above the line: not a veto, today's rule
    assert A.height_profile({"resorts": {"w": {"days": [nb_above]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2)["2026-11-24"][1] == 9.0
    # parity with the sheet (2026-12-21): mid ABOVE the line still gets the line, 0 at every height below it, the sheet's number at mid,
    # and a smooth ramp (not a cliff) over LINE_RAMP_M above the line.
    nbm_hs = [675.0, 1000.0, 1200.0, 1250.0, 1300.0, 1480.0, 2260.0]
    pa = A.height_profile({"resorts": {"w": {"days": [nb_above]}}}, "w", ["2026-11-24"], slr, 1480.0, nbm_hs, nbm_ramp=True)["2026-11-24"]
    assert pa[0] == pa[1] == pa[2] == 0.0 and pa[5] == 9.0, pa   # 0 at and below 1200 m; mid = the sheet's 9.0
    assert 0.0 < pa[3] < pa[4] < pa[5], pa                        # 1250 m and 1300 m sit on the ramp (1200-1300 m): rising, no cliff
    assert abs(A.line_weight(1250.0, 1200.0, 1480.0) - 0.5) < 1e-12 and A.line_weight(1300.0, 1200.0, 1480.0) == 1.0
    assert A.line_weight(1200.0, 1200.0, 1480.0) == 0.0 and A.line_weight(1100.0, 1200.0, 1480.0) == 0.0
    near = {**nb_above, "nbmLine": 1450, "snow": 9.0}             # mid 30 m above the line: the ramp ends AT mid, so mid is still exactly the sheet's number
    pn = A.height_profile({"resorts": {"w": {"days": [near]}}}, "w", ["2026-11-24"], slr, 1480.0, [1000.0, 1450.0, 1480.0, 2260.0], nbm_ramp=True)["2026-11-24"]
    assert pn[0] == pn[1] == 0.0 and pn[2] == 9.0, pn
    assert A.line_weight(1480.0, 1480.0, 1480.0) == 1.0 and A.line_weight(1479.0, 1480.0, 1480.0) == 0.0   # mid exactly ON the line: the sheet does not veto it, so mid is the sheet's number
    # fallback / out-of-lead days draw no NBM line, and say so
    assert A.day_line({"snowSrc": "2c-fallback", "nbmLine": None}) == (None, "2c-fallback")
    assert A.day_line({"snowSrc": "2c", "nbmLine": 1800}) == (None, "2c") and A.day_line({}) == (None, "2c")
    assert A.day_line({"snowSrc": "nbm", "nbmLine": 1800}) == (1800.0, "nbm")
    fbp = A.height_profile({"resorts": {"w": {"days": [{**nb_above, "snowSrc": "2c-fallback"}]}}}, "w", ["2026-11-24"], slr, 1480.0, nbm_hs, nbm_ramp=True)["2026-11-24"]
    assert fbp[2] > 0 and fbp[5] == 9.0                           # the 2 C rule: today's profile, no NBM zeroing
    # meta: only resorts the NBM line covers carry it (the Wasatch gets {}); a covered resort with a day lacking the key refuses
    m = A.height_profile_meta({"resorts": {"w": {"days": [nb_above, {**vd, "date": "2026-11-25", "snowSrc": "2c-fallback", "nbmLine": None}]}}},
                              "w", ["2026-11-24", "2026-11-25"], 1480.0)
    assert m["2026-11-24"]["snow_line_m"] == 1200 and m["2026-11-24"]["line_src"] == "nbm", m
    assert m["2026-11-25"]["snow_line_m"] is None and m["2026-11-25"]["line_src"] == "2c-fallback", m
    assert abs(m["2026-11-24"]["t2c_line_m"] - (1480.0 + (-1.0 - 2.0) / 0.0065)) < 0.06, m
    assert A.height_profile_meta({"resorts": {"w": {"days": [{"date": "2026-11-24", "lead": 1, "water": 1, "t": 0, "snow": 1}]}}}, "w", ["2026-11-24"], 1480.0) == {}
    assert raises(lambda: A.height_profile_meta({"resorts": {"w": {"days": [nb_above]}}}, "w", ["2026-11-24", "2026-11-25"], 1480.0))
    # default (one-resort terrain maps): NO ramp and no line for mid above it, exactly as before this change
    pd = A.height_profile({"resorts": {"w": {"days": [nb_above]}}}, "w", ["2026-11-24"], slr, 1480.0, nbm_hs)["2026-11-24"]
    assert pd == A.height_profile({"resorts": {"w": {"days": [{k: v for k, v in nb_above.items() if k not in ("nbmLine", "snowSrc")}]}}}, "w", ["2026-11-24"], slr, 1480.0, nbm_hs)["2026-11-24"], pd
    assert pd[2] > 0, pd
    # a "2c" day (lead 0, 4+) keeps the numeric line it carries: recorded, compared, never drawn; nbm with no line refuses
    m2 = A.height_profile_meta({"resorts": {"w": {"days": [{**nb_above, "snowSrc": "2c", "nbmLine": 826.4}]}}}, "w", ["2026-11-24"], 1480.0)
    assert m2["2026-11-24"]["snow_line_m"] == 826 and m2["2026-11-24"]["line_src"] == "2c", m2
    assert A.height_profile({"resorts": {"w": {"days": [{**nb_above, "snowSrc": "2c"}]}}}, "w", ["2026-11-24"], slr, 1480.0, nbm_hs, nbm_ramp=True)["2026-11-24"] == pd
    assert raises(lambda: A.height_profile_meta({"resorts": {"w": {"days": [{**nb_above, "nbmLine": None}]}}}, "w", ["2026-11-24"], 1480.0))
    # rain vs. snow switches (2026-12-22): the profile at mid is the sheet's number with the far cap and with the far veto
    w_line = A.line_for(slr, "w")
    for ld in (4, 5, 6):
        assert A.ratio(0.0, w_line, ld) == 11.5 and A.ratio(0.0, w_line, ld, True) == 9.0, ld
    assert A.ratio(0.0, w_line, 7, True) == 11.5                              # never at 7
    promoted = {**w_line, "warm": {**w_line["warm"], "promote": {"1-3": True, "4-7": True}}}
    assert A.ratio(0.0, promoted, 5) == 11.5                                  # promote["4-7"] alone does nothing
    cd = {"date": "2026-11-24", "lead": 5, "water": 20.0, "t": 0.0, "snow": 18.0, "capFar": True, "snowNoCap": 23.0}
    pc = A.height_profile({"resorts": {"w": {"days": [cd]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2)["2026-11-24"]
    assert pc[1] == 18.0 and pc[2] == round(18.0 * A.ratio(-0.0065 * 320, w_line, 5, True) / 9.0, 3), pc
    for ld in (0, 5):
        fv = {**vd, "lead": ld}
        for ramp in (False, True):
            p_ = A.height_profile({"resorts": {"w": {"days": [fv]}}}, "w", ["2026-11-24"], slr, 1480.0, hs2, nbm_ramp=ramp)["2026-11-24"]
            assert p_[1] == 0.0 and p_[3] > 0, (ld, ramp, p_)
        assert A.day_line(fv) == (1800.0, "nbm")
    hh = A.profile_heights(700, 2200, 1480.3)
    assert A.profile_heights(700, 2200, 1480.3, extra_m=[]) == hh and 1812.0 in A.profile_heights(700, 2200, 1480.3, extra_m=[1812]) and 3000.0 not in A.profile_heights(700, 2200, 1480.3, extra_m=[3000])
    assert 1480.3 in hh and hh[0] < 700 and hh[-1] > 2200 and hh == sorted(hh)
    print("anchor: ok")


if __name__ == "__main__":
    test()
