"""Resorts whose blend uses water factor 1.0 instead of the region factor, for the scoring jobs (2026-12-23).

public/blend-factor-overrides.json is the shipped list (scripts/blend/build.js reads waterFactorOne from it). issuedFrom gives, per
resort, the first ISSUE date the new rule counts from. A forecast for local date D at lead L was issued on D - L, so it is scored
with factor 1.0 only when D - L >= issuedFrom; everything issued before keeps the region factor it was shipped with, and past
winters (never issued at all) keep the numbers already on record.

If the date and what the app actually issued disagree, check_shipped raises: scoring an "ours" nobody saw must not pass quietly.
Known limit: waterFactorOne has no end date. Taking a resort off the list would rescore its past with the region factor.

leadRules (2026-12-23) are the same for some leads only, each behind a switch in flags.json. Their "issued" list holds the periods the
rule was live, so switching one off and on again keeps every issue scored with the factor it was shipped with. An empty list = never live.

farRules (2026-12-25) are for every resort: gfsLead (GFS at leads 5-7 uses another lead's factor) and bigDay (the factors act on the first mm of
a day only). Same "issued" periods. load_far reads them, register makes f_lead and f_big from them, and the scorers use JOIN_LEAD, LEAD and water().
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PUBLIC = ROOT / "public"
FOREVER = date(9999, 12, 31)


@dataclass(frozen=True)
class LeadRule:
    leads: tuple[int, ...]                              # consecutive
    periods: tuple[tuple[date, date | None], ...]       # (first, last) issue dates with factor 1.0; last None = still live


@dataclass(frozen=True)
class FarRules:
    gfs_leads: tuple[int, ...] = ()
    use_lead: int = 0
    gfs: tuple[tuple[date, date | None], ...] = ()      # periods live
    big_leads: tuple[int, ...] = ()
    big_mm: float = 0.0
    big: tuple[tuple[date, date | None], ...] = ()


def _periods(path, name, issued):
    if not isinstance(issued, list):
        raise ValueError(f"{path}: {name} has no issued list")
    periods = tuple((date.fromisoformat(a), date.fromisoformat(b) if b else None) for a, b in issued)
    ends = [d for a, b in periods for d in (a, b or date.max)]
    if any(b < a for a, b in zip(ends[::2], ends[1::2])) or any(b <= a for a, b in zip(ends[1::2], ends[2::2])):
        raise ValueError(f"{path}: {name}: issued periods must be in order and must not overlap")
    return periods


def _consecutive(path, name, leads):
    leads = tuple(sorted(leads))
    if not leads or leads != tuple(range(leads[0], leads[-1] + 1)):
        raise ValueError(f"{path}: {name} leads must be consecutive, got {list(leads)}")
    return leads


def load_far(path: Path = PUBLIC / "blend-factor-overrides.json") -> FarRules:
    """The farRules. A missing or bad rule raises."""
    r = json.loads(Path(path).read_text()).get("farRules") or {}
    if not {"gfsLead", "bigDay"} <= set(r):
        raise ValueError(f"{path}: farRules needs gfsLead and bigDay")
    g, b = r["gfsLead"], r["bigDay"]
    return FarRules(_consecutive(path, "farRules gfsLead", g["leads"]), int(g["useLead"]), _periods(path, "farRules gfsLead", g.get("issued")),
                    _consecutive(path, "farRules bigDay", b["leads"]), float(b["mm"]), _periods(path, "farRules bigDay", b.get("issued")))


def _lead_rules(path, doc) -> dict[str, LeadRule]:
    out: dict[str, LeadRule] = {}
    for r in doc.get("leadRules", []):
        leads = _consecutive(path, "leadRules", r["leads"])
        periods = _periods(path, f"leadRules {r.get('flag')}", r.get("issued"))
        for i in r["resorts"]:
            if i in out or i in doc["waterFactorOne"]:
                raise ValueError(f"{path}: {i} has two water factor rules")
            out[i] = LeadRule(leads, periods)
    return out


def load(path: Path = PUBLIC / "blend-factor-overrides.json") -> dict[str, date | LeadRule]:
    """{resort_id: first issue date with factor 1.0, or a LeadRule}. A missing file or date raises."""
    doc = json.loads(Path(path).read_text())
    ids, since = doc.get("waterFactorOne"), doc.get("issuedFrom")
    if not isinstance(ids, list) or not isinstance(since, dict):
        raise ValueError(f"{path}: needs waterFactorOne (list) and issuedFrom (resort id -> date)")
    missing = [i for i in ids if i not in since]
    if missing:
        raise ValueError(f"{path}: no issuedFrom date for {', '.join(missing)}")
    return {**{i: date.fromisoformat(since[i]) for i in ids}, **_lead_rules(path, doc)}


def check_far(far: FarRules, path: Path = PUBLIC / "blend-forecast.json") -> None:
    """The newest issued file says which farRules made it; they must be the ones the issued periods claim. The first and last day may be mixed."""
    doc = json.loads(Path(path).read_text())
    issued, marks, day, bad = date.fromisoformat(doc["fetchedAt"][:10]), doc.get("farRules") or {}, timedelta(days=1), []
    for name, periods, want in (("gfsLead", far.gfs, {"leads": list(far.gfs_leads), "useLead": far.use_lead}),
                                ("bigDay", far.big, {"leads": list(far.big_leads), "mm": far.big_mm})):
        got = marks.get(name)
        if got is None and any(a < issued and (b is None or issued < b) for a, b in periods):
            bad.append(f"farRules {name}: not in the file issued {issued}, but its rule is live then; correct its first date, or give it its last date if it was turned off")
        elif got is not None and got != want:
            bad.append(f"farRules {name}: the file issued {issued} used {got}, the rule says {want}")
        elif got is not None and not any(a - day <= issued and (b is None or issued <= b + day) for a, b in periods):
            bad.append(f"farRules {name}: used in the file issued {issued}, but no issued period covers that date")
    if bad:
        raise ValueError("blend-factor-overrides.json does not match what was issued. " + "; ".join(bad))


def check_shipped(rules: dict[str, date | LeadRule], path: Path = PUBLIC / "blend-forecast.json") -> None:
    """Compare with the newest issued file, which marks these resorts waterFactor: 1. The start day itself may be mixed."""
    since = {i: d for i, d in rules.items() if isinstance(d, date)}
    doc = json.loads(Path(path).read_text())
    issued = date.fromisoformat(doc["fetchedAt"][:10])
    resorts = doc.get("resorts", {})
    bad = [f"{i}: unmarked in the file issued {issued}, but issuedFrom is {d}"
           for i, d in since.items() if i in resorts and resorts[i].get("waterFactor") != 1 and issued > d]
    bad += [f"{i}: already marked in the file issued {issued}, but issuedFrom is {since.get(i, 'not set')}"
            for i, r in resorts.items() if r.get("waterFactor") == 1 and (i not in since or issued + timedelta(days=1) < since[i])]
    lead_rules = {i: r for i, r in rules.items() if isinstance(r, LeadRule)}
    day = timedelta(days=1)
    for i, r in resorts.items():
        marked, rule = r.get("waterFactorOneLeads"), lead_rules.get(i)
        if marked is None:
            if rule and any(a < issued and (b is None or issued < b) for a, b in rule.periods):
                bad.append(f"{i}: no waterFactorOneLeads in the file issued {issued}, but its rule is live then; if the switch was turned off, give the period its last date")
        elif rule is None or tuple(sorted(marked)) != rule.leads:
            bad.append(f"{i}: the file issued {issued} has factor 1.0 at leads {marked}, the rule says {rule.leads if rule else 'nothing'}")
        elif not any(a - day <= issued and (b is None or issued <= b + day) for a, b in rule.periods):
            bad.append(f"{i}: the file issued {issued} has factor 1.0 at leads {marked}, but no issued period covers that date")
    if bad:
        raise ValueError("blend-factor-overrides.json does not match what was issued; correct issuedFrom. " + "; ".join(bad))


def register(con, rules: dict[str, date | LeadRule], far: FarRules | None = None) -> None:
    """Table f_one(resort_id, since, until, lo, hi, f): issue dates and leads with factor 1.0, at most one row per resort-day-lead. Join it with JOIN_ONE and put one.f first in the coalesce."""
    con.execute("CREATE OR REPLACE TABLE f_one(resort_id VARCHAR, since DATE, until DATE, lo INTEGER, hi INTEGER, f DOUBLE)")
    rows = []
    for i, r in rules.items():
        rows += [(i, a, b or FOREVER, r.leads[0], r.leads[-1]) for a, b in r.periods] if isinstance(r, LeadRule) else [(i, r, FOREVER, 0, 99)]
    if rows:
        con.executemany("INSERT INTO f_one VALUES (?, ?, ?, ?, ?, 1.0)", rows)
    far = far or FarRules()
    con.execute("CREATE OR REPLACE TABLE f_lead(model VARCHAR, since DATE, until DATE, lo INTEGER, hi INTEGER, use_lead INTEGER)")
    con.execute("CREATE OR REPLACE TABLE f_big(since DATE, until DATE, lo INTEGER, hi INTEGER, mm DOUBLE)")
    for a, b in far.gfs:
        con.execute("INSERT INTO f_lead VALUES ('gfs_seamless', ?, ?, ?, ?, ?)", [a, b or FOREVER, far.gfs_leads[0], far.gfs_leads[-1], far.use_lead])
    for a, b in far.big:
        con.execute("INSERT INTO f_big VALUES (?, ?, ?, ?, ?)", [a, b or FOREVER, far.big_leads[0], far.big_leads[-1], far.big_mm])


_ISSUE = "CAST(d.local_date AS DATE) - CAST(d.lead AS INTEGER)"
# Before the factor tables are joined: LEAD is the lead whose factor a row gets.
JOIN_LEAD = f"LEFT JOIN f_lead fl ON fl.model = d.model AND d.lead BETWEEN fl.lo AND fl.hi AND {_ISSUE} BETWEEN fl.since AND fl.until"
LEAD = "coalesce(fl.use_lead, d.lead)"
JOIN_ONE = (f"LEFT JOIN f_one one ON one.resort_id = d.resort_id AND d.lead BETWEEN one.lo AND one.hi AND {_ISSUE} BETWEEN one.since AND one.until "
            f"LEFT JOIN f_big big ON d.lead BETWEEN big.lo AND big.hi AND {_ISSUE} BETWEEN big.since AND big.until")


def water(w: str, factor: str) -> str:
    """SQL for one resort-day-lead's blended water (grouped over models), with the bigDay limit where it was live. Needs JOIN_ONE."""
    x, raw, mm = f"(sum({w} * d.fc * {factor}) / sum({w}))", f"(sum({w} * d.fc) / sum({w}))", "any_value(big.mm)"
    return f"CASE WHEN {raw} > {mm} THEN {raw} + ({x} - {raw}) * {mm} / {raw} ELSE {x} END"


def note_far(far: FarRules) -> str:
    def when(ps):
        return ", ".join(f"from issue date {a}" + (f" to {b}" if b else "") for a, b in ps) or "never live"
    return (f"GFS at leads {far.gfs_leads[0]}-{far.gfs_leads[-1]} with its lead-{far.use_lead} factor {when(far.gfs)}; "
            f"factors on the first {far.big_mm:g} mm only at leads {far.big_leads[0]}-{far.big_leads[-1]} {when(far.big)}")


def note(rules: dict[str, date | LeadRule]) -> str:
    def one(i, r):
        if not isinstance(r, LeadRule):
            return f"{i} from issue date {r}"
        when = ", ".join(f"from issue date {a}" + (f" to {b}" if b else "") for a, b in r.periods) or "never live"
        return f"{i} at leads {r.leads[0]}-{r.leads[-1]} {when}"
    return "; ".join(one(i, r) for i, r in sorted(rules.items())) or "none"
