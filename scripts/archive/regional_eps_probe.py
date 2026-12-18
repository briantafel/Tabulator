#!/usr/bin/env python3
"""List what DWD and MeteoSwiss publish now for the regional ensembles (prints only).

Run it from the "Regional ensembles" workflow with the input probe=true.

    python3 scripts/archive/regional_eps_probe.py

Added 2026-12-18 (fix/dwd-profiles). The upper-air profile pass of regional_eps.py failed on every run after
DWD's 2026-12 open-data reorganisation: under <model>/p/<VAR>/lvt1/ it found only the folders 100/ and 150/,
which it read as hPa. This walks those trees (bounded) and prints every folder name down to the run level, so
we can see whether pressure levels exist deeper (e.g. level type 100 = isobaric) and which single-level height
fields (HZEROCL, SNOWLMT) DWD offers. MeteoSwiss: the variables its STAC lists for the newest run of each model.
Nothing is downloaded beyond directory listings and STAC JSON; nothing is uploaded; no secrets are used.
"""
from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from regional_eps import DWD, STAC, UA  # noqa: E402

BUDGET = [600]  # listings, in total


def ls(url):
    if BUDGET[0] <= 0:
        return "budget"
    BUDGET[0] -= 1
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=60) as r:
            html = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return f"HTTP {e.code}"
    except Exception as e:  # noqa: BLE001
        return f"error {e}"
    return [h for h in re.findall(r'href="([^"?#]+)"', html) if not h.startswith(("/", ".", "http"))]


def walk(url, depth, out):
    """Print every folder below url until a run folder (r/) is reached; there, show the newest run's e/ and s/."""
    names = ls(url)
    if not isinstance(names, list):
        out(f"{url}  -> {names}")
        return
    out(f"{url}  -> {names[:40]}{' …(+%d)' % (len(names) - 40) if len(names) > 40 else ''}")
    if depth == 0:
        return
    if "r/" in names:
        runs = ls(url + "r/")
        out(f"{url}r/  -> {runs[-4:] if isinstance(runs, list) else runs}")
        if isinstance(runs, list) and runs:
            e = ls(url + "r/" + runs[-1] + "e/")
            out(f"{url}r/{runs[-1]}e/  -> {e[:6] if isinstance(e, list) else e}")
            if isinstance(e, list) and e:
                s = ls(url + "r/" + runs[-1] + "e/" + e[0] + "s/")
                out(f"{url}r/{runs[-1]}e/{e[0]}s/  -> {s[:8] if isinstance(s, list) else s} ({len(s) if isinstance(s, list) else 0} files)")
        return
    dirs = [n for n in names if n.endswith("/")]
    if len(dirs) > 3:  # many levels: every name is printed above; descend into the first and any 850 hPa folder only
        dirs = [dirs[0]] + [n for n in dirs[1:] if n.rstrip("/") in ("850", "85000")]
    for n in dirs:
        walk(url + n, depth - 1, out)


def stac_variables(collection, ref):
    body = {"collections": [collection], "forecast:reference_datetime": ref.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "forecast:horizon": "P0DT06H00M00S", "limit": 200}
    names, url, data = set(), STAC, json.dumps(body).encode()
    for _ in range(10):
        req = urllib.request.Request(url, data=data, headers={"User-Agent": UA, "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=60) as r:
            page = json.loads(r.read())
        for f in page.get("features", []):
            v = f.get("properties", {}).get("forecast:variable")
            if v:
                names.add(v)
        nxt = [l for l in page.get("links", []) if l.get("rel") == "next"]
        if not nxt:
            break
        url, data = nxt[0]["href"], json.dumps({**body, **(nxt[0].get("body") or {})}).encode()
    return sorted(names)


def main():
    lines = []

    def out(s):
        print(s, flush=True)
        lines.append(s)

    out(f"probe at {datetime.now(timezone.utc):%Y-%m-%dT%H:%MZ}")
    out("== DWD model list"); walk(f"{DWD}/", 0, out)
    for model in ("icon-eu-eps", "icon-d2-eps"):
        out(f"\n== DWD {model}: variables under p/")
        walk(f"{DWD}/{model}/p/", 0, out)
        for var in ("T", "RELHUM", "QV", "FI", "U", "V", "W", "HHL", "P", "HZEROCL", "SNOWLMT"):
            out(f"-- {model} {var}")
            walk(f"{DWD}/{model}/p/{var}/", 6, out)
    out(f"\nlistings used: {600 - BUDGET[0]}")

    out("\n== MeteoSwiss STAC (variables at +6 h, newest 00z/12z run with data)")
    now = datetime.now(timezone.utc)
    for coll in ("ch.meteoschweiz.ogd-forecasting-icon-ch1", "ch.meteoschweiz.ogd-forecasting-icon-ch2"):
        for back in range(0, 48, 12):
            t = now - timedelta(hours=back)
            ref = datetime(t.year, t.month, t.day, 0 if t.hour < 12 else 12, tzinfo=timezone.utc)
            try:
                v = stac_variables(coll, ref)
            except Exception as e:  # noqa: BLE001
                out(f"{coll} {ref:%Y-%m-%dT%HZ}: error {e}")
                continue
            if v:
                out(f"{coll} {ref:%Y-%m-%dT%HZ}: {len(v)} variables: {', '.join(v)}")
                break
            out(f"{coll} {ref:%Y-%m-%dT%HZ}: none")

    import os
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write("### Regional EPS probe\n\n```\n" + "\n".join(lines) + "\n```\n")


if __name__ == "__main__":
    main()
