#!/usr/bin/env python3
"""HRRR forecasts at the wind development track's stations (scripts/wind/dev-track.json, forecasts.to_pull). NBM is parked
there: no run of it is pulled (the reading code for it stays for when NBM 5.0 has a winter to fit on).
Forecasts only: it reads no observation and computes no score, and prints no forecast value.

    python3 scripts/archive/wind_dev_pull.py <workDir> sample [--date YYYY-MM-DD]        no bucket: one run, counts and timing
    python3 scripts/archive/wind_dev_pull.py <workDir> pull --winter 2021-22|...|all
    python3 scripts/archive/wind_dev_pull.py <workDir> week                              this winter's new runs, open stations

pull and week run from main only and write ONLY under wind/dev/ in the private bucket:
    wind/dev/forecast/model=<m>/month=<yyyy-mm>/<runId>.parquet   one row per station, run and instant, as issued
    wind/dev/done/<model>-<yyyymmddhh>-<stations hash>.json       written after its rows; the stations and hours it covers
    wind/dev/gap/<model>-<yyyymmddhh>-<run>.json                  a run the source has no file for (still asked again)
A run is taken only for the stations and hours no marker covers. Each month uploads as it finishes, so a stopped job is
dispatched again (a month cut off between upload and marker is fetched again; the reader keeps one row per key).
Every station and every grid cell passes dev_guard.allowed() before it is stored or counted. A missing hour is a gap in the
marker: no row, never zero, never another run's value. A missing value in a field is null, never zero.

Columns: speeds in km/h, directions in degrees FROM (earth-relative), heights in m above sea level. gust_5x5_kmh is the 25
cells around the station's cell, south to north and west to east inside each row (index 12 is the station's own cell).
HRRR forecast hours are 18 to 30: the design says 20 to 30, and 18 and 19 are added because the three Vermont stations'
lift day starts at 12z/13z."""
from __future__ import annotations

import hashlib
import json
import math
import os
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "wind"))
sys.path.insert(0, str(HERE.parent / "issued"))
import dev_guard as guard  # noqa: E402
import on_main  # noqa: E402
from r2 import Store  # noqa: E402

STATIONS_FILE = HERE.parent / "wind" / "dev-stations.json"
TRACK_FILE = HERE.parent / "wind" / "dev-track.json"
PREFIX = "wind/dev/"
PARSER_VERSION = "wind-dev-1"
UTC = timezone.utc
CYCLE = 18
PULLED = ("hrrr",)
HOURS = {"hrrr": tuple(range(18, 31)), "nbm": (21, 24, 27, 45, 48, 51, 69, 72, 75)}
WINTERS = ("2021-22", "2022-23", "2023-24", "2024-25", "2025-26")
NBM_WINTERS = WINTERS[3:]
WEEK_FROM = datetime(2026, 12, 23, CYCLE, tzinfo=UTC)   # its lead 1 is 24 December, this winter's first counted day
READY_AFTER = timedelta(hours=36)                      # a run is taken once all its hours are surely published
LEVELS = (850, 700, 500)
HRRR_NX = 1799
CELL_M = 3000.0
BOUNDS = {"speed": (0.0, 450.0), "height": (-500.0, 8000.0)}
TIME_LIMIT_S = 165 * 60
WORKERS = 8


class DevStore(Store):
    """The bucket, with the one write rule of the development track: nothing outside wind/dev/."""

    def put_new(self, key: str, src: Path) -> None:
        if not key.startswith(PREFIX) or ".." in key:
            raise SystemExit(f"REFUSED: the development track writes only under {PREFIX}, not {key}")
        super().put_new(key, src)


def lock_check(now: datetime) -> int:
    """The guard is asked for every locked station as of now (at the earliest the lock's first day) and must refuse all of
    them: a lock that lets one through stops the run."""
    when = max(now, guard.LOCK_FROM)
    locked = guard.locked_stations()
    open_ = [name for s in locked for name in (s["id"], "nws:" + s["id"], "iem:" + s["id"])
             if guard.allowed(name, s["lat"], s["lon"], when)]
    open_ += [s["id"] for s in locked if guard.allowed("cell", s["lat"] + 0.01, s["lon"], when)]
    if open_ or not locked:
        raise SystemExit(f"REFUSED: the lock is not working; let through: {', '.join(open_) or 'no locked station is listed'}")
    return len(locked)


