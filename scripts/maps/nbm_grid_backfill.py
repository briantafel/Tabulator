#!/usr/bin/env python3
"""NBM 6 h snowfall GRID over Tahoe, one file per 12z cycle, for the Tahoe map gate's hindcast.

    python3 scripts/maps/nbm_grid_backfill.py <workDir> --region tahoe (--cycles-file FILE | --range YYYYMMDD-YYYYMMDD[,...]) [--dry-run]
                                              [--max-cycles N] [--budget-mb 200] [--time-limit-min 45]

--cycles-file is the approved scope: one cycle YYYYMMDDHH per line (scripts/maps/nbm-grid-cycles-tahoe.txt: the 381 12z cycles behind the
gate census's paired days, NOT every day of 2024-11-01..2026-12-08, which would be 768 cycles and 9,216 messages). --range takes every
12z cycle of the days given.

Why: scripts/archive/nbm.py keeps NBM at the resorts' grid points only. The map's pattern needs the 2.5 km ASNOW field around
the Tahoe scenes (plan claude/plan-tahoe-map-gate-2026-12-11.md, section 7). NOAA's bucket has it, so this reads it once.

What it reads: NOAA's public bucket noaa-nbm-grib2-pds (12z cycle, core files, 6 h ASNOW "surface" "<t-6>-<t> hour acc fcst" by
byte range from each file's .idx), the same reader and parser as the collector (nbm.py: parser nbm-3, natural-order fix for
NBM's alternating row scan). Leads = every 6 h block whose middle lies in local days cycle+1 .. cycle+3 (America/Los_Angeles,
anchor.nbm_leads): block ends f024..f090, 12 messages a cycle. Each message is a whole-CONUS field (~0.65 MB), so the transfer
is ~0.65 MB x 12 x cycles; only the Tahoe box is stored.

What it writes (R2 bucket tabulator-archive), ONLY under the prefix  nbm-grid/v1/region=<region>/ :
    source=nbm/parser=nbm-3/cycle=YYYYMMDDHH.npz   lat, lon (2-D, cropped), leads (int hours), asnow_m [n_leads, ny, nx] float32
                                                    (NaN = not available, never 0), meta (JSON text)
    done/source=nbm.parser=nbm-3.cycle=YYYYMMDDHH.json   marker: complete or the gaps, bytes, counts
The source, the parser version and the cycle are in every file name. A block NOAA lacks is a recorded gap (NaN + meta + marker
"complete": false), never zero. A cycle NOAA lacks entirely gets a marker with "missing" and no npz.

Safety rules (Brian, 2026-12-21, "Yes do it" to exactly this): never overwrite or delete an object (every write first checks the
key is absent; nothing here deletes); every key touched must start with the prefix, else the run aborts before writing; the
bytes written (this run plus what the prefix already holds) may not exceed --budget-mb (200); failures are loud (exit 1, the
failing cycle writes nothing). Done markers make a re-run collect only new cycles. --dry-run touches no bucket: it prints the
key list, message counts and sizes (.idx byte ranges) and fetches one message to size the cropped grid.

Env (R2 runs): R2_BUCKET, R2_ACCOUNT_ID, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY (the aws CLI). Dry runs need none.
"""
from __future__ import annotations

import io
import json
import math
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "scripts" / "archive"))

SOURCE = "nbm"
PARSER = "nbm-3"                 # = scripts/archive/nbm.py PARSER_VERSION (natural-order fix); asserted in main()
GRID_VERSION = "nbm-grid-1"
HOURS = (12,)
REGION_TZ = {"tahoe": "America/Los_Angeles"}
REGION_SCENES = {"tahoe": ("tahoe-n", "tahoe-s")}
SCENES_JSON = ROOT / "public" / "regional" / "scenes.json"
WIDE_MARGIN = (0.16, 0.12)       # regional_app.build_scene: bbox +- 0.16 lon, +- 0.12 lat
DOWNSCALE_MARGIN = (0.2, 0.15)   # sketch.downscale_parts margin=(0.15 lat, 0.2 lon)
ASNOW_MAX_M = 4.0                # plausibility: 4 m in 6 h is not weather
MAX_NAN_FRAC = 0.01              # a block with more missing cells than this in the crop is a gap, not data
DEFAULT_BUDGET_MB = 200.0
MIN_AGE = timedelta(days=3)


