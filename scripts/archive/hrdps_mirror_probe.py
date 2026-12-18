#!/usr/bin/env python3
"""One-off probe (dispatch only, uploads nothing): do other MSC hosts serve byte-identical HRDPS files?
Prints status, size, sha256, timing and headers per host for the same small files, then whether the bytes match.
A mirror is only worth adding to extra_models.py if every file here is identical to dd.weather.gc.ca's."""
import hashlib, sys, time, urllib.error, urllib.request
from datetime import datetime, timedelta, timezone

HOSTS = ["dd.weather.gc.ca", "dd.meteo.gc.ca", "dd.alpha.meteo.gc.ca", "hpfx.collab.science.gc.ca"]
now = datetime.now(timezone.utc)
cyc = (now - timedelta(hours=9)).replace(minute=0, second=0, microsecond=0)
cyc = cyc.replace(hour=cyc.hour - cyc.hour % 6)
d, hh = f"{cyc:%Y%m%d}", f"{cyc:%H}"
print(f"now {now:%Y-%m-%dT%H:%MZ}  cycle {d}T{hh}Z")
FILES = [(l, v, lev) for l in (6, 12) for v, lev in (("APCP", "Sfc"), ("TMP", "AGL-2m"))]


def get(url, timeout=40):
    t = time.time()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "tabulator-archive/1.0 (+https://github.com/briantafel/tabulator)"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            b = r.read()
            h = {k: r.headers.get(k) for k in ("Server", "Last-Modified", "ETag", "Content-Length", "Content-Type")}
            return r.status, b, h, time.time() - t, None
    except urllib.error.HTTPError as e:
        return e.code, b"", {}, time.time() - t, f"HTTP {e.code} {e.reason}"
    except Exception as e:
        return None, b"", {}, time.time() - t, f"{type(e).__name__}: {getattr(e, 'reason', e)}"


ref = {}
for host in HOSTS:
    base = f"https://{host}/{d}/WXO-DD/model_hrdps/continental/2.5km/{hh}"
    st, b, h, s, err = get(f"{base}/006/")
    print(f"\n== {host}  dir listing 006/: status={st} bytes={len(b)} {s:.1f}s {err or ''}")
    for l, v, lev in FILES:
        url = f"{base}/{l:03d}/{d}T{hh}Z_MSC_HRDPS_{v}_{lev}_RLatLon0.0225_PT{l:03d}H.grib2"
        st, b, h, s, err = get(url)
        sha = hashlib.sha256(b).hexdigest()[:16] if b else "-"
        if host == HOSTS[0] and b:
            ref[(l, v)] = sha
        same = "" if host == HOSTS[0] else (" IDENTICAL" if ref.get((l, v)) == sha and b else (" DIFFERENT" if b else " n/a"))
        print(f"  {v}@{l}h status={st} bytes={len(b)} sha={sha} {s:.1f}s{same} {err or ''} {h}")
sys.exit(0)
