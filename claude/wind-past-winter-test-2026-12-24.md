# Wind test on two past winters: rules and design (2026-12-24)

Forecasting agent, step 1 of the test Brian approved on 2026-12-24. **No score exists yet.** No forecast was compared with a reading. The exact rules are in `scripts/wind/prereg.json`; `test/wind-prereg.test.js` pins its hash. Independent check: not done yet.

## For Brian

1. **Add two stations: Monarch Pass and Dakota Hill.** With only your three, two are left in the judging winter (Copper Mountain has about 44% of its normal yearly rows for 2025-26), and the test would more likely than not end without an answer. Both additions are high, exposed Colorado sites from the same state network. They are in the rules now. Say no before the run and I take them out.
2. **The NBM half is history, not a product test.** NOAA changed how NBM picks its gust in version 5.0, scheduled for 2026-04-30. A past-winter result is about versions 4.2 and 4.3. I would still run it, as it costs little, but its multiplier will not ship. HRRR has no such change that I know of.
3. **HRRR can only be tested one day ahead.** At 18:00 the newest full HRRR run ends partway through day 2. For days 2 and 3 there is no HRRR to test, now or later.
4. **Not needed from you:** the "not worse" margins. They stay empty, and the scorer refuses to run if someone fills them in.

Nothing on screen changes whatever the result. A PASS only lets a source into this winter's live test.

## Can it reach a verdict?

The rule needs 40 windy station-days in 2025-26. The real count is not known; these come from made-up weather, assuming 85% good days and that about a tenth or a sixth of days top 45 mph.

| Stations left in 2025-26 | Windy days if 10% | If 17% | Chance of reaching 40 (10% / 17%) |
|---|---:|---:|---|
| 2 (Wolf Creek, Berthoud) | about 29 | about 50 | 1 in 10 / 8 in 10 |
| 4 (plus Monarch, Dakota Hill) | about 61 | about 104 | 9 in 10 or better |
| 5 (Copper Mountain too) | about 74 | about 128 | almost certain |

The counts are for leads 1-3 (NBM). HRRR gets about a tenth fewer. At a 5% rate even four stations reach 40 only about 1 time in 5.

Reaching 40 is not the same as an answer. With four stations, a clearly good source passes nearly always. One only modestly better than "tomorrow will be like today" passes one day ahead about 4 to 6 times in 10, and otherwise ends UNRESOLVED.

## Station pool

