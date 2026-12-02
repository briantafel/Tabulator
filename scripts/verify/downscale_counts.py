#!/usr/bin/env python3
"""Sample-size counts only (G1 and discordant-pair accumulation) from a station-day table. NO skill numbers: no CSI, POD, FAR,
bootstrap or verdict, so it can be read even when G0 failed and no scores may be reported.

    python3 scripts/verify/downscale_counts.py claude/downscale-run-run-1/station_days.csv [out.json]
"""
import json
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import downscale_score as SC  # noqa: E402


def counts(csv_path):
    gates = json.loads(SC.GATES.read_text())
    thr = gates["thresholds_mm_per_day"]["primary"]
    bins = [tuple(b) for b in gates["strata"]["lead_bins_h_to_window_end"]]
    rows, dropped = SC.load(csv_path)
    out = {"gates_version": gates["version"], "threshold_mm": thr, "rows_with_all_three_values": len(rows), "rows_dropped_missing": dropped, "strata": {}}
    for ver in sorted({r["ver"] for r in rows}):
        for cyc in sorted({r["cycle"] for r in rows}):
            for lb in bins:
                sub = [r for r in rows if r["ver"] == ver and r["cycle"] == cyc and SC.lead_bin(r["lead_h"], bins) == lb]
                if not sub:
                    continue
                ok, have, short = SC.g1(sub, gates["gates"]["G1_sample"], thr)
                disc = Counter()                       # discordant = ds and cell call the day differently at the threshold
                for r in sorted(sub, key=lambda r: r["date"]):
                    if (r["cell_mm"] >= thr) != (r["ds_mm"] >= thr):
                        disc[r["date"].strftime("%Y-%m")] += 1
                months = sorted({r["date"].strftime("%Y-%m") for r in sub})
                cum, run = {}, 0
                for m in months:
                    run += disc[m]
                    cum[m] = run
                out["strata"][f"{ver} {cyc} {lb[0]}-{lb[1]}h"] = {
                    "G1_pass": ok, "have": have, "short": short, "discordant_by_month": {m: disc[m] for m in months},
                    "discordant_cumulative": cum,
                    "station_days_where_ds_differs_from_cell_at_any_amount": sum(1 for r in sub if abs(r["ds_mm"] - r["cell_mm"]) > 1e-6),
                    "station_days_either_ge_2.5mm": sum(1 for r in sub if r["cell_mm"] >= 2.5 or r["ds_mm"] >= 2.5)}
    return out


if __name__ == "__main__":
    res = counts(sys.argv[1])
    txt = json.dumps(res, indent=1, default=str)
    print(txt)
    if len(sys.argv) > 2:
        Path(sys.argv[2]).write_text(txt + "\n")
