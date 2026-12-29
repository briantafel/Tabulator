#!/usr/bin/env python3
"""Positions, heights and exposure of the wind development track's stations (scripts/wind/dev-track.json). Station metadata
and USGS ground only: it asks for no reading and no forecast. Writes scripts/wind/dev-stations.json (committed by hand).

    python3 scripts/wind/dev_stations.py <out.json>

Position: the live test's own for the Colorado four (the past pull read the forecast there), else the repo's
src/data/wind-stations.json, else IEM station metadata. Exposure is the committed live-season measure
(scripts/archive/wind-live-heights.js): the share of the ground within 500 m (40 m grid) lower than at the station.

PROPOSED, not decided (forecasting confirms before the first result): region and kind, which the design names but does
not define."""
from __future__ import annotations

import json
import math
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
import terrain_search as ts  # noqa: E402  (its getSamples request, with retries and a loud stop)

IEM = "https://mesonet.agron.iastate.edu/api/1/station/{}.json"
NWS = "https://api.weather.gov/stations/{}"
NETWORKS = {"hads": "_DCP", "rwis": "_RWIS", "iem": "_ASOS"}
RADIUS_M, STEP_M, SUMMIT_SHARE = 500.0, 40, 0.8
NAMED_PASSES = ("pass", "summit", "mt rose", "monte cristo", "spooner")


def wanted() -> dict[str, str]:
    """station id -> pool."""
    d = json.loads((HERE / "dev-track.json").read_text())["pools"]
    out = {s: "past" for s in d["past"]["stations"]}
    out.update({f"nws:{s}": "this_winter" for s in d["this_winter"]["ski_area_stations"]})
    return out


def repo_stations() -> dict[str, dict]:
    listed, out = json.loads((ROOT / "src/data/wind-stations.json").read_text()), {}
    for part in ("nws", "iem", "history_only"):
        block = listed.get(part) or []
        for group in (block.values() if isinstance(block, dict) else [block]):
            for s in group:
                old = out.setdefault(s["id"], {})
                if "iem" in s:
                    out.setdefault(s["iem"], old)
                old.update({k: v for k, v in s.items() if k in ("name", "lat", "lon", "elev", "noElev") and v is not None})
                old["nws"] = old.get("nws", False) or part == "nws"
    return out


def get_json(url: str, tries: int = 5) -> dict:
    err = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "station-metadata-check/1.0", "Accept": "application/json"})
            return json.load(urllib.request.urlopen(req, timeout=60))
        except Exception as e:  # noqa: BLE001
            err = e
            time.sleep(5 * (i + 1))
    raise SystemExit(f"STOPPED, not a result: {err} from {url}")


def iem_meta(prefix: str, sid: str) -> dict | None:
    code = sid[1:] if prefix == "iem" and len(sid) == 4 and sid.startswith("K") else sid
    hits = [x for x in get_json(IEM.format(code)).get("data", []) if str(x.get("network", "")).endswith(NETWORKS[prefix])]
    return hits[0] if len(hits) == 1 else None


def circle(lat: float, lon: float) -> list[tuple[float, float]]:
    """As wind-live-heights.js circle(): the station first."""
    n, pts = int(RADIUS_M // STEP_M), [(lat, lon)]
    for j in range(-n, n + 1):
        for i in range(-n, n + 1):
            e, u = i * STEP_M, j * STEP_M
            if (i or j) and math.hypot(e, u) <= RADIUS_M:
                pts.append((lat + math.degrees(u / ts.R_EARTH), lon + math.degrees(e / (ts.R_EARTH * math.cos(math.radians(lat))))))
    return pts


def zone_of(lat: float, lon: float) -> str:
    return "America/New_York" if lon > -80 else "America/Los_Angeles" if lon < -114.04 else "America/Denver"


def region_of(lat: float, lon: float) -> str:
    if lon > -80:
        return "Northeast"
    if lon < -114.04:
        return "Sierra"
    if lat < 37.0:
        return "New Mexico"
    if lat >= 43.0:
        return "Tetons-Yellowstone"
    return "Wasatch" if lon < -109.05 else "Colorado"


def kind_of(sid: str, name: str, lower: float) -> str:
    if lower >= SUMMIT_SHARE:
        return "summit or ridge"
    if not sid.startswith("iem:") and any(w in name.lower() for w in NAMED_PASSES):
        return "pass"
    return "slope or valley"


def main(out: str) -> int:
    from dev_guard import locked_stations
    repo, locked = repo_stations(), {s["id"]: s for s in locked_stations()}
    result, missing = {}, []
    past = json.loads((HERE / "prereg.json").read_text())["station_pool"]["stations"]
    listed = {s["station_id"].split(":")[1]: s["elevation_m"] for s in past}
    def one(item):
        station, pool = item
        prefix, sid = station.split(":", 1)
        mine = repo.get(sid, {})
        meta = iem_meta(prefix, sid) if prefix in NETWORKS else None
        meta = meta or {}
        if prefix == "nws" and "lat" not in mine:   # the Weather Service's own position
            nws = get_json(NWS.format(sid))
            meta = {"longitude": nws["geometry"]["coordinates"][0], "latitude": nws["geometry"]["coordinates"][1]}
        if sid in locked and pool == "past":
            lat, lon, src = locked[sid]["lat"], locked[sid]["lon"], "live-prereg.json"
        elif "lat" in mine:
            lat, lon, src = mine["lat"], mine["lon"], "repo wind-stations.json"
        else:
            lat, lon = meta.get("latitude", meta.get("lat")), meta.get("longitude", meta.get("lon"))
            src = "api.weather.gov" if prefix == "nws" else "IEM metadata"
        if lat is None or lon is None:
            missing.append(station)
            return
        lat, lon = float(lat), float(lon)
        hs = ts.heights(circle(lat, lon))
        ground, lower = hs[0], sum(h < hs[0] for h in hs[1:]) / (len(hs) - 1)
        elev = mine.get("elev", None if mine.get("noElev") else meta.get("elevation"))
        elev = listed.get(sid, elev) if pool == "past" else elev   # the past test's listed height for the Colorado four
        name = mine.get("name") or meta.get("name") or sid
        result[station] = {"pool": pool, "name": name, "lat": round(lat, 6), "lon": round(lon, 6), "position_from": src,
                           "elev_m": None if elev is None else round(float(elev)), "ground_m": round(ground, 1),
                           "lower_share": round(lower, 3), "zone": zone_of(lat, lon), "region": region_of(lat, lon),
                           "kind": kind_of(station, name, lower), "live_nws": bool(mine.get("nws"))}
        print(f"{station}: listed {result[station]['elev_m']} m, ground {ground:.0f} m, {lower:.0%} lower within 500 m", flush=True)
    with ThreadPoolExecutor(max_workers=8) as workers:   # one USGS request takes tens of seconds
        list(workers.map(one, wanted().items()))
    result = {s: result[s] for s in wanted() if s in result}
    if missing:
        raise SystemExit(f"STOPPED, not a result: no position for {', '.join(missing)}")
    Path(out).write_text(json.dumps(result, indent=1) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