| Station | Fit winter 2024-25 | Judging winter 2025-26 |
|---|---|---|
| Wolf Creek, KCPW | in | in |
| Copper Mountain, KCCU | in | probably out (about 44% of a normal year's rows; which months are missing is not known) |
| Berthoud Pass, K0CO | out: no rows from February to April | in |
| Monarch Pass, KMYP | to load | to load |
| Dakota Hill, KC99 | in | in |

These are expectations from yearly row counts. The rule decides: a station counts in a winter only with 70% valid lift days, whatever its scores. A station may be judged without having been fitted. That is a fair test, because the app needs wind at ridges with no fit at all. Walton Peak (KC07) is out: only 3% and 6% of its hours carry a gust, against 14 to 24% before.

## Where forecasts are read

**A re-read is needed first.** The archived gusts are at resort mid-slope points, and none belongs to these stations. They are also 6-hour maxima: the block from 12 to 18 UTC starts at 05:00, so night wind would leak into lift hours.

### Pull for data-engineer

- **Stations and points:** the five `lat`/`lon` pairs in the prereg. They come from the state's own pages. IEM's position for Wolf Creek and Monarch is about 1.5 km off, half an HRRR cell, so do not use IEM's.
- **Height:** each model's own gust as issued. HRRR `GUST:surface`, NBM `GUST:10 m above ground`. No height correction. The pages give no anemometer height.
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
- **Monarch readings:** load IEM `MYP` (network CO_ASOS) as `iem:KMYP`, 2020-10 to 2026-11, through the existing `iem-asos` backfill. No app resort is within 40 km, so it needs a history-only list that the live collector ignores.
- Dictionary entries for `station-gust` and `gust_inst`.

## Leads

A decision is made at 18:00 local on day D. Lead L is the lift day of D+L. Both models use the 18z run of day D, counted as ready three hours after its run time (14:00 or 15:00 local). The 00z run starts at 17:00 or 18:00 local, too late.

Lift hours fall 20 to 29 h into that run for day 1, and 44 to 53 h for day 2. HRRR stops at 48 h, so day 2 would hold 4 or 5 of 9 readings. A part-day maximum reads low, so it is dropped, not used. NBM is 3-hourly beyond about 36 h, so the same three clock times are used at every lead.

## How it is judged

- Fit one multiplier per source on 2024-25 so it calls as many windy days as happened. Judge once on 2025-26.
- **PASS:** better than "same as today" and better than chance, with the whole 90% range above zero for both, and still ahead when calls are matched to events. **FAIL:** wholly below either. **UNRESOLVED:** anything else.
- The as-issued table (no multiplier) and the same-number-of-calls table are always printed.
- Sample rules are checked before any score. If they fail, no score is computed and the one look is not used up.
- On made-up data, a source no better than persistence passed about 6 to 9 times in 100. Two sources are judged, so one lucky PASS is possible.

## Reader: changes against the design

The reader still fits, with these changes.

1. Readings are about every 20 minutes, stamped with an instant (`valid_start = valid_end`), so build hours from reports.
2. `iem:KCPW` and `nws:KCPW` are one sensor under two names. This test reads `iem:` only.
3. The key stays station, variable, `valid_end`, `period_label`, newest `fetched_at`. Months were loaded more than once, so duplicates are real.
4. A report with no wind leaves no row, and a month with no rows can still have a done marker. Judge coverage from rows, never markers.
5. A calm report has no direction row. The ice check must accept that.
6. There is no temperature on these rows, so the ice rules use only flat or zero readings.
7. Wind files are filed by UTC month. Read October to April, for the 30-day gust-channel rule and persistence.
8. New input: `source=station-gust`.

## Self-test before the real run

Seven made-up cases (as good as persistence, no skill and strong, each in HRRR and NBM shape, plus too few events) with fixed limits on how often each verdict may appear, and 14 exact checks for edges such as clock changes, ice and duplicates. All are in the prereg under `self_test`. They run through the real scorer's own functions, and any failure blocks the run. The limits were set from a quick prototype, which is not in the repo.

## Not certain

- I could not open the design doc in this session. The lengths in the two ice rules and the hour and episode definitions are my wording. The prereg lists them under `inherited_from_design`. Check them against the doc before the verifier signs off.
- Copper Mountain's missing months, Monarch's gust coverage and the true rate of windy days are unknown until the counts step.
- At Monarch, a failed sensor heater causes lost data, which may cluster in storms; the others may behave the same. The 70% rule limits that; it does not remove it.

## Next steps

| # | Step | Agent, model |
|---|---|---|
| 1 | Check this file and the prereg against the design doc | verifier, Opus 5.6 |
| 2 | Station pull and Monarch readings, dry run first | data-engineer, Sonnet 5.6 |
| 3 | Reader and scorer with `counts`, `self-test` and `judge` modes, plus the self-test | data-engineer, Sonnet 5.6 |
| 4 | Check the build and the self-test output | verifier, Opus 5.6 |
| 5 | Run `counts`: coverage only | forecasting, Opus 5.6 |
| 6 | The one official run, then the write-up | forecasting, Opus 5.6; verifier, Opus 5.6 |

Station and version facts: [state weather-station list](https://codot.gov/programs/aeronautics/mtnawos), [IEM Colorado stations](https://mesonet.agron.iastate.edu/sites/networks.php?network=CO_ASOS), [NBM versions](https://vlab.noaa.gov/web/mdl/nbm-versions), [NBM 5.0 notice](https://www.weather.gov/media/notification/pdf_2026/scn26-24_Updated_NBM_V5.0_aac.pdf), [Monarch gust note](https://www.weather.gov/pub/MYPwindgust). Row counts: Actions run 51516589462.
