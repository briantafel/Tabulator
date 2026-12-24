# Wind test on two past winters: rules and design (2026-12-24)

Forecasting agent, step 1 of the test Brian approved on 2026-12-24. **No score exists yet.** No forecast was compared with a reading. The exact rules are in `scripts/wind/prereg.json`; `test/wind-prereg.test.js` pins its hash. The first independent check failed them; amendment 1 (same day) fixes what it found and has not been re-checked.

## For Brian

**Three answers needed.** The rules refuse to run until you give them.

1. **Add Monarch Pass?** Recommended. With only your three stations, two are probably left in the judging winter (Copper Mountain has about 44% of its normal yearly rows), and the test would probably end without an answer.
2. **Add Dakota Hill?** Recommended, for the same reason. It is a high, exposed foothill summit, not a ski ridge.
3. **If a station has too little data in a winter, may the test go on without it?** Recommended. If not, one bad station, probably Copper Mountain, ends the whole test UNRESOLVED.

**Three things to know.**

- **This winter's data can be used once.** Any result, "unresolved" included, ends the use of 2025-26 for this question. So the three answers come before the data does.
- **The NBM half is history, not a product test.** NOAA changed how NBM picks its gust in version 5.0, scheduled for 2026-04-30. The past winters ran on 4.2 and 4.3. I would still run it, but its multiplier will not ship. HRRR has no such change that I know of.
- **HRRR can only be tested one day ahead.** At 18:00 the newest full HRRR run ends partway through day 2.

The "not worse" margins stay empty. You do not need to do anything about them.

Nothing on screen changes whatever the result. A PASS only lets a source into this winter's live test.

## Can it reach a verdict?

The rule needs 40 windy station-days in 2025-26. The real count is not known. These come from made-up weather, 300 winters per line. "Some ice" assumes 80% good days, but only 65% on windy ones, because ice hits in storms. The real loss to ice is unknown until the counts step.

Chance of reaching 40 windy days, HRRR / NBM:

| Stations left in 2025-26 | 10% of days windy | 10%, some ice | 17% windy | 17%, some ice |
|---|---|---|---|---|
| 2 (Wolf Creek, Berthoud) | 6% / 15% | 0% / 2% | 68% / 89% | 10% / 49% |
| 4 (plus Monarch, Dakota Hill) | 85% / 95% | 33% / 72% | 100% / 100% | 96% / 100% |
| 5 (Copper Mountain too) | 96% / 100% | 60% / 93% | 100% / 100% | 100% / 100% |

At a 5% rate, four stations almost never get there (about 1 time in 10, near zero with ice).

Reaching 40 is not the same as an answer. Chance of a PASS with four stations:

| Source, in made-up weather | 10% windy | 10%, some ice | 17% windy | 17%, some ice |
|---|---|---|---|---|
| HRRR, clearly good | 74% | 26% | 97% | 87% |
| HRRR, modestly good | 35% | 12% | 51% | 39% |
| NBM, clearly good | 92% | 69% | 100% | 99% |
| NBM, modestly good | 81% | 51% | 95% | 87% |

So the HRRR half, the one that matters for the product, could well end UNRESOLVED if ice is common or windy days are rare.

## Station pool