class Abort(RuntimeError):
    """Raised before anything is written when a safety rule would be broken."""


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


# ---------------------------------------------------------------- keys and the prefix guard
def prefix_for(region: str) -> str:
    return f"nbm-grid/v1/region={region}/"


def npz_key(region: str, cycle: datetime) -> str:
    return f"{prefix_for(region)}source={SOURCE}/parser={PARSER}/cycle={cycle:%Y%m%d%H}.npz"


def done_key(region: str, cycle: datetime) -> str:
    return f"{prefix_for(region)}done/source={SOURCE}.parser={PARSER}.cycle={cycle:%Y%m%d%H}.json"


def guard_keys(region: str, keys) -> None:
    """Abort if any key is outside the approved prefix (or tries to climb out of it)."""
    p = prefix_for(region)
    bad = [k for k in keys if not k.startswith(p) or ".." in k or "//" in k[len(p):]]
    if bad:
        raise Abort(f"refusing: {len(bad)} key(s) outside {p}, e.g. {bad[0]}")


# ---------------------------------------------------------------- what to fetch
def region_box(region: str, scenes_path: Path = SCENES_JSON) -> tuple[float, float, float, float]:
    """(W, S, E, N): union of the region's scene frames + build_scene's wide margin + downscale_parts' margin."""
    sc = json.loads(Path(scenes_path).read_text())["scenes"]
    sc = sc if isinstance(sc, dict) else {s["id"]: s for s in sc}
    missing = [i for i in REGION_SCENES[region] if i not in sc]
    if missing:
        raise Abort(f"scenes.json has no scene {missing}")
    boxes = [sc[i]["bbox_lonlat"] for i in REGION_SCENES[region]]
    dlon, dlat = WIDE_MARGIN[0] + DOWNSCALE_MARGIN[0], WIDE_MARGIN[1] + DOWNSCALE_MARGIN[1]
    return (min(b[0] for b in boxes) - dlon, min(b[1] for b in boxes) - dlat,
            max(b[2] for b in boxes) + dlon, max(b[3] for b in boxes) + dlat)


def cycle_leads(cycle: datetime, tz: str) -> list[int]:
    """Block-end leads of the 6 h ASNOW blocks whose middle lies in local days cycle+1..+3 (anchor.nbm_leads on each day)."""
    import anchor as AN
    z = ZoneInfo(tz)
    first = cycle.astimezone(z).date() + timedelta(days=1)
    leads: set[int] = set()
    for k in range(3):
        d = first + timedelta(days=k)
        a, b = AN.window_utc([d.isoformat()], tz)
        leads.update(AN.nbm_leads(cycle, a, b))
    return sorted(leads)


def wanted_cycles(spec: str, now: datetime, hours=HOURS) -> list[datetime]:
    out = set()
    for part in spec.split(","):
        a, b = (datetime.strptime(x, "%Y%m%d").replace(tzinfo=timezone.utc) for x in part.split("-"))
        if b < a:
            raise Abort(f"bad range {part}")
        d = a
        while d <= b:
            out.update(d.replace(hour=h) for h in hours)
            d += timedelta(days=1)
    return sorted(c for c in out if now - c > MIN_AGE)


def read_cycles_file(path, now: datetime) -> list[datetime]:
    out = set()
    for ln in Path(path).read_text().splitlines():
        ln = ln.split("#")[0].strip()
        if ln:
            c = datetime.strptime(ln, "%Y%m%d%H").replace(tzinfo=timezone.utc)
            if c.hour not in HOURS:
                raise Abort(f"{ln}: only {HOURS} z cycles")
            out.add(c)
    return sorted(c for c in out if now - c > MIN_AGE)


