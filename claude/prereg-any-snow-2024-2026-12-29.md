# Any snow, checked once on February to April 2024 (test id `any-snow-2024`)

Frozen 2026-12-29 on Brian's yes the same day, before winter 2023-24's gauge records were released to the elevation work. **Not scored.** Forecasting agent.

## The question
On days 1 to 3, does the chance-of-snow model call "2.5 mm of water or more" with a higher hit score than our blend, when both make the same number of calls?

It is one question at mid-mountain gauges. Nothing is compared by height, and nothing here touches the live forecast.

## What was known before this was written
- On the two old winters the gain was +0.013 (2024-25) and +0.029 (2025-26), average +0.021. It did not clear the luck check for 33 ideas tried (run 52553885962: no sign).
- **Winter 2023-24 is not untouched.** Its daily snow-water readings are already in our archive and have scored the ensembles at mid stations. ewg-1 used pair totals that include it. Nobody has set our blend or this model against it, as far as I know.
- From now on the elevation work may read the same gauges. **Nothing in this file or the frozen files may change after that, whatever it finds.**

## Frozen
All files are in `scripts/trials/`. Fingerprints are in `anysnow_2024.json`, whose own fingerprint is in `claude/test-plans.json`. The score refuses if any file differs. **(Not true as written: see the dated note at the end.)**

| Part | Rule |
|---|---|
| Model | `event_model.py` method 2 for 2.5 mm, days 1-3, fitted on 2024-25 and 2025-26 together: 70,756 rows. Coefficients, regional cut-offs and mountain factors are saved in `anysnow_2024_model.json`. No refit |
| Compared with | The shipped blend, `public/blend.json` of 2026-12-29 (fitted on 2024-25), cut to make exactly as many calls as the model. As in November, it leaves out the live floor for tiny amounts |
| Stations | `anysnow_2024_stations.json`: 28 western resorts with a strict mid-station SNOTEL gauge, on 25 gauges. Washington (truth problem), Vermont, New York and Fernie (its gauge is not archived for that winter) are out. No swaps |
| Days | Valid days 2024-02-06 to 2024-04-30, the first day all three models exist at days 1 to 3 (probe run 52547657979) to the last day held. 85 days |
| Forecast | Open-Meteo Previous Runs: ECMWF, GFS, GEM. 6-hour water split over local days. A day not fully covered is missing, never zero |
| Gauge cleaning | Daily snow-water reading minus the day before's. A fall is 0. Over 150 mm is a fault and missing. A missing reading is missing. The newest fetch in the archive counts. No hand edits |
| Storms | A storm day: 5% or more of the resorts measured 10 mm or more. Storm days up to 2 days apart are one storm. Other days join the nearest |
| Range | 95%: the widest of whole storms, 7-day blocks (2,000 draws each, seed 20261229), and leave-one-storm-out with the t value for that few storms |

## Verdict, one run

| Outcome | When |
|---|---|
| **NOT ENOUGH DATA** | Under 6 storms, 10 weeks, 20 resorts or 90% of station-days usable |
| **PASS** | The whole range is above 0 |
| **WORSE** | The whole range is below 0 |
| **NO ANSWER** | Anything else |

Day-by-day gains, scores at each side's own cut and the Brier score are printed and decide nothing. No second run, other threshold, station or window. A code fault may be fixed only if no rule changes, with a dated note here and the verifier's check.

**A PASS** allows us to say "confirmed on one part-winter". Going live still needs the verifier and Brian's yes. **WORSE** closes the idea. **NO ANSWER** leaves it "no sign".

## Honest odds
**"No answer" is the likely result.** The verifier puts the chance of a pass at about 16 to 32% if the true gain is +0.021. My own check on the same dates of the old winters (errors only, no gain printed) found 8 storms in each. The range would be about 0.031 either side with 2025's spread, which passes about 1 time in 5, and 0.013 with 2026's, which passes far more often. Two springs cannot say which is typical.

The widest-of-three range makes a pass by luck rare: 5% or less in 150 made-up runs with 7 storms and no gain.

## Checked before freezing (run 52567931017, old winters only)
- The table builder rebuilt all 205,534 old-winter rows. Water and temperature agree everywhere. 12 gauge days differ, all at gauges NRCS was asked for again after the saved copy was made.
- The pull script, asked for January 2025, matched our archive to within 0.18 mm or degrees. Open-Meteo's ECMWF water is now 3.5% higher and GEM's 1.5% higher than when we archived it; GFS is the same. So past runs shift a little after the fact, and the 2024 runs are today's copy, not the copy of that day.

## Not pinned yet
- **The job file** that pulls, saves and scores. It holds no rule. It must run the code of the freezing commit, save the pull under `trials/any-snow-2024/` (never `archive/`, where the daily Verify would score it), save a "started" marker first, and be checked by the verifier.
- **The scoring date.** It depends on nothing else, so it can run once that job exists.

## Data hold
The past model runs of January to April 2024 stay held for this one score (`jan-apr-2024-replay` in the test list).

## Dated note, 2026-12-29, after the freeze and before any score
Found by the verifier. **No rule, number, model, station, day or outcome changed.** This file's fingerprint in the test list was updated openly in the same commit; it was `e828da2586f3eab2...` before.

1. **What was wrong.** "The score refuses if any file differs" was too strong. The fingerprints covered the code, the model, the station list and the blend. They did not cover the gauge readings, the rules file itself, or the versions of the software packages.
2. **Gauge readings, now pinned.** The 12 gauge files for February to April 2024 were copied byte for byte to `trials/any-snow-2024/gauges/` and fingerprinted (run 52574410324), before the elevation work pulled anything from that winter. No reading was opened. The archive has no May file, and none is needed. The list is `scripts/trials/anysnow_2024_gauges.json`. "The newest fetch in the archive" now means the newest fetch in these copies. A later NRCS edit cannot reach the score.
3. **The job, now written:** `.github/workflows/anysnow-2024.yml` with `scripts/trials/run_anysnow_2024.py`. Started by hand only, and **not started yet**. It runs the code of the freezing commit (cd36005a). It refuses unless the rules file (`83ffdf8d...`), the gauge copies and the package versions of the freeze run all match, and unless the job is unchanged since the commit the verifier passed.
4. **Order.** The past model runs are pulled and saved first, then the "started" marker is written, then the one score. So a failed download can be repeated, and a saved pull is never replaced. After the marker, nothing can start it again, even a crash.
5. **Report note, not a rule.** If the low end of the range is within 0.003 of zero, on either side, the report flags it: Open-Meteo's stored past runs have shifted since they were issued, so the outcome could turn on which copy was read. The outcome stays as scored.
