#!/usr/bin/env python3
"""Fail loudly when the scoring table the refit reads is stale (2026-12-14).

On 2026-12-08 the refit ran on a pairs.parquet last written 2026-11-30 (verify was failing) and published a plausible
"0 of 14 official forward days scored". A frozen input must not look like an empty record.

    python3 scripts/model/check_pairs_fresh.py <LastModified ISO-8601> [--max-hours 48] [--now ISO-8601]
Exit 0 and one line when fresh; exit 2 with a GitHub ::error line when older than --max-hours or when the
timestamp is missing, unparsable or in the future by more than a minute. Never guesses a missing time as fresh.
"""
import sys
import math
from datetime import date, datetime, timedelta, timezone

MAX_HOURS = 48


def check(last_modified, now: datetime, max_hours: float = MAX_HOURS) -> tuple[bool, str]:
    if not last_modified or str(last_modified).strip() in ("", "None", "null"):
        return False, "pairs.parquet has no LastModified time in R2; cannot show it is fresh"
    try:
        t = datetime.fromisoformat(str(last_modified).strip().replace("Z", "+00:00"))
    except ValueError:
        return False, f"pairs.parquet LastModified {last_modified!r} is not a timestamp"
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    t = t.astimezone(timezone.utc)
    if not math.isfinite(max_hours):
        return False, f"max hours {max_hours!r} is not a number"
    age = now - t
    if age < timedelta(minutes=-1):
        return False, f"pairs.parquet LastModified {t:%Y-%m-%d %H:%MZ} is in the future (now {now:%Y-%m-%d %H:%MZ})"
    hours = age.total_seconds() / 3600
    if hours > max_hours:
        return False, (f"pairs.parquet is {hours / 24:.1f} days old (written {t:%Y-%m-%d %H:%MZ}, limit {max_hours:g} h): "
                       "verify has not rebuilt the scoring table, so a refit now would score a frozen record")
    return True, f"pairs.parquet written {t:%Y-%m-%d %H:%MZ}, {hours:.1f} h old (limit {max_hours:g} h)"


def last_sunday(today: date) -> date:
    return today - timedelta(days=(today.weekday() + 1) % 7)


def check_content(last_live: date | None, today: date) -> tuple[bool, str]:
    """The refit's cutoff is the last Sunday on or before the last scored live day. A table written recently can still stop
    short of the Sunday that just passed (verify failed or was late); the refit would then rebuild last week's candidate and
    go green. Require the scored record to reach the Sunday on or before today."""
    want = last_sunday(today)
    if last_live is None:
        return False, "pairs.parquet has no scored live rows"
    if last_live < want:
        return False, (f"pairs.parquet's last scored live day is {last_live}, before the cutoff Sunday {want}: the refit would "
                       f"reuse last week's cutoff. Wait for verify to score through {want} and re-run")
    return True, f"last scored live day {last_live}, reaches cutoff Sunday {want}"


def content_main(path: str, today: date) -> int:
    import duckdb  # the refit's own dependency
    last = duckdb.connect().execute(
        f"SELECT max(local_date) FROM read_parquet('{path}') WHERE split = 'live' AND source = 'open-meteo-previous-runs' "
        "AND space = 'liquid' AND pair_quality = 'strict' AND tier = 'mid' AND obs IS NOT NULL AND fc_amount IS NOT NULL "
        "AND lead_day BETWEEN 1 AND 7").fetchone()[0]
    ok, msg = check_content(last, today)
    print(msg if ok else f"::error title=refit input is stale::{msg}")
    return 0 if ok else 2


def main(argv: list[str]) -> int:
    if argv and argv[0] == "--content":   # --content <pairs.parquet> [--today YYYY-MM-DD]
        today = date.fromisoformat(argv[argv.index("--today") + 1]) if "--today" in argv else datetime.now(timezone.utc).date()
        return content_main(argv[1], today)
    args = [a for a in argv if not a.startswith("--")]
    opt = {argv[i]: argv[i + 1] for i in range(len(argv) - 1) if argv[i].startswith("--")}
    if len(args) < 1:
        print("usage: check_pairs_fresh.py <LastModified> [--max-hours N] [--now ISO]", file=sys.stderr)
        return 2
    lm = args[0]
    now = datetime.fromisoformat(opt["--now"].replace("Z", "+00:00")) if "--now" in opt else datetime.now(timezone.utc)
    ok, msg = check(lm, now, float(opt.get("--max-hours", MAX_HOURS)))
    print(msg if ok else f"::error title=refit input is stale::{msg}")
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
