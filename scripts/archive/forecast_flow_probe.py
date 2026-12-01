#!/usr/bin/env python3
"""PROBE ONLY: do public archives hold past FORECASTS of 700 hPa wind (winters 2024-25 and 2025-26)?

    python3 scripts/archive/forecast_flow_probe.py discover|decode|scan|dyn  [--cands ecmwf,gefs,gfs,ncei,gcs,azure]

Why: the storm-type test (docs/storm-type-spec-2026-11-30.md) used ACTUAL ERA5 700 hPa flow. A fair test needs the flow
FORECAST at the time. Open-Meteo Previous Runs does not serve it (HTTP 400). Prints only; archives nothing, no secrets.
Anonymous HTTPS to public buckets. Not a model, not scoring.
"""
from __future__ import annotations

import json
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

import numpy as np

DATES = ["20241115", "20250201", "20251215", "20260301"]
POINTS = {"alta": (40.588, -111.638), "crested-butte": (38.899, -106.965), "whistler": (50.115, -122.948)}
STATS = {"req": 0, "http503": 0, "retries": 0, "bytes": 0}
problems: list[str] = []
T0 = time.time()


def say(m: str = "") -> None:
    print(m, flush=True)


def problem(m: str) -> None:
    problems.append(m)
    say(f"  !! {m}")


def get(url: str, rng: tuple[int, int | None] | None = None, head: bool = False, tries: int = 4, timeout: int = 30) -> bytes | dict:
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, method="HEAD" if head else "GET", headers={"User-Agent": "forecast-flow-probe"})
            if rng:
                req.add_header("Range", f"bytes={rng[0]}-{'' if rng[1] is None else rng[1]}")
            STATS["req"] += 1
            with urllib.request.urlopen(req, timeout=timeout) as r:
                if head:
                    return dict(r.headers)
                data = r.read()
                STATS["bytes"] += len(data)
                return data
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):       # a real answer: not there / not allowed
                raise
            last = e
            STATS["http503"] += int(e.code == 503)
        except Exception as e:  # noqa: BLE001
            last = e
        STATS["retries"] += 1
        time.sleep(3 * (i + 1) ** 2)   # S3 answers 503 SlowDown when hit hard: back off 3, 12, 27 s
    raise RuntimeError(f"{url}: {last}")


def s3_list(bucket: str, prefix: str, delim: str | None = "/", cap: int = 100000, host: str | None = None) -> tuple[list[str], list[tuple[str, int]]]:
    """-> (common prefixes, [(key, size)]) with pagination."""
    base = host or f"https://{bucket}.s3.amazonaws.com"
    pre, keys, tok = [], [], None
    while True:
        q = {"list-type": "2", "prefix": prefix, "max-keys": "1000"}
        if delim:
            q["delimiter"] = delim
        if tok:
            q["continuation-token"] = tok
        root = ET.fromstring(get(f"{base}/?{urllib.parse.urlencode(q)}"))
        ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
        pre += [e.find(f"{ns}Prefix").text for e in root.findall(f"{ns}CommonPrefixes")]
        keys += [(e.find(f"{ns}Key").text, int(e.find(f"{ns}Size").text)) for e in root.findall(f"{ns}Contents")]
        if root.findtext(f"{ns}IsTruncated") == "true" and len(pre) + len(keys) < cap:
            tok = root.findtext(f"{ns}NextContinuationToken")
        else:
            return pre, keys


def tree(bucket: str, prefix: str, depth: int, indent: int = 2, maxshow: int = 12) -> None:
    pre, keys = s3_list(bucket, prefix, "/", cap=3000)
    say(" " * indent + f"{prefix or '/'}: {len(pre)} subdirs, {len(keys)} files")
    for k, s in keys[:3]:
        say(" " * (indent + 2) + f"file {k} ({s} B)")
    if depth > 0:
        for p in pre[:maxshow]:
            tree(bucket, p, depth - 1, indent + 2, maxshow)
    elif pre:
        say(" " * (indent + 2) + "subdirs: " + ", ".join(p.rstrip("/").split("/")[-1] for p in pre[:maxshow]))


