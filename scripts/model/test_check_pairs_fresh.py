#!/usr/bin/env python3
"""python3 scripts/model/test_check_pairs_fresh.py"""
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from datetime import date  # noqa: E402
from check_pairs_fresh import check, check_content, last_sunday  # noqa: E402

NOW = datetime(2026, 12, 14, 14, 7, tzinfo=timezone.utc)
assert check("2026-12-14T09:55:00+00:00", NOW)[0]                    # this morning
assert check("2026-12-12T14:07:00Z", NOW)[0]                          # exactly 48 h: still fresh
assert not check("2026-12-12T14:06:00Z", NOW)[0]                      # just over
ok, msg = check("2026-11-30T09:55:00+00:00", NOW)                     # the 2026-12-08 case, seen from 12-14
assert not ok and "14.2 days" in msg, msg
assert not check("", NOW)[0] and not check(None, NOW)[0] and not check("None", NOW)[0]   # missing is never fresh
assert not check("yesterday", NOW)[0]
assert not check("2026-12-15T14:07:00Z", NOW)[0]                      # future
assert check("2026-12-14T09:55:00", NOW)[0]                           # naive time read as UTC
here = Path(__file__).parent / "check_pairs_fresh.py"
r = subprocess.run([sys.executable, str(here), "2026-11-30T09:55:00Z", "--now", "2026-12-08T03:33:00Z"], capture_output=True, text=True)
assert r.returncode == 2 and r.stdout.startswith("::error"), (r.returncode, r.stdout)
r = subprocess.run([sys.executable, str(here), "2026-12-08T01:00:00Z", "--now", "2026-12-08T03:33:00Z"], capture_output=True, text=True)
assert r.returncode == 0, r.stdout
assert not check("2026-12-14T09:55:00Z", NOW, float("nan"))[0]       # nan limit never passes
assert last_sunday(date(2026, 12, 14)) == date(2026, 12, 13) and last_sunday(date(2026, 12, 13)) == date(2026, 12, 13)
assert check_content(date(2026, 12, 13), date(2026, 12, 14))[0]       # Monday, scored through Sunday
assert check_content(date(2026, 12, 14), date(2026, 12, 14))[0]
ok, msg = check_content(date(2026, 12, 12), date(2026, 12, 14))       # fresh file, but stops Saturday: last week's cutoff
assert not ok and "2026-12-13" in msg, msg
# verify scores two days behind: the real 2026-12-21 (Mon) and 2026-12-22 (Tue) tables. This is why the refit runs on Tuesdays.
assert not check_content(date(2026, 12, 19), date(2026, 12, 21))[0]
assert check_content(date(2026, 12, 20), date(2026, 12, 22))[0]
assert not check_content(None, date(2026, 12, 14))[0]
print("check_pairs_fresh: ok")
