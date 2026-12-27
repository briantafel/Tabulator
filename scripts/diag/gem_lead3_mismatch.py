#!/usr/bin/env python3
"""Read-only: the lead 3 GEM water factor and weight were set on GDPS days; this season lead 3 is RDPS. How big is that? Never merge. Public sources only.
    python3 scripts/diag/gem_lead3_mismatch.py <pairs.parquet> <raw gem replies dir> <live forecast tars dir> <blend-forecast.json from main> <out dir>

DESCRIPTIVE, NOT A TEST. These dates have been seen (runs 52136420774, 52137856512, 52182472518, 52183786126). No rule is proposed or tuned. "Factor 1" and "lead 2 factor" are arithmetic to
show size, not tested fixes. Issues after 2026-12-24 are not read against truth; missing truth is dropped, never zero. Everything below was written before this script's first run:

A. Where the factor came from. blend.py's own arithmetic (sum obs / sum forecast per region, shrunk n/(n+40) to the pooled one, 0.5-2) redone on the 2024-25 rows of today's pairs file, beside
   the live lead 3 factor; and the hour shape (3-hourly = GDPS, hourly = RDPS or HRDPS) of exactly those rows. Inverse-MSE weights at lead 3 by winter, same arithmetic with the live factors.
   Leads 1 and 2: log(lead 1 / lead 2 GEM water) per resort on the HRDPS grid and per winter. The same pattern in all winters = no switch at lead 1.
B. Volume, forecast / observed on ALL days (truth SWE; gauge beside it), by region: GEM lead 3 in 2024-25 and 2025-26 (GDPS), this season (RDPS), this season lead 4 (GDPS) and lead 2 (RDPS);
   ECMWF and GFS at lead 3 as a check on the winter itself. Then this season's lead 3 GEM with the live factor: nearer to what fell or further? = change in |ln(forecast / observed)|, 90%.
C. Source effect without truth: GEM lead 3 / lead 4 water on the same resort-days, per winter. Past winters both are GDPS; this season RDPS / GDPS. One extra day of lead is in it in every winter.
D. The blend's water at lead 3, this season, with GEM's factor live, 1, and the lead 2 factor: mm per resort-day, and percent, all days and days the live blend says 10+ and 20+ mm.
E. CSI, POD, FAR, frequency bias at 10, 20, 40 mm, GEM lead 3 raw and factored, this season (RDPS), and 2025-26 (GDPS, the only past winter the factor was not fitted on); factored minus raw CSI.
   Under 10 event storms (event dates no more than 2 days apart) is marked TOO FEW: no conclusion. Under 3 event storms only counts are printed.
F. The feed the app really used: one live reply a day (first at or after 14Z, else the day's last), local day 3, GEM only. The hour where GEM turns from hourly (RDPS) to even thirds (GDPS) is found from
   all resorts together (best split of 3 h steps with 1 mm+, +48 h to +132 h). RDPS hours in local day 3, share of its water, and volume against SWE beside the archived lead 3 on the same rows.
G. Newest issued blend: recomputed from its raw reply (must equal the issued water where one rule set applies), lead 3 day per resort: RDPS and GDPS hours and mm, factor, mm the factor adds.
H. Sample: event storms of 10 / 20 / 40 mm per region so far, days covered, and storms needed = storms x (half width / difference)^2 if the difference stays as it is.
Ranges: 90%, the wider of 7-day and 3-day date blocks. This season has only about 8 seven-day blocks, so its ranges are likely too narrow.
Washington (truth problem) and Canada (one station near Fernie, SWE only) are shown in B-D but are not in "West".
"""
import csv
import gzip
import hashlib
import io
import json
import re
import sys
import tarfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import gem_by_lead_source as S  # noqa: E402
import wet_model_record as W  # noqa: E402

G, E, F = W.M
SHA = "346bf9783e0646b191c00616101e09408aebcb2124ee3882ef54f0427bf00e21"
WIN = S.WIN
RES = []
BL = json.loads((W.ROOT / "public/blend.json").read_text())
RES_JSON = json.loads((W.ROOT / "src/data/resorts.json").read_text())["resorts"]
TZ = {r["id"]: r["tz"] for r in RES_JSON}
REGION = {r["id"]: r["region"] for r in RES_JSON}
GRID = {"big-sky", "grand-targhee", "jackson-hole", "mt-hood-meadows", "mt-hood-skibowl", "sun-valley", "timberline"}   # run 52182472518, part 2b


def fac(m, l, reg):
    return BL["factors"].get(f"{m}|{l}|{reg}", BL["pooled_factors"][f"{m}|{l}"])


