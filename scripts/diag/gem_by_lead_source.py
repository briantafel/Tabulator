#!/usr/bin/env python3
"""Read-only: GEM against ECMWF and GFS at each lead on its own, and GEM by the model behind it (HRDPS / RDPS / GDPS). Never merge. Public sources only.
    python3 scripts/diag/gem_by_lead_source.py <pairs.parquet> <raw gem replies dir> <msc-hrdps archive dir> <out dir>

DESCRIPTIVE, NOT A TEST. The same dates were already read in runs 52136420774 and 52137856512 (GEM by lead at 40 mm; paired CSI for leads 1-3 pooled and lead 4).
No rule is proposed or tuned. Rows, truths, storms and ranges are those of wet_model_record.py. The definitions below were written before this script's first run:
- Lead N: hour V comes from the newest run at least 24N h old (6-hourly starts), so its step is 24N + (UTC hour of V mod 6): 24-29, 48-53, 72-77, 96-101 at leads 1-4.
- By reach (HRDPS 48 h, RDPS 84 h, GDPS beyond): lead 1 = HRDPS where the resort is on the HRDPS grid (it has rows in our own msc-hrdps archive), else RDPS;
  lead 2 = RDPS, with the four hours a day at step 48 possibly HRDPS; lead 3 = RDPS; leads 4-7 = GDPS.
- Signature from the raw hourly replies: GDPS comes in 3-hour steps, spread evenly, so the three hours of a step are equal (within 0.11 mm). Per resort-day and lead, over
  steps with 3 mm or more: share equal >= 0.9 "3-hourly", <= 0.2 "hourly", else "mixed"; no such step = "none". HRDPS and RDPS are both hourly: the signature cannot part them.
  A row whose signature contradicts its class by reach (or is mixed) is left out of part 3 and counted.
- HRDPS at lead 1, two checks: (a) this season, against our own HRDPS archive, same start and same 6 h (one hour comes from the next run): "matches" = 8+ blocks of 1 mm+
  and median |difference| / HRDPS <= 0.15; (b) every winter, lead 2: if step 48 is HRDPS, then across resorts log(step-48 hour / other hours) follows log(lead 1 / other hours), slope near 1; near 0 if not.
- "clear of 0" is one 90% range on dates already seen, among many printed: not a passed test.
- 60 mm is printed only with 10 or more event dates.
- "storms needed" = event storms x (half width / difference)^2: how many would put the range just clear of 0 if the difference stayed as it is. A rough guide.
"""
import csv
import gzip
import hashlib
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import wet_model_record as W  # noqa: E402

G, E, F = W.M
H0 = int(datetime(2024, 9, 1, tzinfo=timezone.utc).timestamp()) // 3600
NH = 24 * 900
WIN = {"train": "2024-25", "test": "2025-26", "live": "2026-27"}
RES = []


