"""Station LISTS for test ewg-1: the input of freeze_lists.py. No reading is asked for and none is kept.

    python3 scripts/elevwater/pull_metadata.py --out DIR [--store s3://<bucket> | FOLDER]

Writes DIR/stations.json (AWDB /stations with stationElements, the ten western states, only the fields freeze_lists.py accepts)
and DIR/boards.json ([{id, source, name, state, lat, lon, elevation_m}] from the CoCoRaHS station lists and ACIS StnMeta for
NWS COOP). With --store, a copy already saved under elevwater/ewg-1/meta/ is downloaded and nothing is asked of any source
(the lists are frozen, so a saved copy does not go stale); otherwise the fresh copy is saved there.
Any failed or empty reply stops the run and names the source. HTTP 401/403 is never retried."""
from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import sys
import tempfile
import time
import urllib.error
import urllib.request
import urllib.robotparser
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "issued"))
import freeze_lists as F  # noqa: E402
from r2 import Store  # noqa: E402

AWDB = "https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1"
COCORAHS = "https://data.cocorahs.org/export/exportstations.aspx"
ACIS = "https://data.rcc-acis.org"
UA = "Tabulator/1.0 (forecast archive; low volume)"
PREFIX = "elevwater/ewg-1/meta/"
STATES = sorted(set(F.STATE.values()))
BOARD_PERIOD = ("2024-11-01", "2026-04-30")      # the two past winters; CoCoRaHS lists keep closed stations for the same reason
FT_TO_M = 0.3048
BATCH = 10                                        # stations per element-detail request


class Failed(SystemExit):
    pass


def http(url: str, body: bytes | None = None, retries: int = 3) -> str:
    """One reply as text. 401/403 stops at once; other failures wait 30, 60, 120 s and say so."""
    last = None
    for attempt in range(retries + 1):
        if attempt:
            wait = 30 * 2 ** (attempt - 1)
            print(f"retry {attempt}/{retries} in {wait} s: {url.split('?')[0]}: {last}", file=sys.stderr, flush=True)
            time.sleep(wait)
        try:
            head = {"User-Agent": UA, **({"Content-Type": "application/json"} if body else {})}
            with urllib.request.urlopen(urllib.request.Request(url, data=body, headers=head), timeout=120) as r:
                return r.read().decode("utf-8-sig", errors="replace")
        except urllib.error.HTTPError as e:
            if e.code in (400, 401, 403, 404):
                why = ""
                if e.code == 400:      # a public metadata service; its reason is safe to print and is the only clue
                    why = " " + " ".join(e.read(600).decode("utf-8", errors="replace").split()) + f" (request: {url})"
                raise Failed(f"{url.split('?')[0]}: HTTP {e.code}; refused, not retried{why}")
            last = f"HTTP {e.code}"
        except Exception as e:  # noqa: BLE001
            last = str(e)[:200]
    raise Failed(f"{url.split('?')[0]}: failed after {retries} retries: {last}")


def snotel(get=http, pause=lambda: time.sleep(3.0), keep=None) -> list[dict]:
    out, dropped = [], set()
    # The service refuses element detail for many stations at once (HTTP 400, "number of station elements exceeds the amount
    # allowed"): list the network without it, then ask for the ten states' stations in small batches.
    every = json.loads(get(f"{AWDB}/stations?stationTriplets=*:*:SNTL"))
    if not isinstance(every, list):
        raise Failed("AWDB stations: an unexpected reply")
    wanted = {}
    for r in every:
        t = str(r.get("stationTriplet", ""))
        if t.split(":")[1:2] and t.split(":")[1] in STATES:
            wanted.setdefault(t.split(":")[1], []).append(t)
    for st in STATES:
        ids = sorted(wanted.get(st, []))
        rows = []
        for k in range(0, len(ids), BATCH):
            url = f"{AWDB}/stations?stationTriplets={','.join(ids[k:k + BATCH])}&returnStationElements=true"
            name = f"snotel-{hashlib.sha256(url.encode()).hexdigest()[:16]}.json"
            text = keep.load(name) if keep else None
            fresh = text is None
            if fresh:
                text = get(url)
            part = json.loads(text)
            if not isinstance(part, list) or not part:
                raise Failed(f"AWDB stations {st}: an empty or unexpected reply")
            if fresh:
                if keep:
                    keep.save(name, text)         # kept at once, so a refused later batch never costs this one again
                pause()
            rows += part
        if not rows or {r.get("stationTriplet") for r in rows} != set(ids):
            raise Failed(f"AWDB stations {st}: {len(rows)} detail rows for {len(ids)} listed stations")
        for r in rows:
            els = r.get("stationElements") or []
            for extra in (set(r) - F.SNOTEL_KEYS) | {f"stationElements.{k}" for e in els for k in set(e) - F.ELEMENT_KEYS}:
                if extra.split(".")[-1] in ("data", "values", "value"):
                    raise Failed(f"AWDB stations {st}: the reply carries {extra}; this step may see station lists only")
                dropped.add(extra)
            s = {k: v for k, v in r.items() if k in F.SNOTEL_KEYS}
            if els:
                s["stationElements"] = [{k: v for k, v in e.items() if k in F.ELEMENT_KEYS} for e in els]
            out.append(s)
    if dropped:
        print(f"AWDB stations: fields not kept: {sorted(dropped)}")
    return sorted({s["stationTriplet"]: s for s in out}.values(), key=lambda s: s["stationTriplet"])


