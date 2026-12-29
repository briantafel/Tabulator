"""Is a history-load done marker (backfill/done/wind-iem-asos-<month>-<station>.json) enough to say its month is loaded?
Standard library only. The same rule as markerCounts in scripts/archive/wind-backfill.js, for iem-asos:
test/wind-markers.test.js runs both on the same markers. It is stricter in one direction only: where markerCounts has
nothing to go on (no time of writing, no month, no row count) this says no.

A marker with `to` is written only for a whole month. Markers written before e6c3034f (2026-12-23) have no `to`: one of
those counts only if it was written after its month had ended.

    python3 scripts/wind/markers.py < [[marker, "yyyy-mm"], ...]   -> [true | false, ...]"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone


def usable(marker, month: str) -> bool:
    if not isinstance(marker, dict) or not isinstance(marker.get("rows"), int):
        return False
    if marker.get("to"):
        return True
    if marker.get("month") != month:
        return False
    year, m = (int(x) for x in month.split("-"))
    ended = datetime(year + (m == 12), m % 12 + 1, 1, tzinfo=timezone.utc)
    try:
        return datetime.fromisoformat(marker["at"].replace("Z", "+00:00")) >= ended
    except (KeyError, AttributeError, TypeError, ValueError):   # no time of writing, or none that can be read
        return False


if __name__ == "__main__":
    print(json.dumps([usable(m, month) for m, month in json.load(sys.stdin)]))