def decode_points(blob: bytes, label: str) -> list[dict]:
    """Decode every GRIB message in blob at the three points (nearest grid cell). Returns rows."""
    import eccodes
    rows, f = [], 0
    path = "/tmp/probe_msgs.grib2"
    open(path, "wb").write(blob)
    with open(path, "rb") as fh:
        while True:
            gid = eccodes.codes_grib_new_from_file(fh)
            if gid is None:
                break
            try:
                short = eccodes.codes_get(gid, "shortName")
                lev = eccodes.codes_get(gid, "level")
                step = eccodes.codes_get(gid, "step")
                dd, tt = eccodes.codes_get(gid, "dataDate"), eccodes.codes_get(gid, "dataTime")
                typ = eccodes.codes_get(gid, "dataType") if eccodes.codes_is_defined(gid, "dataType") else "?"
                ni = eccodes.codes_get(gid, "Ni") if eccodes.codes_is_defined(gid, "Ni") else None
                dx = eccodes.codes_get(gid, "iDirectionIncrementInDegrees") if eccodes.codes_is_defined(gid, "iDirectionIncrementInDegrees") else None
                vals = {}
                for n, (la, lo) in POINTS.items():
                    near = eccodes.codes_grib_find_nearest(gid, la, lo % 360 if False else lo)[0]
                    vals[n] = round(float(near["value"]), 2)
                rows.append({"label": label, "param": short, "level": lev, "step": step, "date": dd, "time": tt, "type": typ, "dx": dx, **vals})
            finally:
                eccodes.codes_release(gid)
    return rows


def show_rows(rows: list[dict]) -> None:
    for r in rows:
        say(f"    {r['label']}: {r['param']}@{r['level']} step={r['step']}h run={r['date']} {int(r['time']):04d}z type={r['type']} dx={r['dx']}  "
            + "  ".join(f"{n}={r[n]}" for n in POINTS))


# ------------------------------------------------------------------ ECMWF open data (AWS / GCS / Azure)
def ecmwf_index_rows(idx_bytes: bytes) -> list[dict]:
    return [json.loads(l) for l in idx_bytes.decode().splitlines() if l.strip()]


def pick_ranges(rows: list[dict], want: set[str], level: str = "700", types: tuple[str, ...] | None = None) -> list[tuple[int, int, dict]]:
    out = []
    for r in rows:
        if r.get("levtype") == "pl" and str(r.get("levelist")) == level and r.get("param") in want and (types is None or r.get("type") in types):
            out.append((int(r["_offset"]), int(r["_length"]), r))
    return sorted(out, key=lambda x: x[0])


def ecmwf_aws(mode: str) -> None:
    say("\n================ CANDIDATE 1: ECMWF open data on AWS (s3://ecmwf-forecasts)")
    B = "ecmwf-forecasts"
    try:
        top, _ = s3_list(B, "", "/", cap=100000)
    except Exception as e:  # noqa: BLE001
        problem(f"cannot list s3://{B} anonymously: {e}")
        return
    days = sorted(p.rstrip("/") for p in top if re.fullmatch(r"\d{8}/", p))
    say(f"  top-level date folders: {len(days)}; first {days[:3]} last {days[-3:]}; other folders: {[p for p in top if not re.fullmatch(r'[0-9]{8}/', p)][:10]}")
    inwin = [d for d in days if "20241101" <= d <= "20260430"]
    say(f"  folders inside 2024-11-01..2026-04-30: {len(inwin)} of 546 days")
    if mode == "scan":
        alld = {(np.datetime64("2024-11-01") + np.timedelta64(i, "D")).astype(str).replace("-", "") for i in range(546)}
        miss = sorted(alld - set(days))
        say(f"  missing day folders in window: {len(miss)} {miss[:40]}")
        return
    for d in DATES:
        say(f"\n  --- {d}")
        if d not in days:
            problem(f"{d}: no folder")
            continue
        try:
            tree(B, f"{d}/", 3, 4, 8)
        except Exception as e:  # noqa: BLE001
            problem(f"{d}: listing failed: {e}")


