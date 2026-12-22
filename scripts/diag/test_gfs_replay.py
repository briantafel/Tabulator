"""Synthetic check for gfs_replay.py: archive -> build.py -> replay, with planted answers. python3 scripts/diag/test_gfs_replay.py"""
import contextlib, io, json, sys, tempfile
from pathlib import Path

import duckdb
import numpy as np

sys.path.insert(0, str(Path(__file__).parent))
import gfs_replay as g
import refit

v1 = json.loads((g.ROOT / "public/blend.json").read_text())
E, M, G = "ecmwf_ifs025", "gem_seamless", g.GFS

# ---- the options touch GFS at leads 5-7 and nothing else
b, c = g.with_gfs(v1, 1.2), g.with_gfs(v1, None)
moved = {k for k in v1["factors"] if v1["factors"][k] != b["factors"][k]} | {k for k in v1["pooled_factors"] if v1["pooled_factors"][k] != b["pooled_factors"][k]}
assert moved and all(k.split("|")[0] == G and int(k.split("|")[1]) in g.LEADS for k in moved), moved
assert b["weights"] == v1["weights"] and c["factors"] == v1["factors"]
assert all((c["weights"][l][m] == 0) if (m == G and int(l) in g.LEADS) else (c["weights"][l][m] == w)
           for l, ws in v1["weights"].items() for m, w in ws.items())

# ---- the rule, on planted summaries
def s(c25, c10, vol, fb=(0, -.1, .1)):
    return {"diff": {"csi2.5": c25, "csi10": c10}, "bias": {"vol": vol, "fb10": fb}}
flat, less, more = (0, -.02, .02), (-.1, -.15, -.05), (.1, .05, .15)
assert g.verdict(s(flat, (-.05, -.08, -.01), less)) == "HARMFUL"
assert g.verdict(s(flat, (.05, .01, .08), more)) == "MORE BIASED"
assert g.verdict(s(flat, flat, less, more)) == "MORE BIASED"
assert g.verdict(s(flat, (.05, .01, .08), flat)) == "BETTER"
assert g.verdict(s(flat, flat, less)) == "SAFER"
assert g.verdict(s(flat, (0, -.04, .04), less)) == "UNRESOLVED"      # range reaches past the margin
assert g.verdict(s(flat, flat, flat)) == "UNRESOLVED"
assert g.choose("SAFER", "SAFER", s(flat, flat, flat)) == "b"
assert g.choose("SAFER", "BETTER", s(flat, (.03, .01, .05), flat)) == "c"
assert g.choose("UNRESOLVED", "SAFER", s(flat, flat, flat)) == "c" and g.choose("HARMFUL", "UNRESOLVED", s(flat, flat, flat)) == "none"

# ---- end to end. Truth is 'obs'; every model is built so that its v1-corrected water is right, except GFS at leads 5-7,
#      which needs 1.2, not v1's 2.0. `others` < 1 makes ECMWF and GEM run dry there, so v1's 2.0 happens to cover for them.
# Day k is 2026-11-01 + k: Nov 1 itself is a 25 h day (clocks change) and would be dropped as partial.
RESORTS = {"alta": ("Utah", "America/Denver", 2986), "vail": ("Colorado", "America/Denver", 2986),
           "crystal": ("Washington", "America/Los_Angeles", 1741)}
DAYS = 50


def fac(m, n, region):
    return v1["factors"].get(f"{m}|{n}|{region}", v1["pooled_factors"][f"{m}|{n}"]) if n else 1.0


