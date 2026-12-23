"""Resorts whose blend uses water factor 1.0 instead of the region factor, for the scoring jobs (2026-12-23).

public/blend-factor-overrides.json is the shipped list (scripts/blend/build.js reads waterFactorOne from it). issuedFrom gives, per
resort, the first ISSUE date the new rule counts from. A forecast for local date D at lead L was issued on D - L, so it is scored
with factor 1.0 only when D - L >= issuedFrom; everything issued before keeps the region factor it was shipped with, and past
winters (never issued at all) keep the numbers already on record.

If the date and what the app actually issued disagree, check_shipped raises: scoring an "ours" nobody saw must not pass quietly.
Known limit: there is no end date. Taking a resort off the list would rescore its past with the region factor; add an end date first.
"""
from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "public"


def load(path: Path = PUBLIC / "blend-factor-overrides.json") -> dict[str, date]:
    """{resort_id: first issue date with factor 1.0}. A missing file or date raises."""
    doc = json.loads(Path(path).read_text())
    ids, since = doc.get("waterFactorOne"), doc.get("issuedFrom")
    if not isinstance(ids, list) or not isinstance(since, dict):
        raise ValueError(f"{path}: needs waterFactorOne (list) and issuedFrom (resort id -> date)")
    missing = [i for i in ids if i not in since]
    if missing:
        raise ValueError(f"{path}: no issuedFrom date for {', '.join(missing)}")
    return {i: date.fromisoformat(since[i]) for i in ids}


def check_shipped(since: dict[str, date], path: Path = PUBLIC / "blend-forecast.json") -> None:
    """Compare with the newest issued file, which marks these resorts waterFactor: 1. The start day itself may be mixed."""
    doc = json.loads(Path(path).read_text())
    issued = date.fromisoformat(doc["fetchedAt"][:10])
    resorts = doc.get("resorts", {})
    bad = [f"{i}: unmarked in the file issued {issued}, but issuedFrom is {d}"
           for i, d in since.items() if i in resorts and resorts[i].get("waterFactor") != 1 and issued > d]
    bad += [f"{i}: already marked in the file issued {issued}, but issuedFrom is {since.get(i, 'not set')}"
            for i, r in resorts.items() if r.get("waterFactor") == 1 and (i not in since or issued + timedelta(days=1) < since[i])]
    if bad:
        raise ValueError("blend-factor-overrides.json does not match what was issued; correct issuedFrom. " + "; ".join(bad))


def register(con, since: dict[str, date]) -> None:
    """Table f_one(resort_id, since, f). Join it with JOIN_ONE and put one.f first in the coalesce."""
    con.execute("CREATE OR REPLACE TABLE f_one(resort_id VARCHAR, since DATE, f DOUBLE)")
    if since:
        con.executemany("INSERT INTO f_one VALUES (?, ?, 1.0)", list(since.items()))


JOIN_ONE = "LEFT JOIN f_one one ON one.resort_id = d.resort_id AND CAST(d.local_date AS DATE) - CAST(d.lead AS INTEGER) >= one.since"


def note(since: dict[str, date]) -> str:
    return "; ".join(f"{i} from issue date {d}" for i, d in sorted(since.items())) or "none"