def crop_window(lat2: np.ndarray, lon2: np.ndarray, box) -> tuple[int, int, int, int]:
    """Bounding index rectangle (r0, r1, c0, c1; end-exclusive) of the cells inside the box. Loud if none."""
    W, S, E, N = box
    m = (lat2 >= S) & (lat2 <= N) & (lon2 >= W) & (lon2 <= E)
    if not m.any():
        raise RuntimeError("no NBM cell inside the box")
    rows, cols = np.where(m.any(1))[0], np.where(m.any(0))[0]
    return int(rows[0]), int(rows[-1]) + 1, int(cols[0]), int(cols[-1]) + 1


# ---------------------------------------------------------------- NOAA side (one class, so tests can swap it)
class Noaa:
    def __init__(self):
        import nbm  # scripts/archive/nbm.py: the collector's reader
        self.nbm = nbm

    def leads(self, cycle: datetime) -> dict[int, str]:
        return self.nbm.list_leads(cycle)

    def idx(self, key: str):
        return self.nbm.parse_idx(self.nbm.http(f"{self.nbm.BUCKET_URL}/{key}.idx").decode())

    def pick(self, idx, lead: int):
        return self.nbm.pick(idx, "ASNOW", "surface", f"{lead - 6}-{lead} hour acc fcst")

    def message(self, key: str, rng) -> bytes:
        start, end = rng
        hdr = {"Range": f"bytes={start}-{end}" if end is not None else f"bytes={start}-"}
        return self.nbm.http(f"{self.nbm.BUCKET_URL}/{key}", headers=hdr)

    @staticmethod
    def decode(raw: bytes, with_coords: bool):
        """(values 2-D [Ny,Nx] with NaN for missing, lat 2-D | None, lon 2-D | None). Values in natural order (nbm-3)."""
        import eccodes
        from regional_eps import natural_order
        gid = eccodes.codes_new_from_message(raw)
        try:
            nx, ny = int(eccodes.codes_get(gid, "Nx")), int(eccodes.codes_get(gid, "Ny"))
            vals = np.asarray(natural_order(gid, eccodes.codes_get_values(gid)), dtype="float64")
            missing = eccodes.codes_get(gid, "missingValue")
            vals[vals == missing] = np.nan
            vals[vals > 1e19] = np.nan
            if vals.size != nx * ny:
                raise RuntimeError(f"message has {vals.size} values for a {nx}x{ny} grid")
            lat = lon = None
            if with_coords:
                lat = np.asarray(eccodes.codes_get_array(gid, "latitudes")).reshape(ny, nx)
                lon = np.asarray(eccodes.codes_get_array(gid, "longitudes")).reshape(ny, nx)
                lon = np.where(lon > 180, lon - 360, lon)
            return vals.reshape(ny, nx), lat, lon
        finally:
            eccodes.codes_release(gid)


# ---------------------------------------------------------------- the bucket side (R2 via the aws CLI, or a folder for tests)
class R2Store:
    def __init__(self, bucket: str, account: str):
        self.bucket, self.endpoint = bucket, f"https://{account}.r2.cloudflarestorage.com"

    def _aws(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["aws", *args, "--endpoint-url", self.endpoint], capture_output=True, text=True)

    def list(self, prefix: str) -> dict[str, int]:
        out, token = {}, None
        while True:
            a = ["s3api", "list-objects-v2", "--bucket", self.bucket, "--prefix", prefix, "--output", "json"]
            if token:
                a += ["--starting-token", token]
            r = self._aws(*a)
            if r.returncode:
                raise RuntimeError(f"listing {prefix} failed: {r.stderr.strip()[-300:]}")
            j = json.loads(r.stdout or "{}") if r.stdout.strip() else {}
            for o in j.get("Contents") or []:
                out[o["Key"]] = int(o["Size"])
            return out  # the CLI paginates itself and returns every key

    def exists(self, key: str) -> bool:
        r = self._aws("s3api", "head-object", "--bucket", self.bucket, "--key", key)
        if r.returncode == 0:
            return True
        if "404" in r.stderr or "Not Found" in r.stderr:
            return False
        raise RuntimeError(f"head {key} failed: {r.stderr.strip()[-300:]}")

    def get(self, key: str) -> bytes:
        import tempfile
        with tempfile.NamedTemporaryFile() as f:
            r = self._aws("s3", "cp", f"s3://{self.bucket}/{key}", f.name, "--only-show-errors")
            if r.returncode:
                raise RuntimeError(f"get {key} failed: {r.stderr.strip()[-300:]}")
            return Path(f.name).read_bytes()

    def put(self, key: str, data: bytes) -> None:
        import tempfile
        with tempfile.NamedTemporaryFile() as f:
            f.write(data)
            f.flush()
            r = self._aws("s3", "cp", f.name, f"s3://{self.bucket}/{key}", "--only-show-errors")
            if r.returncode:
                raise RuntimeError(f"put {key} failed: {r.stderr.strip()[-300:]}")