def ecmwf_decode(bucket_host: str, label: str, dates: list[str], cycles=("00",)) -> dict:
    """For one date/cycle: find oper and enfo control files, read index, byte-range u/v/t/gh at 700 for steps 24 and 168."""
    summary = {}
    import os
    streams = [x for x in (("oper", "fc", None), ("enfo", "ef", ("cf",))) if x[0] in os.environ.get("STREAMS", "oper,enfo").split(",")]
    for d in dates:
        for cc in cycles:
            for stream, ftype, types in streams:
                if time.time() - T0 > 1500:
                    problem("time budget (25 min) used up; stopping early")
                    return summary
                # layouts: ifs/0p25 (2025+), ifs/0p4-beta (earlier), aifs ignored
                found = False
                for res in ("0p25", "0p4-beta"):
                    pre = f"{d}/{cc}z/ifs/{res}/{stream}/"
                    try:
                        _, keys = s3_list("", pre, None, cap=3000, host=bucket_host)
                    except Exception as e:  # noqa: BLE001
                        say(f"  {label} {pre}: list failed {e}")
                        continue
                    if not keys:
                        continue
                    found = True
                    steps = sorted({int(m.group(1)) for k, _ in keys if (m := re.search(r"-(\d+)h-", k)) and k.endswith(".grib2")})
                    say(f"\n  [{label}] t+{time.time()-T0:.0f}s {pre}: {len(keys)} files; steps {steps[:4]}..{steps[-3:]} (n={len(steps)}); sample {keys[0][0].split('/')[-1]} {keys[0][1]} B; total {sum(s for _, s in keys)/1e9:.2f} GB")
                    tot = {}
                    for st in (24, 168):
                        kk = [k for k, _ in keys if re.search(rf"-{st}h-{stream}-{ftype}\.grib2$", k)]
                        if not kk:
                            problem(f"{label} {d} {cc}z {stream}: no step {st} file")
                            continue
                        try:
                            idx = ecmwf_index_rows(get(f"{bucket_host}/{kk[0][:-5]}index"))
                        except Exception as e:  # noqa: BLE001
                            problem(f"{label} {kk[0]}: index failed {e}")
                            continue
                        params_pl700 = sorted({r["param"] for r in idx if r.get("levtype") == "pl" and str(r.get("levelist")) == "700"})
                        levs = sorted({int(r["levelist"]) for r in idx if r.get("levtype") == "pl" and r.get("param") == "u"})
                        say(f"    step {st}: {len(idx)} messages; pl params at 700: {params_pl700}; levels with u: {levs}; types {sorted({r.get('type') for r in idx})}")
                        sel = pick_ranges(idx, {"u", "v", "t", "gh"}, "700", types)
                        nbytes = sum(l for _, l, _ in sel)
                        say(f"    700 hPa u/v/t/gh messages: {len(sel)}, {nbytes} bytes ({nbytes/1e6:.2f} MB); whole file {dict(get(f'{bucket_host}/{kk[0]}', head=True)).get('Content-Length')} B")
                        blob = b""
                        try:
                            for off, ln, r in sel:
                                blob += get(f"{bucket_host}/{kk[0]}", rng=(off, off + ln - 1))
                        except Exception as e:  # noqa: BLE001
                            problem(f"{label} {kk[0]}: byte-range read failed: {e}")
                            continue
                        try:
                            show_rows(decode_points(blob, f"{label}/{stream}/{d}/{cc}z"))
                        except Exception as e:  # noqa: BLE001
                            problem(f"{label} decode failed: {type(e).__name__}: {e}")
                        tot[st] = nbytes
                    summary[(d, cc, stream, res)] = tot
                    break
                if not found:
                    say(f"  [{label}] {d} {cc}z {stream}: no files in 0p25 or 0p4-beta")
    return summary


