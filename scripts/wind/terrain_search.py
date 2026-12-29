#!/usr/bin/env python3
"""The 500 m rule of the past-winter wind test: may Berthoud Pass (K0CO) and Monarch Pass (KMYP) come back?

    python3 scripts/wind/terrain_search.py

COMMITTED BEFORE IT WAS RUN (2026-12-29). Terrain only: no forecast, no reading. Run once; the result is final either way.
No second radius, spacing or tolerance is tried.

Known beforehand, and said so: both stations had already failed the 15 m height check at their written positions, so this
rule loosens an earlier one after its result; and by the grid geometry alone each 500 m circle was known to lie inside one
HRRR and one NBM grid cell, so test 2 could not fail. What was not known is test 1 and test 3.

Method, the same for both:
  Source    USGS 3DEP bare-earth heights, elevation.nationalmap.gov 3DEPElevation ImageServer, getSamples, bilinear.
  Grid      every point of a 20 m square grid, east and north of the written position, at most 500 m from it.
  Matching  ground within 15.0 m of the height the state's page lists (both ends included).
  Feature   a fixed map point of the place the page names. K0CO: Colorado Mines Peak, LiDAR summit, 39.79496, -105.76383
            (listsofjohn.com/peak/1320). KMYP: upper end of the Monarch Crest Tramway, 38.4975035, -106.3202601
            (OpenStreetMap way 121130080, its end away from the highway; Actions run 52466828783).
  Tests     1. At least one matching point.
            2. All matching points in the circle have the same nearest HRRR grid point and the same nearest NBM grid point.
            3. At least one matching point within 100 m of the feature.
            All three: the station returns. Any one fails: it stays held out, for good. The way back by "the owner confirms
            a position" ends when the rules freeze.
  Position  the matching point within 100 m of the feature that is nearest the written position; ties go to the one nearer
            the feature, then the more northerly, then the more westerly. Rounded to 4 decimals; the rounded point must keep
            both grid cells.
  Cells     nearest grid point on each model's own Lambert grid (constants below, checked against the cells the station pull
            printed). Edge distance = shortest ground distance to the cell's edge.
  Faults    a request that fails or returns fewer heights than asked is repeated, up to 5 times, then the script stops. A
            centre height over 3 m from the one looked up on 2026-12-29 (run 52456187182) stops it too. A stop is not a
            result: the same script may be run again unchanged.
For information only, deciding nothing and dropping nobody: the same circle, matching ground and cells for KCPW, KCCU and
KC99 around the positions in use. They have no feature point."""
import json
import math
import sys
import time
import urllib.parse
import urllib.request

STEP_M, RADIUS_M, LIMIT_M, FEATURE_M = 20, 500.0, 15.0, 100.0
URL = "https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples"
STATIONS = {   # station: listed height, position, height there on 2026-12-29, feature (name, lat, lon) or None
    "iem:K0CO": (3808, 39.7958, -105.7644, 3774.1, ("Colorado Mines Peak, LiDAR summit", 39.79496, -105.76383)),
    "iem:KMYP": (3667, 38.4972, -106.3197, 3623.1, ("Monarch Crest Tramway, upper end", 38.4975035, -106.3202601)),
    "iem:KCPW": (3584, 37.4930, -106.8011, 3581.2, None),
    "iem:KCCU": (3680, 39.475, -106.1525, 3668.5, None),
    "iem:KC99": (3334, 39.8689, -105.5533, 3329.7, None),
}
GRIDS = {   # standard parallel, central meridian, earth radius m, spacing m, first point lat, lon, columns, rows
    "hrrr": (38.5, -97.5, 6371229.0, 3000.0, 21.138123, -122.719528, 1799, 1059),
    "nbm": (25.0, -95.0, 6371200.0, 2539.703, 19.229, -126.2766, 2345, 1597),
}
KNOWN = [   # cells printed by the station pull's positions step, run 51632981602
    (37.4644, -106.8044, 909121, 1576708), (37.45, -106.8, 907322, 1576708), (39.475, -106.1525, 1038675, 1785444),
    (39.7958, -105.7644, 1058476, 1815943), (38.4972, -106.3197, 973903, 1682254), (39.8689, -105.5533, 1062080, 1822986)]
R_EARTH = 6371000.0


def lambert(lat, lon, par, lon0, radius):
    """x, y in m and the map scale on a tangent Lambert cone."""
    r = math.pi / 180
    n = math.sin(par * r)
    f = math.cos(par * r) * math.tan(math.pi / 4 + par * r / 2) ** n / n
    rho = radius * f / math.tan(math.pi / 4 + lat * r / 2) ** n
    t = n * (((lon - lon0 + 180) % 360) - 180) * r
    return rho * math.sin(t), -rho * math.cos(t), rho * n / (radius * math.cos(lat * r))


def cell(model, lat, lon):
    """(index of the nearest grid point, ground distance in m to that cell's edge)."""
    par, lon0, radius, dx, la1, lo1, nx, _ = GRIDS[model]
    x0, y0, _ = lambert(la1, lo1, par, lon0, radius)
    x, y, k = lambert(lat, lon, par, lon0, radius)
    fi, fj = (x - x0) / dx, (y - y0) / dx
    i, j = round(fi), round(fj)
    return j * nx + i, (0.5 - max(abs(fi - i), abs(fj - j))) * dx / k