class LocalStore:
    """Folder stand-in with the same four calls (tests, local runs)."""
    def __init__(self, root: Path):
        self.root = Path(root)

    def list(self, prefix: str) -> dict[str, int]:
        return {str(p.relative_to(self.root)): p.stat().st_size for p in self.root.rglob("*")
                if p.is_file() and str(p.relative_to(self.root)).startswith(prefix)}

    def exists(self, key: str) -> bool:
        return (self.root / key).exists()

    def get(self, key: str) -> bytes:
        return (self.root / key).read_bytes()

    def put(self, key: str, data: bytes) -> None:
        p = self.root / key
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)


class Writer:
    """The only way anything is written: prefix-checked, never over an existing key, byte-budgeted."""
    def __init__(self, store, region: str, budget_bytes: int, already: int):
        self.store, self.region, self.budget, self.used, self.written = store, region, budget_bytes, already, 0
        self.keys: list[str] = []

    def put(self, key: str, data: bytes) -> None:
        guard_keys(self.region, [key])
        if self.used + len(data) > self.budget:
            raise Abort(f"byte budget: {self.used + len(data)} > {self.budget} bytes after {key}")
        if self.store.exists(key):
            raise Abort(f"refusing to overwrite {key}")
        self.store.put(key, data)
        self.used += len(data)
        self.written += len(data)
        self.keys.append(key)


# ---------------------------------------------------------------- one cycle
def npz_bytes(lat, lon, leads, asnow, meta: dict) -> bytes:
    buf = io.BytesIO()
    np.savez_compressed(buf, lat=lat.astype("float32"), lon=lon.astype("float32"), leads=np.asarray(leads, dtype="int32"),
                        asnow_m=asnow.astype("float32"), meta=np.array(json.dumps(meta, sort_keys=True)))
    return buf.getvalue()


def plan_cycle(noaa, cycle: datetime, tz: str) -> dict:
    """What the cycle needs: {leads, files: {lead: (key, rng | None)}} from the listing and the .idx files. No GRIB data."""
    want = cycle_leads(cycle, tz)
    files = noaa.leads(cycle)
    if not files:
        raise FileNotFoundError("cycle not on the bucket")
    out = {}
    def one(l):
        if l not in files:
            return l, (None, None)
        return l, (files[l], noaa.pick(noaa.idx(files[l]), l))
    with ThreadPoolExecutor(max_workers=8) as pool:
        for l, v in pool.map(one, want):
            out[l] = v
    return {"leads": want, "files": out}


