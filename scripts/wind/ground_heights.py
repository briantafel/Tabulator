#!/usr/bin/env python3
"""USGS ground height at each candidate station position of the past-winter wind test. Read-only; no reading, no forecast.

    python3 scripts/wind/ground_heights.py            (epqs.nationalmap.gov, bare-earth height in metres)

The rule, committed before the first lookup (2026-12-29):
  A position qualifies if its USGS ground height is within 15 m of the height the state's page lists.
  KCPW has three candidates. Exactly one qualifies: that one is used. None or several: KCPW is held out until the owner's
  position is confirmed. Every other station has one HRRR cell and one NBM cell for all its candidates, so only the state
  page's position is judged for it: qualifies = kept, does not = held out until confirmed.
  A lookup that fails is neither: it is repeated, never read as a height."""
import json
import sys
import time
import urllib.request

LIMIT_M = 15.0
CANDIDATES = {   # station -> (listed height, [(name, lat, lon), first is the state page's written position])
    "iem:KCPW": (3584, [("state page", 37.4644, -106.8044), ("IEM and repo", 37.45, -106.8), ("map pin on the state page", 37.4930, -106.8011)]),
    "iem:KCCU": (3680, [("state page", 39.475, -106.1525), ("IEM", 39.475, -106.153)]),
    "iem:K0CO": (3808, [("state page", 39.7958, -105.7644), ("IEM", 39.79388, -105.7639)]),
    "iem:KMYP": (3667, [("state page", 38.4972, -106.3197), ("IEM", 38.484, -106.3168)]),
    "iem:KC99": (3334, [("state page", 39.8689, -105.5533)]),
}


def height(lat: float, lon: float) -> float:
    url = f"https://epqs.nationalmap.gov/v1/json?x={lon}&y={lat}&units=Meters&wkid=4326&includeDate=true"
    err = None
    for i in range(5):
        try:
            v = float(json.load(urllib.request.urlopen(url, timeout=60))["value"])
            if -500 < v < 9000:
                return v
            err = f"implausible height {v}"
        except Exception as e:  # noqa: BLE001
            err = e
        time.sleep(5 * (i + 1))
    raise RuntimeError(f"no height for {lat},{lon}: {err}")


def verdict(station: str, listed: float, found: list[tuple[str, float]]) -> str:
    fits = [n for n, h in found if abs(h - listed) <= LIMIT_M]
    if station == "iem:KCPW":
        return f"USE {fits[0]}" if len(fits) == 1 else f"HELD OUT ({len(fits)} candidates qualify)"
    return "KEPT" if abs(found[0][1] - listed) <= LIMIT_M else "HELD OUT (the state page's position does not qualify)"


if __name__ == "__main__":
    for st, (listed, cands) in CANDIDATES.items():
        found = [(n, height(la, lo)) for n, la, lo in cands]
        for (n, h), (_, la, lo) in zip(found, cands):
            print(f"{st} listed {listed} m | {n} {la},{lo}: ground {h:.1f} m, difference {h - listed:+.1f} m")
        print(f"{st}: {verdict(st, listed, found)}", flush=True)
    sys.exit(0)