def stations() -> dict[str, dict]:
    if not STATIONS_FILE.exists():
        raise SystemExit("REFUSED: scripts/wind/dev-stations.json is not here (scripts/wind/dev_stations.py makes it)")
    return json.loads(STATIONS_FILE.read_text())


def source_this_winter() -> dict[str, str]:
    """station -> the Iowa loader it is read from this winter (dev-track.json, readings.source_this_winter). Every other
    station is read from the nws feed."""
    rule = json.loads(TRACK_FILE.read_text())["readings"]["source_this_winter"]
    return {s: model for model in ("iem-hads", "iem-rwis") for s in rule[model]}


def open_stations(all_: dict, now: datetime) -> dict:
    """This winter's stations: the past pool still collected (by the nws feed, or listed in source_this_winter) and the
    ski-area ones, minus everything the guard refuses now."""
    listed = source_this_winter()
    return {s: m for s, m in all_.items() if (m["live_nws"] or s in listed) and guard.allowed(s, m["lat"], m["lon"], now)}


def winter_runs(model: str, winter: str) -> list[datetime]:
    """The past test's run dates: 31 October to 29 April (NBM from 29 October, its lead 3)."""
    if winter not in (NBM_WINTERS if model == "nbm" else WINTERS):
        raise SystemExit(f"REFUSED: no {model} runs are asked for winter {winter}")
    year = int(winter[:4])
    d = datetime(year, 10, 29 if model == "nbm" else 31, CYCLE, tzinfo=UTC)
    out = []
    while d <= datetime(year + 1, 4, 29, CYCLE, tzinfo=UTC):
        out.append(d)
        d += timedelta(days=1)
    return out


def week_runs(now: datetime) -> list[datetime]:
    d, out = WEEK_FROM, []
    while d + READY_AFTER <= now:
        out.append(d)
        d += timedelta(days=1)
    return out


# ---------------------------------------------------------------- what is already held
def known_gaps(store: Store, work: Path, model: str) -> set[datetime]:
    """Runs on record as having no file at all at the source. Recorded so a later score can tell a source gap from a run
    never pulled; the pull still asks for them again."""
    return {datetime.strptime(k.split("/")[-1].split("-")[1], "%Y%m%d%H").replace(tzinfo=UTC)
            for k in store.list(f"{PREFIX}gap/{model}-")}


def marker_key(model: str, cycle: datetime, ids) -> str:
    tag = hashlib.sha256(json.dumps(sorted(ids)).encode()).hexdigest()[:8]
    return f"{PREFIX}done/{model}-{cycle:%Y%m%d%H}-{tag}.json"