def archive(d: Path, others=1.0, cliff=False):
    rng = np.random.default_rng(3)
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("""CREATE TABLE t(source VARCHAR, kind VARCHAR, resort_id VARCHAR, tier VARCHAR, elevation_m INTEGER, lat DOUBLE, lon DOUBLE,
      station_id VARCHAR, issued_at TIMESTAMPTZ, fetched_at TIMESTAMPTZ, valid_start TIMESTAMPTZ, valid_end TIMESTAMPTZ, period_label VARCHAR,
      variable VARCHAR, value DOUBLE, value_text VARCHAR, unit VARCHAR, model VARCHAR, member SMALLINT, run_id VARCHAR, parser_version VARCHAR)""")
    fc, sn = [], []
    for i, (rid, (region, tz, z)) in enumerate(RESORTS.items()):
        st, swe = f"{i}:XX:SNTL", 100.0
        con.execute("""INSERT INTO t(source, kind, resort_id, station_id, elevation_m, fetched_at, variable, value, value_text)
          VALUES ('snotel', 'mapping', ?, ?, ?, '2026-12-21', 'candidate_distance', 3.0, 'S')""", [rid, st, z])
        sn.append((st, tz, 0, swe))
        for k in range(1, DAYS + 1):   # reading dated day k carries day k's gain: end-of-day, as the real archive reads
            obs = float(rng.choice([0, 0, 3.5, 6, 12, 15, 26]))
            swe += obs
            sn.append((st, tz, k, swe))
            for n in range(0, 8):
                for m in (E, M, G):
                    if rid == "vail" and k == 6 and m == E:
                        continue                       # a missing model: dropped, never zero
                    if rid == "vail" and k == 8 and m != G:
                        continue                       # GFS alone: the resort-day leaves every option
                    f = fac(m, n, region) if n not in g.LEADS else 1.2 if m == G else fac(m, n, region) / others
                    if cliff and m == G and n in g.LEADS:
                        f *= 3
                    fc.append((rid, tz, k, n, m, obs / f * float(rng.uniform(.9, 1.1))))
    for name, cols, data in (("fc", "resort_id VARCHAR, tz VARCHAR, k INTEGER, n INTEGER, model VARCHAR, v DOUBLE", fc),
                             ("sn", "st VARCHAR, tz VARCHAR, k INTEGER, v DOUBLE", sn)):
        (d / f"{name}.csv").write_text("\n".join(",".join(map(str, x)) for x in data))
        con.execute(f"CREATE TABLE {name}({cols})")
        con.execute(f"COPY {name} FROM '{d / (name + '.csv')}'")
    start = "timezone(tz, TIMESTAMP '2026-11-01 00:00' + to_days(k))"
    con.execute(f"""INSERT INTO t(source, kind, station_id, fetched_at, valid_start, valid_end, period_label, variable, value)
      SELECT 'snotel', 'observation', st, '2026-12-21', {start}, {start} + INTERVAL 1 DAY, 'daily', 'swe', v FROM sn""")
    con.execute(f"""INSERT INTO t(source, kind, resort_id, tier, fetched_at, valid_start, valid_end, period_label, variable, value, model)
      SELECT 'open-meteo-previous-runs', 'forecast', resort_id, 'mid', '2026-12-21', {start} + to_hours(6 * q), {start} + to_hours(6 * q + 6),
             'previous_day' || n, 'precip', v / 4, model FROM fc, range(4) x(q)""")
    con.execute("""INSERT INTO t(source, kind, resort_id, tier, fetched_at, valid_start, valid_end, period_label, variable, value, model)
      SELECT source, kind, resort_id, tier, fetched_at, valid_start, valid_end, period_label, 'temp_max', -5, model FROM t WHERE variable = 'precip'""")
    for src in ("snotel", "open-meteo-previous-runs"):
        p = d / "arch" / f"source={src}" / "month=2026-12"
        p.mkdir(parents=True)
        con.execute(f"COPY (SELECT * FROM t WHERE source = '{src}') TO '{p / 'a.parquet'}' (FORMAT parquet)")


def replay(others=1.0, cliff=False, break_report=False):
    with tempfile.TemporaryDirectory() as t:
        d = Path(t)
        archive(d, others, cliff)
        with contextlib.redirect_stderr(io.StringIO()):
            pairs, align = g.build_pairs(d / "arch", d / "out")
        assert align == "end", align
        assert not duckdb.sql(f"SELECT 1 FROM '{pairs}' WHERE paid LIMIT 1").fetchall(), "the height stub made a forecast row"
        con = duckdb.connect()
        refit.load(con, pairs)
        r = g.rows(con, v1, v1)
        rep = {"cutoffs": ["2026-11-08"], "walk_forward": {"leads_4_7": refit.compare(r, 4, 7, g.date(2026, 11, 9))}}
        if break_report:
            rep["walk_forward"]["leads_4_7"]["volume_v1"] += 0.2
        # hand arithmetic on the day ECMWF is missing: two members only, weights re-normalised, no zero
        x = dict(con.execute("SELECT model, fc FROM d WHERE resort_id = 'vail' AND lead = 6 AND local_date = DATE '2026-11-07'").fetchall())
        assert set(x) == {M, G}, x
        w, fm = v1["weights"]["6"], fac(M, 6, "Colorado")
        for opt, want in ((g.with_gfs(v1, 1.2), (w[M] * x[M] * fm + w[G] * x[G] * 1.2) / (w[M] + w[G])), (g.with_gfs(v1, None), x[M] * fm)):
            q = g.rows(con, v1, opt)
            got = q["rf"][(q["lead"] == 6) & (q["local_date"] == np.datetime64("2026-11-07"))]
            assert np.isclose(got, want).any(), (got, want)
        assert not duckdb.sql(f"SELECT 1 FROM '{pairs}' WHERE local_date = DATE '2026-11-09' AND resort_id = 'vail' AND model <> '{G}'").fetchall()
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            res = g.judge(pairs, align, v1, rep)
        text = buf.getvalue()
        assert "only model: 3 resort-day-leads" in text, text[:900]
        n = int(text.split("### Pooled")[1].split("), ")[1].split(" rows")[0])
        assert n == (2 * DAYS - 1) * 3, n      # Washington out, the GFS-only day out
        return res, text


res, text = replay()
assert res["b"] in ("BETTER", "SAFER") and res["choice"] in ("b", "c"), (res, text)
res, text = replay(others=0.7)                 # the 2.0 covers for two dry models: 1.2 makes the blend too dry, and is not supported
assert res["b"] in ("HARMFUL", "MORE BIASED") and res["choice"] != "b", (res, text)
assert replay(cliff=True)[0]["b"] == "UNREADABLE"
assert replay(break_report=True)[0] == {"b": "UNREADABLE", "c": "UNREADABLE", "choice": "none"}

# ---- a paid folder stops the run before anything is read
with tempfile.TemporaryDirectory() as t:
    (Path(t) / "source=snow-forecast").mkdir()
    try:
        g.build_pairs(Path(t), Path(t) / "out")
        raise AssertionError("a paid folder was accepted")
    except SystemExit as e:
        assert "refusing" in str(e)
print("gfs_replay: all checks passed")
