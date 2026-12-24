#!/usr/bin/env python3
"""Export every forecast the app has published, from git history, as archive rows.

    python3 scripts/issued/export_git.py <outDir> [--repo <full clone>]

Reads public/blend-forecast.json and public/forecast.json at every first-parent
commit that changed them. Schema, windows and the parameter hash: SCHEMA.md
beside this file. Capture only; nothing is scored or compared.

The paid source's rows go to their own file. <outDir> must be outside the
repository, and this script prints counts only, never a forecast value.
"""
from __future__ import annotations

import argparse
import bisect
import gzip
import hashlib
import json
import subprocess
import sys
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

PARSER_VERSION = "issued-1"
PRE_FIX_VERSION = "issued-1-pre-2026-10-28"  # paid values could sit one period off their label
PARSER_FIX = datetime(2026, 10, 28, tzinfo=timezone.utc)
BLEND_PATH = "public/blend-forecast.json"
PAID_PATH = "public/forecast.json"
BLEND_OUT = "issued/source=tabulator-blend/blend.ndjson.gz"
PAID_OUT = "issued/source=snow-forecast/paid.ndjson.gz"
WINDOWS = {"am": (6, 6), "pm": (12, 6), "night": (18, 12)}  # same assumption as the live collector

COLUMNS = (
    "source", "paid", "kind", "resort_id", "tier", "elevation_m", "station_id", "local_date",
    "valid_start", "valid_end", "period_label", "periods_present", "issued_at", "fetched_at",
    "committed_at", "lead_as_issued", "started_before_issue", "variable", "value", "value_text",
    "unit", "run_id", "params_hash", "params_changed_at_publish", "model_runs", "blend_version",
    "parser_version",
)

# file key -> (variable, unit)
BLEND_NUMBERS = {
    "water": ("precip", "mm"), "snow": ("snow", "cm"), "snow2c": ("snow_2c", "cm"),
    "t": ("temp_precip_weighted", "C"), "models": ("models_used", "count"), "nbmLine": ("nbm_snow_line", "m"),
}
BLEND_TEXTS = {"nbmCycle": "nbm_cycle", "snowSrc": "snow_src", "nbmWhy": "nbm_why"}
PAID_DAY = {
    "snow": ("snow", "cm"), "tempMax": ("temp_max", "C"), "tempMin": ("temp_min", "C"),
    "windMax": ("wind_speed_max", "km/h"), "freezeMin": ("freezing_level_min", "m"),
    "freezeMax": ("freezing_level_max", "m"),
}
PAID_PERIOD = {
    "snow": ("snow", "cm"), "tempMax": ("temp_max", "C"), "wind": ("wind_speed", "km/h"),
    "freezingLevel": ("freezing_level", "m"),
}
PAID_PERIOD_TEXT = {"windDir": "wind_dir", "phrase": "phrase"}


def parse_time(s: str) -> datetime:
    t = datetime.fromisoformat(s.replace("Z", "+00:00"))
    if t.tzinfo is None:
        raise ValueError(f"time without a zone: {s}")
    return t.astimezone(timezone.utc)


def iso(t: datetime) -> str:
    return t.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def window(local_date: str, start_hour: int, length: int, tz: str) -> tuple[datetime, datetime]:
    """Wall-clock window in the resort's zone, as UTC. A DST night is 11 or 13 real hours."""
    d = date.fromisoformat(local_date)
    start = datetime(d.year, d.month, d.day, start_hour, tzinfo=ZoneInfo(tz))
    end = start + timedelta(hours=length)  # aware + timedelta in one zone is wall-clock arithmetic
    return start.astimezone(timezone.utc), end.astimezone(timezone.utc)


def number(x):
    return x if isinstance(x, (int, float)) and not isinstance(x, bool) and x == x and abs(x) != float("inf") else None


