"""One-off (2026-12-27): is GEM's water for the Sierra on local day 2026-12-30 real? Read only; never merge.
Part 1: the raw Open-Meteo passes we archived. Part 2: the same model ids asked apart (one request). Part 3: ECCC's own GRIB.
A missing file or value is printed as MISSING, never counted as zero."""
import glob, gzip, json, math, os, re, sys, time, urllib.request
from datetime import datetime, timedelta, timezone

DAY = "2026-12-30"
W0 = datetime(2026, 12, 30, 8, tzinfo=timezone.utc)      # local midnight, PST
W1 = W0 + timedelta(hours=24)
MODELS = ("gem_seamless", "ecmwf_ifs025", "gfs_seamless")
R = {r["id"]: r for r in json.load(open("src/data/resorts.json"))["resorts"]}
ELEV = json.load(open("src/data/sf-elevations.json"))
IDS = ("palisades", "sugar-bowl", "bear-valley", "mammoth")
UA = {"User-Agent": "weather-data-check/1.0"}
FAIL = []


def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return r.read()


def utc(s):
    return datetime.fromisoformat(s).replace(tzinfo=timezone.utc)


def daysum(times, vals):
    """An hour's value is the hour ENDING at its stamp (scripts/blend/lib.js dailyFromHourly)."""
    v = [x for t, x in zip(times, vals) if W0 < utc(t) <= W1]
    if len(v) != 24 or any(x is None for x in v):
        return None
    return sum(v)


def archived():
    print("\n=== 1. Archived raw passes (local day %s = hours ending 09Z %s .. 08Z next day) ===" % (DAY, DAY))
    files = sorted(glob.glob("passes/*/"))
    if not files:
        FAIL.append("no archived pass downloaded")
    print("pass                        " + "".join(f"{i + ' gem/ec/gfs':>26}" for i in IDS))
    for d in files:
        row = [d.split("/")[1][:26].ljust(28)]
        for i in IDS:
            try:
                h = json.load(gzip.open(f"{d}{i}.json.gz"))["hourly"]
                s = [daysum(h["time"], h.get(f"precipitation_{m}", [None] * len(h["time"]))) for m in MODELS]
                row.append(f"{'/'.join('MISSING' if x is None else f'{x:.0f}' for x in s):>26}")
            except FileNotFoundError:
                row.append(f"{'no file':>26}")
        print("".join(row))
    for d in files:
        if not d.split("/")[1].startswith("2026-12-27T14"):
            continue
        for i in IDS:
            j = json.load(gzip.open(f"{d}{i}.json.gz"))
            h = j["hourly"]
            print(f"\n-- {d.split('/')[1]} {i}: grid {j['latitude']},{j['longitude']} elevation {j.get('elevation')}; asked {R[i]['nws']} {ELEV.get(i)} m")
            print("   hourly mm, stamps 12-30 00Z .. 12-31 12Z (| marks the local-day window)")
            for m in MODELS:
                out = []
                for t, x in zip(h["time"], h[f"precipitation_{m}"]):
                    u = utc(t)
                    if datetime(2026, 12, 30, tzinfo=timezone.utc) <= u <= W1 + timedelta(hours=4):
                        out.append(("| " if u == W0 + timedelta(hours=1) else "") + f"{u:%d/%H}={x}" + (" |" if u == W1 else ""))
                print(f"   {m}: " + " ".join(out))


def apart():
    print("\n=== 2. Open-Meteo now, GEM domains asked apart (one request) ===")
    for mid in ("cmc_gem_gdps_15km", "cmc_gem_rdps_10km", "cmc_gem_hrdps"):
        try:
            m = json.loads(get(f"https://api.open-meteo.com/data/{mid}/static/meta.json"))
            print(mid, "serving run", f"{datetime.fromtimestamp(m['last_run_initialisation_time'], timezone.utc):%m-%d %HZ}")
        except Exception as e:
            print(mid, "meta unreadable:", e)
    names = ("gem_seamless", "gem_global", "gem_regional", "gem_hrdps_continental")
    q = (f"latitude={','.join(str(R[i]['nws'][0]) for i in IDS)}&longitude={','.join(str(R[i]['nws'][1]) for i in IDS)}"
         f"&elevation={','.join(str(ELEV[i]) for i in IDS)}&models={','.join(names)}&hourly=precipitation&forecast_days=6&timezone=GMT")
    try:
        res = json.loads(get("https://api.open-meteo.com/v1/forecast?" + q))
    except Exception as e:
        FAIL.append(f"Open-Meteo request: {e}")
        return
    for i, j in zip(IDS, res if isinstance(res, list) else [res]):
        h = j["hourly"]
        out = []
        for n in names:
            v = h.get(f"precipitation_{n}")
            s = None if v is None else daysum(h["time"], v)
            have = 0 if v is None else sum(1 for t, x in zip(h["time"], v) if W0 < utc(t) <= W1 and x is not None)
            out.append(f"{n}={'MISSING (%d/24 h)' % have if s is None else f'{s:.1f}'}")
        print(f"{i}: grid {j['latitude']},{j['longitude']}  " + "  ".join(out))


