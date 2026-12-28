#!/usr/bin/env python3
"""Read-only follow-up to error_budget.py C7 (run 52229403921): the same snow chain on 2025-26 and this season to 2026-12-25. Never merge. No ratio formula is fitted or proposed.
Run only after the ratio and big-day rules were pushed (claude/prereg-wet-snow-2026-12-28, 37d7be0f and 892aca46).
    python3 scripts/diag/snow_chain.py <pairs.parquet> <wpairs.parquet> -
Ours here = slr-v3 with the warm cap (leads 1-3) at the station height, before NBM's snow line. Seen dates; description only."""
from pathlib import Path

src = (Path(__file__).parent / "error_budget.py").read_text().split("\nx = load(); print(")[0]
exec(compile(src, "error_budget.py", "exec"))


def snow(sps, title):
    print(f"\n## Snow chain on boards, {title}: cm called / cm on the board, split into water and centimetres per water")
    e = {z["id"]: slr["regions"][slr["region_of"][z["id"]]] if slr["regions"].get(slr["region_of"].get(z["id"]), {}).get("promoted") else slr for z in RZ}
    con.execute("CREATE OR REPLACE TABLE rz(resort_id VARCHAR, tz VARCHAR)"); con.executemany("INSERT INTO rz VALUES (?,?)", [(z["id"], z["tz"]) for z in RZ])
    r = con.execute(f"""WITH o AS (SELECT DISTINCT resort_id, region, station_id, elev_class, coalesce(delev_mid,0) dz, ws, we, space, obs FROM read_parquet('{wpairs}') WHERE truth_source = 'cocorahs' AND split IN ({sps})),
        b AS (SELECT l.*, s.obs snow, CAST(timezone(z.tz, l.ws + (l.we - l.ws) / 2) AS DATE) d FROM o l JOIN o s ON l.space = 'liquid' AND s.space = 'snow' AND l.resort_id = s.resort_id AND l.station_id = s.station_id AND l.ws = s.ws AND l.we = s.we JOIN rz z ON z.resort_id = l.resort_id),
        f AS (SELECT DISTINCT resort_id, station_id, ws, we, split_part(source_label, ':', 2) m, source_label, issue_key, lead_day l, fc FROM read_parquet('{wpairs}') WHERE truth_source = 'cocorahs' AND split IN ({sps}) AND space = 'liquid' AND source = 'open-meteo-previous-runs' AND lead_day BETWEEN 1 AND 3),
        t AS (SELECT resort_id, source_label, issue_key, local_date d, avg(fc_temp_c) t FROM read_parquet('{pairs}') WHERE split IN ({sps}) AND NOT paid AND local_date <= DATE '2026-12-26' AND source = 'open-meteo-previous-runs' AND space = 'liquid' AND tier = 'mid' AND fc_temp_c IS NOT NULL GROUP BY ALL)
        SELECT b.resort_id, any_value(b.region), b.station_id, any_value(b.elev_class), any_value(b.dz), b.we, any_value(b.d), any_value(b.obs), any_value(b.snow), f.l, {', '.join(f"max(f.fc) FILTER (f.m = '{m}')" for m in M)}, avg(t.t)
        FROM b JOIN f USING (resort_id, station_id, ws, we) JOIN t ON t.resort_id = b.resort_id AND t.source_label = f.source_label AND t.issue_key = f.issue_key AND t.d = b.d GROUP BY b.resort_id, b.station_id, b.we, f.l""").fetchall()
    out, seen = [], set()
    w0 = slr["warm"]
    for q in sorted(r, key=lambda q: (q[2], str(q[5]), q[9], q[0])):
        if None in q[10:13] or (q[2], q[5], q[9]) in seen: continue
        seen.add((q[2], q[5], q[9])); _, F, _, _ = ship(np.array(q[10:13], float), int(q[9]), q[1], q[0]); T = q[13] - .0065 * q[4]; L = e[q[0]]
        ratio = 0 if T > 2 else min(np.clip(L["a"] + L["b"] * T, *slr["clamp"]), np.interp(T, w0["t"], w0["r"]) if T >= w0["t"][0] else 99)
        out.append((q[1], q[3], q[2], q[6], F, q[7], F * ratio / 10, q[8], T))
    c = list(zip(*out)); reg, ec, st, d, F, O, Fc, Oc, T = (np.array(v) for v in c); d = d.astype("datetime64[D]")
    print("| area | F >= | rows/dates/storms | stations | cm called / board (90% by storm) | water called / gauge | cm per water called / measured | share of our cm on boards with under 1 cm per 10 mm | same cm-per-water, T <= 0 and snow only |\n|" + "---|" * 9)
    for cls in (("slope", "upper"), ("slope", "upper", "base")):
     print("| height classes", "/".join(cls), "|")
     for ar, regs in (("California+Nevada", ("California", "Nevada")), ("West", WESTR + ("Washington",)), ("Northeast", ("Vermont", "New York"))):
        for t in (0, 25, 50):
            m = np.isin(reg, regs) & (F >= t) & np.isin(ec, cls)
            if m.sum() < 8: continue
            b = blocks(d[m], d[m], t > 0); k = b.max() + 1; f, o = np.bincount(b, Fc[m], k), np.bincount(b, Oc[m], k); i = np.random.default_rng(1).integers(0, k, (NB, k)); v = f[i].sum(1) / np.maximum(o[i].sum(1), 1e-9)
            A, W = Fc[m].sum() / Oc[m].sum(), F[m].sum() / O[m].sum(); wf, wo = np.bincount(b, F[m], k)[i].sum(1), np.bincount(b, O[m], k)[i].sum(1); rv = v / (wf / np.maximum(wo, 1e-9)); rr = m & (Oc < O / 10) & (O >= 2.5); s = m & (T <= 0) & (Oc > 0) & (O >= 2.5)
            print(f"| {ar} | {t} | {m.sum()}/{len(np.unique(d[m]))}/{len(np.unique(storms(d[m])[1]))} | {len(np.unique(st[m]))} | {A:.2f} ({np.percentile(v, 5):.2f}-{np.percentile(v, 95):.2f}) | {W:.2f} | {A / W:.2f} ({np.percentile(rv, 5):.2f}-{np.percentile(rv, 95):.2f}) | {Fc[rr].sum() / max(Fc[m].sum(), 1e-9):.2f} | {(Fc[s].sum() / F[s].sum()) / (Oc[s].sum() / O[s].sum()) if s.sum() > 5 else float('nan'):.2f} (n {s.sum()}) |")


snow("'test'", "2025-26 (outside the fit)")
snow("'test', 'live'", "2025-26 and this season to 12-25 (outside the fit)")
snow("'train'", "2024-25 (ratio line fitted here)")