class Parts:
    """Replies already taken, one saved object each, so a run that is refused part way asks only for the rest."""

    def __init__(self, store):
        self.store, self.have = store, set(store.list(PREFIX + "parts/"))

    def load(self, name):
        if PREFIX + "parts/" + name not in self.have:
            return None
        with tempfile.TemporaryDirectory() as d:
            self.store.get(PREFIX + "parts/" + name, p := Path(d) / name)
            return p.read_text()

    def save(self, name, text):
        with tempfile.TemporaryDirectory() as d:
            (p := Path(d) / name).write_text(text)
            self.store.put_new(PREFIX + "parts/" + name, p)


def cocorahs(get=http, pause=1.0) -> list[dict]:
    out = []
    for st in STATES:
        text = get(f"{COCORAHS}?State={st}&Format=CSV")
        rows = list(csv.DictReader(io.StringIO(text.strip()), skipinitialspace=True))
        need = {"StationNumber", "StationName", "Latitude", "Longitude", "Elevation"}
        if not rows or not need <= {k.strip() for k in rows[0]}:
            raise Failed(f"CoCoRaHS stations {st}: an empty reply or a changed format")
        rows = [{k.strip(): (v or "").strip() for k, v in r.items() if k} for r in rows]
        mine = [r for r in rows if r["StationNumber"].startswith(f"{st}-")]
        if len(mine) < 0.5 * len(rows):
            raise Failed(f"CoCoRaHS stations {st}: only {len(mine)} of {len(rows)} rows are from {st}; the state filter was ignored")
        for r in mine:
            try:
                lat, lon = float(r["Latitude"]), float(r["Longitude"])
            except ValueError:
                continue                                        # no position: it cannot be matched to a resort
            try:
                ft = float(r["Elevation"])
            except ValueError:
                ft = 0.0
            out.append({"id": r["StationNumber"], "source": "cocorahs", "name": r["StationName"], "state": st, "lat": lat, "lon": lon,
                        "elevation_m": round(ft * FT_TO_M) if ft > 0 else None})
        time.sleep(pause)
    return out


def acis_allows(path: str, get=http):
    """robots.txt is read before the request and obeyed; no file (404) means no rule."""
    try:
        text = get(f"{ACIS}/robots.txt")
    except Failed as e:
        if "HTTP 404" not in str(e):
            raise
        return
    rules = urllib.robotparser.RobotFileParser()
    rules.parse(text.splitlines())
    if not rules.can_fetch(UA, ACIS + path):
        raise Failed(f"ACIS robots.txt forbids {path}; not requested")


def coop(get=http) -> list[dict]:
    acis_allows("/StnMeta", get)
    body = json.dumps({"state": ",".join(STATES), "meta": "name,sids,ll,elev,state", "elems": "snow",
                       "sdate": BOARD_PERIOD[0], "edate": BOARD_PERIOD[1]}).encode()
    reply = json.loads(get(f"{ACIS}/StnMeta", body))
    if reply.get("error") or not reply.get("meta"):
        raise Failed(f"ACIS StnMeta: {str(reply.get('error') or 'no stations')[:200]}")
    out, skipped = [], 0
    for m in reply["meta"]:
        cid = next((s.split()[0] for s in m.get("sids") or [] if s.split()[1:] == ["2"]), None)
        if not cid or not m.get("ll") or m.get("state") not in STATES:
            skipped += 1
            continue
        lon, lat = m["ll"]
        ft = m.get("elev")
        out.append({"id": f"coop:{cid}", "source": "nws-coop", "name": m.get("name"), "state": m["state"], "lat": lat, "lon": lon,
                    "elevation_m": round(ft * FT_TO_M) if isinstance(ft, (int, float)) else None})
    print(f"ACIS StnMeta: {len(out)} COOP stations, {skipped} without a COOP id, position or western state")
    return out


def boards(get=http, pause=1.0) -> list[dict]:
    got = cocorahs(get, pause) + coop(get)
    uniq = {b["id"]: b for b in got}
    if len(uniq) != len(got):
        print(f"boards: {len(got) - len(uniq)} repeated ids, each kept once")
    return sorted(uniq.values(), key=lambda b: b["id"])


def main(argv=None, get=http) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--store")
    a = ap.parse_args(argv)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    store = Store(a.store) if a.store else None
    have = set(store.list(PREFIX)) if store else set()
    for name, pull in (("stations.json", lambda: snotel(get, keep=Parts(store) if store else None)), ("boards.json", lambda: boards(get))):
        if PREFIX + name in have:
            store.get(PREFIX + name, out / name)
            print(f"{name}: already saved at {PREFIX}{name}; downloaded it, no source was asked")
            continue
        rows = pull()
        (out / name).write_text(json.dumps(rows, separators=(",", ":")) + "\n")
        print(f"{name}: {len(rows)} stations")
        if store:
            with tempfile.TemporaryDirectory() as d:
                (p := Path(d) / name).write_bytes((out / name).read_bytes())
                store.put_new(PREFIX + name, p)
    return 0


if __name__ == "__main__":
    sys.exit(main())
