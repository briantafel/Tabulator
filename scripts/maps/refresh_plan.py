#!/usr/bin/env python3
"""Plan step of terrain-refresh.yml: which terrain maps are older than the newest forecast run?

    refresh_plan.py INDEX_JSON [--only id ...] [--force] [--batch 6]

A map is one forecast run (NOAA NBM where it covers the resort, else ECMWF IFS). A resort is DUE when its map's run
is older than the newest complete run of the source it was built from. --force redraws everything listed; --only limits
the list. Writes `matrix` (JSON list of space-separated id batches), `count` and `cycle` to $GITHUB_OUTPUT (or stdout).
Needs only the standard library: the newest-cycle probe reads the NBM bucket listing.
"""
import argparse, json, os, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "archive"))
import nbm  # noqa: E402


def floor12(t):
    t = t.replace(minute=0, second=0, microsecond=0)
    return t.replace(hour=0 if t.hour < 12 else 12)


def newest_nbm(now, hours=120):
    """Same rule as sketch.latest_nbm_snow: the newest cycle (00z/12z; all four with flags.json terrain.freshCycle) whose 6 h snow is posted out to `hours`."""
    for cycle in nbm.candidate_cycles(now, nbm.six_hourly_map_enabled()):
        leads = nbm.list_leads(cycle)
        if all(l in leads for l in range(6, hours + 1, 6)):
            return cycle
    return None


def newest_ifs(now):
    """Same first guess as sketch.latest_ifs_snow: ECMWF open data is up ~8 h after the cycle."""
    return floor12(now - timedelta(hours=8))


def is_ifs(entry):
    return "IFS" in (entry.get("label") or "")


SKIP_FILE = Path(__file__).resolve().parent / "terrain-skip.json"


def load_skips(path=SKIP_FILE):
    """{resort id: {"reason", "since"}} from terrain-skip.json. A malformed file or an entry with no reason/date is an
    error, never a quiet empty list: a skip must always say why and since when."""
    skips = json.loads(Path(path).read_text())
    skips.pop("_note", None)
    for rid, e in skips.items():
        if not (isinstance(e, dict) and e.get("reason") and e.get("since")):
            sys.exit(f"{path}: skip entry '{rid}' needs a reason and a since date")
    return skips


