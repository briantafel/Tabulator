#!/usr/bin/env python3
"""Old build vs new build on the same synthetic archive: every output must match. Local, read-only.

  python3 scripts/diag/build_equivalence.py [--ref e434d57] [--seed 7]

Added 2026-12-18 with the Verify temperature-stage fix. Takes scripts/verify/*.py as of --ref (git), runs it and the
working tree's scripts/verify/build.py on the archive from scripts/verify/test_build_chunks.synth_rows(), and compares
every Parquet / CSV output as a multiset of rows (floats to 1e-9, list columns sorted). Files only the new build
writes (stages.*, table_counts.json) are listed, not compared. Exit 1 on any difference.
Needs full git history for --ref (not the shallow CI checkout), so it is not part of verify.yml.
"""
import argparse
import subprocess
import sys
import tempfile
from pathlib import Path

import duckdb

ROOT = Path(__file__).resolve().parents[2]
NEW_ONLY = {"stages.md", "stages.json", "table_counts.json"}


def rows_of(con, path: Path):
    rel = (f"read_parquet('{path}')" if path.suffix == ".parquet" else f"read_csv_auto('{path}', all_varchar=false)")
    cols = con.execute(f"DESCRIBE SELECT * FROM {rel}").fetchall()
    exprs = []
    for name, typ, *_ in cols:
        q = f'"{name}"'
        if typ.endswith("[]"):
            exprs.append(f"CAST(list_sort(list_transform({q}, lambda x: round(x, 9))) AS VARCHAR)" if "DOUBLE" in typ or "FLOAT" in typ
                         else f"CAST(list_sort({q}) AS VARCHAR)")
        elif typ in ("DOUBLE", "FLOAT") or typ.startswith("DECIMAL"):
            exprs.append(f"CAST(round({q}, 9) + 0.0 AS VARCHAR)")
        else:
            exprs.append(f"CAST({q} AS VARCHAR)")
    return [c[0] for c in cols], f"SELECT {', '.join(exprs)} FROM {rel}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", default="e434d57")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--old-reruns", type=int, default=3,
                    help="extra runs of the OLD build: a file that also differs between old runs is noise, not the change")
    ap.add_argument("--keep", type=Path, default=None, help="copy both builds' outputs here")
    a = ap.parse_args()
    sys.path.insert(0, str(ROOT / "scripts/verify"))
    from test_build import write_archive
    from test_build_chunks import synth_rows

    with tempfile.TemporaryDirectory() as tmp:
        tmp = Path(tmp)
        old = tmp / "old"
        old.mkdir()
        names = subprocess.run(["git", "-C", str(ROOT), "ls-tree", "--name-only", a.ref, "scripts/verify/"],
                               check=True, capture_output=True, text=True).stdout.split()
        for n in names:
            if n.endswith(".py"):
                (old / Path(n).name).write_text(subprocess.run(["git", "-C", str(ROOT), "show", f"{a.ref}:{n}"],
                                                               check=True, capture_output=True, text=True).stdout)
        write_archive(synth_rows(a.seed), tmp / "archive")
        runs = [("old", old / "build.py"), ("new", ROOT / "scripts/verify/build.py")]
        runs += [(f"old{i}", old / "build.py") for i in range(2, 2 + a.old_reruns)]
        for tag, script in runs:
            r = subprocess.run([sys.executable, str(script), str(tmp / "archive"), str(tmp / f"out_{tag}"),
                                "--resorts", str(ROOT / "src/data/resorts.json")], capture_output=True, text=True,
                               env={"VERIFY_TEMP_CHUNK_ROWS": "300", "PATH": "/usr/bin:/bin"})
            if r.returncode:
                print(r.stderr[-3000:])
                raise SystemExit(f"{tag} build failed")
        con = duckdb.connect()
        con.execute("SET TimeZone = 'UTC'")
        fo = {p.name for p in (tmp / "out_old").iterdir()}
        fn = {p.name for p in (tmp / "out_new").iterdir()}
        bad = 0
        print(f"only in old: {sorted(fo - fn)}; only in new: {sorted(fn - fo)} (expected: {sorted(NEW_ONLY)})")
        if fo - fn or (fn - fo) - NEW_ONLY:
            bad += 1
        def differs(po, pn):
            if po.suffix in (".parquet", ".csv"):
                co, qo = rows_of(con, po)
                cn, qn = rows_of(con, pn)
                if co != cn:
                    return f"columns {co} vs {cn}"
                d1 = con.execute(f"SELECT count(*) FROM ({qo} EXCEPT ALL {qn})").fetchone()[0]
                d2 = con.execute(f"SELECT count(*) FROM ({qn} EXCEPT ALL {qo})").fetchone()[0]
                return None if d1 == d2 == 0 else f"{d1} rows only old, {d2} only new"
            return None if po.read_bytes() == pn.read_bytes() else "bytes differ"

        for name in sorted(fo & fn):
            po, pn = tmp / "out_old" / name, tmp / "out_new" / name
            if name != "log.txt":
                why = differs(po, pn)
                noisy = [i for i in range(2, 2 + a.old_reruns) if differs(po, tmp / f"out_old{i}" / name)]
                if why and noisy:
                    print(f"     noise  {name}: {why}; the OLD build also differs from itself on {len(noisy)} of "
                          f"{a.old_reruns} reruns (float sums landing on a threshold / unordered rows)")
                elif why:
                    bad += 1
                    print(f"      DIFF  {name}: {why}")
                else:
                    print(f"      same  {name}")
            if name == "log.txt":
                lo = set(po.read_text().splitlines())
                ln = set(pn.read_text().splitlines())
                print(f"      info  log.txt: lines only old {sorted(lo - ln)}; only new {sorted(ln - lo)}")
        if a.keep:
            import shutil
            shutil.copytree(tmp, a.keep, dirs_exist_ok=True)
        print("EQUIVALENT" if not bad else f"{bad} DIFFERENCES")
        raise SystemExit(1 if bad else 0)


if __name__ == "__main__":
    main()
