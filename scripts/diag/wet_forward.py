#!/usr/bin/env python3
"""Scores claude/prereg-wet-snow-2026-12-28.md. Read-only. Public sources only: paid rows are filtered out of every query.
    python3 scripts/diag/wet_forward.py count <pairs.parquet> <wpairs.parquet>
    python3 scripts/diag/wet_forward.py look 1|2 <pairs.parquet> <wpairs.parquet>
count  any day: sample sizes only, never a score or what fell.
look   exactly two exist (wet_forward_params.json), each with a fixed last valid day and a 30-day window to run in, and only if enough frozen boards AND stations have complete rows up to that day (params: fresh). Every look is written to wet_forward_looks.json BEFORE
       anything is scored; commit that file with the result. A look on record is refused, and a test with a verdict on record is never scored again. A test under its minimum prints
       NOT ENOUGH DATA and no score. Parameters, resorts and stations come from wet_forward_params.json, never from public/ or from what the data happens to hold."""
import json
import sys
from datetime import date, timedelta
from pathlib import Path

import duckdb
import numpy as np

HERE = Path(__file__).resolve().parent
P = json.loads((HERE / "wet_forward_params.json").read_text())
RECORD = HERE / "wet_forward_looks.json"
DONE = ("TOO HIGH", "NOT TOO HIGH", "UNRESOLVED", "PASS", "FAIL")
BIG, SEED, N_BOOT, MIN_DATES, MIN_STORMS, MIN_LEAD = 25.0, 20261228, 2000, 30, 12, 20
SIERRA = ("California", "Nevada")
LINE_SIERRA = ("California", "Nevada", "Oregon", "Washington")
sub = lambda x, m: {k: v[m] for k, v in x.items()}  # noqa: E731
aln = lambda f, o: abs(np.log(f / o))  # noqa: E731


def storm_ids(d):
    u, inv = np.unique(d, return_inverse=True)
    return (np.cumsum(np.r_[0, np.diff(u).astype(int) > 2])[inv] if len(u) else np.array([], int))


def nstorm(d):
    return len(np.unique(storm_ids(d)))


