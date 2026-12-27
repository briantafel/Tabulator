#!/usr/bin/env python3
"""Read-only: each model's record on very wet days. Measures only; proposes and tunes nothing. Never merge. Public sources only.

    python3 scripts/diag/wet_model_record.py <pairs.parquet>

Definitions, fixed before the first run:
- Rows: strict mid-tier SNOTEL pairs, West without Washington, all three models present, issued on or before 2026-12-24
  (later issues belong to the registered forward test and are not read).
- Truth "swe" = daily SWE gain (the house truth); it misses rain that runs off the pillow. Truth "gauge" = daily precipitation-gauge gain,
  which has the rain but can catch too little snow. Both are printed. Missing is dropped; over 150 mm is NULL in the table.
- GFS at leads 5-7 before this season holds about a third of its water. "sound" = lead 4 in all winters and leads 5-7 this season only.
- Factored = each model x its shipped region factor, with GFS at 5-7 on the lead-4 factor (live since 2026-12-27). The factors were fitted on 2024-25,
  so factored numbers use 2025-26 and this season only; raw is printed on the same winters beside them.
- Outlier: one model >= 40 mm and >= 2 x the mean of the other two.
- Storm: dates no more than 2 days apart. Ranges: 90%, the wider of 7-day and 3-day date blocks.
"""
import json
import sys
from pathlib import Path

import duckdb
import numpy as np

ROOT = Path(__file__).resolve().parents[2]
M = ("gem_seamless", "ecmwf_ifs025", "gfs_seamless")
N = dict(zip(M, ("GEM", "ECMWF", "GFS")))
SEED, N_BOOT, TS = 20261224, 2000, (40., 60., 80.)


def load(pairs):
    blend = json.loads((ROOT / "public/blend.json").read_text())
    con = duckdb.connect()
    r = con.execute(f"""SELECT resort_id, region, local_date, lead_day, split, any_value(station_id), any_value(obs_swe_gain_mm), any_value(obs_precip_gain_mm),
          {', '.join(f"max(fc_amount) FILTER (split_part(source_label, ':', 2) = '{m}')" for m in M)}
        FROM read_parquet('{pairs}')
        WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid' AND truth_source = 'snotel'
          AND lead_day BETWEEN 1 AND 7 AND region <> 'Washington' AND local_date - CAST(lead_day AS INTEGER) <= DATE '2026-12-24'
        GROUP BY ALL""").fetchall()
    n_all = len(r)
    r = [x for x in r if all(v is not None for v in x[8:11])]
    c = list(zip(*r))
    nan = lambda v: np.array([np.nan if a is None else a for a in v], float)  # noqa: E731
    x = {"resort": np.array(c[0]), "region": np.array(c[1]), "date": np.array(c[2], "datetime64[D]"), "lead": np.array(c[3], int), "split": np.array(c[4]),
         "station": np.array(c[5], str), "swe": nan(c[6]), "gauge": nan(c[7])}
    for i, m in enumerate(M):
        raw = nan(c[8 + i])
        f = []
        for reg, l in zip(x["region"], x["lead"]):
            l = 4 if m == "gfs_seamless" and l > 4 else int(l)
            f.append(blend["factors"].get(f"{m}|{l}|{reg}", blend["pooled_factors"].get(f"{m}|{l}", 1.0)))
        x["raw_" + m], x["fac_" + m] = raw, raw * np.array(f)
    x["sound"] = (x["lead"] <= 4) | (x["split"] == "live")
    print(f"rows {n_all}, with all three models {len(r)}; dates {x['date'].min()} to {x['date'].max()}; splits", dict(zip(*(v.tolist() for v in np.unique(x["split"], return_counts=True)))))
    return x


def sub(x, m):
    return {k: v[m] for k, v in x.items()}