# ------------------------------------------------------------------ wgrib2 .idx style (GEFS, GFS, NCEI .inv)
def idx_lines(txt: str) -> list[list[str]]:
    return [l.split(":") for l in txt.splitlines() if l.strip()]


def grib_idx_ranges(url_grib: str, idx_text: str, want: list[tuple[str, str]], total: int | None) -> list[tuple[int, int, str]]:
    lines = idx_lines(idx_text)
    offs = [int(l[1]) for l in lines]
    out = []
    for i, l in enumerate(lines):
        var, lev = l[3], l[4]
        if (var, lev) in want:
            end = offs[i + 1] - 1 if i + 1 < len(lines) else (total - 1 if total else None)
            out.append((offs[i], end, f"{var}:{lev}"))
    return out


def idx_candidate(label: str, bucket_host: str, prefix: str, fname_re: str, dates: list[str], idx_suffix: str = ".idx") -> None:
    for d in dates:
        pre = prefix.format(d=d, cc="00")
        try:
            subs, keys = s3_list("", pre, "/", cap=3000, host=bucket_host)
        except Exception as e:  # noqa: BLE001
            say(f"  [{label}] {pre}: list failed {e}")
            continue
        say(f"\n  [{label}] t+{time.time()-T0:.0f}s {pre}: {len(subs)} subdirs {subs[:8]}, {len(keys)} files")
        files = [k for k, _ in keys if re.search(fname_re, k) and not k.endswith(idx_suffix)]
        steps = sorted({int(m.group(1)) for k in files if (m := re.search(r"f(\d{3})$", k))})
        say(f"    matching files {len(files)}; forecast hours {steps[:3]}..{steps[-3:]} (n={len(steps)}); example {files[:1]}")
        for st in (24, 168):
            cand = [k for k in files if k.endswith(f"f{st:03d}")]
            if not cand:
                problem(f"{label} {d}: no f{st:03d}")
                continue
            k = cand[0]
            try:
                idx = get(f"{bucket_host}/{k}{idx_suffix}").decode()
                size = int(dict(get(f"{bucket_host}/{k}", head=True)).get("Content-Length", 0))
            except Exception as e:  # noqa: BLE001
                problem(f"{label} {k}: idx/head failed {e}")
                continue
            lines = idx_lines(idx)
            at700 = sorted({f"{l[3]}:{l[4]}" for l in lines if l[4] == "700 mb"})
            say(f"    {k.split('/')[-1]}: {size/1e6:.1f} MB, {len(lines)} records; 700 mb records: {at700}")
            rng = grib_idx_ranges(k, idx, [("UGRD", "700 mb"), ("VGRD", "700 mb"), ("TMP", "700 mb"), ("HGT", "700 mb")], size)
            if not rng:
                problem(f"{label} {k}: no 700 mb u/v in idx")
                continue
            blob = b"".join(get(f"{bucket_host}/{k}", rng=(a, b)) for a, b, _ in rng)
            say(f"    700 hPa messages {[n for *_, n in rng]}: {len(blob)} bytes ({len(blob)/1e6:.2f} MB)")
            try:
                show_rows(decode_points(blob, f"{label}/{d}/00z"))
            except Exception as e:  # noqa: BLE001
                problem(f"{label} decode: {type(e).__name__}: {e}")
        # also 500 hPa height availability (fallback)
        try:
            k = [k for k in files if k.endswith("f024")][0]
            lines = idx_lines(get(f"{bucket_host}/{k}{idx_suffix}").decode())
            say(f"    500 mb HGT present: {any(l[3]=='HGT' and l[4]=='500 mb' for l in lines)}")
        except Exception:  # noqa: BLE001
            pass


