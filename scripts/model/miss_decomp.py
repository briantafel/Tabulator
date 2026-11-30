#!/usr/bin/env python3
"""Where does the hit rate go? (read-only; public sources only; prints only). Brian 2026-11-29: "what would fix the hit rate".

    python3 scripts/model/miss_decomp.py <pairs.parquet> <public/blend.json>

blend-v1 on strict mid-tier SNOTEL/BC liquid pairs (Washington excluded), one row per resort-day-lead, same SQL as
resort_signal.py. For thresholds 2.5 and 10 mm and lead groups 1-3 / 4-7 it splits every false alarm and miss into:
  marginal   forecast and observation within a factor of 1.5 of the threshold (2.4 vs 2.6 mm; at 2.5 mm SNOTEL reads
             in 2.54 mm steps, so this is mostly sensor/rounding noise, not forecast skill)
  timing     the same resort had the event on the day before or after (right storm, wrong day)
  real       neither: a storm that was missed, or a storm that was invented
Then three bounds on CSI: strict; +-1 day tolerant (an event counts as hit if the other side has it within a day);
and "near-threshold flips free" (marginal misses count as hits, marginal false alarms as correct negatives).
Plus a day-alignment table per region (do forecast events line up with obs on d-1, d, d+1?) and the share of observed
2.5 mm events that are a single sensor step. Splits are pooled; 2026-27 is also shown on its own.
"""
from __future__ import annotations

import json
import sys

import duckdb
import numpy as np
import pandas as pd

R = 1.5
THR = (2.5, 10.0)


def load(pairs: str, blend_path: str) -> pd.DataFrame:
    bj = json.load(open(blend_path))
    con = duckdb.connect()
    con.execute(f"""CREATE TABLE d AS SELECT split_part(source_label, ':', 2) AS model, region, resort_id, local_date,
      lead_day AS lead, split, fc_amount AS fc, obs FROM read_parquet('{pairs}')
      WHERE source_label LIKE 'open-meteo-previous-runs:%' AND space = 'liquid' AND pair_quality = 'strict'
        AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL AND lead_day BETWEEN 1 AND 7
        AND split IN ('train', 'test', 'live') AND region <> 'Washington'""")
    con.execute("CREATE TABLE fac(model VARCHAR, lead INT, region VARCHAR, f DOUBLE)")
    con.executemany("INSERT INTO fac VALUES (?,?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), k.split('|')[2], v)
                                                        for k, v in bj["factors"].items()])
    con.execute("CREATE TABLE pool(model VARCHAR, lead INT, f DOUBLE)")
    con.executemany("INSERT INTO pool VALUES (?,?,?)", [(k.split('|')[0], int(k.split('|')[1]), v) for k, v in bj["pooled_factors"].items()])
    con.execute("CREATE TABLE w(lead INT, model VARCHAR, w DOUBLE)")
    con.executemany("INSERT INTO w VALUES (?,?,?)", [(int(l), m, v) for l, ws in bj["weights"].items() for m, v in ws.items()])
    b = con.execute("""SELECT resort_id, region, local_date, lead, split, any_value(obs) obs,
      sum(w.w * d.fc * coalesce(fac.f, pool.f, 1.0)) / sum(w.w) AS bl
      FROM d JOIN w USING (lead, model) LEFT JOIN fac USING (model, lead, region) LEFT JOIN pool USING (model, lead)
      GROUP BY ALL""").df()
    b["local_date"] = pd.to_datetime(b["local_date"])
    key = ["resort_id", "lead", "local_date"]
    for k, name in ((-1, "m1"), (1, "p1")):          # value on day d+k, placed on row d
        s = b[key + ["obs", "bl"]].copy()
        s["local_date"] = s["local_date"] - pd.Timedelta(days=k)
        b = b.merge(s.rename(columns={"obs": f"obs_{name}", "bl": f"bl_{name}"}), on=key, how="left")
    return b


