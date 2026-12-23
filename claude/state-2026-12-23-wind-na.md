# Wind observations, North America: state 2026-12-23

Not merged. Needs the verifier. Nothing uploaded to R2 (dry runs only).

## Changed
- claude/wind-na: 130 stations added (88 live, the rest history only), IEM road-station history source `iem-rwis`, faster and louder wind backfill (pacing, one request per station for many months), fixes for HADS error bodies, marker listing errors and partial months, dead-sensor rule.
- claude/synoptic-prefix (separate, small): shuffled station order, skipped resorts counted as missing, no "NOTHING LEFT" while US lists are missing, saved roster keeps the run going.

## Broken or missing
- Canada: no hourly station within 40 km of Panorama, Big White, Sun Peaks; the others are mostly valley stations.
- Mt. Hood: highest usable station about 1,270 m against tops of 1,544 to 2,603 m. NWAC stations left out on purpose.
- Gore: one station, 30 km away, 840 m below the top.
- BC Wildfire history not built: the site's robots.txt disallows automated access.

## Next, after merge and after run 51396509033 ends
Run "Wind history backfill" on main, dry_run off, one at a time: iem-asos (refetch 2026-11 if the old run ended 2026-11-22), iem-hads, iem-rwis, eccc-hourly, eccc-daily, snotel, report. Start 2023-10-01, end empty.
Then the same six with start 2020-10-01, end 2023-09-30, then report.