def gefs() -> None:
    say("\n================ CANDIDATE 2a: GEFS on AWS (s3://noaa-gefs-pds)")
    H = "https://noaa-gefs-pds.s3.amazonaws.com"
    try:
        top, _ = s3_list("noaa-gefs-pds", "", "/", cap=100000)
        days = sorted(p.rstrip("/") for p in top if p.startswith("gefs."))
        say(f"  top-level: {len(days)} day folders, first {days[:2]}, last {days[-2:]}; others {[p for p in top if not p.startswith('gefs.')][:8]}")
    except Exception as e:  # noqa: BLE001
        problem(f"cannot list GEFS: {e}")
        return
    for d in DATES:
        try:
            tree("noaa-gefs-pds", f"gefs.{d}/00/atmos/", 0, 4, 12)
        except Exception as e:  # noqa: BLE001
            problem(f"gefs {d}: {e}")
    for pkg, rx in (("pgrb2ap5", r"gec00\.t00z\.pgrb2a\.0p50\.f\d{3}$"), ("pgrb2sp25", r"gec00\.t00z\.pgrb2s\.0p25\.f\d{3}$"), ("pgrb2bp5", r"gec00\.t00z\.pgrb2b\.0p50\.f\d{3}$")):
        say(f"\n  ---- GEFS control member, package {pkg}")
        idx_candidate(f"gefs-{pkg}", H, "gefs.{d}/00/atmos/" + pkg + "/", rx, DATES[:2] + DATES[3:])
    say("\n  ---- GEFS ensemble mean (geavg), pgrb2ap5")
    idx_candidate("gefs-geavg", H, "gefs.{d}/00/atmos/pgrb2ap5/", r"geavg\.t00z\.pgrb2a\.0p50\.f\d{3}$", [DATES[1], DATES[3]])


def gfs() -> None:
    say("\n================ CANDIDATE 3a: GFS on AWS (s3://noaa-gfs-bdp-pds)")
    H = "https://noaa-gfs-bdp-pds.s3.amazonaws.com"
    try:
        top, _ = s3_list("noaa-gfs-bdp-pds", "", "/", cap=100000)
        days = sorted(p.rstrip("/") for p in top if p.startswith("gfs."))
        say(f"  top-level: {len(days)} day folders, first {days[:2]}, last {days[-2:]}")
    except Exception as e:  # noqa: BLE001
        problem(f"cannot list GFS bucket: {e}")
        return
    idx_candidate("gfs-0p25", H, "gfs.{d}/00/atmos/", r"gfs\.t00z\.pgrb2\.0p25\.f\d{3}$", DATES)


def ncei() -> None:
    say("\n================ CANDIDATE 3b: NCEI GFS archive (0.5 deg / 0.25 deg, .inv)")
    for grid in ("grid-004-0.5-degree", "grid-003-1.0-degree"):
        for d in (DATES[0], DATES[3]):
            url = f"https://www.ncei.noaa.gov/data/global-forecast-system/access/{grid}/forecast/{d[:6]}/{d}/"
            try:
                html = get(url).decode(errors="replace")
            except Exception as e:  # noqa: BLE001
                say(f"  {url}: {e}")
                continue
            names = sorted(set(re.findall(r'href="(gfs_[^"]+)"', html)))
            say(f"  {url}: {len(names)} files; e.g. {names[:4]} ...; has .inv: {any(n.endswith('.inv') for n in names)}")
            g = [n for n in names if re.search(r"_0000_024\.grb2$", n)]
            if g:
                try:
                    h = get(url + g[0], head=True)
                    say(f"    {g[0]}: {h.get('Content-Length')} B")
                    inv = [n for n in names if n.startswith(g[0][:-5])]
                    say(f"    inventory-like siblings: {inv}")
                    if grid.startswith("grid-004") and d == DATES[0]:
                        invt = get(url + g[0][:-5] + ".inv").decode() if any(n.endswith('.inv') for n in inv) else None
                        if invt:
                            L = idx_lines(invt)
                            say(f"    inv records {len(L)}; sample {L[:2]}; 700 mb: {[l[3:5] for l in L if len(l) > 4 and l[4]=='700 mb']}")
                except Exception as e:  # noqa: BLE001
                    say(f"    head/inv failed: {e}")


