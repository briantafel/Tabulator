#!/usr/bin/env python3
"""Order-independent fingerprint of the scoring tables, to prove a rebuild did not move any score.

  python3 scripts/verify/fingerprint.py DIR [--through 2026-11-30] [--json out.json]
  python3 scripts/verify/fingerprint.py --compare OLD.json NEW.json

DIR holds pairs.parquet, wpairs.parquet and/or temp_pairs.parquet (a verify/<day>/ folder from the bucket, or a build's out/).
Only rows whose forecast day (pairs.local_date) or window end (wpairs.we) is on or before --through are counted, so a
new build can be checked against an older one over the period both cover. Public-safe: counts, sums and hashes only.
Values are rounded (4 dp for pairs, 3 dp for wpairs) before hashing, so float summation order cannot flip a hash;
the per-source sums beside the hash show how far apart two builds are if the hash differs. Archive data that arrived
late (backfills, revised observations) can legitimately move counts: read the per-source rows before calling it a bug.
"""
import argparse
import json
import sys
from pathlib import Path

import duckdb

DEFAULT_THROUGH = "2026-11-30"


def _one(con, path, label_sql, hash_sql, where, extra):
    q = f"FROM read_parquet('{path}') WHERE {where}"
    n, h = con.execute(f"SELECT count(*), coalesce(sum(CAST(hash({hash_sql}) AS HUGEINT)), 0) {q}").fetchone()
    by = {r[0]: {"n": r[1], **dict(zip(extra[0], r[2:]))} for r in con.execute(
        f"SELECT {label_sql} AS k, count(*) AS n, {extra[1]} {q} GROUP BY 1 ORDER BY 1").fetchall()}
    return {"rows": n, "checksum": str(h), "by_source": by}


def fingerprint(directory: Path, through: str = DEFAULT_THROUGH) -> dict:
    con = duckdb.connect()
    con.execute("SET TimeZone = 'UTC'")
    con.execute("SET threads = 2")
    out = {"through": through}
    p = directory / "pairs.parquet"
    if p.exists():
        out["pairs"] = _one(
            con, p, "source_label",
            "concat_ws('|', source_label, resort_id, tier, member, space, issue_key, CAST(local_date AS VARCHAR), lead_day, "
            "coalesce(station_id, ''), coalesce(truth_source, ''), coalesce(pair_quality, ''), "
            "coalesce(CAST(round(fc_amount, 4) AS VARCHAR), 'NULL'), coalesce(CAST(round(obs, 4) AS VARCHAR), 'NULL'))",
            f"local_date <= DATE '{through}'",
            (["sum_fc", "sum_obs", "with_obs"], "round(sum(fc_amount), 3), round(sum(obs), 3), count(obs)"))
    w = directory / "wpairs.parquet"
    if w.exists():
        out["wpairs"] = _one(
            con, w, "source_label",
            "concat_ws('|', source_label, resort_id, product, station_id, CAST(ws AS VARCHAR), CAST(we AS VARCHAR), issue_key, "
            "lead_day, n_members, coalesce(CAST(round(fc, 3) AS VARCHAR), 'NULL'), coalesce(CAST(round(obs, 3) AS VARCHAR), 'NULL'))",
            f"CAST(we AS DATE) <= DATE '{through}'",
            (["sum_fc", "sum_obs"], "round(sum(fc), 3), round(sum(obs), 3)"))
    # 2026-12-18: the temperature scoring pairs (daily high / low / lift-hours low vs SNOTEL), so a rebuild of the
    # temperature step can be proven against an older run the same way.
    t = directory / "temp_pairs.parquet"
    if t.exists():
        out["temp_pairs"] = _one(
            con, t, "source_label",
            "concat_ws('|', source_label, resort_id, tier, issue_key, lead_day, CAST(local_date AS VARCHAR), var, "
            "coalesce(station_id, ''), coalesce(pair_quality, ''), coalesce(CAST(n_members AS VARCHAR), 'NULL'), "
            "coalesce(CAST(round(fc_raw, 4) AS VARCHAR), 'NULL'), coalesce(CAST(round(fc_adj, 4) AS VARCHAR), 'NULL'), "
            "coalesce(CAST(round(obs, 4) AS VARCHAR), 'NULL'))",
            f"local_date <= DATE '{through}'",
            (["sum_fc", "sum_obs"], "round(sum(fc_raw), 3), round(sum(obs), 3)"))
    if not any(k in out for k in ("pairs", "wpairs", "temp_pairs")):
        raise SystemExit(f"fingerprint: none of pairs.parquet, wpairs.parquet, temp_pairs.parquet in {directory}")
    return out


def compare(old: dict, new: dict, tables=("pairs", "wpairs", "temp_pairs")) -> list[str]:
    diffs = []
    for t in tables:
        if t == "temp_pairs" and t not in old and t not in new:
            continue   # neither side has temperature (older fingerprints do not)
        if t not in old or t not in new:
            diffs.append(f"{t}: missing on one side")
            continue
        a, b = old[t], new[t]
        if (a["rows"], a["checksum"]) != (b["rows"], b["checksum"]):
            diffs.append(f"{t}: rows {a['rows']} vs {b['rows']}, checksum {'same' if a['checksum'] == b['checksum'] else 'DIFFERENT'}")
        for k in sorted(set(a["by_source"]) | set(b["by_source"])):
            x, y = a["by_source"].get(k), b["by_source"].get(k)
            if x != y:
                diffs.append(f"{t} [{k}]: {x} vs {y}")
    return diffs


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("dir", nargs="?", type=Path)
    ap.add_argument("--through", default=DEFAULT_THROUGH)
    ap.add_argument("--json", type=Path)
    ap.add_argument("--compare", nargs=2, type=Path, metavar=("OLD", "NEW"))
    ap.add_argument("--tables", default="pairs,wpairs,temp_pairs", help="comma list, for --compare")
    a = ap.parse_args()
    if a.compare:
        d = compare(json.loads(a.compare[0].read_text()), json.loads(a.compare[1].read_text()), tuple(a.tables.split(",")))
        print("\n".join(d) if d else "IDENTICAL over the overlap window")
        sys.exit(1 if d else 0)
    if not a.dir:
        ap.error("give a directory or --compare")
    fp = fingerprint(a.dir, a.through)
    text = json.dumps(fp, indent=1, sort_keys=True)
    if a.json:
        a.json.write_text(text + "\n")
    print(text)