def boot(dates, fn, *cols):
    day, best = dates.astype(int), None
    for n in (7, 3):
        _, inv = np.unique(day // n, return_inverse=True)
        k = inv.max() + 1
        idx = np.random.default_rng(SEED).integers(0, k, (N_BOOT, k))
        with np.errstate(all="ignore"):
            v = fn(*[np.bincount(inv, c.astype(float), k)[idx].sum(1) for c in cols])
        v = v[np.isfinite(v)]
        r = np.percentile(v, [5, 95]) if len(v) else np.array([np.nan, np.nan])
        if best is None or r[1] - r[0] > best[1] - best[0]:
            best = r
    return f"{best[0]:.2f}-{best[1]:.2f}"


def storm_ids(dates):
    d = np.unique(dates)
    s = np.cumsum(np.r_[0, np.diff(d).astype(int) > 2])
    return s[np.searchsorted(d, dates)], d, s


def nds(dates):
    if not len(dates):
        return "0/0/0"
    _, d, s = storm_ids(dates)
    return f"{len(dates)}/{len(d)}/{s[-1] + 1}"


csi = lambda h, f, o: h / (f + o - h)  # noqa: E731


def record(x, title, kind, models=M):
    for truth in ("swe", "gauge"):
        y = sub(x, np.isfinite(x[truth]))
        o = y[truth]
        print(f"\n### {title} | {kind} | truth {truth}: {len(o)} rows, {len(np.unique(y['date']))} dates, {len(np.unique(y['station']))} stations")
        print("| model | >= mm | calls rows/dates/storms | said | fell | fell/said (90%) | events rows/dates/storms | POD (90%) | FAR (90%) | CSI (90%) | freq bias (90%) |\n" + "|---" * 11 + "|")
        for t in TS:
            e = o >= t
            for m in models:
                p = y[f"{kind}_{m}"]
                f = p >= t
                if not f.any():
                    print(f"| {N[m]} | {t:g} | 0/0/0 | | | | {nds(y['date'][e])} |"); continue
                h, nf, ne = (e & f).sum(), f.sum(), e.sum()
                with np.errstate(all="ignore"):
                    B = lambda fn, *c: boot(y["date"], fn, *c)  # noqa: E731
                    print(f"| {N[m]} | {t:g} | {nds(y['date'][f])} | {p[f].mean():.0f} | {o[f].mean():.0f} | {o[f].sum() / p[f].sum():.2f} ({boot(y['date'][f], lambda a, b: a / b, o[f], p[f])}) | {nds(y['date'][e])} | "
                          f"{h / ne:.2f} ({B(lambda a, b: a / b, e & f, e)}) | {1 - h / nf:.2f} ({B(lambda a, b: 1 - a / b, e & f, f)}) | {csi(h, nf, ne):.2f} ({B(csi, e & f, f, e)}) | {nf / ne:.2f} ({B(lambda a, b: a / b, f, e)}) |")


def outliers(x, title, kind):
    P = np.stack([x[f"{kind}_{m}"] for m in M])
    print(f"\n### OUTLIERS {title} | {kind}: {len(P[0])} rows")
    print("| outlier | truth | rows/dates/storms | stations | outlier said | other two | fell | fell/outlier (90%) | fell/other two (90%) | closer to outlier: rows, dates, storms | place 0=others 1=outlier (90%) | reached outlier | same model 40+, not outlier: rows/dates/storms, fell/said (90%) |\n" + "|---" * 13 + "|")
    keep = {}
    for i, m in enumerate(M):
        oth = (P.sum(0) - P[i]) / 2
        big = P[i] >= 40
        out = big & (P[i] >= 2 * oth)
        for truth in ("swe", "gauge"):
            ok = np.isfinite(x[truth])
            k = out & ok
            if not k.any():
                print(f"| {N[m]} | {truth} | 0/0/0 (without truth: {(out & ~ok).sum()}) |"); continue
            d, o, p, q = x["date"][k], x[truth][k], P[i][k], oth[k]
            sid, _, _ = storm_ids(d)
            cl = lambda key: np.array([abs(o[key == u].mean() - p[key == u].mean()) < abs(o[key == u].mean() - q[key == u].mean()) for u in np.unique(key)])  # noqa: E731
            cd, cs = cl(d), cl(sid)
            j = big & ~out & ok
            nj = f"{nds(x['date'][j])}, {x[truth][j].sum() / P[i][j].sum():.2f} ({boot(x['date'][j], lambda a, b: a / b, x[truth][j], P[i][j])})" if j.any() else "none"
            print(f"| {N[m]} | {truth} | {nds(d)} (without truth: {(out & ~ok).sum()}) | {len(np.unique(x['station'][k]))} | {p.mean():.0f} | {q.mean():.0f} | {o.mean():.0f} | {o.sum() / p.sum():.2f} ({boot(d, lambda a, b: a / b, o, p)}) | "
                  f"{o.sum() / q.sum():.2f} ({boot(d, lambda a, b: a / b, o, q)}) | {(abs(o - p) < abs(o - q)).sum()}/{len(o)}, {cd.sum()}/{len(cd)}, {cs.sum()}/{len(cs)} | {(o - q).sum() / (p - q).sum():.2f} ({boot(d, lambda a, b: a / b, o - q, p - q)}) | {(o >= p).sum()}/{len(o)} | {nj} |")
            if truth == "swe":
                keep[m] = (k, sid, oth, P[i])
    return keep


def storm_list(x, keep, title):
    print(f"\n#### Storms with an outlier, {title}: rows, resorts, leads: outlier said / other two / swe / gauge")
    for m, (k, sid, oth, p) in keep.items():
        y = sub(x, k)
        for u in np.unique(sid):
            s = sid == u
            g = y["gauge"][s]
            print(f"{N[m]} {y['date'][s].min()}..{y['date'][s].max()} {s.sum()} rows, {len(np.unique(y['resort'][s]))} resorts ({', '.join(np.unique(y['region'][s]))}), leads {sorted(set(y['lead'][s].tolist()))}: "
                  f"{p[k][s].mean():.0f} / {oth[k][s].mean():.0f} / {y['swe'][s].mean():.0f} / {np.nanmean(g) if np.isfinite(g).any() else float('nan'):.0f}")


def main(pairs):
    x = load(pairs)
    print("\n## Feed check: volume said / swe gain, by winter and lead (all rows with swe); the last block is mean mm said on the same rows")
    ok = np.isfinite(x["swe"])
    for s in ("hist", "train", "test", "live"):
        for m in M:
            c = []
            for l in range(1, 8):
                k = ok & (x["split"] == s) & (x["lead"] == l)
                c.append(f"{x['raw_' + m][k].sum() / x['swe'][k].sum():.2f}" if k.sum() > 200 else "-")
            print(s, N[m], "leads 1-7:", " ".join(c), "| dates", len(np.unique(x["date"][ok & (x["split"] == s)])))
    near, far, ca = x["lead"] <= 3, x["lead"] >= 4, x["region"] == "California"
    use = np.isin(x["split"], ["train", "test", "live"])
    jud = np.isin(x["split"], ["test", "live"])
    print("\n## Calls of 40+ mm (raw) with no swe truth (dropped, never zero), and the largest values ever said")
    for m in M:
        p = x["raw_" + m]
        b = use & (p >= 40)
        print(N[m], f"calls {b.sum()}, no swe {(b & ~ok).sum()}, no gauge {(b & ~np.isfinite(x['gauge'])).sum()}")
        for sc, mk in (("California", ca), ("elsewhere", ~ca)):
            seen = set()
            for i in np.argsort(-np.where(use & mk, p, -1)):
                k = (x["resort"][i], str(x["date"][i]))
                if k in seen:
                    continue
                seen.add(k)
                print(f"  top {sc}: {k[0]} {k[1]} lead {x['lead'][i]}: {N[m]} {p[i]:.0f}, others " + "/".join(f"{x['raw_' + o][i]:.0f}" for o in M if o != m) + f", swe {x['swe'][i]:.0f}, gauge {x['gauge'][i]:.0f}")
                if len(seen) >= 6:
                    break
    for sc, mk in (("West", np.ones(len(ca), bool)), ("California", ca)):
        for lb, lm, note in (("leads 1-3", near, ""), ("leads 4-7", far & x["sound"], " (sound rows: lead 4 all winters, 5-7 this season)")):
            record(sub(x, use & mk & lm), f"{sc}, {lb}{note}, 3 winters", "raw")
            record(sub(x, jud & mk & lm), f"{sc}, {lb}{note}, 2025-26 + this season", "raw")
            record(sub(x, jud & mk & lm), f"{sc}, {lb}{note}, 2025-26 + this season", "fac")
        record(sub(x, use & mk & far), f"{sc}, leads 4-7, every row, 3 winters (GFS left out)", "raw", M[:2])
        record(sub(x, jud & mk & far), f"{sc}, leads 4-7, every row, 2025-26 + this season (GFS left out)", "fac", M[:2])
        for lb, lm in (("leads 1-3", near), ("leads 4-7 sound rows", far & x["sound"])):
            y = sub(x, use & mk & lm)
            storm_list(y, outliers(y, f"{sc}, {lb}, 3 winters", "raw"), f"{sc}, {lb}, raw")
            y = sub(x, jud & mk & lm)
            outliers(y, f"{sc}, {lb}, 2025-26 + this season", "raw")
            outliers(y, f"{sc}, {lb}, 2025-26 + this season", "fac")
    print("\n## GEM alone by lead (raw, 3 winters, 40+ mm): lead, calls, fell/said swe, gauge")
    for sc, mk in (("West", np.ones(len(ca), bool)), ("California", ca)):
        for l in range(1, 8):
            for m in M:
                k = use & mk & (x["lead"] == l) & (x["raw_" + m] >= 40) & x["sound"]
                c = []
                for truth in ("swe", "gauge"):
                    j = k & np.isfinite(x[truth])
                    c.append(f"{truth} {nds(x['date'][j])} {x[truth][j].sum() / x['raw_' + m][j].sum():.2f} ({boot(x['date'][j], lambda a, b: a / b, x[truth][j], x['raw_' + m][j])})" if j.any() else "none")
                print(sc, l, N[m], "; ".join(c))


if __name__ == "__main__":
    main(sys.argv[1])