def ecmwf_direct(host: str, label: str, dates: list[str], cycles: tuple[str, ...], stream: str, steps: tuple[int, ...]) -> None:
    """Construct file names directly (no listing). Reads the index and the 700 hPa u/v/t/gh messages by byte range."""
    ftype, types = ("fc", None) if stream == "oper" else ("ef", ("cf",))
    for d in dates:
        for cc in cycles:
            for st in steps:
                base = f"{host}/{d}/{cc}z/ifs/0p25/{stream}/{d}{cc}0000-{st}h-{stream}-{ftype}"
                t = time.time()
                before = dict(STATS)
                try:
                    idx = ecmwf_index_rows(get(base + ".index"))
                    sel = pick_ranges(idx, {"u", "v", "t", "gh"}, "700", types)
                    blob = b"".join(get(base + ".grib2", rng=(o, o + l - 1)) for o, l, _ in sel)
                except Exception as e:  # noqa: BLE001
                    problem(f"{label} {d} {cc}z {stream} step {st}: {str(e)[:160]}")
                    continue
                say(f"  [{label}] {d} {cc}z {stream} +{st}h: {len(sel)} msgs {len(blob)/1e6:.2f} MB in {time.time()-t:.1f}s "
                    f"(requests {STATS['req']-before['req']}, 503s {STATS['http503']-before['http503']}, retries {STATS['retries']-before['retries']})")
                try:
                    if st in (24, 168) and cc == "00":
                        show_rows(decode_points(blob, f"{label}/{stream}/{d}/{cc}z"))
                except Exception as e:  # noqa: BLE001
                    problem(f"{label} decode: {type(e).__name__}: {e}")


def gaps() -> None:
    """HEAD the .index/.idx of the +24 h and +168 h file for every cycle 00/12 on every day 2024-11-01..2026-04-30."""
    days = [(np.datetime64("2024-11-01") + np.timedelta64(i, "D")).astype(str).replace("-", "") for i in range(546)]
    srcs = {
        "ecmwf-gcs-oper": lambda d, c, st: f"https://storage.googleapis.com/ecmwf-open-data/{d}/{c}z/ifs/0p25/oper/{d}{c}0000-{st}h-oper-fc.index",
        "gfs-aws-0p25": lambda d, c, st: f"https://noaa-gfs-bdp-pds.s3.amazonaws.com/gfs.{d}/{c}/atmos/gfs.t{c}z.pgrb2.0p25.f{st:03d}.idx",
        "gefs-aws-ctl-0p5": lambda d, c, st: f"https://noaa-gefs-pds.s3.amazonaws.com/gefs.{d}/{c}/atmos/pgrb2ap5/gec00.t{c}z.pgrb2a.0p50.f{st:03d}.idx",
        "gefs-aws-avg-0p5": lambda d, c, st: f"https://noaa-gefs-pds.s3.amazonaws.com/gefs.{d}/{c}/atmos/pgrb2ap5/geavg.t{c}z.pgrb2a.0p50.f{st:03d}.idx",
    }
    def head_ok(url: str) -> bool:
        try:
            get(url, head=True)
            return True
        except urllib.error.HTTPError as e:
            if e.code in (403, 404):
                return False
            raise
    for name, fn in srcs.items():
        t = time.time()
        jobs = [(d, c, st) for d in days for c in ("00", "12") for st in (24, 168)]
        with ThreadPoolExecutor(12) as ex:
            res = list(ex.map(lambda j: (j, head_ok(fn(*j))), jobs))
        miss = [(j, ) for j, ok in res if not ok]
        by = {}
        for (d, c, st), in miss:
            by.setdefault(f"{c}z", []).append(f"{d}+{st}")
        say(f"  {name}: {len(jobs)} checks in {time.time()-t:.0f}s; missing {len(miss)}; " + "; ".join(f"{k}: {len(v)} e.g. {v[:12]}" for k, v in by.items()))


