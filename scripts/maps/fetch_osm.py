#!/usr/bin/env python3
"""Download the three OpenSkiMap exports and PROVE each one is complete before any resort uses it.

    fetch_osm.py OUT_DIR [--tries 5] [--base URL]

Why: on 2026-12-17 five resorts in one refresh died with "IncompleteJSONError: premature EOF / malformed number". The
old step was `curl -f --retry`, which accepts a 200 whose body is cut short (the server was mid-update). A file is kept
only if (1) the bytes received match Content-Length when the server sent one and (2) the WHOLE file parses as a GeoJSON
FeatureCollection with at least one feature. Otherwise it is deleted and fetched again (backoff 15 s, 30 s, 60 s, ...;
retries add a cache-busting query so a cached partial copy is not served again). After the last try this exits 1 with
one plain line per file; the workflow then fails every resort in the batch by name, never with a parse trace.
"""
import argparse
import sys
import time
import urllib.request
from pathlib import Path

import ijson

BASE = "https://tiles.openskimap.org/geojson"
KINDS = ("ski_areas", "lifts", "runs")
UA = {"User-Agent": "tabulator/1.0 (+https://github.com/briantafel/tabulator)"}


class BadDownload(Exception):
    pass


def validate(path, expect_len=None):
    """Raise BadDownload unless `path` is a complete GeoJSON FeatureCollection. Returns the feature count."""
    size = Path(path).stat().st_size
    if size == 0:
        raise BadDownload("empty file")
    if expect_len is not None and size != expect_len:
        raise BadDownload(f"got {size} bytes, server announced {expect_len}")
    n = 0
    try:
        with open(path, "rb") as f:
            for _ in ijson.items(f, "features.item", use_float=True):
                n += 1
    except ijson.common.JSONError as ex:
        raise BadDownload(f"not complete JSON after {n} features ({str(ex).splitlines()[0]})") from None
    if n == 0:
        raise BadDownload("parses but holds no features")
    return n


def fetch_one(kind, out_dir, tries=5, base=BASE, sleep=time.sleep, log=print):
    """Download + validate one export; returns (feature count, bytes). Raises BadDownload after the last try."""
    dest = Path(out_dir) / f"{kind}.geojson"
    last = "no attempt"
    for i in range(1, tries + 1):
        url = f"{base}/{kind}.geojson" + (f"?retry={int(time.time())}-{i}" if i > 1 else "")
        try:
            req = urllib.request.Request(url, headers={**UA, "Cache-Control": "no-cache"} if i > 1 else UA)
            with urllib.request.urlopen(req, timeout=600) as r, open(dest, "wb") as f:
                announced = r.headers.get("Content-Length")
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            n = validate(dest, int(announced) if announced and announced.isdigit() else None)
            log(f"{kind}: ok, {n} features, {dest.stat().st_size / 1e6:.1f} MB (try {i})")
            return n, dest.stat().st_size
        except Exception as ex:  # noqa: BLE001  (network errors and BadDownload alike: all mean "try again")
            last = f"{type(ex).__name__}: {str(ex).splitlines()[0] if str(ex) else ''}"
            log(f"::warning::OpenSkiMap {kind}: try {i}/{tries} unusable ({last})")
            dest.unlink(missing_ok=True)
            if i < tries:
                sleep(15 * 2 ** (i - 1))
    raise BadDownload(f"{kind}: {tries} tries, last problem: {last}")


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("out_dir")
    ap.add_argument("--tries", type=int, default=5)
    ap.add_argument("--base", default=BASE)
    a = ap.parse_args(argv)
    Path(a.out_dir).mkdir(parents=True, exist_ok=True)
    bad = []
    for k in KINDS:
        try:
            fetch_one(k, a.out_dir, a.tries, a.base)
        except BadDownload as ex:
            bad.append(str(ex))
            print(f"::error::OpenSkiMap download failed: {ex}")
    if bad:
        print("OpenSkiMap data is not usable this run: every resort in this batch is marked failed and keeps its last good map "
              "(the app hides it once it is 30 h old).")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