def boot(dates, fn, *cols):
    """90% range over whole date blocks, the wider of 7-day and 3-day."""
    best = None
    for n in (7, 3):
        _, inv = np.unique(dates.astype(int) // n, return_inverse=True)
        k = inv.max() + 1
        idx = np.random.default_rng(SEED).integers(0, k, (N_BOOT, k))
        with np.errstate(all="ignore"):
            v = fn(*[np.bincount(inv, np.asarray(c, float), k)[idx].sum(1) for c in cols])
        v = v[np.isfinite(v)]
        r = np.percentile(v, [5, 95]) if len(v) else np.array([-np.inf, np.inf])
        if best is None or r[1] - r[0] > best[1] - best[0]:
            best = r
    return best


def water(ms, lead, region, resort=None):
    """(unfactored, factored) blend in mm, or None unless all three models are there."""
    w = P["weights"][str(lead)]
    if set(ms) != set(w):
        return None
    s = sum(w.values())
    f = {m: 1.0 if resort in P["waterFactorOne"] else P["factors"].get(f"{m}|{lead}|{region}", P["pooled_factors"].get(f"{m}|{lead}", 1.0)) for m in w}
    return sum(w[m] * ms[m] for m in w) / s, sum(w[m] * ms[m] * f[m] for m in w) / s


def table(rows, names):
    c = list(zip(*rows)) or [[] for _ in names]
    x = {n: np.array(v) for n, v in zip(names, c)}
    x["d"] = np.array(x["d"], "datetime64[D]")
    return x


# ------------------------------------------------------------------ test A: is slr-v3 too fluffy on wet days?
def line(region):
    s = P["slr"]
    macro = "Sierra & Cascades" if region in LINE_SIERRA else "Rockies"
    e = s["regions"].get(macro, {})
    return e if e.get("promoted") else s


def frozen(con, test):
    """The frozen (resort, station) pairs of one test, as table keep_a or keep_b."""
    con.execute(f"CREATE TABLE keep_{test}(resort_id VARCHAR, station_id VARCHAR)")
    con.executemany(f"INSERT INTO keep_{test} VALUES (?,?)", [(r, s) for r, ss in P[f"stations_{test}"].items() for s in ss])


def boards(con, pairs, wpairs, tz, last):
    """Every complete row of the frozen boards, wet or not: snow and water read, all three models, a temperature from each."""
    frozen(con, "a")
    con.execute("CREATE TABLE rz(resort_id VARCHAR, tz VARCHAR)")
    con.executemany("INSERT INTO rz VALUES (?,?)", tz)
    r = con.execute(f"""
      WITH o AS (SELECT DISTINCT resort_id, region, station_id, coalesce(delev_mid, 0) dz, ws, we, space, obs FROM read_parquet('{wpairs}') SEMI JOIN keep_a USING (resort_id, station_id) WHERE truth_source = 'cocorahs'),
      b AS (SELECT l.*, s.obs AS snow, CAST(timezone(z.tz, l.ws + (l.we - l.ws) / 2) AS DATE) AS d FROM o l JOIN o s ON s.space = 'snow' AND l.space = 'liquid' AND s.resort_id = l.resort_id
              AND s.station_id = l.station_id AND s.ws = l.ws AND s.we = l.we JOIN rz z ON z.resort_id = l.resort_id),
      f AS (SELECT DISTINCT resort_id, station_id, ws, we, split_part(source_label, ':', 2) AS model, source_label, issue_key, lead_day AS lead, fc FROM read_parquet('{wpairs}')
            WHERE truth_source = 'cocorahs' AND space = 'liquid' AND source = 'open-meteo-previous-runs' AND NOT paid AND lead_day BETWEEN 1 AND 3),
      t AS (SELECT resort_id, source_label, issue_key, local_date AS d, avg(fc_temp_c) AS t FROM read_parquet('{pairs}')
            WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND tier = 'mid' AND fc_temp_c IS NOT NULL GROUP BY ALL)
      SELECT b.resort_id, b.region, b.station_id, b.dz, b.we, b.d, b.obs, b.snow, f.lead, f.model, f.fc, t.t
      FROM b JOIN f USING (resort_id, station_id, ws, we) JOIN t ON t.resort_id = b.resort_id AND t.source_label = f.source_label AND t.issue_key = f.issue_key AND t.d = b.d
      WHERE b.d BETWEEN DATE '{P['first_valid_day']}' AND DATE '{last}'""").fetchall()
    g = {}
    for rid, reg, st, dz, we, d, w, s, l, m, fc, t in r:
        g.setdefault((st, we, int(l), rid), (reg, dz, d, w, s, {}))[5][m] = (fc, t)
    out, seen = [], set()
    for (st, we, l, _), (reg, dz, d, w, s, ms) in sorted(g.items()):
        q = water({m: v[0] for m, v in ms.items()}, l, reg)
        if q is None or (st, we, l) in seen:
            continue
        seen.add((st, we, l))
        T = float(np.mean([v[1] for v in ms.values()])) - 0.0065 * dz
        e = line(reg)
        ratio = float(np.clip(e["a"] + e["b"] * T, *P["slr"]["clamp"]))
        out.append((st, reg, d, l, w, s, q[1], T, ratio))
    return table(out, ("st", "reg", "d", "lead", "w", "s", "F", "T", "line"))


def wet(x):
    """Test A's rows, out of every complete board row that boards() returns."""
    with np.errstate(all="ignore"):
        q = 10 * x["s"] / x["w"]
        return sub(x, (x["w"] >= 2.5) & (x["s"] > 0) & (x["T"] <= 0) & (q >= 1) & (q <= 50) & (x["F"] >= BIG))


def bdays(x):
    return len(set(zip(x["st"].tolist(), x["d"].astype(str).tolist())))


def test_a(x, scores):
    n, ns = bdays(x), nstorm(x["d"])
    si = np.isin(x["reg"], SIERRA)
    print(f"\n## Test A: West {n} board-days, {ns} storms at our water 25 mm+; California + Nevada {bdays(sub(x, si))}, {nstorm(x['d'][si])} (need {MIN_DATES} and {MIN_STORMS} in the West, 10 and 5 in California + Nevada)")
    if n < MIN_DATES or ns < MIN_STORMS or bdays(sub(x, si)) < 10 or nstorm(x["d"][si]) < 5:
        print("TEST A: NOT ENOUGH DATA"); return "NOT ENOUGH DATA"
    if not scores:
        print("TEST A: sample reached"); return None
    q = lambda y: 10 * y["s"].sum() / (y["w"] * y["line"]).sum()  # noqa: E731
    r = boot(x["d"], lambda a, b: 10 * a / b, x["s"], x["w"] * x["line"])
    c = q(sub(x, si))
    print(f"observed snow / snow slr-v3 gives for the measured water: West {q(x):.2f} (90% range {r[0]:.2f} to {r[1]:.2f}); California + Nevada {c:.2f} (point value, no range)")
    own = np.isin(x["reg"], LINE_SIERRA)
    for name, m in (("boards on the Sierra & Cascades line", own), ("boards on the pooled line", ~own)):
        y = sub(x, m)
        print(f"reading, {name}: {bdays(y)} board-days" + (f", {nstorm(y['d'])} storms, observed / slr-v3 {q(y):.2f} (no range, no verdict)" if len(y["w"]) else ""))
    for t in (25., 40., 50.):
        y = sub(x, x["F"] >= t)
        if len(y["w"]):
            print(f"reading, our water {t:g} mm+: {bdays(y)} board-days, observed ratio {10 * y['s'].sum() / y['w'].sum():.1f}, observed / slr-v3 {q(y):.2f}, water fell / forecast {y['w'].sum() / y['F'].sum():.2f}")
    for t in (15., 30.):
        e, f = x["s"] >= t, x["F"] * x["line"] / 10 >= t
        h = (e & f).sum()
        print(f"reading, our snow at {t:g} cm: {e.sum()} events, CSI {h / max((e | f).sum(), 1):.3f}, frequency bias {f.sum() / max(e.sum(), 1):.2f}")
    v = "TOO HIGH" if r[1] < .9 and c < .9 else "NOT TOO HIGH" if r[0] > .9 and c >= .9 else "UNRESOLVED"
    print("TEST A:", v)
    return v


# ------------------------------------------------------------------ test B: the 25 mm limit at leads 1-3
def days(con, pairs, last):
    """Every complete row of the frozen stations, wet or not: water measured and all three models."""
    frozen(con, "b")
    r = con.execute(f"""SELECT split_part(source_label, ':', 2), region, resort_id, local_date, lead_day, any_value(fc_amount), any_value(obs), any_value(station_id) FROM read_parquet('{pairs}')
        SEMI JOIN keep_b USING (resort_id, station_id)
        WHERE source = 'open-meteo-previous-runs' AND NOT paid AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL
          AND lead_day BETWEEN 1 AND 3 AND local_date BETWEEN DATE '{P['first_valid_day']}' AND DATE '{last}' GROUP BY source_label, region, resort_id, local_date, lead_day""").fetchall()
    g, out = {}, []
    for m, reg, rid, d, l, fc, o, st in r:
        g.setdefault((rid, d, int(l)), (reg, o, {}, st))[2][m] = fc
    for (rid, d, l), (reg, o, ms, st) in sorted(g.items()):
        q = water(ms, l, reg, rid)
        if q:
            raw, v1 = q
            out.append((rid, reg, d, l, o, raw, v1, raw + (v1 - raw) * BIG / raw if raw > BIG else v1, st))
    return table(out, ("rid", "reg", "d", "lead", "obs", "raw", "v1", "L", "st"))


def yes(x, a, t):
    e, f = x["obs"] >= t, x[a] >= t
    h, n, o = (e & f).sum(), f.sum(), e.sum()
    with np.errstate(all="ignore"):
        return {"pod": h / o, "far": 1 - h / n, "csi": h / (n + o - h), "fb": n / o, "ev": int(o)}


dm = lambda x, p: np.abs(x["L"] - x["obs"]) ** p - np.abs(x["v1"] - x["obs"]) ** p  # noqa: E731


def test_b(x, scores):
    A = sub(x, (x["raw"] > BIG) & (np.abs(x["L"] - x["v1"]) >= 1))
    nd, ns = len(np.unique(A["d"])), nstorm(A["d"])
    nl = {l: len(np.unique(A["d"][A["lead"] == l])) for l in (1, 2, 3)}
    print(f"\n## Test B: acted days on {nd} dates, {ns} storms, dates by lead {nl} (need {MIN_DATES}, {MIN_STORMS}, {MIN_LEAD} at each lead)")
    if nd < MIN_DATES or ns < MIN_STORMS or min(nl.values()) < MIN_LEAD:
        print("TEST B: NOT ENOUGH DATA"); return "NOT ENOUGH DATA"
    if not scores:
        print("TEST B: dates and storms reached (whether each lead has 10, 20 and 40 mm days is checked at a look only)"); return None
    empty = [f"{t:g} mm at lead {n}" for t in (10., 20., 40.) for n in (1, 2, 3) for k in ("obs", "v1") if not (x[k][x["lead"] == n] >= t).any()]
    if empty:
        print("nothing measured, or nothing forecast by v1, at:", ", ".join(dict.fromkeys(empty)))
        print("TEST B: NOT ENOUGH DATA"); return "NOT ENOUGH DATA"
    res = []

    def rule(n, ok, txt):
        res.append((n, bool(ok))); print(f"{'ok  ' if ok else 'FAIL'} line {n}: {txt}")
    by = {l: sub(x, x["lead"] == l) for l in (1, 2, 3)}
    ab = {l: sub(A, A["lead"] == l) for l in by}
    r = boot(A["d"], lambda a, k: a / k, dm(A, 1), np.ones(len(A["obs"])))
    sq = {l: float(dm(v, 2).mean()) for l, v in ab.items()}
    rule(2, dm(A, 1).mean() < 0 and r[1] < 0 and dm(A, 2).mean() < 0 and max(sq.values()) < 0, f"acted days, abs miss {dm(A, 1).mean():+.2f} mm ({r[0]:+.2f} to {r[1]:+.2f}), squared by lead {sq}")
    vr = lambda y: float(aln(y["L"].sum(), y["obs"].sum()) - aln(y["v1"].sum(), y["obs"].sum()))  # noqa: E731
    g = {l: vr(v) for l, v in ab.items()}
    rule(3, vr(A) < 0 and max(g.values()) < 0, f"acted-day bias change {vr(A):+.3f}, by lead {g}")
    g = {l: vr(v) for l, v in by.items()}
    rule(4, vr(x) <= 0 and max(g.values()) <= .02, f"all-day volume change {vr(x):+.4f}, by lead {g}")
    b5, b6, b7 = [], [], []
    for t in (10., 20., 40.):
        for n, y in (*((f"lead {l}", v) for l, v in by.items()), ("pooled", x)):
            a, b = yes(y, "v1", t), yes(y, "L", t)
            txt = f"{n} at {t:g} mm ({a['ev']} events): CSI {a['csi']:.3f} > {b['csi']:.3f}, POD {a['pod']:.3f} > {b['pod']:.3f}, FAR {a['far']:.3f} > {b['far']:.3f}, bias {a['fb']:.2f} > {b['fb']:.2f}"
            print("  ", txt)
            if n != "pooled" and not (b["csi"] - a["csi"] >= -.01 and b["pod"] - a["pod"] >= -.05 and not b["far"] - a["far"] > .01):   # no calls left = no false alarms; POD judges that
                b5.append(txt)
            if not b["fb"] or not aln(b["fb"], 1) - aln(a["fb"], 1) <= (.02 if n == "pooled" else .05):
                b7.append(txt)
            if n == "pooled":
                e, f, h = y["obs"] >= t, y["L"] >= t, y["v1"] >= t
                c = boot(y["d"], lambda hf, ff, hg, fg, o: hf / (ff + o - hf) - hg / (fg + o - hg), f & e, f, h & e, h, e)
                if not (c[0] > -.02 and b["pod"] - a["pod"] >= -.03):
                    b6.append(f"{t:g} mm: CSI change low end {c[0]:+.4f}")
    rule(5, not b5, "; ".join(b5) or "each lead inside the limits")
    rule(6, not b6, "; ".join(b6) or "pooled inside the limits")
    rule(7, not b7, "; ".join(b7) or "frequency bias inside the limits")
    wet = x["v1"] >= 10
    pl = np.where(wet, x["v1"] * (1 - (x["v1"].sum() - x["L"].sum()) / x["v1"][wet].sum()), x["v1"])
    m = [float(((v - x["obs"]) ** 2).mean()) for v in (x["L"], pl)]
    rule(8, m[0] <= m[1], f"squared miss, limit {m[0]:.2f}, flat shave {m[1]:.2f}")
    s = storm_ids(A["d"])
    bad = [int(i) for i in np.unique(s) if dm(sub(A, s != i), 1).mean() >= 0 or dm(sub(A, s != i), 2).mean() >= 0]
    rule(9, not bad, f"storms whose removal flips the sign: {bad}")
    for t in (25., 40.):
        for a in ("v1", "L"):
            y = sub(x, x[a] >= t)
            print(f"reading: {a} {t:g} mm+, {len(y['obs'])} rows, fell / forecast {y['obs'].sum() / max(y[a].sum(), 1e-9):.2f}")
    bad = [str(n) for n, o in res if not o]
    print("TEST B:", "FAIL on line(s) " + ", ".join(bad) if bad else "PASS")
    return "FAIL" if bad else "PASS"


# ------------------------------------------------------------------ the two looks
def load_record():
    return json.loads(RECORD.read_text())["looks"] if RECORD.exists() else []


def save_record(rec):
    RECORD.write_text(json.dumps({"_what": "Every look of claude/prereg-wet-snow-2026-12-28.md. Written by wet_forward.py. Never delete an entry.", "looks": rec}, indent=1) + "\n")


def coverage(test, x, last):
    """Prints each frozen station's newest complete day (days only, never amounts) and returns what stops a look, or None.
    x comes from boards() or days(): complete rows only, nothing after the look's last valid day. A station is as new as its oldest lead."""
    want = sorted({s for ss in P[f"stations_{test}"].values() for s in ss})
    new = {}
    for s in want:
        m = x["st"] == s if len(x["st"]) else np.array([], bool)
        by = [x["d"][m & (x["lead"] == n)] for n in (1, 2, 3)] if m.any() else []
        new[s] = min(b.max() for b in by).astype(date) if by and all(len(b) for b in by) else None
    f, last = P["fresh"][test], date.fromisoformat(last)
    got = [d for d in new.values() if d]
    now = sum(d >= last - timedelta(days=f["window_days"]) for d in got)
    print(f"\nTest {test.upper()}: {len(got)} of {len(want)} frozen stations have complete rows, {now} of them within {f['window_days']} days of {last} (a look needs {f['min_current']}); newest complete day: "
          + ", ".join(f"{s} {d or 'NONE'}" for s, d in new.items()))
    if not got:
        return f"no frozen station of test {test.upper()} has a complete row"
    if max(got) < last - timedelta(days=f["slack_days"]):
        return f"test {test.upper()}'s newest complete day is {max(got)}, before this look's last valid day {last} (slack {f['slack_days']} days)"
    if now < f["min_current"]:
        return f"only {now} of test {test.upper()}'s {len(want)} frozen stations are current; {f['min_current']} are needed"
    return None


def permit(n, rec, today):
    """The look's settings, or a refusal."""
    look = next((k for k in P["looks"] if k["look"] == n), None)
    if look is None:
        raise SystemExit("REFUSED: only looks 1 and 2 exist")
    if any(e["look"] == n for e in rec):
        raise SystemExit(f"REFUSED: look {n} is already on record")
    if n == 2 and not any(e["look"] == 1 for e in rec):
        raise SystemExit("REFUSED: look 1 is not on record. If it was never run, add {\"look\": 1, \"missed\": \"why\"} by hand, seen by the verifier")
    first = date.fromisoformat(look["date"])
    if not first <= today <= first + timedelta(days=30):
        raise SystemExit(f"REFUSED: look {n} runs from {first} to {first + timedelta(days=30)}")
    return look


def main(args, today=None):
    today = today or date.today()
    mode, n = (args[0], int(args[1]) if args[0] == "look" else None) if args and (args[0] == "count" or args[0] == "look" and len(args) > 1 and args[1].isdigit()) else (None, None)
    files = args[2:] if mode == "look" else args[1:]
    if mode is None or len(files) != 2:
        raise SystemExit("usage: count <pairs> <wpairs> | look 1|2 <pairs> <wpairs>")
    pairs, wpairs = files
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    rec, entry = load_record(), None
    look = permit(n, rec, today) if mode == "look" else next((k for k in P["looks"] if today.isoformat() <= k["date"]), P["looks"][-1])
    last = look["last_valid_day"]
    tz = [(r["id"], r["tz"]) for r in json.loads((HERE.parents[1] / "src/data/resorts.json").read_text())["resorts"]]
    a, b = boards(con, pairs, wpairs, tz, last), days(con, pairs, last)   # both files are read in full before a look is recorded
    stop = [s for s in (coverage("a", a, last), coverage("b", b, last)) if s]
    if stop and mode == "look":
        raise SystemExit("REFUSED: " + "; ".join(stop))
    if stop:
        print("a look on this data would be refused: " + "; ".join(stop))
    if mode == "look":
        entry = {"look": n, "run_on": today.isoformat(), "last_valid_day": last, "test_a": "started", "test_b": "started"}
        save_record([*rec, entry])
    print(f"{mode}: valid days {P['first_valid_day']} to {last}")
    for name, run in (("test_a", lambda: test_a(wet(a), mode == "look")), ("test_b", lambda: test_b(b, mode == "look"))):
        old = next((e[name] for e in rec if e.get(name) in (*DONE, "started")), None)
        if old:
            print(f"\n{name}: '{old}' is on record from an earlier look; not scored again")
        v = f"on record: {old}" if old else run()
        if entry:
            entry[name] = v
            save_record([*rec, entry])


if __name__ == "__main__":
    main(sys.argv[1:])