def collect_cycle(noaa, cycle: datetime, region: str, box, tz: str, run: str, fetched_at: str, plan: dict | None = None):
    """-> (npz bytes, meta). Raises on anything implausible; gaps are NaN + meta, never zero."""
    plan = plan or plan_cycle(noaa, cycle, tz)
    leads, files = plan["leads"], plan["files"]
    fetched = {}
    todo = [(l, k, r) for l, (k, r) in files.items() if k and r]
    def get(item):
        l, k, r = item
        return l, noaa.message(k, r), r
    with ThreadPoolExecutor(max_workers=8) as pool:
        for l, raw, r in pool.map(get, todo):
            fetched[l] = (raw, r)
    first = min(fetched) if fetched else None
    if first is None:
        raise FileNotFoundError("none of the cycle's ASNOW blocks are on the bucket")
    v0, lat2, lon2 = noaa.decode(fetched[first][0], True)
    r0, r1, c0, c1 = crop_window(lat2, lon2, box)
    lat_c, lon_c = lat2[r0:r1, c0:c1], lon2[r0:r1, c0:c1]
    if not (np.all(np.diff(lon_c, axis=1) > 0) and (np.all(np.diff(lat_c, axis=0) > 0) or np.all(np.diff(lat_c, axis=0) < 0))):
        raise RuntimeError("cropped lat/lon are not a regular scan (coordinates or row order wrong); not archiving")
    asnow = np.full((len(leads), r1 - r0, c1 - c0), np.nan, dtype="float32")
    gaps, nan_blocks = [], {}
    for i, l in enumerate(leads):
        if l not in fetched:
            gaps.append({"lead": l, "why": "no ASNOW message on the bucket" if l in files and files[l][0] else "lead file missing"})
            continue
        v = v0 if l == first else noaa.decode(fetched[l][0], False)[0]
        if v.shape != lat2.shape:
            raise RuntimeError(f"f{l:03d}: grid {v.shape} differs from {lat2.shape}")
        v = v[r0:r1, c0:c1]
        nan_frac = float(np.isnan(v).mean())
        if nan_frac > MAX_NAN_FRAC:
            gaps.append({"lead": l, "why": f"{nan_frac:.1%} of the crop missing"})
            continue
        ok = v[~np.isnan(v)]
        if ok.size and (ok.min() < 0 or ok.max() > ASNOW_MAX_M):
            raise RuntimeError(f"f{l:03d}: ASNOW {ok.min():.3f}..{ok.max():.3f} m outside 0..{ASNOW_MAX_M} m (unit or parser slip); cycle not archived")
        asnow[i] = v
        if nan_frac:
            nan_blocks[l] = round(nan_frac, 5)
    if len(gaps) == len(leads):
        raise FileNotFoundError("every ASNOW block of the cycle is missing")
    meta = {"grid_version": GRID_VERSION, "source": SOURCE, "paid": False, "parser": PARSER, "region": region,
            "cycle": f"{cycle:%Y-%m-%dT%H:00:00Z}", "issued_at": f"{cycle:%Y-%m-%dT%H:00:00Z}", "fetched_at": fetched_at,
            "run": run, "tz": tz, "box_wsen": list(box), "crop_rc": [r0, r1, c0, c1], "units": "m (6 h ASNOW, block ends at the lead)",
            "leads": leads, "gaps": gaps, "complete": not gaps, "nan_blocks": nan_blocks,
            "idx_ranges": {str(l): [files[l][0], list(files[l][1]) if files[l][1] else None] for l in leads if files.get(l, (None, None))[0]}}
    return npz_bytes(lat_c, lon_c, leads, asnow, meta), meta


