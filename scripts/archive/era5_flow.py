#!/usr/bin/env python3
"""ERA5 crest-level flow at our resort points, labelled with storm type st-1 (spec: docs/storm-type-spec-2026-11-30.md).

    python3 scripts/archive/era5_flow.py <workDir> --truth <truth_daily.parquet> [--winters 2020-2025] [--upload]

Reads Earthmover's anonymous ERA5 copy (s3://earthmover-icechunk-era5/icechunkV2, pressure/temporal and single/temporal; CC BY 4.0;
"ERA5, Copernicus Climate Change Service, via Earthmover") at the nearest 0.25 degree cell to each resort's `latlon`, else `nws`
point (same rule as era5_probe.py), u / v / t at 700 and 850 hPa at the synoptic instants 00, 06, 12, 18 UTC, 1 Nov to 30 Apr of
each winter. Writes (and with --upload puts in R2):
  era5/flow/instants/winter=YYYY.parquet   resort_id, valid_time (UTC), u700, v700, t700, u850, v850, t850 (degC), tp_pm3h_mm,
                                           cell_lat, cell_lon, source, parser_version
  era5/flow/daily/st-1.parquet             one row per resort x local day (spec 4 columns, plus region, winter, the _12h and _pw variants)
The labelling is storm_type.label_day(), the one function the live archive will also use. Prints label frequencies only: no outcome is
related to a label here. The thermal split (T700 median on SNOTEL wet days of the hist winters 2020-21 to 2023-24) is the only place
observations are read, and only to take that median.

Loud failures (exit non-zero): a cell more than 0.2 degrees from its resort, wind speed outside 0-120 m/s, more than 1 % of
resort-days without four instants, a region without a split, a winter that did not read in full. Nothing is uploaded on failure.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "model"))
import storm_type as st  # noqa: E402

BUCKET, PREFIX, REGION = "earthmover-icechunk-era5", "icechunkV2", "us-east-1"
SOURCE, PARSER_VERSION = "era5-earthmover", "era5-flow-1"
LEVELS = (700, 850)
SPLIT_MIN_DAYS = 100


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def resort_points() -> list[dict]:
    meta = json.loads((ROOT / "src/data/resorts.json").read_text())["resorts"]
    point = lambda r: r.get("latlon") or r.get("nws")  # noqa: E731
    missing = [r["id"] for r in meta if not point(r)]
    if missing:
        raise SystemExit(f"resorts without coordinates: {missing}")
    return [{"id": r["id"], "lat": float(point(r)[0]), "lon": float(point(r)[1]), "tz": r["tz"], "region": r["region"]} for r in meta]


def retry(fn, tries: int = 3):
    for i in range(tries):
        try:
            return fn()
        except Exception as e:  # noqa: BLE001 - network reads; the last failure is raised
            if i == tries - 1:
                raise
            log(f"  retry after {type(e).__name__}: {e}")
            time.sleep(10 * (i + 1))


def open_groups():
    import icechunk
    import xarray as xr
    storage = icechunk.s3_storage(bucket=BUCKET, prefix=PREFIX, region=REGION, anonymous=True)
    session = icechunk.Repository.open(storage).readonly_session("main")
    return {g: xr.open_zarr(session.store, group=f"{g}/temporal", consolidated=False, chunks=None) for g in ("pressure", "single")}


def read_winter(ds: dict, w: int, resorts: list[dict]) -> tuple[np.ndarray, dict, tuple]:
    """6-hourly instants from 30 Oct of w to 02 May of w+1 (UTC), at every resort. -> (times, arrays {name: (nt, nres)}, (cell_lat, cell_lon))."""
    import xarray as xr
    a, b = np.datetime64(f"{w}-10-30T00"), np.datetime64(f"{w + 1}-05-02T00")
    lat = xr.DataArray([r["lat"] for r in resorts], dims="resort")
    lon = xr.DataArray([r["lon"] % 360 for r in resorts], dims="resort")
    pick = lambda da: da.sel(latitude=lat, longitude=lon, method="nearest")  # noqa: E731
    edges = list(np.arange(a, b, np.timedelta64(30, "D"))) + [b]
    pieces = {k: [] for k in ("u", "v", "t")}
    times, tp_h, tp_t, cell = [], [], [], None
    for lo, hi in zip(edges[:-1], edges[1:]):
        end = hi if hi == edges[-1] else hi - np.timedelta64(1, "h")      # pieces do not overlap; the last one includes the final instant
        for var in pieces:
            def get(var=var, lo=lo, end=end):
                da = ds["pressure"][var].sel(valid_time=slice(lo, end)).sel(pressure_level=list(LEVELS))
                da = pick(da)
                da = da.isel(valid_time=(da.valid_time.dt.hour % 6 == 0).values).transpose("valid_time", "pressure_level", "resort").load()
                return da
            da = retry(get)
            pieces[var].append(da.values.astype(float))
            if var == "u":
                times.append(da.valid_time.values)
                if cell is None:
                    cell = (da.latitude.values.astype(float), ((da.longitude.values.astype(float) + 180) % 360) - 180)

        def get_tp(lo=lo, end=end):
            return pick(ds["single"]["tp"].sel(valid_time=slice(lo, end))).load()
        da = retry(get_tp)
        tp_h.append(da.values.astype(float) * 1000.0)       # m of water in the hour ending at valid_time -> mm
        tp_t.append(da.valid_time.values)
    T = np.concatenate(times)
    if not np.array_equal(T, np.arange(T[0], T[-1] + np.timedelta64(6, "h"), np.timedelta64(6, "h"))):
        raise SystemExit(f"winter {w}: the 6-hourly time axis has gaps or repeats")
    arr = {}
    for k in ("u", "v", "t"):
        x = np.concatenate(pieces[k])                          # (nt, 2, nres)
        for i, lev in enumerate(LEVELS):
            arr[f"{k}{lev}"] = x[:, i, :] - (273.15 if k == "t" else 0.0)
    TH = np.concatenate(tp_t)
    TP = np.clip(np.concatenate(tp_h), 0, None)               # ERA5 accumulations carry tiny negative round-off
    if not np.array_equal(TH, np.arange(TH[0], TH[-1] + np.timedelta64(1, "h"), np.timedelta64(1, "h"))):
        raise SystemExit(f"winter {w}: hourly precipitation axis has gaps or repeats")
    # precipitation around each instant: the six hourly accumulations ending at t-2 .. t+3 h (they cover t-3 h to t+3 h)
    hi_ = ((T - TH[0]) / np.timedelta64(1, "h")).astype(int)
    pm = np.full((len(T), TP.shape[1]), np.nan)
    ok = (hi_ - 2 >= 0) & (hi_ + 3 < len(TH))
    cs = np.vstack([np.zeros((1, TP.shape[1])), np.cumsum(TP, axis=0)])
    pm[ok] = cs[hi_[ok] + 4] - cs[hi_[ok] - 2]
    arr["tp"] = pm
    return T, arr, cell


def check_winter(w: int, resorts: list[dict], arr: dict, cell: tuple) -> None:
    lat = np.array([r["lat"] for r in resorts]); lon = np.array([r["lon"] for r in resorts])
    dlat = np.abs(cell[0] - lat); dlon = np.abs(((cell[1] - lon) + 180) % 360 - 180)
    if dlat.max() > 0.2 or dlon.max() > 0.2:
        bad = [resorts[j]["id"] for j in np.where((dlat > 0.2) | (dlon > 0.2))[0]]
        raise SystemExit(f"winter {w}: a grid cell is more than 0.2 degrees from its resort: {bad[:5]}")
    for lev in LEVELS:
        s = np.hypot(arr[f"u{lev}"], arr[f"v{lev}"])
        if np.nanmin(s) < 0 or np.nanmax(s) >= 120:
            raise SystemExit(f"winter {w}: {lev} hPa wind speed outside 0-120 m/s ({np.nanmin(s):.1f}..{np.nanmax(s):.1f})")
    for k, (lo, hi) in {"t700": (-50, 30), "t850": (-55, 35)}.items():
        if np.nanmin(arr[k]) < lo or np.nanmax(arr[k]) > hi:
            raise SystemExit(f"winter {w}: {k} outside {lo}..{hi} C ({np.nanmin(arr[k]):.1f}..{np.nanmax(arr[k]):.1f})")


def build_daily_winter(T: np.ndarray, arr: dict, resorts: list[dict], w: int) -> pd.DataFrame:
    """Labels for every resort x local day 1 Nov w .. 30 Apr w+1 from the 6-hourly arrays. Shared by the real build and the tests."""
    frames, grids = [], {}
    t_ns = T.astype("datetime64[ns]")
    for j, r in enumerate(resorts):
        if r["tz"] not in grids:
            grids[r["tz"]] = st.grid_instants(f"{w}-11-01", f"{w + 1}-04-30", r["tz"])
        dates, times = grids[r["tz"]]
        pos = ((times - t_ns[0]) / np.timedelta64(6, "h")).astype(int)
        valid = (pos >= 0) & (pos < len(T))
        posc = np.clip(pos, 0, len(T) - 1)
        valid &= t_ns[posc] == times
        g = lambda name: np.where(valid, arr[name][posc, j], np.nan)  # noqa: E731
        u7, v7, t7, t8, tp = g("u700"), g("v700"), g("t700"), g("t850"), g("tp")
        hours = pd.DatetimeIndex(times.ravel()).hour.to_numpy().reshape(times.shape)
        use12 = hours % 12 == 0
        main, h12, pw = st.label_day(u7, v7), st.label_day(u7, v7, use=use12), st.label_day(u7, v7, w=tp)

        def mean_if_all(x, use=None):
            use = np.ones(x.shape, bool) if use is None else use
            ok = np.all(np.isfinite(x) | ~use, axis=1)
            return np.where(ok, np.where(use, x, 0.0).sum(1) / use.sum(1), np.nan)
        d = pd.DataFrame({"resort_id": r["id"], "region": r["region"], "local_date": dates, "winter": w,
                          "n_inst": main["n"], "U": main["U"], "V": main["V"], "S": main["S"], "R": main["R"], "D": main["D"],
                          "cls": main["cls"], "speed_bin": main["speed_bin"], "t700": mean_if_all(t7), "t850": mean_if_all(t8)})
        for tag, o in (("12h", h12), ("pw", pw)):
            for k in ("U", "V", "S", "R", "D", "cls", "speed_bin"):
                d[f"{k}_{tag}"] = o[k]
            if tag == "12h":
                d["n_inst_12h"] = o["n"]
                d["t700_12h"] = mean_if_all(t7, use12)
        frames.append(d)
    return pd.concat(frames, ignore_index=True)


def wet_days(truth: str) -> pd.DataFrame:
    """SNOTEL / BC ASWS wet days (liquid gain >= 2.5 mm, strict mid-tier station pairs) of the hist winters 2020-21 .. 2023-24, from
    verify's truth_daily.parquet (pairs.parquet holds no hist-winter rows: it only has days some forecast covers)."""
    import duckdb
    return duckdb.connect().execute(f"""SELECT DISTINCT resort_id, CAST(local_date AS DATE) AS local_date
        FROM read_parquet('{truth}') WHERE obs IS NOT NULL AND obs >= 2.5
          AND local_date >= DATE '2020-11-01' AND local_date <= DATE '2024-04-30'""").df()


