"""ewg-2 draft, first step: how many winters of precipitation-gauge record each station list says it has. COUNTS ONLY.

    python3 scripts/elevwater/count_winters.py --store s3://<bucket>

Reads the station list ewg-1 already saved (names, positions, element begin and end dates) and scripts/elevwater/lists.json.
No source is asked and no reading is opened. A winter is 1 Nov to 30 Apr and counts when the listed PREC record spans all
of it, so these are UPPER BOUNDS: gaps inside a record are not seen here."""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
from itertools import combinations
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "issued"))
from freeze_lists import km  # noqa: E402
from r2 import Store  # noqa: E402

KEY = "elevwater/ewg-1/meta/stations.json"
STAGE_A, TRAIN = range(2004, 2014), range(2014, 2024)
T_PAIRS = [("Base Camp", "Two Ocean Plateau"), ("Granite Creek", "Gros Ventre Summit"),
           ("Pine Creek Pass", "Phillips Bench"), ("Snake River Station", "Thumb Divide")]


def winters(station: dict, years) -> set[int]:
    out = set()
    for e in station.get("stationElements") or []:
        if e.get("elementCode") != "PREC" or e.get("durationName") != "DAILY" or not e.get("beginDate"):
            continue
        a, b = e["beginDate"][:10], (e.get("endDate") or "9999-12-31")[:10]
        out |= {y for y in years if a <= f"{y}-11-01" and b >= f"{y + 1}-04-30"}
    return out


def couples(stations: list[dict], have: dict[str, set]) -> list[tuple[str, str, tuple]]:
    """Training couples: 200 m or more apart in height, 30 km or less, 6 or more shared training winters."""
    out = []
    for a, b in combinations(stations, 2):
        if abs(a["elev_m"] - b["elev_m"]) < 200 or len(have[a["id"]] & have[b["id"]]) < 6:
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


def report(listed: list[dict], lists: dict) -> str:
    raw = {s["stationTriplet"]: s for s in listed}
    stations = lists["stations"]
    by_id = {s["id"]: s for s in stations}
    gone = [s["id"] for s in stations if s["id"] not in raw]
    if gone:
        raise SystemExit(f"{len(gone)} frozen stations are not in the saved list, e.g. {gone[:5]}")
    a = {i: winters(raw[i], STAGE_A) for i in by_id}
    t = {i: winters(raw[i], TRAIN) for i in by_id}
    cs = couples(stations, t)
    out = [f"frozen stations: {len(stations)}; with 1+ winter 2004-14: {sum(map(bool, a.values()))}; "
           f"all 10: {sum(len(v) == 10 for v in a.values())}; 6+ winters 2014-24: {sum(len(v) >= 6 for v in t.values())}",
           f"training couples (2014-24): {len(cs)}"]
    past = [p for p in lists["pairs"] if not p["forward_only"]]
    rows = []
    for p in past:
        lo, hi = by_id[p["low"]], by_id[p["high"]]
        shared = a[p["low"]] & a[p["high"]]
        away = {s["id"] for s in stations for end in (lo, hi) if km((s["lat"], s["lon"]), (end["lat"], end["lon"])) <= 50}
        near = [c for c in cs if not {c[0], c[1]} & away and km(c[2], (p["mid_lat"], p["mid_lon"])) <= 100]
        rows.append((p, len(shared), three_apart(near)))
    out.append(f"\nStage A test pairs ({len(past)} outside Utah): winters both gauges are listed, 2004-14")
    for need in (1, 5, 10):
        for held in (False, True):
            ok = [p for p, n, h in rows if n >= need and (h or not held)]
            ranges = {r: sum(p["range"] == r for p in ok) for r in sorted({p["range"] for p in ok})}
            out.append(f"  {need}+ winters{' and 3 held-out couples' if held else ''}: {len(ok)} pairs in {len(ranges)} ranges {ranges}")
    for p, n, h in rows:
        out.append(f"    {p['range']}: {by_id[p['low']]['name']} / {by_id[p['high']]['name']}: {n} winters, held-out couples {'yes' if h else 'NO'}")
    out.append("\nTeton and Yellowstone pairs (set T)")
    name = {s["name"]: s["id"] for s in stations if s["range"] == "Wyoming"} or {s["name"]: s["id"] for s in stations}
    for lo, hi in T_PAIRS:
        i, j = name.get(lo), name.get(hi)
        out.append(f"  {lo} / {hi}: " + (f"{len(a[i] & a[j])} winters 2004-14, {len(t[i] & t[j])} winters 2014-24" if i and j else "name not found"))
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