# ---------------------------------------------------------------- dry run
def dry_run(noaa, cycles, region, box, tz, store) -> dict:
    """Print what a real run would read and write. Touches no bucket for writing; reads the done markers if a store is given."""
    done = set()
    existing_bytes = 0
    if store is not None:
        have = store.list(prefix_for(region))
        done = {k for k in have if k.startswith(prefix_for(region) + "done/")}
        existing_bytes = sum(have.values())
    todo = [c for c in cycles if done_key(region, c) not in done]
    msgs = xfer = 0
    missing_cycles, missing_blocks = [], []
    sample_ny = sample_nx = None
    keys = []
    for c in todo:
        try:
            plan = plan_cycle(noaa, c, tz)
        except FileNotFoundError:
            missing_cycles.append(f"{c:%Y%m%d%H}")
            continue
        n = 0
        for l, (k, r) in sorted(plan["files"].items()):
            if not (k and r):
                missing_blocks.append(f"{c:%Y%m%d%H}/f{l:03d}")
                continue
            n += 1
            xfer += (r[1] - r[0] + 1) if r[1] is not None else 700_000
            if sample_ny is None:
                v, lat2, lon2 = noaa.decode(noaa.message(k, r), True)
                r0, r1, c0, c1 = crop_window(lat2, lon2, box)
                sample_ny, sample_nx = r1 - r0, c1 - c0
        msgs += n
        keys += [npz_key(region, c), done_key(region, c)]
        print(f"{c:%Y-%m-%d %HZ}: {n} messages, leads {plan['leads'][0]}..{plan['leads'][-1]} -> {npz_key(region, c)}")
    est = msgs * sample_ny * sample_nx * 4 if sample_ny else 0   # float32, uncompressed upper bound
    guard_keys(region, keys)
    rep = {"cycles": len(todo) - len(missing_cycles), "messages": msgs, "transfer_bytes": xfer, "grid": [sample_ny, sample_nx],
           "stored_bytes_upper_bound": int(est), "keys": len(keys), "missing_cycles": missing_cycles, "missing_blocks": missing_blocks,
           "already_stored_bytes": existing_bytes, "skipped_done": len(cycles) - len(todo), "box_wsen": list(box)}
    print("DRY RUN " + json.dumps(rep))
    print(f"DRY RUN: {rep['messages']} messages in {rep['cycles']} cycles, transfer {xfer / 1e9:.2f} GB, "
          f"stored <= {est / 1e6:.1f} MB (float32, before compression), grid {sample_ny}x{sample_nx}, {len(keys)} keys, "
          f"{len(missing_cycles)} cycles and {len(missing_blocks)} blocks NOT on NOAA's bucket; nothing written")
    return rep


