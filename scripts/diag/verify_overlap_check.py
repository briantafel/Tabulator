#!/usr/bin/env python3
"""Real-data overlap check for the Verify fix (commit 73fa020). Read-only: archives and scores nothing.

  python3 scripts/diag/verify_overlap_check.py OLD_DIR NEW_DIR [--through 2026-11-30] [--tmp DIR] [--mem 12GB]

OLD_DIR / NEW_DIR each hold wpairs.parquet and pairs.parquet (verify/<day>/ folders from the bucket). The old run is
the last good build before the OOM; the new one is the rebuild with the fixed window pairing. Over the dates both
cover (window end / forecast day <= --through) the fixed code must give the same rows, forecasts and member counts.
Rows legitimately only in the new build: new resorts/stations/sources, or late backfills; the script says which.

Public-safe output (counts, resort ids, source labels). Written to stdout and to $GITHUB_STEP_SUMMARY.
Exit 1 only on: a crash, rows only in OLD above 0.1% of old rows, or any matched wpairs/pairs row whose forecast or
n_members differs beyond tolerance. Everything else (new-only rows, truth changes) is printed for a human to judge.
Missing is never zero: a NULL forecast on one side and a number on the other counts as a difference.

This file lives in scripts/diag/ on purpose: scripts/verify/** is a Verify push trigger (~45 min rescore).
"""
import argparse
import os
import sys
from pathlib import Path

import duckdb

TOL = 1e-6
FAIL_FRAC = 0.001
NULL = "~NULL~"
LINES: list[str] = []


PAID_MASK = (("snow-forecast-hindcast", "paid-source-B"), ("snow-forecast", "paid-source-A"))


def say(s=""):
    for name, mask in PAID_MASK:   # 2026-12-18: the Action log is public; paid source names never appear in it
        s = s.replace(name, mask)
    print(s, flush=True)
    LINES.append(s)


def table(headers, rows, limit=None):
    rows = list(rows)
    if limit:
        rows = rows[:limit]
    say("| " + " | ".join(headers) + " |")
    say("|" + "|".join("---" for _ in headers) + "|")
    for r in rows:
        say("| " + " | ".join(f"{v:,}" if isinstance(v, int) else ("" if v is None else str(v)) for v in r) + " |")
    say()


def connect(tmp: Path, mem: str):
    tmp.mkdir(parents=True, exist_ok=True)
    con = duckdb.connect(str(tmp / "overlap.duckdb"))
    con.execute("SET TimeZone = 'UTC'")
    con.execute(f"SET memory_limit = '{mem}'")
    con.execute(f"SET temp_directory = '{tmp / 'spill'}'")
    con.execute("SET max_temp_directory_size = '40GB'")
    con.execute("SET threads = 4")
    con.execute("SET preserve_insertion_order = false")
    return con


