"""Pick the test's stations from station LISTS only, never from readings (prereg ewg-1, section 4), and write lists.json.

    python3 scripts/elevwater/freeze_lists.py --snotel stations.json --boards boards.json --out scripts/elevwater/lists.json

--snotel   the AWDB /stations reply for the western states (stationTriplet, name, latitude, longitude, elevation in ft, beginDate,
           endDate, and stationElements if asked for), as received
--boards   [{"id", "source": "cocorahs" | "nws-coop", "name", "state", "lat", "lon", "elevation_m"}]
Resort points and mid heights come from the repo. The result is commit-ready and the same for any input order.
It refuses a list that carries readings, and refuses to overwrite: a frozen list changes only by a dated amendment."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
RULES = json.loads(Path(__file__).with_name("ewg-1.json").read_text())
FT = 3.28084
STATE = {"California": "CA", "Nevada": "NV", "Washington": "WA", "Oregon": "OR", "Idaho": "ID", "Montana": "MT",
         "Wyoming": "WY", "Colorado": "CO", "New Mexico": "NM", "Utah": "UT"}
SNOTEL_KEYS = {"stationTriplet", "stationId", "stateCode", "networkCode", "name", "dcoCode", "countyName", "huc", "elevation", "latitude",
               "longitude", "dataTimeZone", "pedonCode", "shefId", "operator", "beginDate", "endDate", "stationElements"}
ELEMENT_KEYS = {"elementCode", "ordinal", "heightDepth", "durationName", "dataPrecision", "storedUnitCode", "originalUnitCode", "beginDate",
                "endDate", "derivedData"}
BOARD_KEYS = {"id", "source", "name", "state", "lat", "lon", "elevation_m"}


class Refused(SystemExit):
    pass


def km(a, b):
    r = math.pi / 180
    x, y = math.sin((b[0] - a[0]) * r / 2), math.sin((b[1] - a[1]) * r / 2)
    return 12742 * math.asin(math.sqrt(x * x + math.cos(a[0] * r) * math.cos(b[0] * r) * y * y))


def range_of(state, rules=RULES):
    return next((k for k, v in rules["lists"]["ranges"].items() if state in v), None)


def western_resorts():
    rs = json.loads((ROOT / "src/data/resorts.json").read_text())
    rs = rs["resorts"] if isinstance(rs, dict) else rs
    mids = json.loads((ROOT / "src/data/sf-elevations.json").read_text())
    out = [{"id": r["id"], "state": STATE[r["region"]], "pt": tuple(r.get("nws") or r["latlon"]), "mid_m": float(mids[r["id"]])}
           for r in rs if r.get("region") in STATE and not r.get("archiveOnly")]
    return sorted(out, key=lambda r: r["id"])


def only(rows, allowed, what):
    for r in rows:
        extra = set(r) - allowed
        if extra:
            raise Refused(f"{what}: unexpected fields {sorted(extra)}; this step may see station lists only, never readings")


def nearest(pt, resorts):
    d, r = min(((km(pt, r["pt"]), r["id"], r) for r in resorts), key=lambda x: x[:2])[::2]
    return d, r


def snotel(rows, resorts, rules=RULES):
    """Active through every winter, a precipitation gauge and a pillow where the list says, near a resort."""
    only(rows, SNOTEL_KEYS, "snotel")
    L, out = rules["lists"], []
    for s in rows:
        only(s.get("stationElements") or [], ELEMENT_KEYS, "snotel elements")
        tid = s["stationTriplet"]
        _, state, net = tid.split(":")
        need = [s.get(k) for k in ("latitude", "longitude", "elevation", "beginDate")]
        if net != "SNTL" or not range_of(state, rules):
            continue
        if any(v is None for v in need):
            raise Refused(f"{tid}: no position, height or start date in the list")
        if s["beginDate"][:10] > L["station_active_from"] or (s.get("endDate") or "9999")[:10] < L["station_active_to"]:
            continue
        have = {e["elementCode"] for e in s.get("stationElements") or []}
        if have and not {"PREC", "WTEQ"} <= have:
            continue
        pt = (float(s["latitude"]), float(s["longitude"]))
        d, r = nearest(pt, resorts)
        if d <= L["resort_max_km"]:
            out.append({"id": tid, "name": s.get("name"), "range": range_of(state, rules), "lat": pt[0], "lon": pt[1],
                        "elev_m": round(float(s["elevation"]) / FT, 1), "resort": r["id"], "resort_km": round(d, 2)})
    return sorted(out, key=lambda s: s["id"])


def pair_up(stations, rules=RULES):
    """Largest height gap first, ties by distance then id; each station once; both in one range."""
    L, c = rules["lists"], []
    for i, a in enumerate(stations):
        for b in stations[i + 1:]:
            if a["range"] != b["range"]:
                continue
            lo, hi = sorted((a, b), key=lambda s: (s["elev_m"], s["id"]))
            gap, d = hi["elev_m"] - lo["elev_m"], km((a["lat"], a["lon"]), (b["lat"], b["lon"]))
            if gap * FT >= L["pair_min_height_ft"] and d <= L["pair_max_km"]:
                c.append((-round(gap, 1), round(d, 3), lo["id"], hi["id"], lo, hi))
    used, out = set(), []
    for gap, d, _, _, lo, hi in sorted(c, key=lambda x: x[:4]):
        if lo["id"] in used or hi["id"] in used:
            continue
        used |= {lo["id"], hi["id"]}
        out.append({"id": f"{lo['id']}~{hi['id']}", "range": lo["range"], "low": lo["id"], "high": hi["id"], "gap_m": -gap, "km": d,
                    "mid_lat": round((lo["lat"] + hi["lat"]) / 2, 5), "mid_lon": round((lo["lon"] + hi["lon"]) / 2, 5),
                    "mid_m": round((lo["elev_m"] + hi["elev_m"]) / 2, 1),
                    "forward_only": lo["range"] in L["forward_only_ranges"]})
    return sorted(out, key=lambda p: p["id"])


def tier(elev_m, mid_m, off):
    return "below" if elev_m <= mid_m - off else "above" if elev_m >= mid_m + off else "mid"


def guard(stations, resorts, rules=RULES):
    L, mids = rules["lists"], {r["id"]: r["mid_m"] for r in resorts}
    return [{"id": s["id"], "resort": s["resort"], "km": s["resort_km"], "range": s["range"], "tier": tier(s["elev_m"], mids[s["resort"]], L["tier_offset_m"]),
             "forward_only": s["range"] in L["forward_only_ranges"]}
            for s in stations if s["resort_km"] <= L["guard_resort_max_km"] and s["resort"] not in L["guard_excluded_resorts_until_yardstick_fixed"]]


def boards(rows, resorts, rules=RULES):
    only(rows, BOARD_KEYS, "boards")
    L, out = rules["lists"], []
    for b in rows:
        if not range_of(b["state"], rules) or b["state"] in L["board_excluded_states"] or b.get("elevation_m") is None:
            continue
        d, r = nearest((b["lat"], b["lon"]), resorts)
        if d <= L["board_resort_max_km"] and tier(b["elevation_m"], r["mid_m"], L["tier_offset_m"]) == "below":
            out.append({"id": b["id"], "source": b["source"], "name": b.get("name"), "range": range_of(b["state"], rules), "lat": b["lat"],
                        "lon": b["lon"], "elev_m": b["elevation_m"], "resort": r["id"], "km": round(d, 2)})
    ids = [b["id"] for b in out]
    if len(set(ids)) != len(ids):
        raise Refused("boards: the same id twice")
    return sorted(out, key=lambda b: b["id"])


def build(snotel_rows, board_rows, resorts=None):
    resorts = resorts or western_resorts()
    ids = [s["stationTriplet"] for s in snotel_rows]
    if len(set(ids)) != len(ids):
        raise Refused("snotel: the same station twice")
    st = snotel(snotel_rows, resorts)
    pairs = pair_up(st)
    brd = boards(board_rows, resorts)
    test = [p for p in pairs if not p["forward_only"]]
    return {"id": RULES["id"], "stations": st, "pairs": pairs, "guard": guard(st, resorts), "boards": brd,
            "counts": {"stations": len(st), "pairs_past_winters": len(test), "pairs_forward_only": len(pairs) - len(test),
                       "pairs_by_range": {r: sum(p["range"] == r for p in pairs) for r in RULES["lists"]["ranges"]}, "boards": len(brd)}}


def main():
    ap = argparse.ArgumentParser()
    for k in ("--snotel", "--boards", "--out"):
        ap.add_argument(k, required=True)
    a = ap.parse_args()
    if Path(a.out).exists():
        raise Refused(f"{a.out} exists: the lists are frozen")
    raw = {k: Path(getattr(a, k)).read_bytes() for k in ("snotel", "boards")}
    doc = build(json.loads(raw["snotel"]), json.loads(raw["boards"]))
    doc["inputs_sha256"] = {k: hashlib.sha256(v).hexdigest() for k, v in raw.items()}
    Path(a.out).write_text(json.dumps(doc, indent=1) + "\n")
    print(json.dumps(doc["counts"], indent=1))


if __name__ == "__main__":
    main()
