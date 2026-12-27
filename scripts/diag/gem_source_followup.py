#!/usr/bin/env python3
"""Read-only follow-up to gem_by_lead_source.py. Never merge. DESCRIPTIVE, on dates already seen.
    python3 scripts/diag/gem_source_followup.py <pairs.parquet> <raw gem replies dir> <msc-hrdps archive dir> <out dir>

WRITTEN AFTER SEEING RUN 52182472518, because that run showed its class for lead 3 was wrong: in both past winters every wet day at lead 3 came in 3-hour steps (GDPS), and only this
season is it hourly (RDPS). Its part 3 rows "RDPS, lead 3" and "RDPS, leads 2-3" are therefore void, and its GDPS rows left out this season's days that were not in even thirds. New class:
- lead 1: HRDPS at resorts on the HRDPS grid, RDPS elsewhere. lead 2: RDPS. lead 3: GDPS in 2024-25 and 2025-26, RDPS this season. leads 4-7: GDPS (steps from 96 h; nothing else reaches past 84 h).
- No row is left out for its signature; rows that disagree are counted.
Independent check of the class (part A): one model gives one resort nearly the same water at neighbouring leads, two models with different grids do not.
Part B looks at why this season's leads 4-7 are not always even thirds. Part C scores. Part D: does ECMWF's lead over GEM change from lead 2 (RDPS) to lead 3 (GDPS) on the same past-winter resort-days?
"""
import csv
import gzip
import hashlib
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import gem_by_lead_source as S  # noqa: E402
import wet_model_record as W  # noqa: E402

G, E, F = W.M