def cols(con, path):
    return [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{path}')").fetchall()]


def key_sql(keys):
    return ", ".join(f"coalesce(CAST({k} AS VARCHAR), '{NULL}') AS {k}" for k in keys)


def pick(have, want, label, required):
    keys = [k for k in want if k in have]
    gone = [k for k in want if k not in have]
    if gone:
        say(f"NOTE {label}: key columns not in the parquet, left out of the join key: {', '.join(gone)}")
    miss = [k for k in required if k not in have]
    if miss:
        raise SystemExit(f"{label}: required columns missing: {miss}; have {have}")
    return keys


def pct(a, b):
    return f"{100.0 * a / b:.4f}%" if b else "n/a"


# ----------------------------------------------------------------------------------------------- wpairs
def wpairs(con, old, new, through):
    say("## wpairs.parquet (window pairing, the code the commit changed)")
    co, cn = cols(con, old), cols(con, new)
    say(f"old columns: {', '.join(co)}")
    say(f"new columns: {', '.join(cn)}")
    if co != cn:
        say(f"NOTE column sets differ: only old {sorted(set(co) - set(cn))}, only new {sorted(set(cn) - set(co))}")
    have = [c for c in co if c in cn]
    want = ["source_label", "resort_id", "product", "station_id", "ws", "we", "issue_key", "lead_day"]
    keys = pick(have, want, "wpairs", ["source_label", "resort_id", "we", "issue_key"])
    say(f"join key: {', '.join(keys)}; rows restricted to CAST(we AS DATE) <= {through}")
    vals = ["fc", "n_members", "obs"]
    vals = [v for v in vals if v in have]
    say(f"compared values: {', '.join(vals)}")
    agg = ", ".join(
        ["count(*) AS cnt"]
        + (["avg(fc) AS fc", "count(fc) AS fc_n"] if "fc" in vals else [])
        + (["max(n_members) AS nm_max", "min(n_members) AS nm_min"] if "n_members" in vals else [])
        + (["avg(obs) AS obs", "count(obs) AS obs_n"] if "obs" in vals else []))
    for tag, path in (("o", old), ("n", new)):
        sel = ", ".join(f"{c} AS {tag}_{c}" for c in ["cnt"] + [a.split(" AS ")[1] for a in agg.split(", ")[1:]])
        con.execute(f"DROP TABLE IF EXISTS w_{tag}")
        con.execute(f"""CREATE TABLE w_{tag} AS
            SELECT {', '.join(keys)}, {sel} FROM (
              SELECT {key_sql(keys)}, {agg}
              FROM read_parquet('{path}') WHERE CAST(we AS DATE) <= DATE '{through}'
              GROUP BY ALL)""")
    n_o = con.execute("SELECT count(*), sum(o_cnt) FROM w_o").fetchone()
    n_n = con.execute("SELECT count(*), sum(n_cnt) FROM w_n").fetchone()
    say(f"old: {n_o[1]:,} rows, {n_o[0]:,} distinct keys (duplicate-key rows {n_o[1] - n_o[0]:,})")
    say(f"new: {n_n[1]:,} rows, {n_n[0]:,} distinct keys (duplicate-key rows {n_n[1] - n_n[0]:,})")
    on = " AND ".join(f"o.{k} = n.{k}" for k in keys)
    sel_keys = ", ".join(f"coalesce(o.{k}, n.{k}) AS {k}" for k in keys)
    ocols = ", ".join(f"o.{c}" for c in [x[0] for x in con.execute("DESCRIBE w_o").fetchall()] if c.startswith("o_"))
    ncols = ", ".join(f"n.{c}" for c in [x[0] for x in con.execute("DESCRIBE w_n").fetchall()] if c.startswith("n_"))
    con.execute("DROP TABLE IF EXISTS wj")
    con.execute(f"CREATE TABLE wj AS SELECT {sel_keys}, {ocols}, {ncols} FROM w_o o FULL OUTER JOIN w_n n ON {on}")
    diff_fc = f"(o_fc_n > 0) <> (n_fc_n > 0) OR abs(o_fc - n_fc) >= {TOL}" if "fc" in vals else "false"
    diff_nm = "o_nm_max IS DISTINCT FROM n_nm_max OR o_nm_min IS DISTINCT FROM n_nm_min" if "n_members" in vals else "false"
    diff_obs = f"(o_obs_n > 0) <> (n_obs_n > 0) OR abs(o_obs - n_obs) >= {TOL}" if "obs" in vals else "false"
    r = con.execute(f"""SELECT
        count(*) FILTER (WHERE n_cnt IS NULL), count(*) FILTER (WHERE o_cnt IS NULL),
        count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL),
        count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND o_cnt <> n_cnt),
        count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_nm})),
        count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_fc})),
        count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_obs}))
        FROM wj""").fetchone()
    only_old, only_new, matched, cnt_diff, nm_diff, fc_diff, obs_diff = r
    table(["measure", "rows (keys)"], [
        ["only in OLD", only_old], ["only in NEW", only_new], ["matched", matched],
        ["matched, different row count per key", cnt_diff],
        ["matched, different n_members", nm_diff],
        [f"matched, |fc diff| >= {TOL} (or NULL vs number)", fc_diff],
        [f"matched, obs differs (informational)", obs_diff]])
    say("By source_label:")
    table(["source_label", "only old", "only new", "matched", "n_members differs", "fc differs"], con.execute(f"""
        SELECT source_label, count(*) FILTER (WHERE n_cnt IS NULL), count(*) FILTER (WHERE o_cnt IS NULL),
               count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL),
               count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_nm})),
               count(*) FILTER (WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_fc}))
        FROM wj GROUP BY 1 ORDER BY 1""").fetchall())
    # Why are rows only in new?
    say("Rows only in NEW, by reason:")
    reason = f"""CASE WHEN resort_id NOT IN (SELECT resort_id FROM w_o) THEN '1 resort new since {through}'
        WHEN source_label NOT IN (SELECT DISTINCT source_label FROM w_o) THEN '2 source_label new'
        {"WHEN NOT EXISTS (SELECT 1 FROM w_o WHERE w_o.resort_id = wj.resort_id AND w_o.station_id = wj.station_id) THEN '3 new station at an existing resort'" if "station_id" in keys else ""}
        ELSE '4 backfilled: same resort, source and station, key missing from old' END"""
    table(["reason", "rows", "resorts", "source_labels"], con.execute(f"""
        SELECT {reason} AS why, count(*), count(DISTINCT resort_id), count(DISTINCT source_label)
        FROM wj WHERE o_cnt IS NULL GROUP BY 1 ORDER BY 1""").fetchall())
    say("Only-in-new rows, by source_label x reason (top 25):")
    table(["source_label", "reason", "rows"], con.execute(f"""
        SELECT source_label, {reason} AS why, count(*) FROM wj WHERE o_cnt IS NULL GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 25""").fetchall())
    say("Only-in-new rows from existing resorts, by window-end month (backfill timing):")
    table(["we month", "rows"], con.execute(f"""
        SELECT substr(we, 1, 7), count(*) FROM wj WHERE o_cnt IS NULL AND resort_id IN (SELECT resort_id FROM w_o)
        GROUP BY 1 ORDER BY 1""").fetchall())
    new_resorts = con.execute("""SELECT resort_id, count(*) FROM wj WHERE o_cnt IS NULL AND resort_id NOT IN (SELECT resort_id FROM w_o)
        GROUP BY 1 ORDER BY 2 DESC LIMIT 40""").fetchall()
    say(f"Resorts in new but not old ({len(new_resorts)} shown, max 40):")
    table(["resort_id", "rows only in new"], new_resorts)
    # Rows only in OLD, in detail
    say(f"### Rows only in OLD: {only_old:,} ({pct(only_old, n_o[0])} of old keys)")
    if only_old:
        table(["source_label", "rows", "resorts", "first we", "last we"], con.execute(
            "SELECT source_label, count(*), count(DISTINCT resort_id), min(we), max(we) FROM wj WHERE n_cnt IS NULL GROUP BY 1 ORDER BY 2 DESC").fetchall())
        table(["resort_id", "rows"], con.execute(
            "SELECT resort_id, count(*) FROM wj WHERE n_cnt IS NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 15").fetchall())
        say("Sample (25):")
        samp = con.execute(f"SELECT {', '.join(keys)}, o_cnt{', o_fc' if 'fc' in vals else ''}{', o_nm_max' if 'n_members' in vals else ''} "
                           "FROM wj WHERE n_cnt IS NULL ORDER BY hash(source_label || resort_id || we || issue_key) LIMIT 25").fetchall()
        table(keys + ["rows", "fc", "n_members"][: len(samp[0]) - len(keys)] if samp else keys, samp)
    if fc_diff or nm_diff:
        say("Sample of matched rows that differ (25):")
        samp = con.execute(f"""SELECT {', '.join(keys)}, o_fc, n_fc, o_nm_max, n_nm_max FROM wj
            WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND (({diff_fc}) OR ({diff_nm})) ORDER BY abs(coalesce(o_fc, 0) - coalesce(n_fc, 0)) DESC LIMIT 25""").fetchall()
        table(keys + ["old fc", "new fc", "old n_members", "new n_members"], samp)
        say("Matched rows that differ, by source_label and window end (what do they have in common?):")
        table(["source_label", "we", "rows", "distinct windows (resort, issue, ws, we)", "max |diff|", "mean |diff|", "max |rel diff|"], con.execute(f"""
            SELECT source_label, substr(we, 1, 10), count(*), count(DISTINCT (resort_id, issue_key, ws, we)),
                   round(max(abs(o_fc - n_fc)), 4), round(avg(abs(o_fc - n_fc)), 4), round(max(abs(o_fc - n_fc) / nullif(greatest(abs(o_fc), abs(n_fc)), 0)), 4)
            FROM wj WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL AND ({diff_fc}) GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20""").fetchall())
        say("Matched rows that differ, by issue_key (top 15):")
        table(["issue_key", "rows"], con.execute(f"""SELECT issue_key, count(*) FROM wj WHERE o_cnt IS NOT NULL AND n_cnt IS NOT NULL
            AND ({diff_fc}) GROUP BY 1 ORDER BY 2 DESC LIMIT 15""").fetchall())
    return {"only_old": only_old, "old_keys": n_o[0], "nm_diff": nm_diff, "fc_diff": fc_diff, "only_new": only_new, "matched": matched}


# ------------------------------------------------------------------------------------------------ pairs
def pairs(con, old, new, through):
    say("## pairs.parquet (SNOTEL path, not touched by the commit)")
    co, cn = cols(con, old), cols(con, new)
    have = [c for c in co if c in cn]
    if co != cn:
        say(f"NOTE column sets differ: only old {sorted(set(co) - set(cn))}, only new {sorted(set(cn) - set(co))}")
    want = ["source_label", "resort_id", "tier", "member", "space", "issue_key", "local_date", "lead_day", "station_id"]
    keys = pick(have, want, "pairs", ["source_label", "resort_id", "local_date", "lead_day"])
    say(f"join key: {', '.join(keys)}; overlap = local_date <= {through}")
    # whole-file totals first (including dates after the overlap)
    tot = {}
    for tag, path in (("old", old), ("new", new)):
        r = con.execute(f"""SELECT count(*), count(obs), count(*) FILTER (WHERE local_date <= DATE '{through}'),
                count(obs) FILTER (WHERE local_date <= DATE '{through}'), min(local_date), max(local_date),
                count(DISTINCT resort_id) FROM read_parquet('{path}')""").fetchone()
        say(f"{tag}: rows {r[0]:,}, with truth {r[1]:,}; through {through}: rows {r[2]:,}, with truth {r[3]:,}; "
            f"dates {r[4]} to {r[5]}; resorts {r[6]}")
        tot[tag] = r
    for tag, path in (("o", old), ("n", new)):
        con.execute(f"DROP TABLE IF EXISTS p_{tag}")
        # 128-bit key hash keeps the join narrow; the dimensions we group by stay as plain columns.
        kcat = " || '|' || ".join(f"coalesce(CAST({k} AS VARCHAR), '{NULL}')" for k in keys)
        con.execute(f"""CREATE TABLE p_{tag} AS
            SELECT hash({kcat}) AS h1, hash(reverse({kcat})) AS h2, any_value(source_label) AS source_label, any_value(resort_id) AS resort_id,
                   any_value(CAST(lead_day AS VARCHAR)) AS lead_day, any_value(local_date) AS local_date,
                   count(*) AS cnt, avg(fc_amount) AS fc, count(fc_amount) AS fc_n, avg(obs) AS obs, count(obs) AS obs_n
            FROM read_parquet('{path}') WHERE local_date <= DATE '{through}' GROUP BY h1, h2""")
    n_o = con.execute("SELECT count(*), sum(cnt) FROM p_o").fetchone()
    n_n = con.execute("SELECT count(*), sum(cnt) FROM p_n").fetchone()
    say(f"overlap keys: old {n_o[0]:,} ({n_o[1]:,} rows), new {n_n[0]:,} ({n_n[1]:,} rows)")
    con.execute("DROP TABLE IF EXISTS pj")
    con.execute("""CREATE TABLE pj AS SELECT coalesce(o.h1, n.h1) AS h1,
        coalesce(o.source_label, n.source_label) AS source_label, coalesce(o.resort_id, n.resort_id) AS resort_id,
        coalesce(o.lead_day, n.lead_day) AS lead_day, coalesce(o.local_date, n.local_date) AS local_date,
        o.cnt AS o_cnt, o.fc AS o_fc, o.fc_n AS o_fc_n, o.obs AS o_obs, o.obs_n AS o_obs_n,
        n.cnt AS n_cnt, n.fc AS n_fc, n.fc_n AS n_fc_n, n.obs AS n_obs, n.obs_n AS n_obs_n
        FROM p_o o FULL OUTER JOIN p_n n ON o.h1 = n.h1 AND o.h2 = n.h2""")
    both = "o_cnt IS NOT NULL AND n_cnt IS NOT NULL"
    r = con.execute(f"""SELECT count(*) FILTER (WHERE n_cnt IS NULL), count(*) FILTER (WHERE o_cnt IS NULL), count(*) FILTER (WHERE {both}),
        count(*) FILTER (WHERE {both} AND o_cnt <> n_cnt),
        count(*) FILTER (WHERE {both} AND ((o_fc_n > 0) <> (n_fc_n > 0) OR abs(o_fc - n_fc) >= {TOL})),
        count(*) FILTER (WHERE {both} AND o_obs_n = 0 AND n_obs_n > 0),
        count(*) FILTER (WHERE {both} AND o_obs_n > 0 AND n_obs_n = 0),
        count(*) FILTER (WHERE {both} AND o_obs_n > 0 AND n_obs_n > 0 AND abs(o_obs - n_obs) >= {TOL})
        FROM pj""").fetchone()
    only_old, only_new, matched, cnt_diff, fc_diff, obs_gain, obs_lost, obs_chg = r
    table(["measure", "keys"], [
        ["only in OLD", only_old], ["only in NEW", only_new], ["matched", matched],
        ["matched, different row count per key", cnt_diff],
        [f"matched, |fc_amount diff| >= {TOL} (or NULL vs number)", fc_diff],
        ["matched, truth NULL in old, present in new", obs_gain],
        ["matched, truth present in old, NULL in new", obs_lost],
        [f"matched, both have truth, |obs diff| >= {TOL}", obs_chg]])
    # Decompose the rise in rows with truth
    old_resorts = "(SELECT DISTINCT resort_id FROM p_o)"
    t_old, t_new = tot["old"], tot["new"]
    parts = con.execute(f"""SELECT
        coalesce(sum(n_obs_n) FILTER (WHERE o_cnt IS NULL AND resort_id NOT IN {old_resorts}), 0),
        coalesce(sum(n_obs_n) FILTER (WHERE o_cnt IS NULL AND resort_id IN {old_resorts}), 0),
        coalesce(sum(n_obs_n - o_obs_n) FILTER (WHERE {both}), 0),
        coalesce(sum(o_obs_n) FILTER (WHERE n_cnt IS NULL), 0)
        FROM pj""").fetchone()
    new_res_rows, backfill_rows, matched_net, old_only_obs = parts
    after_old, after_new = t_old[1] - t_old[3], t_new[1] - t_new[3]
    delta = t_new[1] - t_old[1]
    say("Where the rise in rows with truth (obs not NULL) comes from:")
    recon = (after_new - after_old) + new_res_rows + backfill_rows + matched_net - old_only_obs
    table(["piece", "rows with truth"], [
        ["old total with truth", t_old[1]], ["new total with truth", t_new[1]], ["rise", delta],
        [f"a) forecast days after {through} (new dates), new minus old", after_new - after_old],
        [f"b) overlap dates, resorts that are not in the old build", new_res_rows],
        [f"c) overlap dates, old resorts, key missing from old (backfilled forecasts / new sources)", backfill_rows],
        ["d) overlap dates, same key, net truth gained minus lost (late or revised SNOTEL)", matched_net],
        ["e) overlap dates, keys only in old (subtract)", -old_only_obs],
        ["a+b+c+d+e minus rise (0 = fully explained)", recon - delta]])
    say("Rise in rows with truth on the overlap dates only, by source_label:")
    table(["source_label", "old", "new", "change"], con.execute("""
        SELECT source_label, coalesce(sum(o_obs_n), 0)::BIGINT, coalesce(sum(n_obs_n), 0)::BIGINT, (coalesce(sum(n_obs_n), 0) - coalesce(sum(o_obs_n), 0))::BIGINT
        FROM pj GROUP BY 1 ORDER BY 4 DESC""").fetchall())
    say("Same, by lead_day:")
    table(["lead_day", "old", "new", "change"], con.execute("""
        SELECT lead_day, coalesce(sum(o_obs_n), 0)::BIGINT, coalesce(sum(n_obs_n), 0)::BIGINT, (coalesce(sum(n_obs_n), 0) - coalesce(sum(o_obs_n), 0))::BIGINT
        FROM pj GROUP BY 1 ORDER BY try_cast(lead_day AS DOUBLE)""").fetchall())
    say("Same, by resort (top 25 by change; 'new' marks resorts absent from the old build):")
    table(["resort_id", "in old build", "old", "new", "change"], con.execute(f"""
        SELECT resort_id, CASE WHEN resort_id IN {old_resorts} THEN 'yes' ELSE 'NEW' END,
               coalesce(sum(o_obs_n), 0)::BIGINT, coalesce(sum(n_obs_n), 0)::BIGINT, (coalesce(sum(n_obs_n), 0) - coalesce(sum(o_obs_n), 0))::BIGINT
        FROM pj GROUP BY 1, 2 ORDER BY 5 DESC LIMIT 25""").fetchall())
    say("Last 21 overlap days, rows with truth old vs new (where the late truth landed):")
    table(["local_date", "old", "new", "change", "obs changed (both had truth)", "fc differs"], con.execute(f"""
        SELECT local_date, coalesce(sum(o_obs_n), 0)::BIGINT, coalesce(sum(n_obs_n), 0)::BIGINT, (coalesce(sum(n_obs_n), 0) - coalesce(sum(o_obs_n), 0))::BIGINT,
               count(*) FILTER (WHERE {both} AND o_obs_n > 0 AND n_obs_n > 0 AND abs(o_obs - n_obs) >= {TOL}),
               count(*) FILTER (WHERE {both} AND ((o_fc_n > 0) <> (n_fc_n > 0) OR abs(o_fc - n_fc) >= {TOL}))
        FROM pj WHERE local_date > DATE '{through}' - 21 GROUP BY 1 ORDER BY 1""").fetchall())
    say("Truth gained or changed on matched keys, dates BEFORE the last 21 days (should be small if only the tail was late):")
    table(["measure", "keys"], con.execute(f"""SELECT 'truth gained' , count(*) FILTER (WHERE {both} AND o_obs_n = 0 AND n_obs_n > 0)
        FROM pj WHERE local_date <= DATE '{through}' - 21
        UNION ALL SELECT 'obs changed', count(*) FILTER (WHERE {both} AND o_obs_n > 0 AND n_obs_n > 0 AND abs(o_obs - n_obs) >= {TOL}) FROM pj WHERE local_date <= DATE '{through}' - 21""").fetchall())
    say("Pairs fc_amount differences by source_label and day:")
    table(["source_label", "local_date", "keys", "max |diff|"], con.execute(f"""
        SELECT source_label, local_date, count(*), round(max(abs(o_fc - n_fc)), 4) FROM pj
        WHERE {both} AND ((o_fc_n > 0) <> (n_fc_n > 0) OR abs(o_fc - n_fc) >= {TOL}) GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20""").fetchall())
    say("Overlap dates by month, rows with truth old vs new:")
    table(["month", "old", "new", "change"], con.execute("""
        SELECT strftime(local_date, '%Y-%m'), coalesce(sum(o_obs_n), 0)::BIGINT, coalesce(sum(n_obs_n), 0)::BIGINT, (coalesce(sum(n_obs_n), 0) - coalesce(sum(o_obs_n), 0))::BIGINT
        FROM pj GROUP BY 1 ORDER BY 1""").fetchall())
    if only_old:
        say("Pairs keys only in OLD, by source_label:")
        table(["source_label", "keys"], con.execute("SELECT source_label, count(*) FROM pj WHERE n_cnt IS NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 15").fetchall())
    return {"only_old": only_old, "old_keys": n_o[0], "fc_diff": fc_diff, "obs_gain": obs_gain, "obs_lost": obs_lost,
            "obs_chg": obs_chg, "only_new": only_new, "matched": matched, "rise": delta,
            "after": after_new - after_old, "new_res": new_res_rows, "backfill": backfill_rows, "matched_net": matched_net}


# ------------------------------------------------------------------------------------------- temp_pairs
def temp_pairs(con, old, new, through):
    """2026-12-18: the temperature stage was rebuilt (staged + chunked). Same rows, same numbers over the overlap."""
    say("## temp_pairs.parquet (temperature stage, the code the 2026-12-18 fix changed)")
    co, cn = cols(con, old), cols(con, new)
    if co != cn:
        say(f"NOTE column sets differ: only old {sorted(set(co) - set(cn))}, only new {sorted(set(cn) - set(co))}")
    have = [c for c in co if c in cn]
    keys = pick(have, ["source_label", "resort_id", "tier", "issue_key", "lead_day", "local_date", "var"], "temp_pairs",
                ["source_label", "resort_id", "issue_key", "local_date", "var"])
    say(f"join key: {', '.join(keys)}; rows restricted to local_date <= {through}")
    for tag, path in (("o", old), ("n", new)):
        con.execute(f"DROP TABLE IF EXISTS t_{tag}")
        con.execute(f"""CREATE TABLE t_{tag} AS SELECT {key_sql(keys)}, count(*) AS cnt,
              avg(fc_raw) AS fc_raw, count(fc_raw) AS fc_raw_n, avg(fc_adj) AS fc_adj, count(fc_adj) AS fc_adj_n,
              max(n_members) AS nm_max, min(n_members) AS nm_min, avg(obs) AS obs, count(obs) AS obs_n
            FROM read_parquet('{path}') WHERE local_date <= DATE '{through}' GROUP BY ALL""")
    on = " AND ".join(f"o.{k} = n.{k}" for k in keys)
    con.execute("DROP TABLE IF EXISTS tj")
    con.execute(f"""CREATE TABLE tj AS SELECT {", ".join(f"coalesce(o.{k}, n.{k}) AS {k}" for k in keys)},
        o.cnt AS o_cnt, n.cnt AS n_cnt, o.fc_raw AS o_raw, n.fc_raw AS n_raw, o.fc_raw_n AS o_raw_n, n.fc_raw_n AS n_raw_n,
        o.fc_adj AS o_adj, n.fc_adj AS n_adj, o.fc_adj_n AS o_adj_n, n.fc_adj_n AS n_adj_n,
        o.nm_max AS o_nmx, n.nm_max AS n_nmx, o.nm_min AS o_nmn, n.nm_min AS n_nmn, o.obs AS o_obs, n.obs AS n_obs
        FROM t_o o FULL OUTER JOIN t_n n ON {on}""")
    both = "o_cnt IS NOT NULL AND n_cnt IS NOT NULL"
    dfc = (f"(o_raw_n > 0) <> (n_raw_n > 0) OR abs(o_raw - n_raw) >= {TOL} "
           f"OR (o_adj_n > 0) <> (n_adj_n > 0) OR abs(o_adj - n_adj) >= {TOL}")
    dnm = "o_nmx IS DISTINCT FROM n_nmx OR o_nmn IS DISTINCT FROM n_nmn OR o_cnt <> n_cnt"
    r = con.execute(f"""SELECT count(*) FILTER (WHERE n_cnt IS NULL), count(*) FILTER (WHERE o_cnt IS NULL),
        count(*) FILTER (WHERE {both}), count(*) FILTER (WHERE {both} AND ({dfc})), count(*) FILTER (WHERE {both} AND ({dnm})),
        count(*) FILTER (WHERE {both} AND abs(o_obs - n_obs) >= {TOL}), (SELECT count(*) FROM t_o) FROM tj""").fetchone()
    only_old, only_new, matched, fc_diff, nm_diff, obs_diff, old_keys = r
    table(["measure", "keys"], [["only in OLD", only_old], ["only in NEW", only_new], ["matched", matched],
                                [f"matched, forecast (raw or lapse-adjusted) differs >= {TOL} or NULL vs number", fc_diff],
                                ["matched, n_members / row count differs", nm_diff],
                                [f"matched, obs differs (informational: SNOTEL revisions)", obs_diff]])
    say("By source_label:")
    table(["source_label", "only old", "only new", "matched", "forecast differs", "n_members differs"], con.execute(f"""
        SELECT source_label, count(*) FILTER (WHERE n_cnt IS NULL), count(*) FILTER (WHERE o_cnt IS NULL),
               count(*) FILTER (WHERE {both}), count(*) FILTER (WHERE {both} AND ({dfc})),
               count(*) FILTER (WHERE {both} AND ({dnm})) FROM tj GROUP BY 1 ORDER BY 1""").fetchall())
    if fc_diff or nm_diff:
        say("Sample of matched rows that differ (25):")
        table(keys + ["old raw", "new raw", "old n_members", "new n_members"], con.execute(f"""
            SELECT {", ".join(keys)}, o_raw, n_raw, o_nmx, n_nmx FROM tj WHERE {both} AND (({dfc}) OR ({dnm}))
            ORDER BY abs(coalesce(o_raw, 0) - coalesce(n_raw, 0)) DESC LIMIT 25""").fetchall())
    if only_old:
        say("Keys only in OLD, by source_label and month:")
        table(["source_label", "month", "keys"], con.execute("""SELECT source_label, substr(local_date, 1, 7), count(*) FROM tj
            WHERE n_cnt IS NULL GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 25""").fetchall())
    return {"only_old": only_old, "old_keys": old_keys, "fc_diff": fc_diff, "nm_diff": nm_diff, "only_new": only_new,
            "matched": matched}


def stage_table(new_dir):
    f = new_dir / "stages.md"
    if f.exists():
        say(f.read_text())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("old", type=Path)
    ap.add_argument("new", type=Path)
    ap.add_argument("--through", default="2026-11-30")
    ap.add_argument("--tmp", type=Path, default=Path(os.environ.get("RUNNER_TEMP", "/tmp")) / "overlap_tmp")
    ap.add_argument("--mem", default="12GB")
    a = ap.parse_args()
    for d in (a.old, a.new):
        for f in ("wpairs.parquet", "pairs.parquet"):
            if not (d / f).exists():
                raise SystemExit(f"missing {d / f}")
    con = connect(a.tmp, a.mem)
    say(f"# Verify overlap check: old {a.old.name} vs new {a.new.name}, overlap through {a.through}")
    say()
    stage_table(a.new)
    w = wpairs(con, a.old / "wpairs.parquet", a.new / "wpairs.parquet", a.through)
    p = pairs(con, a.old / "pairs.parquet", a.new / "pairs.parquet", a.through)
    t = None
    if (a.old / "temp_pairs.parquet").exists() and (a.new / "temp_pairs.parquet").exists():
        t = temp_pairs(con, a.old / "temp_pairs.parquet", a.new / "temp_pairs.parquet", a.through)
    else:
        say("temp_pairs.parquet not in both folders: temperature not compared")

    fails = []
    for name, x in (("wpairs", w), ("pairs", p)):
        if x["only_old"] > FAIL_FRAC * x["old_keys"]:
            fails.append(f"{name}: {x['only_old']:,} keys only in old > 0.1% of {x['old_keys']:,}")
    if w["nm_diff"] or w["fc_diff"]:
        fails.append(f"wpairs: matched rows differ (n_members {w['nm_diff']:,}, forecast {w['fc_diff']:,})")
    if p["fc_diff"]:
        fails.append(f"pairs: {p['fc_diff']:,} matched rows differ in fc_amount")
    if t is not None:
        if t["only_old"] > FAIL_FRAC * t["old_keys"]:
            fails.append(f"temp_pairs: {t['only_old']:,} keys only in old > 0.1% of {t['old_keys']:,}")
        if t["fc_diff"] or t["nm_diff"]:
            fails.append(f"temp_pairs: matched rows differ (forecast {t['fc_diff']:,}, n_members {t['nm_diff']:,})")
    say("## Summary")
    say(f"- wpairs: only old {w['only_old']:,} of {w['old_keys']:,} ({pct(w['only_old'], w['old_keys'])}); only new {w['only_new']:,}; "
        f"matched {w['matched']:,}; n_members differs {w['nm_diff']:,}; fc differs {w['fc_diff']:,}")
    say(f"- pairs: only old {p['only_old']:,} of {p['old_keys']:,} ({pct(p['only_old'], p['old_keys'])}); only new {p['only_new']:,}; "
        f"matched {p['matched']:,}; fc differs {p['fc_diff']:,}; truth gained {p['obs_gain']:,}, lost {p['obs_lost']:,}, changed {p['obs_chg']:,}")
    say(f"- rise in pairs with truth {p['rise']:,}: new dates {p['after']:,}, new resorts {p['new_res']:,}, "
        f"backfilled keys {p['backfill']:,}, truth changes on matched keys {p['matched_net']:,}")
    if t is not None:
        say(f"- temp_pairs: only old {t['only_old']:,} of {t['old_keys']:,} ({pct(t['only_old'], t['old_keys'])}); only new "
            f"{t['only_new']:,}; matched {t['matched']:,}; forecast differs {t['fc_diff']:,}; n_members differs {t['nm_diff']:,}")
    say("RESULT: " + ("FAIL - " + "; ".join(fails) if fails else "PASS (judge new-only rows and the +45% split above)"))
    summ = os.environ.get("GITHUB_STEP_SUMMARY")
    if summ:
        with open(summ, "a") as fh:
            fh.write("\n".join(LINES) + "\n")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
