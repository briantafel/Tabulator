"""ewg-2 draft, first step: can the held-out test meet its minimums? COUNTS ONLY, from station lists.

    python3 scripts/elevwater/count_winters.py --store s3://<bucket>

Reads the station list ewg-1 already saved (names, positions, element begin and end dates) and scripts/elevwater/lists.json.
No source is asked and no reading is opened. A winter is 1 Nov to 30 Apr and counts when the listed PREC record spans all
of it, so these are UPPER BOUNDS: gaps inside a record are not seen here.
Rules: claude/prereg-elevation-water-ewg-2-DRAFT.md sections 3 and 6 (first committed in 0a83143a). Sixth and current version:
a couple stands at its midpoint, 100 km from midpoint to target, every SNOTEL station of the ten states trains, 50 km held out,
and the ten winters 2014-15 to 2023-24 train."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from collections import Counter
from itertools import combinations
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "issued"))
from freeze_lists import FT, km, range_of, western_resorts  # noqa: E402
from r2 import Store  # noqa: E402

KEY = "elevwater/ewg-1/meta/stations.json"       # read only: that folder is frozen
STAGE_A, TRAIN = range(2004, 2014), range(2014, 2024)       # ten winters; 2023-24 released by Brian, 2026-12-29
STAGE_B_TO = "2027-12-10"
NEAR_KM, HOLD_KM = 100, 50
MIN_TRAIN, MIN_PAIR_WINTERS, MIN_PER_RANGE, MIN_PAIRS, MIN_RANGES = 6, 5, 2, 25, 4
T_PAIRS = [("Base Camp", "Two Ocean Plateau"), ("Granite Creek", "Gros Ventre Summit"),
           ("Pine Creek Pass", "Phillips Bench"), ("Snake River Station", "Thumb Divide")]


def prec(station: dict):
    """(begin, end) of each daily precipitation-gauge record in the list."""
    for e in station.get("stationElements") or []:
        if e.get("elementCode") == "PREC" and e.get("durationName") == "DAILY" and e.get("beginDate"):
            yield e["beginDate"][:10], (e.get("endDate") or "9999-12-31")[:10]


def winters(station: dict, years) -> set[int]:
    return {y for a, b in prec(station) for y in years if a <= f"{y}-11-01" and b >= f"{y + 1}-04-30"}


def pool(listed: list[dict]) -> list[dict]:
    """Every SNOTEL station of the ten states in the saved list, near a resort or not, open or closed."""
    out = []
    for s in listed:
        _, state, net = s["stationTriplet"].split(":")
        if net != "SNTL" or not range_of(state):
            continue
        if any(s.get(k) is None for k in ("latitude", "longitude", "elevation")):
            raise SystemExit(f"{s['stationTriplet']}: no position or height in the list")
        out.append({"id": s["stationTriplet"], "name": s.get("name"), "lat": float(s["latitude"]), "lon": float(s["longitude"]),
                    "elev_m": float(s["elevation"]) / FT})
    return sorted(out, key=lambda s: s["id"])


def couples(stations: list[dict], have: dict[str, set]) -> list[tuple[str, str, tuple]]:
    """Training couples: 200 m or more apart in height, 30 km or less, 6 or more shared training winters."""
    out = []
    for a, b in combinations(stations, 2):
        if abs(a["elev_m"] - b["elev_m"]) < 200 or len(have[a["id"]] & have[b["id"]]) < MIN_TRAIN:
            continue
        if km((a["lat"], a["lon"]), (b["lat"], b["lon"])) <= 30:
            out.append((a["id"], b["id"], ((a["lat"] + b["lat"]) / 2, (a["lon"] + b["lon"]) / 2)))
    return out


def three_apart(cs: list) -> bool:
    """Are there 3 couples sharing no station?"""
    for i, (a, b, _) in enumerate(cs):
        rest = [c for c in cs[i + 1:] if not {a, b} & set(c[:2])]
        for j, (c, d, _) in enumerate(rest):
            if any(not {c, d} & set(e[:2]) for e in rest[j + 1:]):
                return True
    return False


def trained(target: tuple, cs: list, ends=(), at=None) -> bool:
    """3 couples sharing no station, midpoint within 100 km of the target, none with a station within 50 km of either end."""
    def held(i):
        return any(km(at[i], e) <= HOLD_KM for e in ends)
    return three_apart([c for c in cs if km(c[2], target) <= NEAR_KM and not (held(c[0]) or held(c[1]))])


def verdict(rows: list[tuple]) -> str:
    """rows: (range, ok). A range counts with 2 or more pairs; pairs in a range that does not count are left out."""
    n = Counter(r for r, ok in rows if ok)
    good = {r: k for r, k in sorted(n.items()) if k >= MIN_PER_RANGE}
    met = sum(good.values()) >= MIN_PAIRS and len(good) >= MIN_RANGES
    return (f"{sum(good.values())} pairs in {len(good)} ranges {good}; ranges with one pair, not counted: "
            f"{sorted(set(n) - set(good)) or 'none'} -> minimum of {MIN_PAIRS} in {MIN_RANGES}: {'MET on listed dates' if met else 'NOT MET'}")


def report(listed: list[dict], lists: dict) -> str:
    stations, raw = pool(listed), {s["stationTriplet"]: s for s in listed}
    by_id = {s["id"]: s for s in stations}
    gone = [s["id"] for s in lists["stations"] if s["id"] not in by_id]
    if gone:
        raise SystemExit(f"{len(gone)} frozen stations are not in the saved list, e.g. {gone[:5]}")
    at = {i: (s["lat"], s["lon"]) for i, s in by_id.items()}
    a = {i: winters(raw[i], STAGE_A) for i in by_id}
    t = {i: winters(raw[i], TRAIN) for i in by_id}
    is_open = {i: any(e >= STAGE_B_TO for _, e in prec(raw[i])) for i in by_id}
    cs = couples(stations, t)
    out = [f"SNOTEL stations in the ten states: {len(stations)}; with {MIN_TRAIN}+ winters 2014-24: {sum(len(v) >= MIN_TRAIN for v in t.values())}; "
           f"training couples: {len(cs)}"]

    def check(lo, hi, mid):
        return {"a": len(a[lo] & a[hi]), "own": len(t[lo] & t[hi]), "open": is_open[lo] and is_open[hi], "held": trained(mid, cs, (at[lo], at[hi]), at)}
    def ok_a(c):
        return c["a"] >= MIN_PAIR_WINTERS and c["own"] >= MIN_TRAIN and c["held"]
    def ok_b(c):
        return c["open"] and c["held"]
    def line(what, c):
        return (f"  {what}: {c['a']} winters 2004-14, {c['own']} winters 2014-24, held-out couples {'yes' if c['held'] else 'NO'}, "
                f"both gauges open {'yes' if c['open'] else 'NO'}")
    rows = [(p, check(p["low"], p["high"], (p["mid_lat"], p["mid_lon"]))) for p in lists["pairs"]]
    past = [(p, c) for p, c in rows if not p["forward_only"]]
    out += [f"\nSTAGE A ({len(past)} pairs outside Utah): {verdict([(p['range'], ok_a(c)) for p, c in past])}",
            f"  Utah, printed apart: {sum(ok_a(c) for p, c in rows if p['forward_only'])} of {len(rows) - len(past)} pairs",
            f"STAGE B ({len(rows)} pairs, Utah in): {verdict([(p['range'], ok_b(c)) for p, c in rows])}",
            "  (Stage B also needs 5 usable storms per pair, which dates cannot show)"]
    resorts = western_resorts()
    fed = [r["id"] for r in resorts if trained(r["pt"], cs)]
    out.append(f"RESORTS with 3 couples of their own: {len(fed)} of {len(resorts)}; Jackson Hole {'yes' if 'jackson-hole' in fed else 'NO'}; "
               f"without: {sorted({r['id'] for r in resorts} - set(fed)) or 'none'}")
    out.append("\nTeton and Yellowstone pairs (set T)")
    name = {}
    for s in lists["stations"]:
        name.setdefault(s["name"], []).append(s["id"])
    for lo, hi in T_PAIRS:
        if any(len(name.get(n, [])) != 1 for n in (lo, hi)):
            raise SystemExit(f"set T: {lo} / {hi}: a name is missing or not unique in the frozen list")
        i, j = name[lo][0], name[hi][0]
        out.append(line(f"{lo} / {hi}", check(i, j, ((at[i][0] + at[j][0]) / 2, (at[i][1] + at[j][1]) / 2))))
    out.append("\nEvery test pair")
    out += [line(f"{p['range']}: {by_id[p['low']]['name']} / {by_id[p['high']]['name']}", c) for p, c in rows]
    return "\n".join(out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", required=True)
    args = ap.parse_args(argv)
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "stations.json"
        Store(args.store).get(KEY, p)
        listed = json.loads(p.read_text())
    print(report(listed, json.loads((HERE / "lists.json").read_text())))
    return 0


if __name__ == "__main__":
    sys.exit(main())