class Git:
    def __init__(self, repo: Path):
        self.repo = repo

    def run(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(["git", "-C", str(self.repo), *args], capture_output=True, text=True)

    def must(self, *args: str) -> str:
        r = self.run(*args)
        if r.returncode:
            raise SystemExit(f"git {args[0]} failed: {r.stderr.strip()[:300]}")
        return r.stdout

    def show(self, sha: str, path: str) -> str | None:
        """The file at that commit, or None when the commit does not have it. Any other git failure stops the run."""
        if not self.must("ls-tree", sha, "--", path).strip():
            return None
        return self.must("show", f"{sha}:{path}")

    def commits(self, path: str | None = None) -> list[tuple[str, datetime]]:
        """First-parent commits of HEAD, oldest first: what main actually held."""
        args = ["log", "--first-parent", "--format=%H %cI", "HEAD"] + (["--", path] if path else [])
        out = [line.split(" ", 1) for line in self.must(*args).splitlines() if line]
        return [(sha, parse_time(when)) for sha, when in reversed(out)]


# Switches added 2026-12-22 that do nothing while off. Off is the same as missing, so adding them does not start a new version.
OFF_IS_ABSENT = {"forecast.blendRefitNear", "forecast.blendRefitFar", "forecast.snowLineFar", "forecast.snowLineWide", "forecast.warmCapFar", "forecast.northeastFactorOne"}
# Switches that can never change a forecast number: left out of the version hash whatever they are set to.
CHANGES_NO_NUMBER = {"forecast.ensembleWarning"}
# Switches that never feed the blend, in any state (off, preview or on): flipping one must not start a new forecast version.
NOT_IN_BLEND = {"forecast.summitWind"}   # wind only (claude/wind-veto-spec-2026-12-22.md)


class Params:
    """Content hash of the parameter files a blend was built with."""

    def __init__(self, git: Git):
        self.git = git
        self.history = git.commits()
        # Committer times are not strictly ordered; a running maximum keeps the search valid.
        self.times, high = [], datetime.min.replace(tzinfo=timezone.utc)
        for _, when in self.history:
            high = max(high, when)
            self.times.append(high)
        self.cache: dict = {}
        self.docs: dict[str, dict] = {}

    def checkout_at(self, when: datetime) -> str | None:
        i = bisect.bisect_right(self.times, when)
        return self.history[i - 1][0] if i else None

    def hash_at(self, sha: str, refit: bool, bands: bool, split: bool = False) -> str | None:
        key = (sha, refit, bands, split)
        if key not in self.cache:
            names = (["blend.json", "blend-refit.json"] if split else ["blend-refit.json" if refit else "blend.json"]) + ["slr.json"] + (["bands.json"] if bands else [])
            flags = json.loads(self.git.show(sha, "public/flags.json") or "{}")
            if flags.get("forecast.snowLineWide") in ("on", True):
                names.append("snow-line.json")   # it decides which resorts the NBM line covers
            if self.git.show(sha, "public/blend-factor-overrides.json") is not None:
                names.append("blend-factor-overrides.json")   # resorts built with water factor 1.0 (since 2026-12-23)
            doc = {}
            for name in names:
                text = self.git.show(sha, f"public/{name}")
                if text is None:
                    self.cache[key] = None
                    return None
                doc[name] = json.loads(text)
            doc["flags.forecast"] = {k: v for k, v in flags.items()
                                     if k.startswith("forecast.") and k not in CHANGES_NO_NUMBER and k not in NOT_IN_BLEND and not (k in OFF_IS_ABSENT and v in ("off", False))}
            h = hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()[:16]
            self.cache[key] = h
            self.docs[h] = doc
        return self.cache[key]


def row(base: dict, variable: str, value=None, value_text=None, unit=None) -> dict | None:
    """One row, or None when there is nothing to record (missing is never zero)."""
    if value is None and value_text is None:
        return None
    full = {**base, "variable": variable, "value": value, "value_text": value_text, "unit": unit}
    return {c: full.get(c) for c in COLUMNS}


def emit(out: list, gaps: Counter, base: dict, src: dict, numbers: dict, texts: dict) -> None:
    for key, (variable, unit) in numbers.items():
        if key not in src:
            continue
        r = row(base, variable, value=number(src[key]), unit=unit)
        if r:
            out.append(r)
        else:
            gaps[variable] += 1
    for key, variable in texts.items():
        v = src.get(key)
        r = row(base, variable, value_text=str(v) if v not in (None, "") else None)
        if r:
            out.append(r)


def timing(start: datetime, end: datetime, issued: datetime) -> dict:
    return {"valid_start": iso(start), "valid_end": iso(end), "started_before_issue": start < issued}


def blend_rows(doc: dict, meta: dict, tzs: dict, gaps: Counter, unknown: set) -> list[dict]:
    issued = parse_time(doc["generatedAt"])
    base = {
        **meta, "source": "tabulator-blend", "paid": False, "kind": "forecast", "tier": "mid",
        "period_label": "daily", "issued_at": iso(issued),
        "fetched_at": iso(parse_time(doc["fetchedAt"])) if doc.get("fetchedAt") else None,
        "model_runs": json.dumps(doc["modelRuns"], sort_keys=True) if doc.get("modelRuns") else None,
        "blend_version": doc.get("version"), "parser_version": PARSER_VERSION,
    }
    out: list[dict] = []
    for rid, resort in doc["resorts"].items():
        if rid not in tzs:
            unknown.add(rid)
            continue
        for day in resort["days"]:
            start, end = window(day["date"], 0, 24, tzs[rid])
            at = {**base, "resort_id": rid, "local_date": day["date"], "lead_as_issued": day.get("lead"),
                  **timing(start, end, issued)}
            src = dict(day)
            numbers = dict(BLEND_NUMBERS)
            for q, v in (day.get("band") or {}).items():
                src[f"band_{q}"] = v
                numbers[f"band_{q}"] = (f"snow_{q}", "cm")
            emit(out, gaps, at, src, numbers, BLEND_TEXTS)
    return out


def paid_rows(doc: dict, meta: dict, tzs: dict, gaps: Counter, unknown: set) -> list[dict]:
    issued = parse_time(doc["generatedAt"])
    tier = doc.get("tier") or "mid"
    base = {
        **meta, "source": "snow-forecast", "paid": True, "kind": "forecast", "tier": tier,
        "issued_at": iso(issued), "fetched_at": iso(issued),
        "parser_version": PRE_FIX_VERSION if issued < PARSER_FIX else PARSER_VERSION,
    }
    out: list[dict] = []
    for resort in doc["resorts"]:
        rid = resort["id"]
        if rid not in tzs:
            unknown.add(rid)
            continue
        here = {**base, "resort_id": rid, "elevation_m": number((resort.get("elevation") or {}).get(tier)),
                "station_id": "+".join(resort.get("slugs") or []) or None}
        for day in resort["days"]:
            if not day.get("date"):
                gaps["day_without_date"] += 1
                continue
            present = []
            for p in day.get("periods") or []:
                if p.get("name") not in WINDOWS:
                    gaps["unknown_period_label"] += 1
                    continue
                start, end = window(day["date"], *WINDOWS[p["name"]], tzs[rid])
                present.append((start, end, p["name"]))
                at = {**here, "local_date": day["date"], "period_label": p["name"], **timing(start, end, issued)}
                emit(out, gaps, at, p, PAID_PERIOD, PAID_PERIOD_TEXT)
            if not present:
                gaps["day_without_periods"] += 1  # no window can be stated, so no day row
                continue
            present.sort()
            at = {**here, "local_date": day["date"], "period_label": "daily",
                  "periods_present": ",".join(n for _, _, n in present),
                  **timing(present[0][0], present[-1][1], issued)}
            emit(out, gaps, at, day, PAID_DAY, {})
    return out


def issues(git: Git, path: str, skipped: list):
    """(sha, committed_at, document) for each distinct issue, from the first commit that held it."""
    seen = set()
    for sha, when in git.commits(path):
        text = git.show(sha, path)
        if text is None:
            skipped.append({"file": path, "commit": sha[:7], "reason": "deleted in this commit", "error": False})
            continue
        try:
            doc = json.loads(text)
            stamp = doc.get("generatedAt")
        except (ValueError, AttributeError):
            skipped.append({"file": path, "commit": sha[:7], "reason": "not readable JSON", "error": True})
            continue
        if doc.get("synthetic"):
            reason = "sample data"
        elif path == PAID_PATH and not str(doc.get("source", "")).startswith("snow-forecast"):
            reason = "not from the paid source (sample or older format)"
        elif not stamp:
            reason = "no generatedAt"
        elif stamp in seen:
            reason = "same issue as an earlier commit"
        else:
            seen.add(stamp)
            yield sha, when, doc
            continue
        skipped.append({"file": path, "commit": sha[:7], "reason": reason, "error": False})


def export(repo: Path, out_dir: Path) -> dict:
    git = Git(repo)
    top = Path(git.must("rev-parse", "--show-toplevel").strip()).resolve()
    target = out_dir.resolve()
    for forbidden in (top, Path(__file__).resolve().parents[2]):
        if target == forbidden or forbidden in target.parents:
            raise SystemExit("refused: the output folder is inside a repository (paid rows must never sit there)")
    if git.must("rev-parse", "--is-shallow-repository").strip() != "false":
        raise SystemExit("refused: this clone is shallow, so most issued forecasts are missing. Use a full clone.")

    resorts = json.loads((repo / "src/data/resorts.json").read_text()) if (repo / "src/data/resorts.json").exists() \
        else json.loads(git.must("show", "HEAD:src/data/resorts.json"))
    tzs = {r["id"]: r["tz"] for r in resorts["resorts"]}
    params = Params(git)
    manifest: dict = {"parser_version": PARSER_VERSION, "head": git.must("rev-parse", "HEAD").strip(),
                      "files": {}, "skipped": []}

    for path, rel, build in ((BLEND_PATH, BLEND_OUT, blend_rows), (PAID_PATH, PAID_OUT, paid_rows)):
        gaps: Counter = Counter()
        unknown: set = set()
        stats = {"issues": 0, "rows": 0, "first_issued_at": None, "last_issued_at": None,
                 "no_params_hash": 0, "params_changed_at_publish": 0}
        final = target / rel
        final.parent.mkdir(parents=True, exist_ok=True)
        part = final.with_suffix(".part")
        with gzip.open(part, "wt", encoding="utf-8") as f:
            for sha, when, doc in issues(git, path, manifest["skipped"]):
                meta = {"committed_at": iso(when), "run_id": f"git-{sha[:7]}"}
                if path == BLEND_PATH:
                    refit, bands = bool(doc.get("refitCutoff")), bool(doc.get("bands"))
                    split = bool(doc.get("refitLeads"))   # the refit at some leads, blend.json at the rest: both files count
                    base_sha = params.checkout_at(parse_time(doc.get("fetchedAt") or doc.get("generatedAt")))
                    used = params.hash_at(base_sha, refit, bands, split) if base_sha else None
                    now = params.hash_at(sha, refit, bands, split)
                    meta["params_hash"] = used
                    meta["params_changed_at_publish"] = None if used is None else used != now
                    stats["no_params_hash"] += used is None
                    stats["params_changed_at_publish"] += bool(meta["params_changed_at_publish"])
                try:
                    rows = build(doc, meta, tzs, gaps, unknown)
                except (KeyError, TypeError, ValueError) as e:
                    manifest["skipped"].append({"file": path, "commit": sha[:7], "error": True,
                                                "reason": f"unexpected shape ({type(e).__name__})"})
                    continue
                # An issue with nothing in it still replaced the one before it: mark it, so the scorer does not fall back (A2).
                marker = [] if rows else [row({**meta, "source": "tabulator-blend" if path == BLEND_PATH else "snow-forecast",
                                               "paid": path == PAID_PATH, "kind": "forecast", "parser_version": PARSER_VERSION,
                                               "issued_at": iso(parse_time(doc["generatedAt"])),
                                               "fetched_at": iso(parse_time((doc.get("fetchedAt") if path == BLEND_PATH else None)
                                                                            or doc["generatedAt"]))},
                                              "issue_without_values", value_text="no rows")]
                for r in rows + marker:
                    f.write(json.dumps(r, separators=(",", ":")) + "\n")
                stats["issues"] += 1
                stats["rows"] += len(rows)
                at = iso(parse_time(doc["generatedAt"]))
                stats["first_issued_at"] = min(filter(None, (stats["first_issued_at"], at)))
                stats["last_issued_at"] = max(filter(None, (stats["last_issued_at"], at)))
        part.replace(final)
        if path == PAID_PATH:
            del stats["no_params_hash"], stats["params_changed_at_publish"]
        manifest["files"][rel] = {**stats, "missing_values_by_variable": dict(gaps), "unknown_resorts": sorted(unknown)}

    for h, doc in params.docs.items():
        p = target / "issued/params" / f"{h}.json"
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(doc, sort_keys=True))
    manifest["complete"] = not any(s["error"] for s in manifest["skipped"]) and \
        all(v["rows"] for v in manifest["files"].values())
    (target / "issued/manifest.json").write_text(json.dumps(manifest, indent=1))
    return manifest


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out_dir", type=Path)
    ap.add_argument("--repo", type=Path, default=Path(__file__).resolve().parents[2])
    a = ap.parse_args()
    m = export(a.repo, a.out_dir)
    for rel, s in m["files"].items():
        name = "paid source" if rel == PAID_OUT else "our blend"
        print(f"{name}: {s['issues']} issues, {s['rows']} rows, {s['first_issued_at']} to {s['last_issued_at']}; "
              f"missing values {sum(s['missing_values_by_variable'].values())}; unknown resorts {len(s['unknown_resorts'])}",
              file=sys.stderr)
    for (reason, error), n in Counter((s["reason"], s["error"]) for s in m["skipped"]).items():
        print(f"{'FAILED' if error else 'skipped'}: {n} commit(s), {reason}", file=sys.stderr)
    if not m["complete"]:
        print("FAILED: the export is incomplete; see issued/manifest.json", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