def plan(index, now, nbm_cycle, ifs_cycle, only=None, force=False, batch=6, anchored=(), app_ids=None, skip=()):
    """(due ids, batches). app_ids: resorts that have a sheet in the app. A map for any other resort (archive-only) is
    not drawn by the refresh unless named in `only`: nothing in the app shows it, and it was 46% of every run."""
    due = []
    for rid, e in index.items():
        if not isinstance(e, dict) or (only and rid not in only):
            continue
        if app_ids is not None and not only and rid not in app_ids:
            continue
        newest = ifs_cycle if is_ifs(e) else nbm_cycle
        run = datetime.fromisoformat(e["run"]) if e.get("run") else None
        # an anchored map (anchor.py) follows the blend, not only the NBM cycle: redrawn every refresh (~2-3 min with a
        # cached relief), so a new blend run, or the sheet's days rolling over, never leaves it showing another total
        if force or rid in anchored or run is None or (newest is not None and run < newest):
            due.append(rid)
    # an app resort with no index entry yet (newly added) gets its first map on the next refresh (Brian, 2026-12-07:
    # build new resorts in the hourly run). The relief render is ~40 min once per resort, then it is cached and the
    # resort is in the index like any other. With `only`, just the named ids; a typo not in app_ids is never planned.
    if app_ids is not None:
        missing = [r for r in (only if only else app_ids) if r in app_ids and r not in index and r not in due]
        due.extend(missing)
    # a named, known-bad resort is left out of the plan (main() prints and summarises every one: never quietly), unless
    # it is named in `only` (a person trying a fix)
    due = [r for r in due if r not in skip or (only and r in only)]
    due.sort()
    # interleave so a batch is not 6 big-DEM Alpine resorts in a row
    batches = [" ".join(due[i::max(1, -(-len(due) // batch))]) for i in range(max(1, -(-len(due) // batch)))] if due else []
    return due, [b for b in batches if b]


def plan_waves(index, now, nbm_cycle, ifs_cycle, only=None, force=False, batch=6, anchored=(), app_ids=None, skip=()):
    """Two waves so an anchored map (it must equal the sheet's total, so it is HIDDEN until redrawn) is not kept
    waiting behind the rest. Wave 1 = the due anchored resorts, one per job; wave 2 = everything else due.
    Returns (first batches, rest batches, due ids)."""
    due, _ = plan(index, now, nbm_cycle, ifs_cycle, only, force, batch, anchored, app_ids, skip)
    first = [r for r in due if r in set(anchored)]
    rest = [r for r in due if r not in set(anchored)]
    sub = lambda ids, n: [b for b in (" ".join(ids[i::max(1, -(-len(ids) // n))]) for i in range(max(1, -(-len(ids) // n)))) if b] if ids else []  # noqa: E731
    return list(first), sub(rest, batch), due


def app_resorts(root=None):
    """Ids of the resorts the app shows (src/data/resorts.json, not archiveOnly)."""
    root = Path(root) if root else Path(__file__).resolve().parents[2]
    return {r["id"] for r in json.loads((root / "src/data/resorts.json").read_text())["resorts"] if not r.get("archiveOnly")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("index")
    ap.add_argument("--only", nargs="*")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--batch", type=int, default=6)
    a = ap.parse_args()
    now = datetime.now(timezone.utc)
    index = json.loads(Path(a.index).read_text())
    cyc = newest_nbm(now)
    if cyc is None:
        sys.exit("No NBM cycle with 6 h snow out to 120 h in the last two days: refusing to plan (the maps would not move)")
    anchored = set(os.environ.get("ANCHOR_RESORTS", "").split())
    skips = load_skips()
    # naming a skipped resort normally tries it anyway; a needs_anchor one would then be drawn and published unanchored
    unanchored = sorted(r for r in (a.only or []) if skips.get(r, {}).get("needs_anchor") and r not in anchored)
    if unanchored:
        sys.exit(f"{' '.join(unanchored)}: not in the anchor list, so the map would be published unanchored. "
                 "Refusing (terrain-skip.json needs_anchor).")
    first, rest, due = plan_waves(index, now, cyc, newest_ifs(now), a.only, a.force, a.batch, anchored, app_resorts(), set(skips))
    # Known-bad resorts: loud, every run. Not a failure (the rest must refresh), but never silent either. Their old map
    # is hidden by the app after 30 h, so the app falls back to the sheet without terrain.
    lines = []
    for rid, e in sorted(skips.items()):
        if a.only and rid in a.only:
            print(f"NOT SKIPPING {rid}: named in the resorts input (skip entry: {e['reason']}, since {e['since']})")
            continue
        msg = f"SKIPPED {rid}: {e['reason']} (since {e['since']}; list: scripts/maps/terrain-skip.json)"
        print(msg)
        print(f"::warning::{msg}")
        lines.append(f"- **{msg}**")
    if lines and os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write("### Terrain maps deliberately NOT refreshed this run\n\n" + "\n".join(lines) +
                    "\n\nThis is not a normal refresh: these resorts keep an old map, which the app hides after 30 h.\n")
    print(f"newest NBM cycle {cyc:%Y-%m-%d %HZ}; newest IFS cycle {newest_ifs(now):%Y-%m-%d %HZ}; {len(due)} of "
          f"{sum(isinstance(v, dict) for v in index.values())} maps are due (archive-only resorts are not drawn): "
          f"{len(first)} anchored first, {len(rest)} batches after")
    for b in first:
        print("  first:", b)
    for b in rest:
        print("  batch:", b)
    out = {"matrix_first": json.dumps(first), "count_first": str(len(first)), "matrix_rest": json.dumps(rest),
           "count_rest": str(sum(len(b.split()) for b in rest)), "count": str(len(due)), "cycle": cyc.isoformat()}
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as f:
            for k, v in out.items():
                f.write(f"{k}={v}\n")
    else:
        print(out)


if __name__ == "__main__":
    main()
