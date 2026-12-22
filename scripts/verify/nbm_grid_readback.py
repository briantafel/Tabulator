#!/usr/bin/env python3
"""Read-back of the Tahoe NBM grid backfill against the archive's resort-point NBM rows (read-only; writes nothing to R2).

    python3 scripts/verify/nbm_grid_readback.py <bucket> <account_id> <workDir>

For every cycle file under nbm-grid/v1/region=tahoe/ and each of the 8 Tahoe resorts: take the grid cell the archive row itself
names (lat/lon of the archive's nearest grid point), read ASNOW (m -> cm) at every lead, and compare with the archive's
source=nbm, variable=snow row for the same resort, issued_at and valid_end. Cells missing on either side are counted, never zero.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import duckdb
import numpy as np

bucket, acct, work = sys.argv[1], sys.argv[2], Path(sys.argv[3])
RES = ["palisades", "heavenly", "kirkwood", "sugar-bowl", "northstar", "mt-rose", "sierra-at-tahoe", "homewood"]
ep = f"https://{acct}.r2.cloudflarestorage.com"
dst = work / "grid"
dst.mkdir(parents=True, exist_ok=True)
r = subprocess.run(["aws", "s3", "cp", f"s3://{bucket}/nbm-grid/v1/region=tahoe/", str(dst), "--recursive", "--only-show-errors", "--endpoint-url", ep],
                   capture_output=True, text=True)
if r.returncode:
    sys.exit(f"download failed: {r.stderr[-300:]}")
npzs = sorted(dst.rglob("cycle=*.npz"))
markers = sorted(dst.rglob("done/*.json"))
print(f"grid objects: {len(npzs)} npz, {len(markers)} done markers")

con = duckdb.connect()
con.execute("INSTALL httpfs; LOAD httpfs; SET TimeZone='UTC';")
con.execute(f"SET s3_region='auto'; SET s3_endpoint='{acct}.r2.cloudflarestorage.com'; SET s3_url_style='path';")
con.execute(f"SET s3_access_key_id='{os.environ['AWS_ACCESS_KEY_ID']}'; SET s3_secret_access_key='{os.environ['AWS_SECRET_ACCESS_KEY']}';")
rid = ",".join(f"'{x}'" for x in RES)
rows = con.execute(f"""SELECT resort_id, strftime(issued_at, '%Y%m%d%H') cyc, strftime(valid_end, '%Y-%m-%dT%H') ve, lat, lon, value, parser_version, fetched_at
  FROM read_parquet('s3://{bucket}/archive/source=nbm/month=*/*.parquet', union_by_name=true)
  WHERE variable='snow' AND resort_id IN ({rid}) AND hour(issued_at)=12
  QUALIFY row_number() OVER (PARTITION BY resort_id, issued_at, valid_end ORDER BY fetched_at DESC) = 1""").fetchall()
arch = {(a[0], a[1], a[2]): a for a in rows}
print(f"archive snow rows (8 Tahoe resorts, 12z, deduped): {len(arch)}; parser versions: {sorted({a[6] for a in rows})}")

from datetime import datetime, timedelta, timezone
n = nan_grid = nan_arch = no_arch = bad_cell = 0
maxd, sum_abs, big = 0.0, 0.0, []
cyc_with, cyc_without = set(), set()
per = {k: [0, 0.0] for k in RES}
for p in npzs:
    z = np.load(p, allow_pickle=False)
    meta = json.loads(str(z["meta"]))
    cyc = datetime.strptime(meta["cycle"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    tag = f"{cyc:%Y%m%d%H}"
    lat, lon, leads, a = z["lat"], z["lon"], z["leads"], z["asnow_m"]
    hit = False
    for res in RES:
        for i, l in enumerate(leads):
            ve = f"{cyc + timedelta(hours=int(l)):%Y-%m-%dT%H}"
            row = arch.get((res, tag, ve))
            if row is None:
                no_arch += 1
                continue
            hit = True
            d2 = (lat - row[3]) ** 2 + ((lon - row[4]) * np.cos(np.radians(row[3]))) ** 2
            j = np.unravel_index(int(np.argmin(d2)), d2.shape)
            if d2[j] > (0.002) ** 2:
                bad_cell += 1
                continue
            g = float(a[i][j]) * 100.0
            if not np.isfinite(g):
                nan_grid += 1
                continue
            d = abs(g - row[5])
            n += 1
            sum_abs += d
            per[res][0] += 1
            per[res][1] = max(per[res][1], d)
            if d > maxd:
                maxd = d
            if d > 0.05:
                big.append((tag, res, int(l), round(g, 3), row[5]))
    (cyc_with if hit else cyc_without).add(tag)
print(f"COMPARED {n} resort-block pairs over {len(cyc_with)} cycles; max abs diff {maxd:.4f} cm, mean abs diff {sum_abs / max(n, 1):.5f} cm")
print(f"grid NaN where archive has a value: {nan_grid}; archive cell not found in grid crop: {bad_cell}; grid blocks with no archive row: {no_arch}")
print(f"cycles with no archive rows at all (not comparable): {len(cyc_without)}" + (f" e.g. {sorted(cyc_without)[:5]}" if cyc_without else ""))
print("per resort (n, max abs diff cm): " + "; ".join(f"{k} {v[0]}, {v[1]:.4f}" for k, v in per.items()))
print(f"pairs differing by more than 0.05 cm: {len(big)}" + (f" e.g. {big[:8]}" if big else ""))
sys.exit(0 if not bad_cell and not big and n else 1)