| Station | Fit winter 2024-25 | Judging winter 2025-26 |
|---|---|---|
| Wolf Creek, KCPW | in | in |
| Copper Mountain, KCCU | in | probably out (about 44% of a normal year's rows; which months are missing is not known) |
| Berthoud Pass, K0CO | out: no rows from February to April | in |
| Monarch Pass, KMYP | to load, if you agree | to load, if you agree |
| Dakota Hill, KC99 | in, if you agree | in, if you agree |

These are expectations from yearly row counts. The rules decide, whatever the scores: in each winter a station needs 70% valid lift days and a gust in at least 10% of its reports. Walton Peak (KC07) fails the second one, with about 2% and 3.5%. A station may be judged without having been fitted. That is a fair test, because the app needs wind at ridges with no fit at all.

## Where forecasts are read

**A re-read is needed first.** The archived gusts are at resort mid-slope points, and none belongs to these stations. They are also 6-hour maxima: the block from 12 to 18 UTC starts at 05:00, so night wind would leak into lift hours.

### Pull for data-engineer

- **Stations and points:** the five `lat`/`lon` pairs in the prereg. They come from the state's own pages, read through a web tool. Wolf Creek is 1.65 km from the position in our repo (IEM's) and Monarch 1.49 km from IEM's, about half an HRRR cell. The map on the Wolf Creek page seems to show a third spot, 3.2 km north; I could not confirm that. Use the prereg's positions.
- **Height:** each model's own gust as issued. HRRR `GUST:surface`, NBM `GUST:10 m above ground`. No height correction. The pages give no anemometer height.
- **NBM line:** the plain `GUST` line only, not the spread or percentile lines. Exactly one must match per file, or the pull stops.
- **Point:** nearest grid point, limit 3 km. Store the grid point's lat/lon on each row. Never pick a cell by height.

| | HRRR | NBM |
|---|---|---|
| Run | 18z only | 18z only |
| Run dates | 2024-10-31 to 2025-04-29, 2025-10-31 to 2026-04-29 | 2024-10-29 to 2025-04-29, 2025-10-29 to 2026-04-29 |
| Runs | 362 | 366 |
| Forecast hours | 20 to 29, hourly | 21, 24, 27, 45, 48, 51, 69, 72, 75 |
| Rows at most (5 stations) | 18,100 | 16,470 |

- **Rows:** the archive's normal columns, one row per instant, never a block maximum. `source=station-gust` (new, so no existing reader picks it up), `kind=forecast`, `resort_id` and `tier` null, `station_id` as in the prereg (`iem:KCPW`), `elevation_m` null, `issued_at` = run time, `valid_start = valid_end` = the instant, `period_label=instant`, `variable=gust_inst`, `unit=km/h`, `model=hrrr` or `nbm`, `member` null, `parser_version=station-gust-1`, `run_id=bf-stngust-<model>-<yyyymm>-<run>-<attempt>`.
- **Files:** `archive/source=station-gust/month=<yyyy-mm of the run>/`, one per model and month. Markers `station-gust/done/<model>-<yyyymmddhh>.json`, holding any forecast hours the source lacks. Skip marked runs and say so.
- **Missing** hours are a recorded gap and no row. Never zero, never taken from another run.
- **Check before the full pull:** run the same code at the Breckenridge point for three HRRR 18z runs over all hours, and three NBM 12z runs. The 6-hour maxima must match the archived `gust_max` to 0.01 km/h. Print matches and grid-point distances only.
- **Monarch readings, only after Brian says yes and the rules are final:** load IEM `MYP` (network CO_ASOS) as `iem:KMYP`, 2020-10 to 2026-11, through the existing `iem-asos` backfill. No app resort is within 40 km, so it needs a history-only list that the live collector ignores.
- Dictionary entries for `station-gust` and `gust_inst`.

## Leads

A decision is made at 18:00 local on day D. Lead L is the lift day of D+L. Both models use the 18z run of day D, counted as ready three hours after its run time (14:00 or 15:00 local). The 00z run starts at 17:00 or 18:00 local, too late.

Lift hours fall 20 to 29 h into that run for day 1, and 44 to 53 h for day 2. HRRR stops at 48 h, so day 2 would hold 4 or 5 of 9 readings. A part-day maximum reads low, so it is dropped, not used. NBM is 3-hourly beyond about 36 h, so the same three times are used at every lead: 08:00, 11:00 and 14:00 in winter time, 09:00, 12:00 and 15:00 in summer time. It can miss a peak between them or late in the day.

## How it is judged