def other_clouds() -> None:
    say("\n================ CANDIDATE 1b: ECMWF open data on GCS and Azure")
    try:
        txt = get("https://storage.googleapis.com/ecmwf-open-data/?delimiter=/&max-keys=50").decode()
        say(f"  GCS ecmwf-open-data: {re.findall(r'<Prefix>([^<]+)</Prefix>', txt)[:12]}")
    except Exception as e:  # noqa: BLE001
        say(f"  GCS ecmwf-open-data: {e}")
    for url in ("https://ai4edataeuwest.blob.core.windows.net/ecmwf?restype=container&comp=list&delimiter=/&maxresults=40",
                "https://ecmwf.blob.core.windows.net/forecasts?restype=container&comp=list&delimiter=/&maxresults=40"):
        try:
            txt = get(url).decode()
            say(f"  Azure {url.split('?')[0]}: {re.findall(r'<Name>([^<]+)</Name>', txt)[:12]}")
        except Exception as e:  # noqa: BLE001
            say(f"  Azure {url.split('?')[0]}: {e}")
    for base in ("https://storage.googleapis.com/ecmwf-open-data", "https://data.ecmwf.int/forecasts"):
        for d in (DATES[0], DATES[3]):
            try:
                txt = get(f"{base}/{d}/00z/ifs/0p25/oper/{d}000000-24h-oper-fc.index", head=True)
                say(f"  {base}/{d}/00z... exists: {txt.get('Content-Length')} B")
            except Exception as e:  # noqa: BLE001
                say(f"  {base}/{d}/00z/ifs/0p25/oper index: {e}")


def dyn() -> None:
    say("\n================ CANDIDATE 2b: dynamical.org Zarr (GEFS / IFS ENS)")
    for url in ("https://dynamical.org/catalog/", "https://dynamical.org/catalog/noaa-gefs-forecast-35-day/", "https://dynamical.org/catalog/ecmwf-ifs-ens-forecast-15-day-0-25-degree/"):
        try:
            t = get(url).decode(errors="replace")
            txt = re.sub(r"<[^>]+>", " ", t)
            hits = sorted(set(re.findall(r"[^.]{0,80}(?:pressure|isobaric|500 ?hPa|700 ?hPa|geopotential|upper-air)[^.]{0,80}", txt, flags=re.I)))[:8]
            say(f"  {url}: {len(t)} chars; archive start/coverage mentions: {re.findall(r'(?:Forecast init time|init_time)[^<]{0,120}', txt)[:2]}; pressure-level mentions: {hits}")
        except Exception as e:  # noqa: BLE001
            say(f"  {url}: {e}")
    import xarray as xr
    for name, url in (("gefs", "https://data.dynamical.org/noaa/gefs/forecast-35-day/latest.zarr"),
                      ("ifs-ens", "https://data.dynamical.org/ecmwf/ifs-ens/forecast-15-day-0-25-degree/latest.zarr")):
        try:
            ds = xr.open_zarr(url, chunks=None)
            say(f"  {name}: dims {dict(ds.sizes)}")
            say(f"    init_time {ds['init_time'].values[0]} .. {ds['init_time'].values[-1]}")
            say(f"    vars: {list(ds.data_vars)}")
            pl = [v for v in ds.data_vars if re.search(r"500|700|850|pressure|geopotential|isobaric|wind_[uv]_(?!10|80|100)", v)]
            say(f"    upper-air-looking vars: {pl}")
        except Exception as e:  # noqa: BLE001
            problem(f"dynamical {name}: {type(e).__name__}: {str(e)[:300]}")