def main(pairs, rawdir, hrdir, outdir):
    out = Path(outdir); out.mkdir(exist_ok=True)
    print(__doc__)
    sha = hashlib.file_digest(open(pairs, "rb"), "sha256").hexdigest()
    print("pairs sha256", sha)
    x = W.load(pairs)
    x = W.sub(x, np.isin(x["split"], ["train", "test", "live"]))
    raw, hr = S.raw_gem(rawdir), S.hrdps(hrdir)
    tz = {r["id"]: r["tz"] for r in json.loads((W.ROOT / "src/data/resorts.json").read_text())["resorts"]}
    x["sig"], x["eq_share"], _ = S.signature(x, raw, tz)
    x["grid"] = np.array([r in hr for r in x["resort"]])
    lead, live, g = x["lead"], x["split"] == "live", x["raw_" + G]
    x["source"] = np.where(lead == 1, np.where(x["grid"], "HRDPS", "RDPS"), np.where((lead == 2) | ((lead == 3) & live), "RDPS", "GDPS"))

    print("\n## A. Mean GEM water at one lead against the next, by winter: median across resorts of |log ratio| (0 = same). Same model should be small, a hand-over large")
    for s, name in S.WIN.items():
        for lab, on in (("on the HRDPS grid", True), ("off it", False)):
            v = []
            for r in np.unique(x["resort"][x["grid"] == on]):
                k = (x["resort"] == r) & (x["split"] == s)
                m = [g[k & (lead == l)].mean() if (k & (lead == l)).sum() > 20 else np.nan for l in range(1, 6)]
                v.append(np.abs(np.diff(np.log(m))))
            v = np.array(v)
            print(f"{name}, {lab} ({len(v)} resorts): " + ", ".join(f"leads {i + 1}-{i + 2} {np.nanmedian(v[:, i]):.2f}" for i in range(4)))

    print("\n## B. This season: share of 3 mm+ steps that are even thirds, by lead and half month, then by UTC hour the step ends")
    wet = {l: [[], [], []] for l in range(3, 8)}
    res = np.unique(x["resort"])
    for r in res:
        a = raw[r][:, 1:3 * ((S.NH - 3) // 3) + 1].reshape(8, -1, 3)
        end = (np.arange(a.shape[1]) + 1) * 3 + S.H0
        for l in wet:
            k = np.isfinite(a[l]).all(1) & (a[l].sum(1) >= 3) & (end >= 1790812800 // 3600)
            wet[l][0].append(end[k]); wet[l][1].append(np.ptp(a[l][k], axis=1) <= 0.11); wet[l][2].append(a[l][k])
    for l, (e, q, _) in wet.items():
        e, q = np.concatenate(e), np.concatenate(q)
        d = (e * 3600).astype("datetime64[s]").astype("datetime64[D]")
        half = np.array([f"{str(t)[:7]}{'a' if int(str(t)[8:]) <= 15 else 'b'}" for t in d])
        print(f"lead {l}: " + ", ".join(f"{h} {q[half == h].mean():.2f} ({(half == h).sum()})" for h in np.unique(half)) + " | ends " + ", ".join(f"{h:02d}Z {q[e % 24 == h].mean():.2f}" for h in np.unique(e % 24)))
    for l in (3, 4, 6):
        v, q = np.concatenate(wet[l][2]), np.concatenate(wet[l][1])
        i = np.argsort(-v[~q].sum(1))[:12]
        print(f"lead {l}, wettest steps not in thirds (hour 1/2/3):", "; ".join("/".join(f"{z:.1f}" for z in w) for w in v[~q][i]))

    print("\n## C. By source model, class by winter (raw)")
    want = np.where(x["source"] == "GDPS", "3-hourly", "hourly")
    for s, name in S.WIN.items():
        for l in range(1, 8):
            k = (x["split"] == s) & (lead == l)
            known = k & np.isin(x["sig"], ["3-hourly", "mixed", "hourly"])
            print(f"{name} lead {l}: " + ", ".join(f"{a} {(k & (x['source'] == a)).sum()} rows" for a in np.unique(x["source"][k])) + f"; signature known {known.sum()}, agrees {(known & (x['sig'] == want)).sum()}")
    src = x["source"]
    groups = (("HRDPS, lead 1", src == "HRDPS", (E, F)), ("RDPS, lead 1", (src == "RDPS") & (lead == 1), (E, F)), ("RDPS, lead 3 (this season)", (src == "RDPS") & (lead == 3), (E, F)), ("RDPS, all (leads 1-3)", src == "RDPS", (E, F)),
              ("GDPS, lead 3 (past winters)", (src == "GDPS") & (lead == 3), (E, F)), ("GDPS, leads 3-4", (src == "GDPS") & (lead <= 4), (E, F)), ("GDPS, leads 4-7 (GFS left out)", lead >= 4, (E,)))
    print("RDPS at lead 2 and GDPS at lead 4 are every row of those leads: see part 1 of run 52182472518.\n" + S.HEAD)
    for sc, mk in S.scopes(x):
        for name, k, ms in groups:
            for truth in ("swe", "gauge"):
                for t in (40., 60.):
                    y = W.sub(x, mk & k)
                    if (y[truth] >= t).sum() < 5:
                        print(f"| {sc} | {name} | {truth} | {t:g} | {(y[truth] >= t).sum()} event rows, too few |"); continue
                    S.paired(y, sc, name, truth, t, ms)

    print("\n## D. Past winters, 40 mm, same resort-days at leads 2 and 3: CSI at lead 2, at lead 3, and (ECMWF minus GEM at lead 2) minus (the same at lead 3), 90%")
    key = np.array([f"{r}|{d}" for r, d in zip(x["resort"], x["date"])])
    for sc, mk in S.scopes(x):
        a, b = (W.sub(dict(x, key=key), mk & ~live & (lead == l)) for l in (2, 3))
        _, i, j = np.intersect1d(a["key"], b["key"], return_indices=True)
        a, b = W.sub(a, i), W.sub(b, j)
        for truth in ("swe", "gauge"):
            k = np.isfinite(a[truth])
            o = a[truth][k] >= 40
            c = [o]
            for y in (a, b):
                for m in (E, G):
                    f = y["raw_" + m][k] >= 40
                    c += [f & o, f]
            fn = lambda e, h1, f1, h2, f2, h3, f3, h4, f4: (W.csi(h1, f1, e) - W.csi(h2, f2, e)) - (W.csi(h3, f3, e) - W.csi(h4, f4, e))  # noqa: E731
            n = [int(v.sum()) for v in c]
            print(f"{sc}, {truth}: {k.sum()} days, events {W.nds(a['date'][k][o])}; ECMWF {W.csi(n[1], n[2], n[0]):.3f} -> {W.csi(n[5], n[6], n[0]):.3f}, GEM {W.csi(n[3], n[4], n[0]):.3f} -> {W.csi(n[7], n[8], n[0]):.3f}; change in the gap {fn(*n):+.3f} ({W.boot(a['date'][k], fn, *c)})")

    cols = ["resort", "region", "station", "date", "lead", "split", "swe", "gauge", "raw_" + G, "raw_" + E, "raw_" + F, "sig", "eq_share", "grid", "source"]
    import io
    buf = io.StringIO(); w = csv.writer(buf, lineterminator="\n"); w.writerow(cols)
    w.writerows(sorted(zip(*[["" if isinstance(v, float) and v != v else str(v) for v in x[c].tolist()] for c in cols])))
    (out / "rows.csv.gz").write_bytes(gzip.compress(buf.getvalue().encode(), mtime=0))
    keys = list(dict.fromkeys(a for q in S.RES for a in q))
    with open(out / "results.csv", "w", newline="") as fh:
        w = csv.DictWriter(fh, keys); w.writeheader(); w.writerows(S.RES)
    h = hashlib.sha256(buf.getvalue().encode()).hexdigest()
    (out / "manifest.json").write_text(json.dumps({"pairs_sha256": sha, "rows": len(lead), "rows_csv_sha256": h, "seed": W.SEED, "n_boot": W.N_BOOT, "note": "descriptive; dates already seen; written after run 52182472518; public sources only"}, indent=1))
    print(f"\nrows.csv (uncompressed) sha256 {h}, {len(lead)} rows")


if __name__ == "__main__":
    main(*sys.argv[1:])
