#!/usr/bin/env python3
"""PR #28 review: the LIVE NBM line code (scripts/blend/nbm_snowline.py + nbm-line.js) vs the scored CF-veto line, on the real archive.
Lean on purpose (NBM rows only, 14 resorts, blocks within 96 h of issue); no scoring, no station reads.

    python3 -u scripts/verify/nbm_line_parity.py r2 <bucket> <account_id> <outDir>
    python3 -u scripts/verify/nbm_line_parity.py local <archiveDir> <outDir>

A. Same cycle: for every 12z cycle and lead 1-3, the live reader's rows -> JS nbmDays must give the line snow_level_check.nbm_days
   gives on the scored rows, and the same veto decision at the resort's mid.
B. Live cycle choice: simulated blends every 3 h on the issue day (archive lag 3 h and 6 h, 30 h age limit), newest usable
   00z/12z cycle as build.js does -> how often the live veto decision equals the scored (12z, lead days before) decision.
Report only; writes <outDir>/parity.json and parity.md.
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ROOT / "scripts" / "blend"))
import snow_level_check as SL  # noqa: E402
import nbm_snowline as R  # noqa: E402

IDS = sorted(sum(SL.RANGES.values(), ()))


def main(argv):
    t0 = time.time()
    mode = argv[0]
    args, out = (argv[1:3], Path(argv[3])) if mode == "r2" else (argv[1:2], Path(argv[2]))
    out.mkdir(parents=True, exist_ok=True)
    con, base = SL.connect(mode, args)
    raw = con.execute(f"""
      SELECT resort_id, issued_at, valid_start, variable, value, fetched_at FROM {SL.src(base, 'nbm')}
      WHERE parser_version = 'nbm-3' AND variable IN ('precip', 'snow_level_min', 'snow_level_max') AND resort_id IN {SL.lit(IDS)}
        AND hour(issued_at) IN (0, 12) AND valid_start < issued_at + INTERVAL 102 HOUR""").df()
    print(f"rows {len(raw)}, cycles {raw.issued_at.nunique()}, read {time.time() - t0:.0f} s", flush=True)
    key = ["resort_id", "issued_at", "variable", "valid_start"]
    # live semantics (nbm_snowline.read_blocks): newest fetch per key, nulls kept
    live = raw.sort_values("fetched_at").groupby(key, as_index=False).tail(1)
    # scored semantics (sheet_warm_check.load): nulls dropped first, 12z only
    sc = raw[raw.value.notna() & (pd.to_datetime(raw.issued_at, utc=True).dt.hour == 12)]
    sc = sc.sort_values("fetched_at").groupby(key, as_index=False).tail(1)
    del raw
    meta = SL.resorts_meta()
    doc = R.build_doc(live[["resort_id", "issued_at", "valid_start", "variable", "value"]], mode, 0.0, pd.Timestamp.now(tz="UTC"))
    cases = []
    for lead in (1, 2, 3):
        for r in SL.nbm_days(sc, meta, lead).itertuples():
            cases.append({"r": r.resort_id, "d": str(r.local_date), "lead": lead, "cycle": pd.Timestamp(r.cycle).strftime("%Y-%m-%dT%H:%M:%SZ"),
                          "py": None if r.nbm_line is None else float(r.nbm_line), "p": float(r.nbm_precip)})
    payload = {"resorts": doc["resorts"], "tz": {i: meta[i]["tz"] for i in IDS}, "mid": {i: meta[i]["mid_m"] for i in IDS}, "cases": cases}
    (out / "parity_in.json").write_text(json.dumps(payload))
    print(f"cases {len(cases)}; running JS", flush=True)
    js = subprocess.run(["node", str(HERE / "nbm_line_parity.mjs"), str(out / "parity_in.json")], capture_output=True, text=True)
    if js.returncode:
        raise SystemExit(f"node failed: {js.stderr[-800:]}")
    res = json.loads(js.stdout)
    (out / "parity.json").write_text(json.dumps(res, indent=1))
    md = ["# PR #28 parity on the real archive", "", f"- archive rows read: NBM 00z/12z, 14 resorts, <= 102 h; {time.time() - t0:.0f} s total", ""]
    a = res["A"]
    md += ["## A. Same 12z cycle: live reader + JS vs scored python", "",
           f"- resort-day-leads with a python line: {a['cases']}; JS line missing {a['js_missing']}, JS extra {a['js_extra']}, "
           f"line differs > 1e-6 m on {a['line_mismatch']} (max {a['max_abs']:.6f} m); veto decision differs on {a['veto_mismatch']}",
           f"- **{'PARITY OK' if not (a['js_missing'] or a['js_extra'] or a['line_mismatch'] or a['veto_mismatch']) else 'PARITY FAILED'}**", ""]
    md += ["## B. Live cycle choice vs the scored 12z (lead days before)", "",
           "| lag h | lead | sims | live has line | same cycle | 12 h older | older | newer | veto agrees (all) | veto agrees (NBM day precip >= 5 mm) | mean abs line diff m (wet) |",
           "|---|---|---|---|---|---|---|---|---|---|---|"]
    for k, v in sorted(res["B"].items()):
        md.append(f"| {v['lag']} | {v['lead']} | {v['n']} | {v['has'] / max(v['n'], 1):.3f} | {v['same'] / max(v['has'], 1):.3f} | {v['older12'] / max(v['has'], 1):.3f} | "
                  f"{v['older'] / max(v['has'], 1):.3f} | {v['newer'] / max(v['has'], 1):.3f} | {v['agree'] / max(v['cmp'], 1):.3f} ({v['cmp']}) | "
                  f"{v['agree_wet'] / max(v['cmp_wet'], 1):.3f} ({v['cmp_wet']}) | {v['dline_wet'] / max(v['cmp_wet'], 1):.0f} |")
    text = "\n".join(md) + "\n"
    (out / "parity.md").write_text(text)
    print(text, flush=True)
    return 1 if "PARITY FAILED" in text else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
