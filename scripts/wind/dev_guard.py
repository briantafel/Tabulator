"""What the wind development track (scripts/wind/dev-track.json) may read. Every development script passes its rows through
allowed() BEFORE it counts, scores or prints anything. The lock comes from the live test's own rules file."""
from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCK_FROM = datetime(2026, 11, 1, tzinfo=timezone.utc)
NEAR_KM = 2.0
HELD = {"KMYP", "KC07", "KLXV", "CO057", "CO070", "CAPC2", "HTDC2"}   # wind-held-out-stations in claude/test-plans.json: never


@lru_cache(maxsize=1)   # the file is read once a process, not once a row
def locked_stations() -> list[dict]:
    groups = json.loads((HERE / "live-prereg.json").read_text())["groups"]
    return [s for g in ("colorado_four", "new_summits") for s in groups[g]["stations"]]


@lru_cache(maxsize=1)
def known_names() -> frozenset:
    return frozenset(HELD | {s["id"] for s in locked_stations()})


def bare(station_id: str) -> str:
    """nws:KCPW, iem:KCPW, IEM's own CPW -> KCPW."""
    sid = station_id.split(":")[-1].strip().upper()
    return "K" + sid if len(sid) == 3 and "K" + sid in known_names() else sid


def km(a: float, b: float, c: float, d: float) -> float:
    r = math.pi / 180
    x = math.sin((c - a) * r / 2) ** 2 + math.cos(a * r) * math.cos(c * r) * math.sin((d - b) * r / 2) ** 2
    return 12742 * math.asin(math.sqrt(x))


def allowed(station_id: str, lat: float | None, lon: float | None, when: datetime) -> bool:
    """False: the row is dropped unread. From LOCK_FROM on that is every locked station and everything within 2 km of one;
    a station without a position is then refused too, because its distance cannot be checked."""
    sid = bare(station_id)
    if sid in HELD:
        return False
    if when < LOCK_FROM:
        return True
    lock = locked_stations()
    if sid in {s["id"] for s in lock} or lat is None or lon is None:
        return False
    return all(km(lat, lon, s["lat"], s["lon"]) > NEAR_KM for s in lock)
