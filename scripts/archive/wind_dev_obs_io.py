#!/usr/bin/env python3
"""The guard and the bucket for scripts/archive/wind-dev-obs.js, so that the fetch has no second lock and no second write
rule: dev_guard decides which stations may be asked for, and only wind/dev/obs/ can be written. Standard library only.

    wind_dev_obs_io.py <s3://bucket | folder> check            stdin [{"id","lat","lon"}] -> {"refused": [ids]}
    wind_dev_obs_io.py <...>                  markers <dir>    -> [every wind/dev/obs/done/*.json]
    wind_dev_obs_io.py <...>                  put <key> <file>
A real bucket is used from main only: `markers`, which every fetch asks for before it requests or writes anything, refuses
otherwise.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import wind_dev_pull as dp  # noqa: E402

PREFIX = dp.PREFIX + "obs/"
DONE = PREFIX + "done/"


def markers(store, work: Path) -> list[dict]:
    if store.bucket is None:
        files = [store.get(k, work / k) for k in store.list(DONE)]
    else:
        endpoint = f"https://{os.environ['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com"
        keys = store.list(DONE)
        r = subprocess.run(["aws", "s3", "cp", f"s3://{store.bucket}/{DONE}", str(work), "--recursive", "--only-show-errors",
                            "--endpoint-url", endpoint], capture_output=True, text=True) if keys else None
        files = [work / k[len(DONE):] for k in keys]
        if r and (r.returncode or not all(f.is_file() for f in files)):
            raise SystemExit(f"REFUSED: the markers could not all be read (aws exit {r.returncode})")
    return [json.loads(f.read_text()) for f in files]


def main(a: list[str]) -> int:
    url, what = a[0], a[1]
    now = datetime.now(timezone.utc)
    if what == "check":
        dp.lock_check(now)
        when = max(now, dp.guard.LOCK_FROM)
        print(json.dumps({"refused": [s["id"] for s in json.load(sys.stdin)
                                      if not dp.guard.allowed(s["id"], s["lat"], s["lon"], when)]}))
        return 0
    store = dp.DevStore(url)
    if what == "markers":
        if store.bucket and (why := dp.on_main.problem()):   # once a run: it asks GitHub for main
            raise SystemExit(f"REFUSED: {why}")
        print(json.dumps(markers(store, Path(a[2]))))
    elif what == "put":
        if not a[2].startswith(PREFIX):
            raise SystemExit(f"REFUSED: the fetch writes only under {PREFIX}, not {a[2]}")
        store.put_new(a[2], Path(a[3]))
    else:
        raise SystemExit(__doc__)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