def classify(x: pd.DataFrame, t: float) -> dict:
    f, o = x["bl"] >= t, x["obs"] >= t
    hit, fa, mi = f & o, f & ~o, ~f & o
    marg_fa = fa & (x["bl"] < t * R) & (x["obs"] >= t / R)
    marg_mi = mi & (x["bl"] >= t / R) & (x["obs"] < t * R)
    tim_fa = fa & ~marg_fa & ((x["obs_m1"] >= t) | (x["obs_p1"] >= t))
    tim_mi = mi & ~marg_mi & ((x["bl_m1"] >= t) | (x["bl_p1"] >= t))
    n = lambda m: int(m.sum())
    H, FA, M = n(hit), n(fa), n(mi)
    out = {"rows": len(x), "events": n(o), "H": H, "FA": FA, "M": M,
           "csi": H / max(H + FA + M, 1),
           "fa_marg": n(marg_fa), "fa_tim": n(tim_fa), "fa_real": FA - n(marg_fa) - n(tim_fa),
           "m_marg": n(marg_mi), "m_tim": n(tim_mi), "m_real": M - n(marg_mi) - n(tim_mi)}
    near_o = (x["obs"] >= t) | (x["obs_m1"] >= t) | (x["obs_p1"] >= t)
    near_f = (x["bl"] >= t) | (x["bl_m1"] >= t) | (x["bl_p1"] >= t)
    Ht = n(o & near_f); Mt = n(o & ~near_f); FAt = n(f & ~near_o)
    out["csi_tol"] = Ht / max(Ht + FAt + Mt, 1)
    out["csi_free"] = (H + n(marg_mi)) / max(H + n(marg_mi) + (FA - n(marg_fa)) + (M - n(marg_mi)), 1)
    return out


def line(tag: str, c: dict) -> str:
    bad = max(c["FA"] + c["M"], 1)
    return (f"  {tag:14} events {c['events']:5d}  H {c['H']:5d} FA {c['FA']:5d} M {c['M']:5d}  CSI {c['csi']:.3f} | "
            f"of the {bad} errors: marginal {100*(c['fa_marg']+c['m_marg'])/bad:3.0f}%  timing {100*(c['fa_tim']+c['m_tim'])/bad:3.0f}%  "
            f"real {100*(c['fa_real']+c['m_real'])/bad:3.0f}% (false storms {c['fa_real']}, missed storms {c['m_real']}) | "
            f"+-1 day CSI {c['csi_tol']:.3f}, near-threshold flips free {c['csi_free']:.3f}")


def main(pairs: str, blend_path: str) -> None:
    b = load(pairs, blend_path)
    print(f"rows: {len(b)} resort-day-leads; by winter {b.groupby('split').size().to_dict()}")
    for lo, hi in ((1, 3), (4, 7)):
        x = b[(b["lead"] >= lo) & (b["lead"] <= hi)]
        for t in THR:
            print(f"\nLeads {lo}-{hi}, threshold {t:g} mm (liquid)")
            print(line("all winters", classify(x, t)))
            print(line("2026-27 only", classify(x[x["split"] == "live"], t)))
    x = b[(b["lead"] <= 3)]
    print("\nBy region, leads 1-3, 2.5 mm")
    for region, g in x.groupby("region"):
        print(line(region, classify(g, 2.5)))
    print("\nDay alignment, leads 1-3, 2.5 mm: days where forecast >= 2.5 on day d and obs >= 2.5 on d-1 / d / d+1")
    print(f"  {'region':12} {'obs d-1':>8} {'obs d':>8} {'obs d+1':>8}   asymmetry (d+1 minus d-1, as % of d)")
    for region, g in list(x.groupby("region")) + [("ALL", x)]:
        f = g["bl"] >= 2.5
        a, c0, p = int((f & (g["obs_m1"] >= 2.5)).sum()), int((f & (g["obs"] >= 2.5)).sum()), int((f & (g["obs_p1"] >= 2.5)).sum())
        print(f"  {region:12} {a:8d} {c0:8d} {p:8d}   {100*(p-a)/max(c0,1):+.1f}%")
    ev = b[(b["lead"] == 1) & (b["obs"] >= 2.5)]
    print(f"\nSensor step: of {len(ev)} observed 2.5+ mm resort-days, {100*(ev['obs'] < 5.1).mean():.0f}% are a single 2.54 mm step "
          f"(< 5.1 mm) and {100*(ev['obs'] < 7.7).mean():.0f}% are two steps or fewer")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2])