def census(truth: str) -> None:
    """Counts only: resort-days with truth, and wet days, per winter."""
    import duckdb
    d = duckdb.connect().execute(f"""SELECT winter, count(*) AS resort_days, count(*) FILTER (WHERE obs >= 2.5) AS wet_days,
        min(local_date) AS first, max(local_date) AS last FROM read_parquet('{truth}') WHERE obs IS NOT NULL GROUP BY ALL ORDER BY ALL""").df()
    print("truth_daily census:\n" + d.to_string(index=False))


def thermal_splits(daily: pd.DataFrame, wet: pd.DataFrame) -> tuple[dict, float, dict]:
    """Per-region split: median T700 on SNOTEL wet days of the hist winters; a region with < 100 such days uses the all-region median."""
    w = wet.assign(local_date=pd.to_datetime(wet["local_date"]))
    j = daily.merge(w, on=["resort_id", "local_date"])
    j = j[np.isfinite(j["t700"])]
    if len(j) == 0:
        raise SystemExit("no SNOTEL wet day of the hist winters joins an ERA5 T700: the thermal split cannot be built")
    overall = float(j["t700"].median())
    splits, counts = {}, {}
    for reg in sorted(daily["region"].unique()):
        x = j[j["region"] == reg]["t700"]
        counts[reg] = int(len(x))
        splits[reg] = float(x.median()) if len(x) >= SPLIT_MIN_DAYS else overall
    return splits, overall, counts