def boot(dates, fn, *cols):
    """as wet_model_record.boot, but returns numbers"""
    day, best = dates.astype(int), (np.nan, np.nan)
    for n in (7, 3):
        _, inv = np.unique(day // n, return_inverse=True)
        k = inv.max() + 1
        idx = np.random.default_rng(W.SEED).integers(0, k, (W.N_BOOT, k))
        with np.errstate(all="ignore"):
            v = fn(*[np.bincount(inv, c.astype(float), k)[idx].sum(1) for c in cols])
        v = v[np.isfinite(v)]
        if len(v):
            r = np.percentile(v, [5, 95])
            if not np.isfinite(best[0]) or r[1] - r[0] > best[1] - best[0]:
                best = tuple(r)
    return best


def load(pairs):
    con = duckdb.connect()
    r = con.execute(f"""SELECT resort_id, region, local_date, lead_day, split, any_value(truth_source), any_value(obs_swe_gain_mm), any_value(obs_precip_gain_mm),
          {', '.join(f"max(fc_amount) FILTER (split_part(source_label, ':', 2) = '{m}')" for m in W.M)}
        FROM read_parquet('{pairs}') WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid'
          AND lead_day BETWEEN 1 AND 4 AND split IN ('train', 'test', 'live') AND local_date - CAST(lead_day AS INTEGER) <= DATE '2026-12-24' GROUP BY ALL""").fetchall()
    c = list(zip(*[q for q in r if q[8] is not None]))
    nan = lambda v: np.array([np.nan if a is None else a for a in v], float)  # noqa: E731
    x = {"resort": np.array(c[0]), "region": np.array(c[1]), "date": np.array(c[2], "datetime64[D]"), "lead": np.array(c[3], int), "split": np.array(c[4]), "truth": np.array(c[5], str), "swe": nan(c[6]), "gauge": nan(c[7])}
    for i, m in enumerate(W.M):
        x[m] = nan(c[8 + i])
    x["west"] = (x["truth"] == "snotel") & (x["region"] != "Washington")
    x["f3"] = np.array([fac(G, 3, q) for q in x["region"]])
    x["f2"] = np.array([fac(G, 2, q) for q in x["region"]])
    return x


def scopes(x):
    ca, gt = x["region"] == "California", x["resort"] == "grand-targhee"
    out = [("West", x["west"]), ("West no Targhee", x["west"] & ~gt), ("West no California", x["west"] & ~ca)]
    return out + [(r, x["region"] == r) for r in sorted(set(x["region"].tolist()))]


def rng(t, d=2):
    return f"{t[0]:.{d}f}..{t[1]:.{d}f}"


def vol(x, k, m, truth="swe", mult=None):
    k = k & np.isfinite(x[truth]) & np.isfinite(x[m])
    if k.sum() < 60 or x[truth][k].sum() <= 0:
        return None
    f, o = x[m][k] * (1 if mult is None else mult[k]), x[truth][k]
    return f.sum() / o.sum(), boot(x["date"][k], lambda a, b: a / b, f, o), int(k.sum()), len(np.unique(x["date"][k])), f, o, x["date"][k]


def storms(dates):
    return W.nds(dates)


def part_a(x):
    print("\n## A. Where the live lead 3 factor came from\n| region | live f3 | redone on 2024-25 rows | rows | hour shape of those rows with a 3 mm+ step: 3-hourly / mixed / hourly | live f2 | live f4 | same arithmetic on 2025-26 | on this season (RDPS, in sample) |\n" + "|---" * 9 + "|")

    def refit(sp):
        k = (x["split"] == sp) & (x["lead"] == 3) & np.isfinite(x["swe"])
        pool = np.clip(x["swe"][k].sum() / x[G][k].sum(), .5, 2)
        out = {"pooled": pool}
        for r in np.unique(x["region"][k]):
            j = k & (x["region"] == r)
            wet = (x["swe"][j] >= 1).sum()
            w = wet / (wet + 40)
            out[r] = float(np.clip(w * x["swe"][j].sum() / x[G][j].sum() + (1 - w) * pool, .5, 2))
        return out
    a, b, c = (refit(s) for s in WIN)
    for r in ["pooled"] + sorted(set(x["region"].tolist())):
        k = (x["split"] == "train") & (x["lead"] == 3) & np.isfinite(x["swe"]) & ((x["region"] == r) | (r == "pooled"))
        z = x["sig"][k]
        live = BL["pooled_factors"][G + "|3"] if r == "pooled" else BL["factors"].get(f"{G}|3|{r}")
        f = lambda d: f"{d[r]:.3f}" if r in d else "-"  # noqa: E731
        print(f"| {r} | {live if live else 'none, uses pooled'} | {f(a)} | {k.sum()} | {(z == '3-hourly').sum()} / {(z == 'mixed').sum()} / {(z == 'hourly').sum()} | {fac(G, 2, r)} | {fac(G, 4, r)} | {f(b)} | {f(c)} |")
    print("\nlead 3 weights, inverse MSE of the model x live factor on wet days (live: " + json.dumps(BL["weights"]["3"]) + "; lead 2 " + json.dumps(BL["weights"]["2"]) + ")")
    for s, n in WIN.items():
        k = (x["split"] == s) & (x["lead"] == 3) & np.isfinite(x["swe"])
        inv = {}
        for m in W.M:
            p = x[m][k] * np.array([fac(m, 3, q) for q in x["region"][k]])
            o = x["swe"][k]
            w = np.isfinite(p) & ((o >= 1) | (p >= 1))
            inv[m] = 1 / np.mean((p[w] - o[w]) ** 2)
        t = sum(inv.values())
        print(f"{n}: " + ", ".join(f"{W.N[m]} {v / t:.3f}" for m, v in inv.items()))
    print("\n### Leads 1 and 2, resorts on the HRDPS grid: ln(lead 1 / lead 2 GEM water), same days, by winter")
    v = {}
    for r in sorted(set(x["resort"][x["west"]].tolist())):
        q = []
        for s in WIN:
            i, j = same_days(x, s, 1, 2, x["resort"] == r)
            q.append(np.log(x[G][i].sum() / x[G][j].sum()) if len(i) > 20 and x[G][j].sum() > 10 and x[G][i].sum() > 10 else np.nan)
        v[r] = q
        if r in GRID:
            print(f"{r}: " + ", ".join(f"{n} {a:+.2f}" for n, a in zip(WIN.values(), q)))
    for lab, on in (("on the grid", True), ("off it", False)):
        m = np.array([q for r, q in v.items() if (r in GRID) == on])
        m = m[np.isfinite(m).all(1)]
        cc = np.corrcoef(m.T)
        print(f"{lab} ({len(m)} resorts): mean |ln ratio| " + ", ".join(f"{n} {a:.2f}" for n, a in zip(WIN.values(), np.abs(m).mean(0))) + f"; correlation across resorts 24-25/25-26 {cc[0, 1]:.2f}, 25-26/now {cc[1, 2]:.2f}, 24-25/now {cc[0, 2]:.2f}")
    for s, n in WIN.items():
        for l in (1, 2):
            k = (x["split"] == s) & (x["lead"] == l) & np.isin(x["resort"], list(GRID))
            print(f"hour shape on the grid, {n} lead {l}: 3-hourly {(x['sig'][k] == '3-hourly').sum()}, mixed {(x['sig'][k] == 'mixed').sum()}, hourly {(x['sig'][k] == 'hourly').sum()}")


def same_days(x, s, la, lb, mk):
    """index pairs of the same resort-day at two leads"""
    a, b = (np.flatnonzero(mk & (x["split"] == s) & (x["lead"] == l) & np.isfinite(x[G])) for l in (la, lb))
    ka, kb = (np.char.add(x["resort"][i], x["date"][i].astype(str)) for i in (a, b))
    _, i, j = np.intersect1d(ka, kb, return_indices=True)
    return a[i], b[j]


def part_b(x):
    for truth in ("swe", "gauge"):
        print(f"\n## B. Forecast / observed, all days, truth {truth} (fell / said = 1 / this)\n| area | GEM lead 3 2024-25 GDPS | GEM lead 3 2025-26 GDPS | GEM lead 3 now RDPS (90%) | rows/dates | fell/said now | GEM lead 4 now GDPS | GEM lead 2 now RDPS | ECMWF lead 3, 3 winters | GFS lead 3, 3 winters | live f3 | now x live factor | change in |ln| (90%), + = further from what fell | reading |\n" + "|---" * 14 + "|")
        for sc, mk in scopes(x):
            at = lambda s, l: mk & (x["split"] == s) & (x["lead"] == l)  # noqa: E731
            v = [vol(x, at("train", 3), G, truth), vol(x, at("test", 3), G, truth), vol(x, at("live", 3), G, truth), vol(x, at("live", 4), G, truth), vol(x, at("live", 2), G, truth)]
            if v[2] is None:
                print(f"| {sc} | too few rows with this truth |"); continue
            ff = vol(x, at("live", 3), G, truth, x["f3"])
            d = abs(np.log(ff[0])) - abs(np.log(v[2][0]))
            r = boot(v[2][6], lambda a, b, c: abs(np.log(a / c)) - abs(np.log(b / c)), ff[4], v[2][4], v[2][5])
            c = lambda q: "-" if q is None else f"{q[0]:.2f}"  # noqa: E731
            read = "further" if r[0] > 0 else "nearer" if r[1] < 0 else "not clear"
            oth = [" / ".join(c(vol(x, at(s, 3), m, truth)) for s in WIN) for m in (E, F)]
            f3 = np.unique(x["f3"][at("live", 3)])
            print(f"| {sc} | {c(v[0])} | {c(v[1])} | {v[2][0]:.2f} ({rng(v[2][1])}) | {v[2][2]}/{v[2][3]} | {1 / v[2][0]:.2f} | {c(v[3])} | {c(v[4])} | {oth[0]} | {oth[1]} | {f3[0] if len(f3) == 1 else 'by region'} | {ff[0]:.2f} ({rng(ff[1])}) | {d:+.2f} ({rng(r)}) | {read} |")
            RES.append(dict(part="B", area=sc, truth=truth, rows=v[2][2], dates=v[2][3], fo_2024=v[0] and v[0][0], fo_2025=v[1] and v[1][0], fo_now=v[2][0], fo_now_90=rng(v[2][1], 3), fo_now_lead4=v[3] and v[3][0], fo_now_lead2=v[4] and v[4][0], fo_now_factored=ff[0], fo_now_factored_90=rng(ff[1], 3), d_abs_ln=d, d_abs_ln_90=rng(r, 3)))
        # storms needed to tell the live factor from what this season's rows say
        if truth == "swe":
            print("\n### Is this season's own fell/said different from the live factor? ln(live factor x said / fell), 90%; 10 mm+ storms so far; storms needed for a range clear of 0 if the difference stays")
            for sc, mk in scopes(x):
                k = mk & (x["split"] == "live") & (x["lead"] == 3)
                ff = vol(x, k, G, truth, x["f3"])
                if ff is None:
                    continue
                d, r = np.log(ff[0]), boot(ff[6], lambda a, b: np.log(a / b), ff[4], ff[5])
                n = int(storms(ff[6][ff[5] >= 10]).split("/")[2])
                need = "clear already" if r[0] * r[1] > 0 else "no difference to find" if abs(d) < .03 else str(int(np.ceil(n * ((r[1] - r[0]) / 2 / d) ** 2)))
                print(f"{sc}: {d:+.2f} ({rng(r)}), storms {n}, needed {need}")


def part_c(x):
    print("\n## C. GEM lead 3 / lead 4 water, same resort-days, no truth\n| area | 2024-25 GDPS/GDPS | 2025-26 GDPS/GDPS | now RDPS/GDPS | now, resort-days | same model? correlation of the two daily amounts, 3 winters | median |difference| on days either says 10 mm+, as share of the larger, 3 winters |\n" + "|---" * 7 + "|")
    for sc, mk in scopes(x):
        c, cc, md, n = [], [], [], 0
        for s in WIN:
            i, j = same_days(x, s, 3, 4, mk)
            if len(i) < 60:
                c.append("-"); cc.append("-"); md.append("-"); continue
            a, b = x[G][i], x[G][j]
            c.append(f"{a.sum() / b.sum():.2f} ({rng(boot(x['date'][i], lambda p, q: p / q, a, b))})")
            cc.append(f"{np.corrcoef(a, b)[0, 1]:.2f}")
            w = np.maximum(a, b) >= 10
            md.append(f"{np.median(abs(a - b)[w] / np.maximum(a, b)[w]):.2f}")
            n = len(i)
            RES.append(dict(part="C", area=sc, winter=WIN[s], rows=n, l3_over_l4=a.sum() / b.sum()))
        print(f"| {sc} | {c[0]} | {c[1]} | {c[2]} | {n} | {' / '.join(cc)} | {' / '.join(md)} |")


def blend3(x, k, gf):
    num = den = 0
    for m in W.M:
        w = BL["weights"]["3"][m] * np.isfinite(x[m][k])
        f = gf[k] if m == G else np.array([fac(m, 3, q) for q in x["region"][k]])
        num, den = num + w * np.nan_to_num(x[m][k]) * f, den + w
    return num / den


def part_d(x):
    print("\n## D. Blend water at lead 3, this season, GEM factor changed only. ARITHMETIC, NOT A TESTED FIX. mm per resort-day\n| area | days | resort-days/dates | live | GEM factor 1: change mm, % | lead 2 factor: change mm, % | observed (rows with SWE): fell | live / f=1 / f2 over fell | live f3, f2 |\n" + "|---" * 9 + "|")
    for sc, mk in scopes(x):
        k = mk & (x["split"] == "live") & (x["lead"] == 3)
        if k.sum() < 60:
            print(f"| {sc} | {k.sum()} rows, too few |"); continue
        b = [blend3(x, k, g) for g in (x["f3"], np.ones(len(x["f3"])), x["f2"])]
        o = x["swe"][k]
        for lab, j in (("all", np.ones(k.sum(), bool)), ("live blend 10+", b[0] >= 10), ("live blend 20+", b[0] >= 20)):
            if not j.any():
                continue
            t = j & np.isfinite(o)
            m = [q[j].mean() for q in b]
            ov = " / ".join(f"{q[t].sum() / o[t].sum():.2f}" for q in b) if o[t].sum() > 0 else "-"
            ff = [np.unique(x[q][k]) for q in ("f3", "f2")]
            print(f"| {sc} | {lab} | {j.sum()}/{len(np.unique(x['date'][k][j]))} | {m[0]:.2f} | {m[1] - m[0]:+.2f}, {100 * (m[1] / m[0] - 1):+.1f}% | {m[2] - m[0]:+.2f}, {100 * (m[2] / m[0] - 1):+.1f}% | {o[t].mean() if t.any() else np.nan:.2f} | {ov} | {', '.join(str(q[0]) if len(q) == 1 else 'by region' for q in ff)} |")
            RES.append(dict(part="D", area=sc, days=lab, rows=int(j.sum()), blend_live=m[0], blend_f1=m[1], blend_f2=m[2], fell=o[t].mean() if t.any() else None))


def part_e(x):
    print("\n## E. GEM at lead 3, raw and x live factor\n| area | winter, model | truth | mm | rows/dates | event rows/dates/storms | kind | calls rows/dates/storms | POD (90%) | FAR (90%) | CSI (90%) | freq bias (90%) | factored minus raw CSI (90%) | storms needed | reading |\n" + "|---" * 15 + "|")
    for sc, mk in scopes(x)[:3] + [("California", x["region"] == "California"), ("Utah", x["region"] == "Utah"), ("Colorado", x["region"] == "Colorado"), ("Wyoming", x["region"] == "Wyoming")]:
        for s, lab in (("live", "now, RDPS"), ("test", "2025-26, GDPS")):
            for truth in ("swe", "gauge"):
                k = mk & (x["split"] == s) & (x["lead"] == 3) & np.isfinite(x[truth])
                o, d, raw = x[truth][k], x["date"][k], x[G][k]
                for t in (10., 20., 40.):
                    e = o >= t
                    ev = storms(d[e])
                    ns = int(ev.split("/")[2])
                    nd = f"{len(o)}/{len(np.unique(d))}"
                    if ns < 3:
                        print(f"| {sc} | {lab} | {truth} | {t:g} | {nd} | {ev} | TOO FEW, counts only: raw calls {storms(d[raw >= t])}, factored {storms(d[raw * x['f3'][k] >= t])} |"); continue
                    q = {}
                    for kind, p in (("raw", raw), ("factored", raw * x["f3"][k])):
                        f = p >= t
                        h, nf, ne = int((e & f).sum()), int(f.sum()), int(e.sum())
                        q[kind] = (e & f, f, W.csi(h, nf, ne))
                        g = [boot(d, fn, *c) for fn, c in ((lambda a, b: a / b, (e & f, e)), (lambda a, b: 1 - a / b, (e & f, f)), (W.csi, (e & f, f, e)), (lambda a, b: a / b, (f, e)))]
                        far = 1 - h / nf if nf else np.nan
                        tail = "| | | |"
                        row = dict(part="E", area=sc, winter=WIN[s], truth=truth, mm=t, kind=kind, rows=len(o), dates=len(np.unique(d)), events=ev, calls=storms(d[f]), hits=h, pod=h / ne, far=far, csi=q[kind][2], bias=nf / ne)
                        if kind == "factored":
                            a, b = q["raw"], q["factored"]
                            df = b[2] - a[2]
                            r = boot(d, lambda h1, f1, h0, f0, z: W.csi(h1, f1, z) - W.csi(h0, f0, z), b[0], b[1], a[0], a[1], e)
                            clear = r[0] > 0 or r[1] < 0
                            need = "" if clear else "no difference to find" if abs(df) < .005 else str(int(np.ceil(ns * ((r[1] - r[0]) / 2 / df) ** 2)))
                            tail = f"| {df:+.3f} ({rng(r, 3)}) | {need} | {'TOO FEW STORMS' if ns < 10 else ('better' if df > 0 else 'worse') if clear else 'not shown'} |"
                            row |= dict(d_csi=df, d_csi_90=rng(r, 4))
                        RES.append(row)
                        print(f"| {sc} | {lab} | {truth} | {t:g} | {nd} | {ev} | {kind} | {row['calls']} | {row['pod']:.2f} ({rng(g[0])}) | {far:.2f} ({rng(g[1])}) | {row['csi']:.3f} ({rng(g[2])}) | {row['bias']:.2f} ({rng(g[3])}) {tail}")


# ---------------------------------------------------------------- the live feed
def tars(d):
    """[(run id, start-of-run datetime, path)]"""
    out = []
    for p in sorted(Path(d).rglob("*.tar")):
        m = re.search(r"(\d{4}-\d\d-\d\d)[T_ -]?(\d\d)[-:]?(\d\d)?", p.stem)
        if not m:
            raise SystemExit(f"cannot read a time from {p.name}")
        out.append((p.stem, datetime.fromisoformat(m.group(1)).replace(hour=int(m.group(2)), minute=int(m.group(3) or 0), tzinfo=timezone.utc), p))
    return out


def reply(path):
    """resort -> (first hour index from the epoch, [precipitation per model])"""
    out = {}
    with tarfile.open(path) as t:
        for f in t:
            if not f.name.endswith(".json.gz"):
                continue
            h = json.loads(gzip.decompress(t.extractfile(f).read()))["hourly"]
            t0 = int(datetime.fromisoformat(h["time"][0]).replace(tzinfo=timezone.utc).timestamp()) // 3600
            if len(h["time"]) != int(datetime.fromisoformat(h["time"][-1]).replace(tzinfo=timezone.utc).timestamp()) // 3600 - t0 + 1:
                raise SystemExit(f"{path.name} {f.name}: hours missing")
            out[Path(f.name).name[:-8]] = (t0, {m: np.array([np.nan if v is None else v for v in h[f"precipitation_{m}"]], float) for m in W.M if f"precipitation_{m}" in h})
    return out


def seam(rep, now):
    """last stamp (hour index) that is still hourly in GEM: best split over all resorts; and the range of splits that do as well"""
    st, ev = [], []
    for t0, s in rep.values():
        a = s.get(G)
        if a is None:
            continue
        o = (1 - t0) % 3          # stamps 3b+1..3b+3 are one step
        n = (len(a) - o) // 3
        w = a[o:o + 3 * n].reshape(-1, 3)
        end = t0 + o + 3 * np.arange(n) + 2
        k = np.isfinite(w).all(1) & (w.sum(1) >= 1) & (end > now + 48) & (end <= now + 132)
        st.append(end[k]); ev.append(np.ptp(w[k], axis=1) <= .11)
    st, ev = np.concatenate(st), np.concatenate(ev)
    cuts = np.arange((now + 48) // 3 * 3, now + 135, 3)
    good = np.array([((st <= c) & ~ev).sum() + ((st > c) & ev).sum() for c in cuts])
    best = cuts[good == good.max()]
    return int(best[0]), int(best[-1]), good.max() / max(len(st), 1), len(st)


def day_index(r, d):
    return [int(datetime(q.year, q.month, q.day, tzinfo=ZoneInfo(TZ[r])).timestamp()) // 3600 for q in (d, d + timedelta(days=1))]


def lead3(rep, when, cut):
    """per resort: local day 3, GEM water, water and hours up to the seam (stamps s+1..e)"""
    out = []
    for r, (t0, s) in rep.items():
        if r not in TZ or G not in s:
            continue
        d = when.astimezone(ZoneInfo(TZ[r])).date() + timedelta(days=3)
        a, b = day_index(r, d)
        v = s[G][a + 1 - t0:b + 1 - t0]
        if len(v) < 23 or not np.isfinite(v).all():
            continue
        n = int(np.clip(cut - a, 0, b - a))
        out.append((r, np.datetime64(d), v.sum(), v[:n].sum(), n, b - a))
    return out


def part_f(x, runs, outdir):
    pick = {}
    for q in runs:
        pick.setdefault(q[1].date(), []).append(q)
    pick = {d: next((q for q in v if q[1].hour >= 14), v[-1]) for d, v in sorted(pick.items())}
    pick = {d: q for d, q in pick.items() if d <= datetime(2026, 12, 24).date()}
    print(f"\n## F. The live feed, local day 3: {len(pick)} issue days, {min(pick)} to {max(pick)}; pass at " + ", ".join(sorted({f'{q[1]:%H}Z' for q in pick.values()})))
    rows, seams = [], []
    for d, (rid, when, p) in pick.items():
        rep = reply(p)
        now = int(when.timestamp()) // 3600
        lo, hi, fit, n = seam(rep, now)
        seams.append((lo - now, hi - now, fit, n))
        rows += [(str(d), rid, *q) for q in lead3(rep, when, lo)]
    s = np.array(seams)
    ok = s[:, 3] >= 20
    print(f"hand-over found on {ok.sum()} of {len(s)} days with 20+ wet steps; hours after the pass: median {np.median(s[ok, 0]):.0f} ({s[ok, 0].min():.0f} to {s[ok, 0].max():.0f}); share of steps the split explains, median {np.median(s[ok, 2]):.2f}, lowest {s[ok, 2].min():.2f}")
    good = {str(d) for d, k in zip(pick, ok) if k}
    look = {(a, str(b)): i for i, (a, b) in enumerate(zip(x["resort"], x["date"])) if x["lead"][i] == 3}
    r = {k: [] for k in ("region", "date", "resort", "live", "rd", "h", "len", "arch", "swe", "f3", "west")}
    for q in rows:
        if q[0] not in good or (q[2], str(q[3])) not in look:
            continue
        i = look[(q[2], str(q[3]))]
        for k, v in zip(r, (x["region"][i], q[3], q[2], q[4], q[5], q[6], q[7], x[G][i], x["swe"][i], x["f3"][i], x["west"][i])):
            r[k].append(v)
    r = {k: np.array(v) for k, v in r.items()}
    print("| area | rows/dates | RDPS hours of local day 3, mean | RDPS share of its water | live feed / archived lead 3 water, same rows | archived F/O | live feed F/O (90%) | live feed x live factor F/O | rows/dates with SWE |\n" + "|---" * 9 + "|")
    sc = [("West", r["west"]), ("West no California", r["west"] & (r["region"] != "California"))] + [(q, r["region"] == q) for q in sorted(set(r["region"].tolist()))]
    for n, k in sc:
        t = k & np.isfinite(r["swe"])
        if t.sum() < 60 or r["swe"][t].sum() <= 0:
            print(f"| {n} | {k.sum()} rows, {t.sum()} with SWE, too few |"); continue
        o = r["swe"][t].sum()
        print(f"| {n} | {k.sum()}/{len(np.unique(r['date'][k]))} | {r['h'][k].mean():.1f} of 24 | {r['rd'][k].sum() / r['live'][k].sum():.2f} | {r['live'][k].sum() / r['arch'][k].sum():.2f} | {r['arch'][t].sum() / o:.2f} | {r['live'][t].sum() / o:.2f} ({rng(boot(r['date'][t], lambda a, b: a / b, r['live'][t], r['swe'][t]))}) | {(r['live'] * r['f3'])[t].sum() / o:.2f} | {t.sum()}/{len(np.unique(r['date'][t]))} |")
        RES.append(dict(part="F", area=n, rows=int(t.sum()), rdps_hours=r["h"][k].mean(), rdps_water_share=r["rd"][k].sum() / r["live"][k].sum(), live_over_archive=r["live"][k].sum() / r["arch"][k].sum(), fo_archive=r["arch"][t].sum() / o, fo_live=r["live"][t].sum() / o, fo_live_factored=(r["live"] * r["f3"])[t].sum() / o))
    save(outdir / "live_lead3.csv.gz", ["issue_date", "run", "resort", "date", "gem_mm", "gem_rdps_mm", "rdps_hours", "day_hours"], rows)


def part_g(runs, bf, outdir):
    b = json.loads(Path(bf).read_text())
    made = datetime.fromisoformat(b["fetchedAt"].replace("Z", "+00:00"))
    rid, when, p = min(runs, key=lambda q: abs((q[1] - made).total_seconds()))
    rep = reply(p)
    lo, hi, fit, n = seam(rep, int(made.timestamp()) // 3600)
    st = lambda h: f"{datetime.fromtimestamp(h * 3600, timezone.utc):%m-%d %HZ}"  # noqa: E731
    print(f"\n## G. Newest issued blend: fetched {b['fetchedAt']}, raw run {rid}; GEM runs hourly (RDPS) to {st(lo)}{'' if lo == hi else ' (or as late as ' + st(hi) + ')'}, then even thirds (GDPS); split explains {fit:.2f} of {n} wet steps")
    one, rows, diff = {"cypress", "whistler"}, [], []
    for r, day, tot, rd, h, ln in lead3(rep, made, lo):
        iss = next((q for q in b["resorts"].get(r, {}).get("days", []) if q["date"] == str(day) and q["lead"] == 3), None)
        if iss is None:
            continue
        t0, s = rep[r]
        a, e = day_index(r, day.astype(object))
        w = {m: s[m][a + 1 - t0:e + 1 - t0].sum() for m in W.M if m in s}
        f = {m: 1.0 if r in one else fac(m, 3, REGION[r]) for m in w}
        den = sum(BL["weights"]["3"][m] for m in w)
        bl = lambda g: sum(BL["weights"]["3"][m] * w[m] * (g if m == G else f[m]) for m in w) / den  # noqa: E731,B023
        f2 = 1.0 if r in one else fac(G, 2, REGION[r])
        diff.append(abs(bl(f[G]) - iss["water"]))
        rows.append((r, REGION[r], str(day), h, ln - h, rd, tot - rd, tot, w.get(E), w.get(F), f[G], iss["water"], bl(f[G]), bl(1.0), bl(f2), iss["snow"]))
    print(f"recomputed water against issued: {len(diff)} resorts, largest difference {max(diff):.2f} mm (0.05 = rounding)")
    print("| area | resorts | local day 3 | RDPS h / GDPS h, mean (range) | GEM mm RDPS / GDPS, mean | blend mm live | GEM factor 1 | lead 2 factor |\n" + "|---" * 8 + "|")
    for a in sorted({q[1] for q in rows}):
        z = [q for q in rows if q[1] == a]
        m = lambda i: np.mean([q[i] for q in z])  # noqa: E731,B023
        print(f"| {a} | {len(z)} | {z[0][2]} | {m(3):.0f} / {m(4):.0f} ({min(q[3] for q in z)}-{max(q[3] for q in z)}) | {m(5):.1f} / {m(6):.1f} | {m(12):.1f} | {m(13):.1f} ({m(13) - m(12):+.1f}) | {m(14):.1f} ({m(14) - m(12):+.1f}) |")
    print("\nWettest 12 at day 3: resort, RDPS h + GDPS h, GEM mm RDPS + GDPS = total, ECMWF, GFS, GEM factor, issued blend mm, with factor 1, with lead 2 factor, issued snow cm")
    for q in sorted(rows, key=lambda q: -q[12])[:12]:
        print(f"{q[0]}: {q[3]}+{q[4]} h, {q[5]:.1f}+{q[6]:.1f}={q[7]:.1f}, {q[8]:.1f}, {q[9]:.1f}, x{q[10]}, {q[11]}, {q[13]:.1f}, {q[14]:.1f}, {q[15]}")
    save(outdir / "newest_lead3.csv.gz", ["resort", "region", "date", "rdps_h", "gdps_h", "gem_rdps_mm", "gem_gdps_mm", "gem_mm", "ecmwf_mm", "gfs_mm", "gem_factor", "issued_water", "recomputed", "gem_factor_1", "gem_lead2_factor", "issued_snow_cm"], rows)


def part_h(x):
    print("\n## H. Storms so far this season, lead 3 rows: event rows/dates/storms at 10, 20, 40 mm (SWE), days from first to last, storms per 30 days; the same for 2025-26 and 2024-25")
    for sc, mk in scopes(x):
        c = []
        for s in ("live", "test", "train"):
            k = mk & (x["split"] == s) & (x["lead"] == 3) & np.isfinite(x["swe"])
            if not k.any():
                c.append("no rows"); continue
            d, o = x["date"][k], x["swe"][k]
            n = int((d.max() - d.min()).astype(int)) + 1
            z = [storms(d[o >= t]) for t in (10, 20, 40)]
            c.append(f"{WIN[s]}: " + ", ".join(z) + f"; {n} days; per 30 days " + ", ".join(f"{int(q.split('/')[2]) * 30 / n:.1f}" for q in z))
        print(f"{sc} | " + " | ".join(c))


def save(path, cols, rows):
    buf = io.StringIO(); w = csv.writer(buf, lineterminator="\n"); w.writerow(cols); w.writerows(rows)
    path.write_bytes(gzip.compress(buf.getvalue().encode(), mtime=0))
    print(f"saved {path.name}: {len(rows)} rows, sha256 of the csv {hashlib.sha256(buf.getvalue().encode()).hexdigest()}")


def main(pairs, rawdir, live, bf, outdir):
    out = Path(outdir); out.mkdir(exist_ok=True)
    print(__doc__)
    sha = hashlib.file_digest(open(pairs, "rb"), "sha256").hexdigest()
    if sha != SHA:
        raise SystemExit(f"pairs sha256 {sha} is not the file of the earlier runs ({SHA}); stopping")
    print("pairs sha256", sha, "(the file of the earlier runs)")
    x = load(pairs)
    print(f"rows {len(x['lead'])}; dates {x['date'].min()} to {x['date'].max()}; regions", dict(zip(*(v.tolist() for v in np.unique(x["region"], return_counts=True)))))
    raw = S.raw_gem(rawdir)
    x["sig"], x["eq_share"], _ = S.signature(x, raw, TZ)
    for s, n in WIN.items():
        k = (x["split"] == s) & (x["lead"] == 3)
        print(f"hour shape at lead 3, {n}: " + ", ".join(f"{a} {(x['sig'][k] == a).sum()}" for a in ("3-hourly", "mixed", "hourly", "none", "no raw")))
    part_a(x); part_b(x); part_c(x); part_d(x); part_e(x); part_h(x)
    cols = ["resort", "region", "truth", "date", "lead", "split", "swe", "gauge", G, E, F, "f3", "f2", "sig", "west"]
    save(out / "rows.csv.gz", cols, sorted(zip(*[["" if isinstance(v, float) and v != v else str(v) for v in x[c].tolist()] for c in cols])))
    runs = tars(live)
    part_f(x, runs, out)
    part_g(runs, bf, out)
    keys = list(dict.fromkeys(a for q in RES for a in q))
    with open(out / "results.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, keys); w.writeheader(); w.writerows(RES)
    (out / "manifest.json").write_text(json.dumps({"pairs_sha256": sha, "seed": W.SEED, "n_boot": W.N_BOOT, "blend_fetchedAt": json.loads(Path(bf).read_text())["fetchedAt"], "note": "descriptive; dates already seen; public sources only"}, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:])