# ---------------------------------------------------------------- the run
def run(argv: list[str], noaa=None, store=None, now: datetime | None = None) -> int:
    a = argv
    if len(a) < 1 or ("--range" not in a and "--cycles-file" not in a):
        print(__doc__)
        return 2
    work = Path(a[0])
    region = a[a.index("--region") + 1] if "--region" in a else "tahoe"
    if region not in REGION_TZ:
        raise Abort(f"unknown region {region}")
    dry = "--dry-run" in a
    budget = int(float(a[a.index("--budget-mb") + 1]) * 1e6) if "--budget-mb" in a else int(DEFAULT_BUDGET_MB * 1e6)
    limit_s = float(a[a.index("--time-limit-min") + 1]) * 60 if "--time-limit-min" in a else 45 * 60
    max_cycles = int(a[a.index("--max-cycles") + 1]) if "--max-cycles" in a else None
    tz, box = REGION_TZ[region], region_box(region)
    import nbm
    if nbm.PARSER_VERSION != PARSER:
        raise Abort(f"nbm.py parser is {nbm.PARSER_VERSION}, this writes {PARSER}-named files; update both together")
    now = now or datetime.now(timezone.utc)
    cycles = read_cycles_file(a[a.index("--cycles-file") + 1], now) if "--cycles-file" in a else wanted_cycles(a[a.index("--range") + 1], now)
    if not cycles:
        raise Abort("no cycles to do")
    noaa = noaa or Noaa()
    if store is None and os.environ.get("R2_BUCKET"):
        store = R2Store(os.environ["R2_BUCKET"], os.environ["R2_ACCOUNT_ID"])
    if dry:
        dry_run(noaa, cycles, region, box, tz, store)
        return 0
    if store is None:
        raise Abort("no bucket: set R2_BUCKET / R2_ACCOUNT_ID (or use --dry-run)")
    have = store.list(prefix_for(region))
    guard_keys(region, have)
    writer = Writer(store, region, budget, sum(have.values()))
    todo = [c for c in cycles if done_key(region, c) not in have]
    if max_cycles is not None:
        todo = todo[:max_cycles]
    gh = os.environ.get("GITHUB_RUN_ID", "local")
    fetched_at = f"{now:%Y-%m-%dT%H:%M:%SZ}"
    started, ok, gaps_c, missing_c, failures, waiting = time.time(), 0, [], [], [], 0
    xfer = 0
    for c in todo:
        if time.time() - started > limit_s:
            waiting += 1
            continue
        t = time.time()
        tag = f"{c:%Y%m%d%H}"
        try:
            plan = plan_cycle(noaa, c, tz)
            xfer += sum((r[1] - r[0] + 1) if r[1] is not None else 700_000 for k, r in plan["files"].values() if k and r)
            if npz_key(region, c) in have:      # a file without its marker (a crash between the two puts): adopt only if it is this cycle's
                try:
                    z = np.load(io.BytesIO(store.get(npz_key(region, c))), allow_pickle=False)
                    meta = json.loads(str(z["meta"]))
                except Exception as e:  # noqa: BLE001
                    raise Abort(f"existing {npz_key(region, c)} is not this backfill's file ({str(e)[:80]}); not touching it")
                if meta.get("cycle") != f"{c:%Y-%m-%dT%H:00:00Z}" or meta.get("parser") != PARSER:
                    raise Abort(f"existing {npz_key(region, c)} does not match its name; not touching it")
                data = None
            else:
                data, meta = collect_cycle(noaa, c, region, box, tz, gh, fetched_at, plan)
                writer.put(npz_key(region, c), data)
            marker = {"cycle": meta["cycle"], "source": SOURCE, "parser": PARSER, "complete": meta["complete"], "gaps": meta["gaps"],
                      "bytes": len(data) if data else have.get(npz_key(region, c)), "run": gh, "grid_version": GRID_VERSION}
            writer.put(done_key(region, c), json.dumps(marker, sort_keys=True).encode())
            ok += 1
            if not meta["complete"]:
                gaps_c.append(tag)
                log(f"::warning::{tag}: incomplete, gaps {meta['gaps']}")
            log(f"  ✓ {tag}: {len(data) if data else 'adopted'} bytes in {time.time() - t:.0f} s")
        except Abort:
            raise
        except FileNotFoundError as e:
            # NOAA does not have it (and will not): record the gap, no npz, never zeros.
            writer.put(done_key(region, c), json.dumps({"cycle": f"{c:%Y-%m-%dT%H:00:00Z}", "source": SOURCE, "parser": PARSER,
                                                         "missing": str(e), "run": gh}, sort_keys=True).encode())
            missing_c.append(tag)
            log(f"::warning::{tag} not on NOAA's bucket: recorded as a gap")
        except Exception as e:  # noqa: BLE001 - loud, this cycle writes nothing, the rest go on
            failures.append(f"{tag}: {e}")
            log(f"  ✗ {tag}: {e}")
    left = len([c for c in cycles if done_key(region, c) not in have and done_key(region, c) not in set(writer.keys)])
    report = (f"NBM GRID BACKFILL {region}: {ok} cycles written ({len(gaps_c)} incomplete, {len(missing_c)} not on NOAA), "
              f"{len(failures)} failed, {waiting} left for the time limit, {left} cycles still without a marker; "
              f"transfer ~{xfer / 1e9:.2f} GB (idx ranges), bytes written this run {writer.written / 1e6:.2f} MB, "
              f"prefix total {writer.used / 1e6:.2f} MB of {budget / 1e6:.0f} MB, {len(writer.keys)} objects written")
    if failures:
        report += "\nFAILED:\n  " + "\n  ".join(failures)
    if not failures and not left:
        report += "\nBACKFILL COMPLETE: nothing left in the range"
    print(report)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write(f"### NBM grid backfill\n\n```\n{report}\n```\n")
    return 1 if failures else 0


if __name__ == "__main__":
    try:
        sys.exit(run(sys.argv[1:]))
    except Abort as e:
        print(f"ABORT: {e}", file=sys.stderr)
        sys.exit(3)