def era5_compare(valids: list[str]) -> None:
    say("\n================ ERA5 700 hPa at verifying times (Earthmover copy)")
    import icechunk
    import xarray as xr
    st = icechunk.s3_storage(bucket="earthmover-icechunk-era5", prefix="icechunkV2", region="us-east-1", anonymous=True)
    sess = icechunk.Repository.open(st).readonly_session("main")
    ds = xr.open_zarr(sess.store, group="pressure/temporal", consolidated=False, chunks=None)
    for v in valids:
        t = np.datetime64(v)
        out = []
        for n, (la, lo) in POINTS.items():
            s = ds.sel(valid_time=t, pressure_level=700, latitude=la, longitude=lo % 360, method="nearest")
            out.append(f"{n}: u={float(s['u']):.2f} v={float(s['v']):.2f} t={float(s['t'])-273.15:.2f}C")
        say(f"  valid {v}: " + " | ".join(out))


def main() -> int:
    mode = sys.argv[1] if len(sys.argv) > 1 else "discover"
    cands = (sys.argv[sys.argv.index("--cands") + 1] if "--cands" in sys.argv else "ecmwf,gefs,gfs,ncei,clouds").split(",")
    say(f"mode={mode} candidates={cands}")
    if mode in ("discover", "scan"):
        if "ecmwf" in cands:
            ecmwf_aws(mode)
        if mode == "discover":
            if "gefs" in cands:
                gefs()
            if "gfs" in cands:
                gfs()
            if "ncei" in cands:
                ncei()
            if "clouds" in cands:
                other_clouds()
    elif mode == "decode":
        H = "https://ecmwf-forecasts.s3.amazonaws.com"
        ecmwf_decode(H, "ecmwf-aws", DATES, ("00", "12"))
    elif mode == "ecmwf-gcs":
        G = "https://storage.googleapis.com/ecmwf-open-data"
        ecmwf_direct(G, "ecmwf-gcs", DATES, ("00", "12"), "oper", (24, 168))
        ecmwf_direct(G, "ecmwf-gcs", DATES[:2], ("00",), "enfo", (24, 168))
        say(f"  STATS {STATS}")
    elif mode == "gaps":
        gaps()
        say(f"  STATS {STATS}")
    elif mode == "ecmwf-aws":
        A = "https://ecmwf-forecasts.s3.amazonaws.com"
        ecmwf_direct(A, "ecmwf-aws", DATES, ("00", "12"), "oper", (24, 168))
        say(f"  STATS {STATS}")
    elif mode == "ecmwf-rate":
        # 7 daily steps x 8 cycles on each host: failure rate and throughput of a realistic pull
        for host, lab in (("https://storage.googleapis.com/ecmwf-open-data", "ecmwf-gcs"), ("https://ecmwf-forecasts.s3.amazonaws.com", "ecmwf-aws")):
            before = dict(STATS); t = time.time()
            ecmwf_direct(host, lab, ["20250115", "20260115"], ("00", "12"), "oper", (24, 48, 72, 96, 120, 144, 168))
            say(f"  {lab}: 28 step-files in {time.time()-t:.0f}s; requests {STATS['req']-before['req']}; 503s {STATS['http503']-before['http503']}; MB {(STATS['bytes']-before['bytes'])/1e6:.1f}")
    elif mode == "era5":
        era5_compare(["2024-11-16T00", "2024-11-22T00", "2025-02-02T00", "2025-02-08T00", "2025-12-16T00", "2025-12-22T00", "2026-03-02T00", "2026-03-08T00"])
    elif mode == "dyn":
        dyn()
    else:
        problem(f"unknown mode {mode}")
    say("\n==== SUMMARY")
    for p in problems:
        say(f"  !! {p}")
    say(f"  {len(problems)} problem(s)")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
