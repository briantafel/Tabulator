#!/usr/bin/env python3
"""Archive the terrain maps' per-station values as issued, once per NBM cycle (terrain-points.yml).

    downscale_archive.py [--cycle YYYY-MM-DDTHH:MM:SS+00:00] [--out DIR] [--dry-run] [--force] [--resolve]

Writes to R2 (bucket in $R2_BUCKET), prefix $POINTS_PREFIX (default downscale-points/v1):
    README.md                                   what every field means (scripts/archive/downscale-points-README.md)
    cycle=<YYYYMMDDTHHZ>/points.jsonl.gz        one JSON object per station: the cycle's NBM values, the downscale, the anchored map value
    cycle=<YYYYMMDDTHHZ>/_done.json             written LAST: counts, runtime, code version, config hash. No marker = no archive for the cycle.
    stations/<sha8>.json                        the exact station config used (stations are frozen in the repo; this is the copy that belongs to the rows)

Rules: off unless public/flags.json `terrain.pointArchive` is "on" (a site-wide switch; env POINT_ARCHIVE overrides for pilots).
A failed extraction exits 1 and writes NOTHING for the cycle (no half archive). Reruns are idempotent: a cycle with a marker
is skipped. Runs on its own runner, dispatched by terrain-refresh.yml AFTER the plan step; the map publish never waits for it.
--dry-run: do everything, write to --out only, upload nothing. --resolve: (re)build the station list in the config from AWDB.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import downscale_points as D  # noqa: E402

PREFIX = os.environ.get("POINTS_PREFIX", "downscale-points/v1")
README = D.ROOT / "scripts" / "archive" / "downscale-points-README.md"
LEADS = list(range(6, 121, 6))


def cycle_tag(c: datetime) -> str:
    return c.strftime("%Y%m%dT%HZ")


def r2(*args):
    import nbm
    r = nbm.bucket(*args)
    if r.returncode:
        raise D.PointsError(f"R2 `aws s3 {args[0]}` failed (exit {r.returncode}): {r.stderr.strip()[-400:]}")
    return r


def r2_exists(key: str) -> bool:
    import nbm
    r = nbm.bucket("ls", f"s3://{os.environ['R2_BUCKET']}/{key}")
    if r.returncode == 0 and r.stdout.strip():
        return True
    if r.returncode in (0, 1) and not r.stderr.strip():
        return False
    raise D.PointsError(f"R2 listing of {key} failed (exit {r.returncode}): {r.stderr.strip()[-300:]}")


def main() -> int:
    a = sys.argv[1:]
    started = time.time()
    cfg_path = D.CONFIG
    if "--resolve" in a:
        cfg = json.loads(cfg_path.read_text())
        new = D.resolve_stations(cfg)
        cfg_path.write_text(json.dumps(new, indent=1) + "\n")
        print(f"resolved {len(new['stations'])} stations into {cfg_path}")
        for s in new["stations"]:
            print(f"  {s['triplet']:<14} {s['name']:<28} {s['elev_ft']:>6.0f} ft  resort {s['resort']} ({s['resort_km']} km)")
        return 0
    if not D.switch_on():
        print("terrain.pointArchive is off: nothing to do (flags.json; env POINT_ARCHIVE overrides)")
        return 0
    dry, force = "--dry-run" in a, "--force" in a
    out = Path(a[a.index("--out") + 1]) if "--out" in a else Path("points-out")
    cfg = D.load_config(cfg_path)
    if "--cycle" in a:
        cycle = datetime.fromisoformat(a[a.index("--cycle") + 1]).astimezone(timezone.utc)
    else:
        import refresh_plan
        cycle = refresh_plan.newest_nbm(datetime.now(timezone.utc))
        if cycle is None:
            raise D.PointsError("no NBM cycle with 6 h snow out to 120 h in the last two days")
    tag = cycle_tag(cycle)
    if not dry and not force and r2_exists(f"{PREFIX}/cycle={tag}/_done.json"):
        print(f"cycle {tag} already archived: nothing to do")
        return 0

    W, S, E, N = cfg["box"]
    t0 = time.time()
    fetched = D.fetch_cycle(cycle, LEADS, (W - 0.6, S - 0.6, E + 0.6, N + 0.6))
    t_fetch = time.time() - t0
    D.log(f"NBM {cycle:%Y-%m-%d %HZ}: {len(LEADS)} blocks x 2 vars, {len(fetched['lat'])} cells in the crop, {t_fetch:.0f} s")

    import terrain_pilot as tp
    resorts = sorted({s["resort"] for s in cfg["stations"] if s.get("resort")})
    tp.ANCHOR_RESORTS |= set(resorts)
    anchors = {rid: tp.anchor_setup(rid, D.resort_record(rid)) for rid in resorts}
    for anc in anchors.values():
        D.check_blend_public(anc["blend"])
    t0 = time.time()
    geo = D.Geometry(cfg["box"], cfg["px"], fetched["lat"], fetched["lon"])
    D.log(f"geometry {geo.W_PX}x{geo.H_PX} px, DEM {geo.dem_s} s")
    cfg_bytes = json.dumps(cfg, sort_keys=True, indent=1).encode()
    cfg_sha = hashlib.sha256(cfg_bytes).hexdigest()[:8]
    meta = {"archived_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"), "config_sha": cfg_sha,
            "git_sha": os.environ.get("GITHUB_SHA", "local")[:12], "github_run": os.environ.get("GITHUB_RUN_ID"),
            "trigger": os.environ.get("GITHUB_EVENT_NAME", "local")}
    recs = D.cycle_records(cfg, geo, cycle, fetched, anchors, meta)
    t_compute = time.time() - t0
    n_anch = sum(1 for r in recs if r.get("anchored"))
    if len(recs) != len(cfg["stations"]):
        raise D.PointsError(f"{len(recs)} records for {len(cfg['stations'])} stations")

    d = out / f"cycle={tag}"
    d.mkdir(parents=True, exist_ok=True)
    body = "".join(json.dumps(r, separators=(",", ":"), allow_nan=False) + "\n" for r in recs).encode()   # NaN would raise: no non-JSON numbers
    with gzip.GzipFile(d / "points.jsonl.gz", "wb", mtime=0) as f:
        f.write(body)
    done = {"schema": D.SCHEMA, "cycle": cycle.strftime("%Y-%m-%dT%H:%M:%SZ"), "nbm_version": D.nbm_version(cycle), "stations": len(recs),
            "stations_anchored": n_anch, "rows_bytes": len(body), "config_sha": cfg_sha, "extract_version": D.EXTRACT_VERSION,
            "seconds": {"fetch": round(t_fetch, 1), "compute": round(t_compute, 1), "total": round(time.time() - started, 1)}, **meta}
    (d / "_done.json").write_text(json.dumps(done, indent=1) + "\n")
    (out / "stations.json").write_bytes(cfg_bytes)
    print(json.dumps(done))
    if dry:
        print(f"dry run: wrote {d}, uploaded nothing")
        return 0
    bkt = os.environ["R2_BUCKET"]
    r2("cp", str(d / "points.jsonl.gz"), f"s3://{bkt}/{PREFIX}/cycle={tag}/points.jsonl.gz")
    r2("cp", str(out / "stations.json"), f"s3://{bkt}/{PREFIX}/stations/{cfg_sha}.json")
    r2("cp", str(README), f"s3://{bkt}/{PREFIX}/README.md")
    r2("cp", str(d / "_done.json"), f"s3://{bkt}/{PREFIX}/cycle={tag}/_done.json")      # last: the marker means everything above is there
    print(f"archived {len(recs)} stations ({n_anch} anchored) to s3://{bkt}/{PREFIX}/cycle={tag}/ in {time.time() - started:.0f} s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
