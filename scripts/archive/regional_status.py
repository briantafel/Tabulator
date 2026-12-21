#!/usr/bin/env python3
"""Status record, gap manifest and freshness alert for the regional ensemble collector.

Added 2026-12-19. Why: from 2026-12-08 to 2026-12-19 the DWD collection was red on 85 of 101 runs and
nobody acted. The failures were reported, but only as one more comment per run on one issue (117 comments),
and nothing measured the thing that actually matters: DWD deletes files after ~24 h, so every uncollected
cycle is lost for good. This module adds three things, none of which changes what is collected or how rows
are stored:

  1. regional/status/state.json   which cycles were attempted and how each ended (collected / failed /
                                  unavailable / lost), per-model failure streaks, the alert state.
  2. regional/status/gaps.json    every cycle that is NOT in the archive (failed, unavailable or lost), so
                                  scoring can treat the gap as missing, never as zero snow.
  3. a freshness check            independent of run colour: a cycle is OVERDUE when it is older than
                                  OVERDUE_H and has no done marker. It raises an alert naming the model, the
                                  variable, how many cycles are at risk and the time left.

Usage (the workflow calls both):
    regional_eps.py <work>                      -> records outcomes into state.json after each invocation
    regional_status.py check [--out FILE]       -> evaluates freshness, writes gaps.json, decides the issue
                                                   action (one comment per state change) and writes it to FILE

FAIL LOUDLY: `check` exits 1 whenever an alert is active, so the run is red with an ::error:: line.
Missing is never zero: a lost cycle is a record saying so, not an absent file that looks like a quiet day.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import regional_eps as R  # noqa: E402  (MODELS, bucket_cmd, done_markers)

STATE_KEY = "regional/status/state.json"
GAPS_KEY = "regional/status/gaps.json"
OVERDUE_H = 9          # a cycle this old with no done marker is an alert (normal collection is 4-7 h, p99 10 h)
LAST_CHANCE_H = 23     # the collector stops looking for a cycle at 23 h; DWD deletes files at ~24 h
DWD_DELETE_H = R.UPSTREAM_DELETE_H  # one figure, defined in regional_eps (which imports this module only lazily, so no cycle)
STILL_DOWN_H = 6       # "still down" comment cadence
CONSECUTIVE = 2        # failed invocations in a row for the same model + kind
KEEP_COLLECTED_DAYS = 4
KEEP_RECORD_DAYS = 30  # failed / unavailable / lost records older than this are pruned (state.json and gaps.json were unbounded)
LOOKBACK_H = 72        # how far back `check` looks for cycles that slipped past without any record
KINDS = ("surface", "profile")


def parse_iso(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def cycle_key(model: str, kind: str, rt: datetime) -> str:
    return f"{model}{'+profile' if kind == 'profile' else ''}-{rt:%Y%m%d%H}"


def mk_name(model: str, kind: str) -> str:
    return f"{model} {kind}"


def empty_state() -> dict:
    return {"version": 1, "updated": None, "cycles": {}, "models": {}, "alert": {"status": "ok", "keys": []}}


# ---------------------------------------------------------------- recording one collector invocation
def record_run(state: dict, now: datetime, run_id: str, outcomes: list[dict], touched: set[tuple[str, str]]) -> dict:
    """outcomes: dicts with key, model, kind, run (ISO), result (collected|failed|unavailable), variable, reason.
    touched: every (model, kind) this invocation actually looked at (so --only does not reset other models)."""
    state.setdefault("cycles", {})
    state.setdefault("models", {})
    t = iso(now)
    for o in outcomes:
        c = state["cycles"].get(o["key"], {})
        c.update(model=o["model"], kind=o["kind"], run=o["run"], last_attempt=t, run_id=run_id)
        c["attempts"] = c.get("attempts", 0) + 1
        if o["result"] == "collected":
            c.update(status="collected", collected_at=t)
            c.pop("reason", None)
        else:
            c.update(status=o["result"], variable=o.get("variable"), reason=(o.get("reason") or "")[:300])
            c.setdefault("first_failed_at", t)
        state["cycles"][o["key"]] = c
    for model, kind in touched:
        m = state["models"].setdefault(mk_name(model, kind), {"consecutive_failed_runs": 0, "last_success": None,
                                                              "last_failure": None, "failing_since": None})
        mine = [o for o in outcomes if o["model"] == model and o["kind"] == kind]
        bad = [o for o in mine if o["result"] in ("failed", "unavailable")]
        if bad:
            m["consecutive_failed_runs"] += 1
            m["last_failure"] = t
            m["failing_since"] = m.get("failing_since") or t
            # The collector now works deadline-first (oldest cycle first), so bad[0] is the OLDEST failure of this
            # invocation. These two fields mean "last error", so take the newest cycle (ties: the later outcome).
            newest = max(reversed(bad), key=lambda o: o.get("run") or "")
            m["last_variable"] = newest.get("variable")
            m["last_reason"] = (newest.get("reason") or "")[:300]
        else:
            m["consecutive_failed_runs"] = 0
            m["failing_since"] = None
        if any(o["result"] == "collected" for o in mine):
            m["last_success"] = t
    state["updated"] = t
    cutoff = now - timedelta(days=KEEP_COLLECTED_DAYS)
    state["cycles"] = {k: c for k, c in state["cycles"].items()
                       if c.get("status") != "collected" or parse_iso(c["run"]) > cutoff}
    prune_old(state, now)
    return state


def prune_old(state: dict, now: datetime, days: int = KEEP_RECORD_DAYS) -> int:
    """Drop cycle records (any status) whose model run is older than `days`. Returns how many were dropped.
    Nothing is silently forgotten: `pruned_before` records the cut-off, and gaps.json carries it, so a reader knows
    that gaps before that date are no longer LISTED (not that there were none). Missing data stays missing."""
    cutoff = now - timedelta(days=days)
    old = [k for k, c in state.get("cycles", {}).items() if parse_iso(c["run"]) <= cutoff]
    for k in old:
        del state["cycles"][k]
    if old:
        prev = state.get("pruned_before")
        state["pruned_before"] = max(filter(None, [prev, iso(cutoff)]))
    return len(old)


# ---------------------------------------------------------------- freshness
def candidate_cycles(now: datetime, lookback_h: int = LOOKBACK_H):
    """Every scheduled (model, kind, run time) between 1 h and lookback_h old."""
    for model, cfg in R.MODELS.items():
        for back in range(0, lookback_h // 24 + 2):
            day = (now - timedelta(days=back)).date()
            for h in cfg["runs"]:
                rt = datetime(day.year, day.month, day.day, h, tzinfo=timezone.utc)
                if timedelta(hours=1) < now - rt <= timedelta(hours=lookback_h):
                    yield model, rt


def evaluate(now: datetime, done: set[str], state: dict) -> tuple[list[dict], list[dict]]:
    """Returns (alerts, newly_lost). Pure: no network."""
    at_risk: dict[tuple[str, str], list[dict]] = {}
    lost: list[dict] = []
    for model, rt in candidate_cycles(now):
        age = (now - rt).total_seconds() / 3600
        surface_done = cycle_key(model, "surface", rt) in done
        for kind in KINDS:
            key = cycle_key(model, kind, rt)
            if key in done:
                continue
            if kind == "profile" and not surface_done:
                continue  # the collector only does profiles for archived surface runs; the surface gap is the alert
            rec = state.get("cycles", {}).get(key, {})
            entry = {"key": key, "model": model, "kind": kind, "run": iso(rt), "age_h": round(age, 1)}
            if age >= LAST_CHANCE_H:
                if rec.get("status") != "lost":
                    lost.append({**entry, "variable": rec.get("variable"), "reason": rec.get("reason") or "no collection recorded",
                                 "attempts": rec.get("attempts", 0), "lost_at": iso(now)})
                continue
            failing = rec.get("status") in ("failed", "unavailable")
            if age >= OVERDUE_H or failing:
                at_risk.setdefault((model, kind), []).append({**entry, "left_h": round(LAST_CHANCE_H - age, 1),
                                                              "status": rec.get("status", "not collected"),
                                                              "variable": rec.get("variable"), "reason": rec.get("reason")})
    alerts = []
    for (model, kind), cyc in sorted(at_risk.items()):
        m = state.get("models", {}).get(mk_name(model, kind), {})
        overdue = [c for c in cyc if c["age_h"] >= OVERDUE_H]
        streak = m.get("consecutive_failed_runs", 0)
        if not overdue and streak < CONSECUTIVE:
            continue
        cyc.sort(key=lambda c: c["left_h"])
        variable = next((c["variable"] for c in cyc if c.get("variable")), None) or m.get("last_variable") \
            or ("tot_prec" if kind == "surface" else "pressure-level profile fields")
        reason = next((c["reason"] for c in cyc if c.get("reason")), None) or m.get("last_reason") or "no collection recorded"
        why = []
        if overdue:
            why.append(f"{len(overdue)} cycle(s) older than {OVERDUE_H} h with no archive record")
        if streak >= CONSECUTIVE:
            why.append(f"failed on {streak} collector runs in a row")
        alerts.append({"model": model, "kind": kind, "variable": variable, "reason": reason, "why": "; ".join(why),
                       "streak": streak, "last_success": m.get("last_success"), "cycles": cyc,
                       "at_risk": len(cyc), "left_h": cyc[0]["left_h"], "oldest": cyc[0]["key"]})
    return alerts, lost


# ---------------------------------------------------------------- the issue state machine
def alert_text(a: dict) -> str:
    left = a["left_h"]
    ls = f"{left:.0f} h" if left >= 1 else "under 1 h"
    last = f" Last good collection: {a['last_success']}." if a.get("last_success") else " No good collection on record."
    return (f"- {a['model']} {a['kind']}, variable {a['variable']}: {a['at_risk']} cycle(s) at risk, oldest {a['oldest']} "
            f"has {ls} left before it passes our {LAST_CHANCE_H} h limit (DWD/MeteoSwiss delete at ~{DWD_DELETE_H} h). "
            f"{a['why'].capitalize()}.{last} Last error: {a['reason']}")


def decide(prev: dict, alerts: list[dict], now: datetime, run_url: str = "") -> tuple[dict | None, dict]:
    """One issue action per state change: down / changed / still_down / recovered. Returns (action, new_alert_state)."""
    prev = prev or {"status": "ok", "keys": []}
    keys = sorted(mk_name(a["model"], a["kind"]) for a in alerts)
    t = iso(now)
    run_line = f"\n\nRun: {run_url}" if run_url else ""
    if alerts:
        lines = "\n".join(alert_text(a) for a in alerts)
        new = {"status": "down", "since": prev.get("since") if prev.get("status") == "down" else t,
               "last_comment_at": prev.get("last_comment_at"), "keys": keys}
        if prev.get("status") != "down":
            kind, head = "down", "REGIONAL ENSEMBLE COLLECTION IS DOWN. Data is being lost."
        elif keys != prev.get("keys"):
            kind, head = "changed", "Regional ensemble collection: the set of failing collectors changed."
        elif now - parse_iso(prev["last_comment_at"]) >= timedelta(hours=STILL_DOWN_H):
            kind, head = "still_down", f"STILL DOWN since {prev.get('since')}."
        else:
            return None, new
        new["last_comment_at"] = t
        title = "Regional ensemble collection DOWN: " + ", ".join(keys)
        return {"action": kind, "title": title, "body": f"{head}\n\n{lines}{run_line}",
                "add_labels": ["regional-eps-failure", "regional-eps-down"], "remove_labels": []}, new
    if prev.get("status") == "down":
        body = (f"RECOVERED. Every scheduled cycle that is still on the server is archived again (down since {prev.get('since')}). "
                f"Cycles already lost stay listed in regional/status/gaps.json so scoring treats them as missing.{run_line}")
        return ({"action": "recovered", "title": "Regional ensemble collection recovered", "body": body,
                 "add_labels": [], "remove_labels": ["regional-eps-down"]},
                {"status": "ok", "since": None, "last_comment_at": t, "keys": []})
    return None, {"status": "ok", "since": None, "last_comment_at": prev.get("last_comment_at"), "keys": []}


# ---------------------------------------------------------------- bucket IO
def _bucket() -> str:
    b = os.environ.get("R2_BUCKET")
    if not b:
        raise RuntimeError("R2_BUCKET is not set: refusing to treat a missing bucket as an empty archive")
    return b


def load_state() -> dict:
    r = R.bucket_cmd("cp", f"s3://{_bucket()}/{STATE_KEY}", "-")
    if r.returncode:
        err = r.stderr
        if "404" in err or "does not exist" in err or "Not Found" in err or "NoSuchKey" in err:
            return empty_state()
        raise RuntimeError(f"reading {STATE_KEY} failed: {err.strip()[-300:]}")
    s = json.loads(r.stdout)
    for k, v in empty_state().items():
        s.setdefault(k, v)
    return s


def put_json(key: str, obj: dict) -> None:
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "x.json"
        p.write_text(json.dumps(obj, indent=1, sort_keys=True))
        r = R.bucket_cmd("cp", str(p), f"s3://{_bucket()}/{key}")
        if r.returncode:
            raise RuntimeError(f"writing {key} failed: {r.stderr.strip()[-300:]}")


def save_state(state: dict) -> None:
    put_json(STATE_KEY, state)


def gaps_doc(state: dict, now: datetime) -> dict:
    gaps = sorted((c | {"key": k} for k, c in state.get("cycles", {}).items() if c.get("status") != "collected"),
                  key=lambda c: c["run"])
    return {"version": 1, "updated": iso(now),
            "note": "Cycles NOT in the archive. status failed/unavailable = still being retried; lost = past the collection "
                    "limit, gone for good. Treat every one as missing data, never as zero snow.",
            "pruned_before": state.get("pruned_before"),
            "pruned_note": f"Records are kept {KEEP_RECORD_DAYS} days. Cycles before pruned_before (if set) are no longer listed here; "
                           "that is not a statement that they were collected.",
            "gaps": gaps}


# ---------------------------------------------------------------- the check
def check(out: str | None) -> int:
    now = datetime.now(timezone.utc)
    done = R.done_markers() if _bucket() else set()
    state = load_state()
    for k, c in state["cycles"].items():  # a done marker is the truth: anything archived is not a gap
        if k in done and c.get("status") != "collected":
            c.update(status="collected", collected_at=c.get("collected_at") or iso(now))
    pruned = prune_old(state, now)
    if pruned:
        print(f"pruned {pruned} cycle record(s) older than {KEEP_RECORD_DAYS} days (pruned_before {state['pruned_before']})", flush=True)
    alerts, lost = evaluate(now, done, state)
    for l in lost:
        c = state["cycles"].get(l["key"], {})
        c.update(model=l["model"], kind=l["kind"], run=l["run"], status="lost", lost_at=l["lost_at"],
                 variable=l.get("variable"), reason=l["reason"], attempts=l["attempts"])
        state["cycles"][l["key"]] = c
    run_url = ""
    if os.environ.get("GITHUB_RUN_ID"):
        run_url = f"{os.environ.get('GITHUB_SERVER_URL', 'https://github.com')}/{os.environ.get('GITHUB_REPOSITORY', '')}/actions/runs/{os.environ['GITHUB_RUN_ID']}"
    action, state["alert"] = decide(state.get("alert"), alerts, now, run_url)
    state["updated"] = iso(now)
    save_state(state)
    put_json(GAPS_KEY, gaps_doc(state, now))
    if out:
        Path(out).write_text(json.dumps(action or {"action": "none"}))
    lines = [f"freshness check at {iso(now)}: {len(alerts)} alert(s), {len(lost)} cycle(s) newly marked lost, "
             f"{sum(1 for c in state['cycles'].values() if c.get('status') != 'collected')} gap record(s) in regional/status/gaps.json"]
    lines += [alert_text(a) for a in alerts]
    lines += [f"  lost: {l['key']} ({l['reason']})" for l in lost]
    print("\n".join(lines), flush=True)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f:
            f.write("### Regional ensembles: freshness\n\n```\n" + "\n".join(lines) + "\n```\n")
    for a in alerts:
        print(f"::error title=regional-eps {a['model']} {a['kind']} DOWN::{a['at_risk']} cycle(s) at risk, variable {a['variable']}, "
              f"{a['left_h']:.0f} h left for {a['oldest']}", flush=True)
    return 1 if alerts else 0


def main() -> int:
    if len(sys.argv) >= 2 and sys.argv[1] == "check":
        out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
        return check(out)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