def apply_thermal(daily: pd.DataFrame, splits: dict) -> pd.DataFrame:
    d = daily.copy()
    d["thermal_split_c"] = d["region"].map(splits)
    d["thermal"] = st.thermal_of(d["t700"].to_numpy(), d["thermal_split_c"].to_numpy())
    d["thermal_12h"] = st.thermal_of(d["t700_12h"].to_numpy(), d["thermal_split_c"].to_numpy())
    d["storm_type"] = st.storm_type_of(d["cls"], d["thermal"])
    d["storm_type_12h"] = st.storm_type_of(d["cls_12h"], d["thermal_12h"])
    d["storm_type_pw"] = st.storm_type_of(d["cls_pw"], d["thermal"])
    d["label_version"] = st.LABEL_VERSION
    return d


def check_daily(d: pd.DataFrame) -> float:
    bad = float((d["n_inst"] != 4).mean())
    if bad > 0.01:
        raise SystemExit(f"{bad:.2%} of resort-days lack four instants (limit 1%)")
    return bad


def write_parquet(df: pd.DataFrame, path: Path) -> None:
    import duckdb
    path.parent.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect()
    con.register("d", df)
    con.execute(f"COPY d TO '{path}' (FORMAT parquet, COMPRESSION zstd)")


def s3_put(local: Path, key: str) -> None:
    endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
    r = subprocess.run(["aws", "s3", "cp", str(local), f"s3://{os.environ['R2_BUCKET']}/{key}", "--endpoint-url", endpoint, "--only-show-errors"],
                       capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(f"upload of {key} failed: {r.stderr[-300:]}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("work")
    ap.add_argument("--truth", required=True, help="verify's truth_daily.parquet (for the thermal split only)")
    ap.add_argument("--winters", default="2020-2025", help="first-last winter start years; the upload needs all six")
    ap.add_argument("--upload", action="store_true")
    a = ap.parse_args()
    w0, w1 = map(int, a.winters.split("-"))
    if a.upload and (w0, w1) != (2020, 2025):
        raise SystemExit("--upload needs all six winters (2020-2025)")
    work = Path(a.work)
    resorts = resort_points()
    wet = wet_days(a.truth)
    print(f"{len(resorts)} resorts; truth_daily sha256 {st.sha256_of(a.truth)}; SNOTEL/BC wet days (obs >= 2.5 mm, strict mid-tier, hist winters 2020-21..2023-24): {len(wet)} resort-days")
    census(a.truth)
    if len(wet) == 0:
        raise SystemExit("truth_daily has no wet day in the hist winters: thermal split cannot be built (nothing was read from ERA5)")
    t = time.time()
    ds = retry(open_groups)
    log(f"opened ERA5 anonymously in {time.time() - t:.1f} s")
    daily_parts, inst_files = [], []
    for w in range(w0, w1 + 1):
        t = time.time()
        T, arr, cell = read_winter(ds, w, resorts)
        check_winter(w, resorts, arr, cell)
        daily_parts.append(build_daily_winter(T, arr, resorts, w))
        n = len(T)
        inst = pd.DataFrame({
            "resort_id": np.tile([r["id"] for r in resorts], n), "valid_time": np.repeat(T.astype("datetime64[ns]"), len(resorts)),
            **{k: np.round(arr[k].ravel(), 3) for k in ("u700", "v700", "t700", "u850", "v850", "t850")},
            "tp_pm3h_mm": np.round(arr["tp"].ravel(), 4), "cell_lat": np.tile(cell[0], n), "cell_lon": np.tile(cell[1], n),
            "source": SOURCE, "parser_version": PARSER_VERSION})
        p = work / "era5/flow/instants" / f"winter={w}.parquet"
        write_parquet(inst, p)
        inst_files.append(p)
        log(f"  winter {w}-{(w + 1) % 100:02d}: {n} instants x {len(resorts)} resorts read and checked in {time.time() - t:.0f} s; "
            f"700 hPa speed mean {float(np.nanmean(np.hypot(arr['u700'], arr['v700']))):.1f} m/s, NaN {int(np.isnan(arr['u700']).sum())}")
    daily = pd.concat(daily_parts, ignore_index=True)
    bad = check_daily(daily)
    splits, overall, counts = thermal_splits(daily, wet)
    daily = apply_thermal(daily, splits)
    out = work / "era5/flow/daily/st-1.parquet"
    write_parquet(daily.assign(local_date=daily["local_date"].dt.date), out)
    n = len(daily)
    print(f"\nst-1 labels: {n} resort-days ({len(resorts)} resorts x {w1 - w0 + 1} winters x Nov-Apr); resort-days without four instants: {bad:.3%}; "
          f"label missing: {float(daily['storm_type'].isna().mean()):.3%}")
    print("thermal split T700 (C) by region (wet days used): " + "; ".join(
        f"{r} {splits[r]:+.1f} ({counts[r]}{'' if counts[r] >= SPLIT_MIN_DAYS else ', all-region median used'})" for r in splits) + f"; all-region {overall:+.1f}")
    for col, name in (("cls", "class"), ("thermal", "thermal"), ("speed_bin", "speed bin"), ("cls_12h", "class (12h variant)"), ("cls_pw", "class (precip-weighted variant)")):
        f = daily[col].value_counts(normalize=True)
        print(f"{name} frequency: " + ", ".join(f"{k} {v:.1%}" for k, v in f.items()))
    f = daily["storm_type"].value_counts(normalize=True)
    print("storm type frequency (12 types): " + ", ".join(f"{k} {v:.1%}" for k, v in f.items()))
    if a.upload:
        for p in inst_files:
            s3_put(p, f"era5/flow/instants/{p.name}")
        s3_put(out, "era5/flow/daily/st-1.parquet")
        sha = st.sha256_of(str(out))
        print(f"uploaded: era5/flow/instants/winter=2020..2025.parquet and era5/flow/daily/st-1.parquet (sha256 {sha}, {out.stat().st_size:,} bytes)")
    else:
        print(f"not uploaded (no --upload). st-1.parquet sha256 {st.sha256_of(str(out))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