def metres(a, b, c, d):
    r = math.pi / 180
    x = math.sin((c - a) * r / 2) ** 2 + math.cos(a * r) * math.cos(c * r) * math.sin((d - b) * r / 2) ** 2
    return 2 * R_EARTH * math.asin(math.sqrt(x))


def circle(lat, lon):
    out, n = [], int(RADIUS_M // STEP_M)
    for j in range(-n, n + 1):
        for i in range(-n, n + 1):
            e, u = i * STEP_M, j * STEP_M
            if math.hypot(e, u) <= RADIUS_M:
                out.append((lat + math.degrees(u / R_EARTH), lon + math.degrees(e / (R_EARTH * math.cos(math.radians(lat))))))
    return out


def ask(points):
    geo = json.dumps({"points": [[lo, la] for la, lo in points], "spatialReference": {"wkid": 4326}})
    body = urllib.parse.urlencode({"geometry": geo, "geometryType": "esriGeometryMultipoint", "returnFirstValueOnly": "true",
                                   "interpolation": "RSP_BilinearInterpolation", "f": "json"}).encode()
    err = None
    for i in range(5):
        try:
            d = json.load(urllib.request.urlopen(urllib.request.Request(URL, data=body), timeout=120))
            got = {int(s["locationId"]): float(s["value"]) for s in d["samples"]}
            if sorted(got) == list(range(len(points))) and all(-500 < v < 9000 for v in got.values()):
                return [got[k] for k in range(len(points))]
            err = f"{len(got)} usable heights for {len(points)} points"
        except Exception as e:  # noqa: BLE001
            err = f"{type(e).__name__} {e}"
        time.sleep(10 * (i + 1))
    raise SystemExit(f"STOPPED, not a result: {err}")


def heights(points):
    return [h for k in range(0, len(points), 400) for h in ask(points[k:k + 400])]


def judge(listed, lat, lon, feature, pts, hs):
    """The three tests and the position. Pure: made-up terrain goes through the same lines."""
    fit = [(p, h) for p, h in zip(pts, hs) if abs(h - listed) <= LIMIT_M]
    cells = {m: sorted({cell(m, *p)[0] for p, _ in fit}) for m in GRIDS}
    out = {"points": len(pts), "highest": max(hs), "matching": len(fit), "cells": cells,
           "edge": {m: min((cell(m, *p)[1] for p, _ in fit), default=None) for m in GRIDS}}
    if feature is None:
        return out
    near = [(p, h) for p, h in fit if metres(*p, feature[1], feature[2]) <= FEATURE_M]
    out["near"] = len(near)
    out["tests"] = [len(fit) > 0, bool(fit) and all(len(c) == 1 for c in cells.values()), len(near) > 0]
    if all(out["tests"]):
        p, h = min(near, key=lambda q: (round(metres(*q[0], lat, lon), 3), round(metres(*q[0], feature[1], feature[2]), 3), -q[0][0], q[0][1]))
        pos = (round(p[0], 4), round(p[1], 4))
        if any(cell(m, *pos)[0] != cells[m][0] for m in GRIDS):
            raise SystemExit("STOPPED, not a result: rounding moved the point to another cell")
        out["position"], out["height"] = pos, h
    return out


def main():
    for la, lo, a, b in KNOWN:
        if (cell("hrrr", la, lo)[0], cell("nbm", la, lo)[0]) != (a, b):
            raise SystemExit(f"STOPPED, not a result: grid constants do not reproduce the known cells at {la},{lo}")
    for st, (listed, la, lo, before, feature) in STATIONS.items():
        pts = circle(la, lo)
        hs = heights(pts)
        centre = hs[pts.index((la, lo))]
        if abs(centre - before) > 3:
            raise SystemExit(f"STOPPED, not a result: {st} centre {centre:.1f} m, was {before} m")
        r = judge(listed, la, lo, feature, pts, hs)
        print(f"{st} listed {listed} m, centre {centre:.1f} m, highest in circle {r['highest']:.1f} m; "
              f"{r['matching']} of {r['points']} points match")
        for m in GRIDS:
            own = cell(m, la, lo)
            print(f"   {m}: cells of matching ground {r['cells'][m]}, nearest edge "
                  f"{'-' if r['edge'][m] is None else format(r['edge'][m], '.0f')} m; position in use {own[0]}, edge {own[1]:.0f} m")
        if feature is None:
            print("   information only", flush=True)
            continue
        print(f"   {feature[0]}: {r['near']} matching points within {FEATURE_M:.0f} m; tests 1-3 {r['tests']}")
        if all(r["tests"]):
            p = r["position"]
            print(f"   RETURNS at {p[0]}, {p[1]}, ground {r['height']:.1f} m, {metres(*p, la, lo):.0f} m from the written position, "
                  f"{metres(*p, feature[1], feature[2]):.0f} m from the feature; "
                  + ", ".join(f"{m} cell {cell(m, *p)[0]}, edge {cell(m, *p)[1]:.0f} m" for m in GRIDS), flush=True)
        else:
            print("   STAYS HELD OUT", flush=True)


if __name__ == "__main__":
    sys.exit(main())