def raw_gem(d):
    """resort -> [lead 0..7][hour index] mm; NaN where absent. Later pieces win, as in the archive."""
    out, n = {}, 0
    files = sorted(Path(d).glob("*.json.gz"), key=lambda p: ("livefix" in p.name, "om-live" in p.name, p.name))
    for p in files:
        m = re.match(r"om-(?:livefix-|live-)?(.+)-gem_seamless-", p.name)
        if not m:
            raise SystemExit(f"unexpected raw file {p.name}")
        h = json.load(gzip.open(p))["hourly"]
        ix = np.array([int(datetime.fromisoformat(t).replace(tzinfo=timezone.utc).timestamp()) // 3600 - H0 for t in h["time"]])
        ok = (ix >= 0) & (ix < NH)
        a = out.setdefault(m.group(1), np.full((8, NH), np.nan))
        for l in range(8):
            v = np.array([np.nan if q is None else q for q in h.get("precipitation" + (f"_previous_day{l}" if l else "")) or [None] * len(ix)], float)
            k = ok & np.isfinite(v)
            a[l, ix[k]] = v[k]
        n += 1
    if not n:
        raise SystemExit("no raw GEM replies")
    print(f"raw GEM replies: {n} files, {len(out)} resorts")
    return out


def hrdps(d):
    fs = [str(p) for p in Path(d).rglob("*.parquet")]
    if not fs:
        raise SystemExit("no msc-hrdps files")
    con = duckdb.connect(); con.execute("SET TimeZone = 'UTC'")
    r = con.execute("""SELECT DISTINCT ON (resort_id, i, v) resort_id, epoch(CAST(issued_at AS TIMESTAMPTZ))::BIGINT // 3600 i, epoch(CAST(valid_start AS TIMESTAMPTZ))::BIGINT // 3600 v, value
        FROM read_parquet(?, union_by_name = true, hive_partitioning = false) WHERE variable = 'precip' AND value IS NOT NULL AND coalesce(tier, 'mid') = 'mid'
          AND datediff('hour', CAST(valid_start AS TIMESTAMPTZ), CAST(valid_end AS TIMESTAMPTZ)) = 6 ORDER BY resort_id, i, v, fetched_at DESC""", [fs]).fetchall()
    out = {}
    for a, i, v, x in r:
        out.setdefault(a, []).append((i - H0, v - H0, x))
    return out


def blocks(a):
    """six-hour sums; block b holds stamps 6b+1 .. 6b+6 (H0 is 00Z)."""
    n = (NH - 6) // 6
    return a[..., 1:6 * n + 1].reshape(*a.shape[:-1], n, 6).sum(-1)


def signature(x, raw, tz):
    n = len(x["lead"])
    sig, share, chk, look = np.full(n, "no raw", object), np.full(n, np.nan), np.full(n, np.nan), {}
    tri = {r: a[:, 1:3 * ((NH - 3) // 3) + 1].reshape(8, -1, 3) for r, a in raw.items()}
    blk = {r: blocks(a) for r, a in raw.items()}
    for i in range(n):
        r, l = x["resort"][i], x["lead"][i]
        if r not in raw:
            continue
        k = (r, x["date"][i])
        if k not in look:
            d = x["date"][i].astype(object)
            look[k] = [int(datetime(q.year, q.month, q.day, tzinfo=ZoneInfo(tz[r])).timestamp()) // 3600 - H0 for q in (d, d + timedelta(days=1))]
        s, e = look[k]
        t = tri[r][l, -(-s // 3):e // 3]
        if np.isfinite(t).all():
            w = t[t.sum(1) >= 3 - 1e-9]
            if len(w):
                share[i] = np.mean(w.max(1) - w.min(1) <= 0.11)
                sig[i] = "3-hourly" if share[i] >= 0.9 else "hourly" if share[i] <= 0.2 else "mixed"
            else:
                sig[i] = "none"
        b0, b1 = s // 6, -(-e // 6)
        chk[i] = sum(blk[r][l, b] * (min(e, 6 * b + 6) - max(s, 6 * b)) / 6 for b in range(b0, b1))
    return sig.astype(str), share, chk


def paired(y, scope, group, truth, t, models=(E, F)):
    k = np.isfinite(y[truth])
    y = W.sub(y, k)
    o, d = y[truth], y["date"]
    e = o >= t
    ev = W.nds(d[e])
    if t > 40 and len(np.unique(d[e])) < 10:
        print(f"| {scope} | {group} | {truth} | {t:g} | {ev} | too few event dates (under 10) |")
        return
    g, pg = y["raw_" + G] >= t, y["raw_" + G]
    base = None
    for m in (G, *models):
        p = y["raw_" + m]
        f = p >= t
        h, nf, ne = int((e & f).sum()), int(f.sum()), int(e.sum())
        q = dict(scope=scope, group=group, truth=truth, mm=t, rows=len(o), dates=len(np.unique(d)), model=W.N[m], events=ev, calls=W.nds(d[f]), hits=h,
                 pod=h / ne if ne else np.nan, far=1 - h / nf if nf else np.nan, csi=W.csi(h, nf, ne) if nf + ne else np.nan, bias=nf / ne if ne else np.nan, fell_said=o[f].sum() / p[f].sum() if nf else np.nan)
        with np.errstate(all="ignore"):
            for n, fn, c in (("pod", lambda a, b: a / b, (e & f, e)), ("far", lambda a, b: 1 - a / b, (e & f, f)), ("csi", W.csi, (e & f, f, e)), ("bias", lambda a, b: a / b, (f, e)), ("fell_said", lambda a, b: a / b, (o * f, p * f))):
                q[n + "_90"] = W.boot(d, fn, *c)
            if m != G:
                q["d_csi"], q["d_fell_said"] = q["csi"] - base["csi"], q["fell_said"] - base["fell_said"]
                q["d_csi_90"] = W.boot(d, lambda hf, ff, hg, fg, z: W.csi(hf, ff, z) - W.csi(hg, fg, z), e & f, f, e & g, g, e)
                q["d_fell_said_90"] = W.boot(d, lambda a, b, r, s: a / b - r / s, o * f, p * f, o * g, pg * g)
                lo, hi = map(float, re.match(r"(-?[\d.]+|nan)-(-?[\d.]+|nan)$", q["d_csi_90"]).groups())
                ns = int(ev.split("/")[2])
                q["range_clear_of_0"] = "yes" if lo * hi > 0 else "no"
                q["storms_needed"] = "" if q["range_clear_of_0"] == "yes" else round(ns * ((hi - lo) / 2 / q["d_csi"]) ** 2) if abs(q["d_csi"]) > 0.02 else "no difference to find"
        base = base or q
        RES.append(q)
        dif = "" if m == G else f"{q['d_csi']:+.3f} ({q['d_csi_90']}) {'clear of 0' if q['range_clear_of_0'] == 'yes' else 'not clear of 0, storms needed ' + str(q['storms_needed'])} | {q['d_fell_said']:+.2f} ({q['d_fell_said_90']})"
        print(f"| {scope} | {group} | {truth} | {t:g} | {ev} | {W.N[m]} | {q['calls']} | {q['pod']:.2f} | {q['far']:.2f} | {q['csi']:.3f} ({q['csi_90']}) | {q['bias']:.2f} | {q['fell_said']:.2f} ({q['fell_said_90']}) | {dif or '| '} |")


HEAD = "| area | group | truth | mm | events rows/dates/storms | model | calls rows/dates/storms | POD | FAR | CSI (90%) | freq bias | fell/said (90%) | CSI minus GEM (90%) | fell/said minus GEM (90%) |\n" + "|---" * 14 + "|"


def scopes(x):
    gt = x["resort"] == "grand-targhee"
    return (("West", np.ones(len(gt), bool)), ("West no Targhee", ~gt), ("California", x["region"] == "California"))


def main(pairs, rawdir, hrdir, outdir):
    out = Path(outdir); out.mkdir(exist_ok=True)
    print(__doc__)
    sha = hashlib.file_digest(open(pairs, "rb"), "sha256").hexdigest()
    print("pairs sha256", sha, "(same file as runs 52136420774 and 52137856512)" if sha.startswith("346bf9783e06") else "DIFFERENT FILE from the earlier runs")
    x = W.load(pairs)
    x = W.sub(x, np.isin(x["split"], ["train", "test", "live"]))
    print("rows used", len(x["lead"]), "| resorts in California:", ", ".join(np.unique(x["resort"][x["region"] == "California"])))
    raw, hr = raw_gem(rawdir), hrdps(hrdir)
    tz = {r["id"]: r["tz"] for r in json.loads((W.ROOT / "src/data/resorts.json").read_text())["resorts"]}
    x["sig"], x["eq_share"], x["rebuilt"] = signature(x, raw, tz)
    x["grid"] = np.array([r in hr for r in x["resort"]])
    dif = np.abs(x["rebuilt"] - x["raw_" + G])
    have = np.isfinite(dif)
    print(f"raw replies rebuild the scored GEM day: {have.sum()} of {len(have)} rows; within 0.2 mm {np.mean(dif[have] <= 0.2):.4f}; off by more than 1 mm: {(dif[have] > 1).sum()}")

    print("\n## 1. Each lead on its own (raw, 3 winters)\n" + HEAD)
    for sc, mk in scopes(x):
        for l in (1, 2, 3, 4):
            for truth in ("swe", "gauge"):
                for t in (40., 60.):
                    paired(W.sub(x, mk & (x["lead"] == l)), sc, f"lead {l}", truth, t)
    print("\nTruth stops at 150 mm: larger gains are NULL and the row is dropped. Rows where a model said 40+ and the truth is missing for any reason (the table does not say which), and the largest truth kept:")
    for l in (1, 2, 3, 4):
        k = x["lead"] == l
        big = k & (np.max([x["raw_" + m] for m in W.M], 0) >= 40)
        for truth in ("swe", "gauge"):
            miss = big & ~np.isfinite(x[truth])
            print(f"lead {l} {truth}: {miss.sum()} of {big.sum()} dropped ({', '.join(sorted(set(x['resort'][miss].tolist())))}); GEM 40+ dropped {(miss & (x['raw_' + G] >= 40)).sum()}; largest kept {np.nanmax(x[truth][k]):.0f}, California {np.nanmax(x[truth][k & (x['region'] == 'California')]):.0f}")
    ca = np.unique(x["date"][(x["region"] == "California") & ~np.isfinite(x["swe"]) & (np.max([x["raw_" + m] for m in W.M], 0) >= 40)])
    print("California dates with a 40+ call and no swe truth:", ", ".join(map(str, ca)))

    print("\n## 2. Which model fed GEM? \n### 2a. Signature by winter and lead: rows with a 3 mm+ step; share 3-hourly / mixed / hourly; then the same for days GEM says 40+")
    for s in WIN:
        for l in range(1, 8):
            k = (x["split"] == s) & (x["lead"] == l)
            c = []
            for kk in (k, k & (x["raw_" + G] >= 40)):
                z = x["sig"][kk]; w = np.isin(z, ["3-hourly", "mixed", "hourly"]); n = max(w.sum(), 1)
                c.append(f"{w.sum()}: {(z == '3-hourly').sum() / n:.2f} / {(z == 'mixed').sum() / n:.2f} / {(z == 'hourly').sum() / n:.2f}")
            print(f"{WIN[s]} lead {l} | {c[0]} | 40+: {c[1]} | no raw {(x['sig'][k] == 'no raw').sum()}")
    res = sorted(set(x["resort"].tolist()))
    reg = dict(zip(x["resort"].tolist(), x["region"].tolist()))
    print("\n### 2b. On the HRDPS grid (rows in our msc-hrdps archive):", ", ".join(r for r in res if r in hr), "\nNOT on it:", ", ".join(r for r in res if r not in hr) or "none")
    print("\n### 2c. This season: GEM 6 h water against our HRDPS archive, same start (step 24-30). resort: blocks 1 mm+, HRDPS mm, GEM lead 1 mm, median |diff|/HRDPS, correlation; then lead 2 on the same blocks as a control")
    match = {}
    for r in res:
        if r not in hr or r not in raw:
            continue
        b = blocks(raw[r])
        z = np.array([(v, *b[1:3, vs // 6]) for i, vs, v in hr[r] if vs - i == 24 and v >= 1 and 0 <= vs // 6 < b.shape[1]]).reshape(-1, 3)
        z = z[np.isfinite(z).all(1)]
        if len(z) < 8:
            print(f"{r}: {len(z)} blocks, too few"); match[r] = "too few"; continue
        md = [np.median(abs(z[:, j] - z[:, 0]) / z[:, 0]) for j in (1, 2)]
        cc = [np.corrcoef(z[:, 0], z[:, j])[0, 1] for j in (1, 2)]
        match[r] = "matches" if md[0] <= 0.15 else "no match"
        print(f"{r} ({reg[r]}): {len(z)}, {z[:, 0].sum():.0f}, {z[:, 1].sum():.0f}, {md[0]:.2f}, {cc[0]:.2f} {match[r]} | lead 2: {z[:, 2].sum():.0f}, {md[1]:.2f}, {cc[1]:.2f}")
    print("\n### 2d. Step-48 check by winter, across resorts on the grid and off it: slope (correlation, resorts). Lead 3 (step 72) is the control: no hand-over there, so about 0")
    stamp = np.arange(NH) % 6 == 0
    hrs = np.arange(NH) + H0
    ep = lambda y, m: int(datetime(y, m, 1, tzinfo=timezone.utc).timestamp()) // 3600  # noqa: E731
    for s, y in (("2024-25", 2024), ("2025-26", 2025), ("2026-27", 2026)):
        inw = (hrs >= ep(y, 10)) & (hrs < ep(y + 1, 5))
        for lab, on in (("on grid", True), ("off grid", False)):
            c = []
            for l in (2, 3):
                X, Y = [], []
                for r in res:
                    if r not in raw or (r in hr) != on:
                        continue
                    a, b = raw[r][1], raw[r][l]
                    k = inw & np.isfinite(a) & np.isfinite(b)
                    if b[k].sum() < 50 or a[k].sum() < 50:
                        continue
                    a0, a5, b0, b5 = a[k & stamp].mean(), a[k & ~stamp].mean(), b[k & stamp].mean(), b[k & ~stamp].mean()
                    X.append(np.log(a5 / b5)); Y.append(np.log(b0 / b5) - np.log(a0 / a5))
                    if r in ("grand-targhee", "palisades") and l == 2:
                        print(f"  {s} {r}: mm per hour, lead 1 {a5:.3f}; lead 2 at step 48 {b0:.3f}, at steps 49-53 {b5:.3f}")
                c.append(f"lead {l} slope {np.polyfit(X, Y, 1)[0]:.2f} ({np.corrcoef(X, Y)[0, 1]:.2f}, {len(X)})" if len(X) > 4 else f"lead {l} too few resorts ({len(X)})")
            print(s, lab, "; ".join(c))

    print("\n## 3. By source model (raw, 3 winters). Rows whose signature contradicts the class are left out:")
    lead = x["lead"]
    x["source"] = np.where(lead == 1, np.where(x["grid"], "HRDPS", "RDPS"), np.where(lead <= 3, "RDPS", "GDPS"))
    x["agrees"] = np.where(np.isin(x["sig"], ["none", "no raw"]), "unknown", np.where(x["sig"] == np.where(x["source"] == "GDPS", "3-hourly", "hourly"), "yes", "no"))
    for l in range(1, 8):
        k = lead == l
        print(f"lead {l}:", {str(s): {a: int((k & (x["source"] == s) & (x["agrees"] == a)).sum()) for a in ("yes", "no", "unknown")} for s in np.unique(x["source"][k])}, "| GEM 40+ left out", int((k & (x["agrees"] == "no") & (x["raw_" + G] >= 40)).sum()))
    keep = x["agrees"] != "no"
    print(HEAD)
    groups = (("HRDPS, lead 1", (x["source"] == "HRDPS"), (E, F)), ("RDPS, lead 1 (off the HRDPS grid)", (lead == 1) & (x["source"] == "RDPS"), (E, F)), ("RDPS, lead 2", lead == 2, (E, F)), ("RDPS, lead 3", lead == 3, (E, F)),
              ("RDPS, leads 2-3", np.isin(lead, [2, 3]), (E, F)), ("GDPS, lead 4", lead == 4, (E, F)), ("GDPS, leads 5-7 (GFS left out)", lead >= 5, (E,)), ("GDPS, leads 4-7 (GFS left out)", lead >= 4, (E,)))
    for sc, mk in scopes(x):
        for name, g, ms in groups:
            for truth in ("swe", "gauge"):
                y = W.sub(x, mk & g & keep)
                if (y[truth] >= 40).sum() < 5:
                    print(f"| {sc} | {name} | {truth} | 40 | {(y[truth] >= 40).sum()} event rows, too few |"); continue
                paired(y, sc, name, truth, 40., ms)

    cols = ["resort", "region", "station", "date", "lead", "split", "swe", "gauge", "raw_" + G, "raw_" + E, "raw_" + F, "sig", "eq_share", "grid", "source", "agrees"]
    k = lead <= 7
    with gzip.open(out / "rows.csv.gz", "wt", newline="") as fh:
        w = csv.writer(fh); w.writerow(cols)
        w.writerows(zip(*[["" if isinstance(v, float) and v != v else v for v in x[c][k].tolist()] for c in cols]))
    keys = list(dict.fromkeys(a for q in RES for a in q))
    with open(out / "results.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, keys); w.writeheader(); w.writerows(RES)
    (out / "manifest.json").write_text(json.dumps({"pairs_sha256": sha, "row_query": "wet_model_record.py load(), splits train/test/live", "rows": int(k.sum()), "rows_csv_gz_sha256": hashlib.sha256((out / "rows.csv.gz").read_bytes()).hexdigest(),
                                                   "seed": W.SEED, "n_boot": W.N_BOOT, "hrdps_match_this_season": match, "note": "descriptive; dates already seen; public sources only"}, indent=1))


if __name__ == "__main__":
    main(*sys.argv[1:])