def eccc():
    print("\n=== 3. ECCC Datamart, accumulated precipitation from the run start (mm) ===")
    import eccodes
    import numpy as np
    for model, path in (("GDPS", "model_gdps/15km"), ("RDPS", "model_rdps/10km")):
        for cyc in (datetime(2026, 12, 27, 0, tzinfo=timezone.utc), datetime(2026, 12, 27, 12, tzinfo=timezone.utc)):
            a = int((W0 - cyc).total_seconds() // 3600)
            b = a + 24
            leads = sorted({x for x in (a - a % 3, a - a % 3 + 3, a, b - b % 3, b - b % 3 + 3, 84, 90, 108) if x > 0})
            if model == "RDPS":
                leads = [x for x in leads if x <= 84]
            acc = {}
            for lead in leads:
                base = f"https://dd.weather.gc.ca/{cyc:%Y%m%d}/WXO-DD/{path}/{cyc:%H}/{lead:03d}/"
                try:
                    names = sorted(set(re.findall(r'href="([^"]+\.grib2)"', get(base).decode("utf8", "replace"))))
                    pick = [n for n in names if re.search(r"_(APCP|Precip-Accum)(-Accum)?_Sfc_", n)]
                    if len(pick) != 1:
                        print(f"  {model} {cyc:%HZ} +{lead}: not one precip file: {pick or [n for n in names if 'recip' in n or 'APCP' in n]}")
                        continue
                    open("f.grib2", "wb").write(get(base + pick[0]))
                    with open("f.grib2", "rb") as f:
                        g = eccodes.codes_grib_new_from_file(f)
                        info = {k: eccodes.codes_get(g, k) for k in ("stepRange", "units", "Ni", "Nj", "gridType")}
                        lat = eccodes.codes_get_array(g, "latitudes")
                        lon = eccodes.codes_get_array(g, "longitudes")
                        val = eccodes.codes_get_values(g)
                        miss = eccodes.codes_get(g, "missingValue")
                        eccodes.codes_release(g)
                    acc[lead] = (np.where(val == miss, np.nan, val), lat, ((lon + 180) % 360) - 180, info["Ni"])
                    print(f"  {model} {cyc:%HZ} +{lead}: {pick[0]} stepRange={info['stepRange']} units={info['units']} grid={info['gridType']}")
                    time.sleep(1)
                except Exception as e:
                    print(f"  {model} {cyc:%HZ} +{lead}: MISSING ({e})")
            if not acc:
                print(f"{model} {cyc:%HZ}: nothing readable")
                continue

            def at(lead, k):
                """Accumulation at a lead, linear inside a 3 h step when the hour itself has no file."""
                if lead in acc:
                    return acc[lead][0][k]
                lo, hi = lead - lead % 3, lead - lead % 3 + 3
                if lo in acc and hi in acc:
                    return acc[lo][0][k] + (acc[hi][0][k] - acc[lo][0][k]) * (lead - lo) / 3
                return None

            any_ = next(iter(acc.values()))
            _, lat, lon, ni = any_
            fmt = lambda x: "MISSING" if x is None or math.isnan(x) else f"{x:.1f}"
            diff = lambda x, y: None if x is None or y is None else y - x
            for i in IDS:
                plat, plon = R[i]["nws"]
                d2 = (lat - plat) ** 2 + ((lon - plon) * math.cos(math.radians(plat))) ** 2
                k = int(np.argmin(d2))
                km = math.sqrt(d2[k]) * 111.2
                if km > 15:
                    FAIL.append(f"{model} {i}: nearest cell is {km:.0f} km away")
                    continue
                print(f"{model} {cyc:%HZ} {i}: cell {lat[k]:.3f},{lon[k]:.3f} ({km:.1f} km)  local day (+{a}..+{b}) {fmt(diff(at(a, k), at(b, k)))}"
                      f"  | totals at " + " ".join(f"+{l}={fmt(acc[l][0][k])}" for l in sorted(acc)))
                for dj in (2, 1, 0, -1, -2):
                    row = []
                    for di in (-2, -1, 0, 1, 2):
                        n = k + dj * ni + di
                        row.append(f"{fmt(diff(at(a, n), at(b, n))):>8}")
                    print(f"      5x5 neighbours, row {dj:+d}: " + "".join(row) + f"   (lat {lat[k + dj * ni]:.2f})")
                if model == "RDPS" and at(b, k) is None:
                    last = max(acc)
                    print(f"      RDPS ends +{last}: +{a}..+{last} only = {fmt(diff(at(a, k), at(last, k)))}")


archived()
apart()
eccc()
if FAIL:
    sys.exit("FAILED: " + "; ".join(FAIL))