- Fit one multiplier per source on 2024-25 so it calls as many windy days as happened. Judge once on 2025-26.
- **PASS** needs all of these: the number of calls lands between 0.67 and 1.5 times the windy days; better than "same as today" and better than chance, with the whole 90% range above zero for both; and still ahead of both when calls are matched to events. **FAIL:** wholly below either. **UNRESOLVED:** anything else.
- The as-issued table (no multiplier) and the same-number-of-calls table are always printed.
- Sample rules are checked before any score. If they fail, no score is computed and the verdict is UNRESOLVED. That uses up the winter too.
- An NBM verdict covers days 1 to 3 together and must not be quoted for day 1 alone.
- The plain average of the scaled sources (wind-v1 in the design) is not tested here.
- **Luck:** a source no better than "same as today" passes about 7 to 10 times in 100, and at least one of the two does about 1 time in 6. Those are the verifier's figures. My own runs with the calls limit gave 4 to 9 in 100 and about 1 in 8.

## Reader: changes against the design

The reader still fits, with these changes.

1. Readings are about every 20 minutes, stamped with an instant (`valid_start = valid_end`), so build hours from reports.
2. `iem:KCPW` and `nws:KCPW` are one sensor under two names. This test reads `iem:` only.
3. The key stays station, variable, `valid_end`, `period_label`, newest `fetched_at`. Months were loaded more than once, so duplicates are real.
4. A report with no wind leaves no row, and a month with no rows can still have a done marker. Judge coverage from rows, never markers.
5. A calm report has no direction row. The ice check must accept that.
6. There is no temperature on these rows, so the ice rules use only how the reading behaves: zero for 3 h, the same mean and gust for 3 h, or the same direction for 6 h in near-calm. Print what each rule removes, by station and winter.
7. Wind files are filed by UTC month. Read October to April, for the 30-day gust-channel rule and persistence.
8. New input: `source=station-gust`.

## Self-test before the real run

Seven made-up cases (as good as persistence, no skill and strong, each in HRRR and NBM shape, plus too few events) with fixed limits on how often each verdict may appear, and 21 exact checks for edges such as clock changes, ice and duplicates. All are in the prereg under `self_test`. They run through the real scorer's own functions, and any failure blocks the run. The limits were set from a quick prototype, which is not in the repo.

## Not certain

- I could not open the design doc. The verifier compared the rules with its text; the known differences are listed in the prereg under `inherited_from_design`. Amendment 1 itself has not been re-checked.
- Copper Mountain's missing months, Monarch's gust coverage and the true rate of windy days are unknown until the counts step.
- At Monarch, a failed sensor heater causes lost data, which may cluster in storms; the others may behave the same. The 70% rule limits that; it does not remove it.

## Next steps

| # | Step | Agent, model |
|---|---|---|
| 1 | Re-check amendment 1 against the design doc | verifier, Opus 5.6 |
| 2 | Three answers, recorded as amendment 2 before any data is loaded | Brian; then forecasting, Opus 5.6 |
| 3 | Station pull, then Monarch readings, dry run first. The rules are frozen once a Monarch reading is loaded | data-engineer, Sonnet 5.6 |
| 4 | Reader and scorer with `counts`, `self-test` and `judge` modes | data-engineer, Sonnet 5.6 |
| 5 | Check the build and the self-test output | verifier, Opus 5.6 |
| 6 | Run `counts`: coverage only | forecasting, Opus 5.6 |
| 7 | The one official run, then the write-up | forecasting, Opus 5.6; verifier, Opus 5.6 |

Station and version facts: [state weather-station list](https://codot.gov/programs/aeronautics/mtnawos), [IEM Colorado stations](https://mesonet.agron.iastate.edu/sites/networks.php?network=CO_ASOS), [NBM versions](https://vlab.noaa.gov/web/mdl/nbm-versions), [NBM 5.0 notice](https://www.weather.gov/media/notification/pdf_2026/scn26-24_Updated_NBM_V5.0_aac.pdf), [Monarch gust note](https://www.weather.gov/pub/MYPwindgust). Row counts: Actions run 51516589462.
