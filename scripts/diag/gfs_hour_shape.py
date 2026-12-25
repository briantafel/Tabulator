"""Where is the missing GFS water? Raw hourly Previous Runs replies: water, wet hours and nulls by lead and by hour within a 3-hour step."""
import gzip, json, sys, glob
import numpy as np
for f in sorted(glob.glob(sys.argv[1] + "/*.json.gz")):
    h = json.load(gzip.open(f))["hourly"]
    t = np.array([int(x[11:13]) for x in h["time"]])
    print("\n", f.split("/")[-1], h["time"][0], h["time"][-1])
    for l in range(0, 8):
        s = h.get("precipitation" + (f"_previous_day{l}" if l else ""))
        if s is None: print(" lead", l, "absent"); continue
        p = np.array([np.nan if v is None else v for v in s], float); ok = np.isfinite(p)
        by = [round(float(np.nansum(p[t % 3 == k])), 1) for k in range(3)]
        wet = [round(float(np.mean(p[ok & (t % 3 == k)] > 0)), 3) for k in range(3)]
        print(f" lead {l}: total {np.nansum(p):.1f} mm, nulls {(~ok).sum()}, water by hour mod 3 {by}, share of hours wet {wet}")