def held(store: Store, work: Path, model: str) -> dict[datetime, dict[str, set]]:
    """run -> station -> the hours a marker covers."""
    keys = [k for k in store.list(f"{PREFIX}done/{model}-") if k.endswith(".json")]
    out: dict[datetime, dict[str, set]] = {}
    if not keys:
        return out
    import past_winter
    for key, f in past_winter.fetch(store, keys, work / "markers").items():
        m = json.loads(f.read_text())
        at = out.setdefault(datetime.strptime(m["cycle"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC), {})
        for s in m["stations"]:
            at.setdefault(s, set()).update(m["hours"])
    return out


def missing_stations(have: dict[str, set], model: str, ids) -> list[str]:
    return [s for s in ids if not set(HOURS[model]) <= have.get(s, set())]


# ---------------------------------------------------------------- the source files
def wanted_lines(model: str) -> list[tuple[str, str]]:
    if model == "nbm":
        return [("GUST", "10 m above ground")]
    return ([("GUST", "surface"), ("UGRD", "80 m above ground"), ("VGRD", "80 m above ground")]
            + [(v, f"{p} mb") for p in LEVELS for v in ("UGRD", "VGRD", "HGT")])


def pick(idx: list[dict], model: str, lead: int) -> list[dict]:
    """Exactly one deterministic line per wanted field, in file order. Anything else is a changed inventory: stop."""
    out = []
    for var, level in wanted_lines(model):
        hit = [e for e in idx if (e["var"], e["level"], e["fcst"]) == (var, level, f"{lead} hour fcst") and not e["extra"]]
        if len(hit) != 1:
            raise RuntimeError(f"{model} f{lead:03d}: {len(hit)} lines for {var} {level}; the inventory format may have changed")
        out.append(hit[0])
    return sorted(out, key=lambda e: e["start"])


def spans(entries: list[dict]) -> list[list[dict]]:
    """Adjacent messages share one request."""
    out: list[list[dict]] = []
    for e in entries:
        if out and out[-1][-1]["end"] is not None and out[-1][-1]["end"] + 1 == e["start"]:
            out[-1].append(e)
        else:
            out.append([e])
    return out


class Source:
    """The real NOAA buckets. Tests stand in another object with the same three methods."""

    def __init__(self):
        self.bytes = 0

    def urls(self, model: str, cycle: datetime) -> dict[int, str]:
        import nbm
        import station_gust as sg
        if model == "hrrr":
            return {h: sg.hrrr_url(cycle, h) for h in HOURS["hrrr"]}
        listing = nbm.list_leads(cycle)
        return {h: f"{nbm.BUCKET_URL}/{listing[h]}" for h in HOURS["nbm"] if h in listing}

    def messages(self, model: str, url: str, lead: int) -> dict[tuple[str, str], object] | None:
        """(var, level) -> the whole field, or None when the source does not have that hour's file (404)."""
        import urllib.error
        import numpy as np
        from regional_eps import grib_messages
        from upper_air import get_range, http, parse_noaa_idx
        try:
            text = http(url + ".idx").decode()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        self.bytes += len(text)
        out = {}
        for group in spans(pick(parse_noaa_idx(text), model, lead)):
            raw = get_range(url, group[0]["start"], group[-1]["end"])
            self.bytes += len(raw)
            values = [np.asarray(v, dtype=float) for _, v in grib_messages(raw)]
            if len(values) != len(group):
                raise RuntimeError(f"{url}: {len(values)} messages for {len(group)} index lines")
            out.update({(e["var"], e["level"]): v for e, v in zip(group, values)})
        return out

    def grid(self, model: str, url: str, lead: int) -> tuple[object, object, object]:
        """(lat, lon, model ground height or None) of the file."""
        import station_gust as sg
        from upper_air import get_range, grid_from, http, parse_noaa_idx
        idx = parse_noaa_idx(http(url + ".idx").decode())
        var, level = wanted_lines(model)[0]
        first = [e for e in idx if (e["var"], e["level"], e["fcst"]) == (var, level, f"{lead} hour fcst") and not e["extra"]]
        raw = get_range(url, first[0]["start"], first[0]["end"])
        lat, lon = grid_from(raw)
        ground = None
        if model == "hrrr":
            hit = [e for e in idx if (e["var"], e["level"]) == ("HGT", "surface")]
            if len(hit) != 1:
                raise RuntimeError(f"{url}: no single surface height line")
            ground = sg.field("hrrr", (url, (hit[0]["start"], hit[0]["end"])))
        return lat, lon, ground


# ---------------------------------------------------------------- where the stations are on the grid
def locate_cells(model: str, lat, lon, ground, wanted: dict) -> dict:
    """station -> its cell, the cells around it (HRRR: 5 x 5) and which of those the guard closes from LOCK_FROM on."""
    import numpy as np
    from upper_air import nearest
    lon = np.where(lon > 180, lon - 360, lon)
    pts = nearest(lat, lon, [{"id": s, "latlon": [m["lat"], m["lon"]]} for s, m in wanted.items()], 3.0)
    lacking = [s for s in wanted if s not in pts]
    if lacking:
        raise RuntimeError(f"{model}: no grid point within 3 km of {', '.join(lacking)}")
    lockpts = nearest(lat, lon, [{"id": s["id"], "latlon": [s["lat"], s["lon"]]} for s in guard.locked_stations()], 3.0)
    lock_cells = {c for c, _, _ in lockpts.values()}
    out = {}
    for s, (cell, clat, clon) in pts.items():
        around = []
        if model == "hrrr":
            around = [cell + dj * HRRR_NX + di for dj in range(-2, 3) for di in range(-2, 3)]
            if min(around) < 0 or max(around) >= len(lat):
                raise RuntimeError(f"{s}: its 5 x 5 box leaves the grid")
            for k in (around[7], around[11], around[13], around[17]):   # the four direct neighbours
                d = guard.km(clat, clon, float(lat[k]), float(lon[k])) * 1000
                if not 0.85 * CELL_M <= d <= 1.15 * CELL_M:
                    raise RuntimeError(f"{s}: a neighbour cell is {d:.0f} m away; the grid order is not as expected")
        closed = [c in lock_cells or not guard.allowed("cell", float(lat[c]), float(lon[c]), guard.LOCK_FROM)
                  for c in (around or [cell])]
        out[s] = {"cell": cell, "lat": round(clat, 5), "lon": round(clon, 5), "around": around, "closed": closed,
                  "ground": None if ground is None else round(float(ground[cell]), 1)}
    return out


# ---------------------------------------------------------------- rows
def speed_dir(u: float, v: float, lon: float) -> tuple[float | None, float | None]:
    from upper_air import HRRR_LOV, HRRR_ROTCON
    if not (math.isfinite(u) and math.isfinite(v)) or abs(u) > 1e19 or abs(v) > 1e19:
        return None, None
    a = math.radians(HRRR_ROTCON * (lon - HRRR_LOV))   # grid-relative -> earth-relative
    ue, ve = math.cos(a) * u + math.sin(a) * v, -math.sin(a) * u + math.cos(a) * v
    speed = math.hypot(ue, ve) * 3.6
    return speed, (math.degrees(math.atan2(-ue, -ve)) % 360 if speed else None)


def bounded(x, what: str, where: str) -> float | None:
    if x is None or not math.isfinite(x) or abs(x) > 1e19:
        return None
    lo, hi = BOUNDS[what]
    if not lo <= x <= hi:
        raise RuntimeError(f"implausible {what} at {where}: not archived")
    return round(x, 2)


def rows_for(model: str, cycle: datetime, lead: int, fields: dict, at: dict, wanted: dict, fetched_at: str, run_id: str):
    """-> (rows, stations refused by the guard at this instant, [station@hour with a null])."""
    t = cycle + timedelta(hours=lead)
    iso = lambda x: x.strftime("%Y-%m-%dT%H:%M:%SZ")
    rows, refused, holes = [], 0, []
    gust = fields[("GUST", "surface" if model == "hrrr" else "10 m above ground")]
    for s, m in wanted.items():
        if not guard.allowed(s, m["lat"], m["lon"], t):
            refused += 1
            continue
        g = at[s]
        where = f"{s} f{lead:03d}"
        shut = [c and t >= guard.LOCK_FROM for c in g["closed"]]
        cells = g["around"] or [g["cell"]]
        box = [None if shut[k] else bounded(float(gust[c]) * 3.6, "speed", where) for k, c in enumerate(cells)]
        own = box[len(box) // 2]
        row = {"source": "wind-dev", "kind": "forecast", "model": model, "resort_id": None, "tier": None, "station_id": s,
               "lat": m["lat"], "lon": m["lon"], "elevation_m": m["elev_m"], "cell_lat": g["lat"], "cell_lon": g["lon"],
               "model_ground_m": g["ground"], "issued_at": iso(cycle), "valid_start": iso(t), "valid_end": iso(t),
               "lead_h": lead, "period_label": "instant", "gust_kmh": own, "gust_3x3_max_kmh": None,
               "gust_5x5_max_kmh": None, "gust_5x5_kmh": None, "wind80_kmh": None, "wind80_dir": None,
               **{k: None for p in LEVELS for k in (f"wind{p}_kmh", f"wind{p}_dir", f"height{p}_m")},
               "fetched_at": fetched_at, "run_id": run_id, "parser_version": PARSER_VERSION}
        if model == "hrrr":
            inner = [box[5 * j + i] for j in (1, 2, 3) for i in (1, 2, 3)]
            row["gust_5x5_kmh"] = box
            row["gust_3x3_max_kmh"] = None if None in inner else max(inner)   # a partial box is no maximum
            row["gust_5x5_max_kmh"] = None if None in box else max(box)
            levels = [("wind80", "80 m above ground")] + [(f"wind{p}", f"{p} mb") for p in LEVELS]
            for name, level in levels:
                sp, di = speed_dir(float(fields[("UGRD", level)][g["cell"]]), float(fields[("VGRD", level)][g["cell"]]), g["lon"])
                row[f"{name}_kmh"] = None if shut[len(shut) // 2] else bounded(sp, "speed", where)
                row[f"{name}_dir"] = None if di is None or row[f"{name}_kmh"] is None else round(di, 1)
            for p in LEVELS:
                row[f"height{p}_m"] = bounded(float(fields[("HGT", f"{p} mb")][g["cell"]]), "height", where)
        if own is None or (model == "hrrr" and (row["wind80_kmh"] is None or any(row[f"height{p}_m"] is None for p in LEVELS))):
            holes.append(f"{s}@f{lead:03d}")
        rows.append(row)
    return rows, refused, holes


TYPES = {"source": "VARCHAR", "kind": "VARCHAR", "model": "VARCHAR", "resort_id": "VARCHAR", "tier": "VARCHAR",
         "station_id": "VARCHAR", "lat": "DOUBLE", "lon": "DOUBLE", "elevation_m": "INTEGER", "cell_lat": "DOUBLE",
         "cell_lon": "DOUBLE", "model_ground_m": "DOUBLE", "issued_at": "TIMESTAMPTZ", "valid_start": "TIMESTAMPTZ",
         "valid_end": "TIMESTAMPTZ", "lead_h": "SMALLINT", "period_label": "VARCHAR", "gust_kmh": "DOUBLE",
         "gust_3x3_max_kmh": "DOUBLE", "gust_5x5_max_kmh": "DOUBLE", "gust_5x5_kmh": "DOUBLE[]", "wind80_kmh": "DOUBLE",
         "wind80_dir": "DOUBLE",
         **{k: "DOUBLE" for p in LEVELS for k in (f"wind{p}_kmh", f"wind{p}_dir", f"height{p}_m")},
         "fetched_at": "TIMESTAMPTZ", "run_id": "VARCHAR", "parser_version": "VARCHAR"}


def write_parquet(rows: list[dict], target: Path) -> None:
    import duckdb
    target.parent.mkdir(parents=True, exist_ok=True)
    raw = target.with_suffix(".ndjson")
    with raw.open("w") as f:
        for r in rows:
            f.write(json.dumps(r, allow_nan=False) + "\n")
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    cols = "{" + ", ".join(f"'{k}': '{v}'" for k, v in TYPES.items()) + "}"
    con.execute(f"COPY (SELECT * FROM read_json('{raw}', format='newline_delimited', columns={cols}) "
                f"ORDER BY station_id, issued_at, valid_end) TO '{target}' (FORMAT parquet, COMPRESSION zstd)")
    back = con.execute(f"SELECT count(*) FROM read_parquet('{target}')").fetchone()[0]
    raw.unlink()
    if back != len(rows):
        raise RuntimeError(f"wrote {back} rows, expected {len(rows)}")


# ---------------------------------------------------------------- one run, then a month at a time
def one_run(source, model: str, cycle: datetime, wanted: dict, grids: dict, fetched_at: str, run_id: str) -> dict:
    urls = source.urls(model, cycle)

    def hour(lead):
        url = urls.get(lead)
        return lead, None if url is None else source.messages(model, url, lead)

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        got = dict(pool.map(hour, HOURS[model]))
    present = [h for h in HOURS[model] if got[h] is not None]
    rows, refused, holes = [], 0, []
    if present:
        key = (model, f"{cycle:%Y-%m}", tuple(sorted(wanted)))   # the grid is read again each month
        if key not in grids:
            lat, lon, ground = source.grid(model, urls[present[0]], present[0])
            grids[key] = locate_cells(model, lat, lon, ground, wanted)
        for h in present:
            r, n, x = rows_for(model, cycle, h, got[h], grids[key], wanted, fetched_at, run_id)
            rows, refused, holes = rows + r, refused + n, holes + x
    return {"rows": rows, "refused": refused, "holes": holes, "missing_hours": [h for h in HOURS[model] if got[h] is None]}


def pull(store: Store | None, work: Path, model: str, runs: list[datetime], wanted: dict, say, source=None,
         clock=time.time, limit_s: float = TIME_LIMIT_S) -> int:
    source = source or Source()
    started = clock()
    gh = f"{os.environ.get('GITHUB_RUN_ID', 'local')}-{os.environ.get('GITHUB_RUN_ATTEMPT', '1')}"
    fetched_at = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    gh += f"-{datetime.now(UTC):%H%M%S%f}"   # no two calls share a file name: nothing is ever overwritten
    have, known = held(store, work, model), known_gaps(store, work, model)
    todo = {c: ids for c in runs if (ids := missing_stations(have.get(c, {}), model, wanted))}
    say(f"{model}: {len(runs)} runs asked, {len(runs) - len(todo)} already held for these {len(wanted)} stations (skipped), "
        f"{len(todo)} to take")
    failures, grids, totals = [], {}, {"runs": 0, "rows": 0, "gaps": 0, "refused": 0}
    for month in sorted({f"{c:%Y-%m}" for c in todo}):
        if clock() - started > limit_s:
            failures.append(f"{model} {month} and later: time limit, not run (dispatch again; held runs are skipped)")
            break
        run_id = f"dev-{model}-{month.replace('-', '')}-{gh}"
        rows, markers, empty, t0 = [], [], [], clock()
        of_month = [c for c in sorted(todo) if f"{c:%Y-%m}" == month]
        for cycle in of_month:
            these = {s: wanted[s] for s in todo[cycle]}
            try:
                got = one_run(source, model, cycle, these, grids, fetched_at, run_id)
            except Exception as e:  # noqa: BLE001  this run gets no marker and is asked again; the others go on
                failures.append(f"{model} {cycle:%Y-%m-%d}: {type(e).__name__} {e}")
                say(f"  FAILED {failures[-1]}")
                continue
            if got["missing_hours"] or got["holes"]:
                totals["gaps"] += 1
                say(f"  GAP {model} {cycle:%Y-%m-%d}: hours with no file {got['missing_hours']}, "
                    f"{len(got['holes'])} station-hours with a null")
            totals["refused"] += got["refused"]
            if len(got["missing_hours"]) == len(HOURS[model]):
                empty.append(cycle)   # not one file: a gap to ask again, never marked as held
                continue
            rows += got["rows"]
            markers.append((cycle, {"cycle": cycle.strftime("%Y-%m-%dT%H:%M:%SZ"), "model": model,
                                    "stations": sorted(these), "hours": list(HOURS[model]), "rows": len(got["rows"]),
                                    "missing_hours": got["missing_hours"], "missing_values": got["holes"],
                                    "refused_by_guard": got["refused"], "run_id": run_id,
                                    "parser_version": PARSER_VERSION}))
        if not rows:
            if empty == of_month and set(empty) <= known:
                say(f"  {model} {month}: still no file for {len(empty)} runs already on record as gaps")
            else:
                failures.append(f"{model} {month}: no rows from any run; more likely a fault than a gap, nothing marked")
            continue
        try:
            with tempfile.TemporaryDirectory(dir=work) as tmp:
                data = Path(tmp) / f"{run_id}.parquet"
                write_parquet(rows, data)
                store.put_new(f"{PREFIX}forecast/model={model}/month={month}/{run_id}.parquet", data)
                for cycle, m in markers:
                    f = Path(tmp) / "marker.json"
                    f.write_text(json.dumps(m))
                    store.put_new(marker_key(model, cycle, m["stations"]).replace(".json", f"-{gh}.json"), f)
                for cycle in (c for c in empty if c not in known):   # the month's other runs prove the address is right
                    f = Path(tmp) / "gap.json"
                    f.write_text(json.dumps({"cycle": cycle.strftime("%Y-%m-%dT%H:%M:%SZ"), "model": model, "run_id": run_id}))
                    store.put_new(f"{PREFIX}gap/{model}-{cycle:%Y%m%d%H}-{gh}.json", f)
        except (Exception, SystemExit) as e:  # noqa: BLE001
            failures.append(f"{model} {month}: upload {type(e).__name__} {e}")
            say(f"  FAILED {failures[-1]}")
            continue
        totals["runs"] += len(markers)
        totals["rows"] += len(rows)
        say(f"  {model} {month}: {len(markers)} runs, {len(rows)} rows uploaded, {clock() - t0:.0f} s")
    say(f"{model}: {totals['runs']} runs, {totals['rows']} rows, {totals['gaps']} runs with gaps, "
        f"{totals['refused']} station-hours refused by the guard, {getattr(source, 'bytes', 0) / 1e9:.2f} GB downloaded, "
        f"{clock() - started:.0f} s")
    for f in failures:
        say(f"FAILED {f}")
    return 1 if failures else 0


def sample(work: Path, day: str, say, source=None) -> int:
    """One run of each pulled model, nothing stored: rows, nulls, bytes and seconds. No value is printed."""
    cycle = datetime.strptime(day, "%Y-%m-%d").replace(hour=CYCLE, tzinfo=UTC)
    wanted = stations()
    for model in PULLED:
        src, t0 = source or Source(), time.time()
        got = one_run(src, model, cycle, wanted, {}, cycle.strftime("%Y-%m-%dT%H:%M:%SZ"), "sample")
        secs = time.time() - t0
        out = work / f"sample-{model}.parquet"
        if not got["rows"]:
            raise SystemExit(f"STOPPED: {model} {day} gave no rows")
        write_parquet(got["rows"], out)
        n = len({r["station_id"] for r in got["rows"]})
        nulls = sum(1 for r in got["rows"] if r["gust_kmh"] is None)
        say(f"{model} {day} 18z: {n} stations, {len(HOURS[model]) - len(got['missing_hours'])} of {len(HOURS[model])} hours, "
            f"{len(got['rows'])} rows, {nulls} rows without a gust, {len(got['holes'])} station-hours with any null, "
            f"{got['refused']} refused by the guard, {getattr(src, 'bytes', 0) / 1e6:.0f} MB downloaded, {secs:.0f} s, "
            f"parquet {out.stat().st_size / 1e3:.0f} kB")
    return 0


def report(lines: list[str]) -> None:
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write("### wind development pull\n\n```\n" + "\n".join(lines) + "\n```\n")


def main(a: list[str]) -> int:
    import argparse
    p = argparse.ArgumentParser()
    p.add_argument("work")
    p.add_argument("mode", choices=["sample", "pull", "week"])
    p.add_argument("--winter", default="all")
    p.add_argument("--date", default="2025-01-15")
    o = p.parse_args(a)
    work = Path(o.work)
    work.mkdir(parents=True, exist_ok=True)
    lines = []

    def say(line):
        lines.append(line)
        print(line, flush=True)

    now = datetime.now(UTC)
    say(f"lock check: the guard refuses all {lock_check(now)} locked stations")
    if o.mode == "sample":
        if datetime.strptime(o.date, "%Y-%m-%d") > datetime(2026, 4, 30):
            raise SystemExit("REFUSED: a sample uses a past winter's run")
        code = sample(work, o.date, say)
    else:
        if why := on_main.problem():
            raise SystemExit(f"REFUSED: {why}")
        if not os.environ.get("R2_BUCKET"):
            raise SystemExit("REFUSED: no bucket (R2_BUCKET)")
        store, code = DevStore(f"s3://{os.environ['R2_BUCKET']}"), 0
        all_ = stations()
        for model in PULLED:
            if o.mode == "week":
                runs, wanted = week_runs(now), open_stations(all_, now)
                if not runs or not wanted:
                    say(f"{model}: no new run or no open station; nothing to do")
                    continue
            else:
                names = WINTERS if o.winter == "all" else (o.winter,)
                runs = [c for w in names for c in winter_runs(model, w)]
                wanted = {s: m for s, m in all_.items() if m["pool"] == "past"}
            code |= pull(store, work, model, runs, wanted, say)
    report(lines)
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
