# State 2026-12-18: Verify temperature split (fix for the 12-14 to 12-18 failures)

## What was broken
Verify failed on every run from 2026-12-14 (push 88ad27e) through 12-18 (runs 49504306631, 49760338024, 50017067977, 50263095250). Same error each time: out of working space at the temperature stage (59.9 of 60 GiB spill). Snow scores were fine but were never published, so verify/latest/pairs.parquet was stuck at 12-14 and the weekly refit's freshness guard (49529876111) correctly refused to run.

## Cause
temperature() ran one row_number() window over every hourly temperature row of 11 sources and every ensemble member (204.6 M rows in the archive on 12-18; 22,597 files, up from 21,879 on 12-14). The window sorts all rows, so it spilled tens of GiB on top of the 6.5 GiB the snow tables still held. On 12-14 it ended at 19.5 GiB spill (peak unknown); 3% more archive pushed the peak past 60. The 73fa020 fix only addressed windows.py; this stage was untouched.

## What changed (commits b6a429c code, 10cf33b verify.yml, one push)
- build.py: snow build and temperature build are two processes. `build.py archive out` = snow only; `build.py archive out --temperature` = temperature. The temperature process cannot touch the snow tables.
- Temperature input narrowed without changing scoring: truth first; forecast rows cut to the 99 resort-tiers with SNOTEL truth and the days truth covers (the final inner join dropped everything else anyway); dedupe by hash aggregate (arg_max over fetched_at, whole latest row wins) instead of a sort window; one source at a time, large sources in resort buckets; each source read from its own folder with an exact row-count check against the whole archive (stops the run if a source is misfiled).
- Failure handling: a failed temperature step removes any partial temperature file and writes out/temp_status.json ("failed", stage, reason). verify.yml: the step is continue-on-error; the run still ends red with a TEMPERATURE error; the snow tables are saved; the old temperature files are deleted from verify/latest (not left looking current); temps.py is skipped; digest says temperature is not current. promote-temps.yml refuses to promote unless temp_status.json says ok.
- Alert: issue "Scoring (verify) run failed" now gets "FAILED N DAYS IN A ROW" in the comment, the label verify-failing-streak and a new title from the second failed UTC day (scheduled/manual runs only; logic checked against a simulated history).
- stage lines now print the peak spill sampled during the stage.

## Proof
- scripts/verify/test_temperature.py: old function (legacy_temperature.py) vs new on a synthetic archive: temp_pairs, temp_scores, temp_matched, temp_by_resort identical, with one bucket and with many; a mutation (oldest fetch wins) is caught; failure leaves no partial file; a misfiled source is refused. fingerprint.py now covers temp_pairs.
- Real data, run 50313772623: temp_pairs fingerprint through 2026-11-30 against the last good table (verify/2026-12-14): 1,386,256 rows both, checksum IDENTICAL, 0 of 14 sources differ.

## Result of run 50313772623 (push, green)
Total 75 min (tests 6.5, download 3.5, snow build 48.3, temperature 2.7, models + long range + ensmean 16). Temperature: peak memory 3.2 GiB, spill 0.0 GiB. Snow build peaks (unchanged code): memory 11.2 of 12 GiB, spill 35.2 GiB (fc stage) of 60 GiB.

## Still open
- Snow build headroom is 25 GiB of spill and about 0.8 GiB of memory at its peak; it grows with the archive. Next candidate: the fc stage (35.2 GiB). Not touched.
- Item 2c (build one narrow mid-tier forecast table for windows.py) NOT done: no measurement of where the 37 min of window truth goes, so not clearly safe. Build time is 48 min, no better than before.
- The one-off overlap step in verify.yml can be removed after the result is read.
- Nightly watch: check it reads verify/latest/temp_status.json (a missing temp_pairs.parquet in latest now means temperature is not current).
