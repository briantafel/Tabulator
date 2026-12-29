# Wind test on past winters: rules and design (2026-12-24, amended 2026-12-29)

Forecasting agent. **No score exists yet.** No forecast has been compared with a reading, and nobody has counted windy days. The exact rules are in `scripts/wind/prereg.json`; `test/wind-prereg.test.js` pins its hash. Amendment 2 (2026-12-29) has not been independently checked.

## For Brian

**Your four answers of 2026-12-29 are in the rules:** Monarch Pass and Dakota Hill join, a station with too little data leaves that winter only, and HRRR is judged on three winters.

**One new question. The rules refuse to run until it is answered.**

**Berthoud Pass and Monarch Pass: settle where they are, or go without them?** I checked every station's position against its listed height. At these two, the ground at the published position is 34 m and 44 m too low, over the 15 m limit, so the rule holds them out. Both are steep summits, where a small error in position gives a large error in height.

- **Recommended: settle it by terrain, before any wind data is read.** Search the ground within 500 m. If every spot at the right height falls in the same forecast grid cells, the exact spot does not matter and the station comes back. This loosens a rule after seeing its result, but no forecast or reading is involved.
- **Otherwise the test runs on three stations.** HRRR still has a fair chance. NBM very likely ends without an answer.
- It has to be settled first. Once the pull starts, the rules are frozen.

**Four things to know.**

- **The data can be used once.** The first real counts run commits us to the official run. Any result, "unresolved" included, uses up those winters.
- **Wolf Creek moved.** Of three candidate positions, only the pin on the state's own map is at the right height. It is north of the pass, beside a radio site. The page's words say south of the highway, so this is likely, not proven.
- **HRRR covers one day ahead only.** Its runs end partway through day 2.
- **The NBM half is history.** NBM 5.0, scheduled for 2026-04-30, changed how its gust is picked. A result here says nothing about today's NBM.

Nothing on screen changes whatever the result. A PASS only lets a source into this winter's live test. The "not worse" margins stay empty.

## The odds, on made-up weather

"Some ice" assumes 80% good days, but only 65% on windy ones. The real loss to ice and the real rate of windy days are unknown until the counts step. 300 made-up runs per line. "Ready" means every sample rule is met, not only 40 windy days.

**HRRR, judged on three winters**

| Stations | Weather | Station-days | Windy days | Storms | Reaches 40 | Ready | PASS if clearly good | PASS if modestly good |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Three (as the rules stand) | 5% windy | 1,047 | 52 | 29 | 87% | 46% | 42% | 24% |
| | 5%, some ice | 909 | 36 | 23 | 32% | 2% | 1% | 1% |
| | 10% windy | 1,047 | 106 | 45 | 100% | 100% | 98% | 69% |
| | 10%, some ice | 894 | 72 | 38 | 99% | 91% | 86% | 54% |
| | 17% windy | 1,047 | 179 | 58 | 100% | 100% | 100% | 82% |
| | 17%, some ice | 866 | 116 | 52 | 100% | 100% | 99% | 70% |
| Five (if both come back) | 5% windy | 1,702 | 85 | 37 | 100% | 96% | 91% | 61% |
| | 5%, some ice | 1,480 | 58 | 31 | 95% | 59% | 53% | 34% |
| | 10% windy | 1,702 | 171 | 54 | 100% | 100% | 99% | 83% |
| | 10%, some ice | 1,451 | 114 | 48 | 100% | 100% | 97% | 76% |
| | 17% windy | 1,702 | 291 | 63 | 100% | 100% | 100% | 95% |
| | 17%, some ice | 1,414 | 193 | 60 | 100% | 100% | 100% | 89% |

**NBM, judged on one winter**

| Stations | Weather | Station-days | Windy days | Storms | Reaches 40 | Ready | PASS if clearly good | PASS if modestly good |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| Three (two left in 2025-26) | 10% windy | 307 | 31 | 14 | 13% | 10% | 10% | 7% |
| | 10%, some ice | 282 | 24 | 13 | 1% | 0% | 0% | 0% |
| | 17% windy | 307 | 52 | 19 | 90% | 90% | 90% | 77% |
| | 17%, some ice | 276 | 39 | 17 | 48% | 46% | 44% | 35% |
| Five (four left in 2025-26) | 10% windy | 613 | 61 | 18 | 96% | 91% | 90% | 82% |
| | 10%, some ice | 562 | 45 | 17 | 68% | 46% | 44% | 38% |
| | 17% windy | 613 | 105 | 21 | 100% | 100% | 99% | 93% |
| | 17%, some ice | 554 | 80 | 20 | 100% | 100% | 100% | 88% |

At a 5% rate NBM is ready 4% of the time at best.

These assume Copper Mountain drops out of 2025-26, Berthoud drops out of 2024-25, and every other station has enough data in every winter. Three winters change the HRRR half most: on one winter with four stations and some ice at a 10% rate, a modestly good HRRR passed about 1 time in 8.

**Passing by luck.** A source no better than "same as today" passed 5 to 7 times in 100 for HRRR and up to 8 for NBM, and at least one of the two passed up to about 1 time in 7. The verifier's figures for the first layout were 7 to 10 and about 1 in 6. Quote the higher ones.

## Winters

| | Fit | Judge |
|---|---|---|
| HRRR | 2021-22 and 2022-23 together | 2023-24, 2024-25 and 2025-26 together |
| NBM | 2024-25 | 2025-26 |

Each winter runs from 1 November to 30 April (182 lift days in 2023-24, else 181). HRRR needs 10 windy days in at least two of its three judging winters. Each is also printed alone and decides nothing.

**HRRR version.** NOAA dates version 4 to 2020-12-02 and calls it the last HRRR upgrade. Its change log shows nothing later. It was patched, though: a new computer in June 2022, new satellite inputs, and Great Lakes and smoke fixes. No patch note mentions wind or gusts. Seven patch versions have no note, so this is what NOAA documents, not proof.

## Stations

| Station | Ground against listed height | Status |
|---|---:|---|
| Wolf Creek, KCPW | -2.8 m at the map pin (-18.5 m at the written position, -194 m at IEM's) | in, at the map pin |
| Copper Mountain, KCCU | -11.5 m | in; probably too little data in 2025-26 |
| Dakota Hill, KC99 | -4.3 m | in; a foothill summit, not a ski ridge |
| Berthoud Pass, K0CO | -33.9 m | held out, question above; no February to April 2025 data |
| Monarch Pass, KMYP | -43.9 m | held out, question above; readings not loaded |

In each winter a station needs 70% valid lift days and a gust in at least 10% of its reports. Without the rule you approved, letting a short station leave one winter, the test was certain to end UNRESOLVED, because Berthoud Pass has no February to April 2025 data. Walton Peak (KC07) stays out of every winter because its gust channel cannot be trusted: a gust in 17% of reports in 2021-22, 2% in 2024-25.

## Where forecasts are read

The archived gusts are at resort mid-slope points and are 6-hour maxima, so night wind would leak into lift hours. A re-read at the stations is needed.

### Pull for data-engineer

The config must equal `station_pool.stations` and `sources.<model>` in the prereg: `cycle_utc`, `forecast_hours`, `winters` and `run_dates`. The pull refuses while anything is pending.

| | HRRR | NBM |
|---|---|---|
| Field | `GUST:surface` | `GUST:10 m above ground`, the plain line only, exactly one match |
| Run | 18z | 18z |
| Run dates | 31 October to 29 April, five winters | 29 October to 29 April, two winters |
| Runs | 906 | 366 |
| Forecast hours | 20 to 29, hourly | 21, 24, 27, 45, 48, 51, 69, 72, 75 |

- **Point:** nearest grid point, limit 3 km. Never pick a cell by height. No height correction.
- **Rows:** one per instant, `source=station-gust`, `variable=gust_inst`, `period_label=instant`, `valid_start = valid_end`.
- **Key:** source, model, station, run time, valid time, period label. The observation key must not be used on these rows: it would merge HRRR with NBM, and one lead with another.
- **Missing** hours are a recorded gap and no row. Never zero, never another run's value.
- **No more dry runs at pool stations.** Reading one forecast row there starts the freeze.
- **Monarch readings** are loaded only if the station comes back and the rules are final.

## Leads

A decision is made at 18:00 local on day D. Lead L is the lift day of D+L. Both models use the 18z run of day D, counted as ready three hours after its run time. The 00z run is too late.

HRRR day 2 would hold 4 or 5 of its 9 readings. A part-day maximum reads low, so it is dropped. NBM uses the same three times at every lead: 08:00, 11:00 and 14:00 in winter time, 09:00, 12:00 and 15:00 in summer time.

## How it is judged

- One multiplier per source, set on its fit winters so it calls as many windy days as happened.
- **PASS** needs all of these: calls between 0.67 and 1.5 times the windy days; better than "same as today" and better than chance, with the whole 90% range above zero for both; and still ahead of both when calls are matched to events.
- **FAIL:** wholly below either. **UNRESOLVED:** anything else, a failed sample rule included.
- Ranges come from resampling 7-day and 3-day blocks. No block crosses winters.
- The as-issued and same-number-of-calls tables are always printed.
- An NBM verdict covers days 1 to 3 together and must not be quoted for day 1 alone.

## What had been seen before these rules were final

- **Run 51516589462 (12-24):** row counts per station and year only.
- **Run 51632981602 (12-24), a dry run of the pull:** the lowest, mean and highest forecast gust per model and month, all five stations pooled, from four runs (11.9 to 58.4 km/h). No station by itself and no reading. It read Wolf Creek at the old position. I judge it harmless: no reading sits beside it and no threshold changed after it. The position changed because of its height, not because of those forecasts.
- **Run 52454763704 (12-29), a layout check:** one HRRR run in each of four winters at four stations. Counts only.

## Reader: changes against the design

1. Readings come about every 20 minutes, stamped with an instant. Build hours from reports.
2. `iem:KCPW` and `nws:KCPW` are one sensor under two names. Read `iem:` only.
3. Observation key: station, variable, `valid_end`, `period_label`, newest `fetched_at`. For observations only.
4. Judge coverage from rows, never from done markers.
5. A calm report has no direction row.
6. There is no temperature, so the ice rules use only how the reading behaves. Print what each removes, by station and winter.
7. Read October to April of every winter.
8. New input: `source=station-gust`, with its own key.

## Self-test before the real run

Seven made-up cases with limits on how often each verdict may appear, and 26 exact checks. All are in the prereg under `self_test`. Any failure blocks the run. The prototype that set the limits is not in the repo; it works on whole days and does not simulate the ice rules.

## Next steps

| # | Step | Agent, model |
|---|---|---|
| 1 | Check amendment 2 | verifier, Opus |
| 2 | Answer the question on Berthoud and Monarch | Brian |
| 3 | If yes: the terrain search, then amendment 3 | forecasting, Opus |
| 4 | Reader and scorer with `counts`, `self-test` and `judge` modes, tested on made-up data only | data-engineer, Sonnet |
| 5 | Check the build and the self-test output | verifier, Opus |
| 6 | Station pull. The rules freeze here | data-engineer, Sonnet |
| 7 | `counts`, which commits the look, then the one official run | forecasting, Opus |
| 8 | Check the result | verifier, Opus |

Sources: [state station list](https://codot.gov/programs/aeronautics/mtnawos), [Wolf Creek page](https://codot.gov/programs/aeronautics/mtnawos/CPW), [Lobo Overlook](https://www.fs.usda.gov/r02/riogrande/recreation/lobo-overlook), [HRRR at EMC](https://vlab.noaa.gov/web/emc/hrrr), [NCEP change log](https://www.nco.ncep.noaa.gov/pmb/changes/), [HRRR patch notes](https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/hrrr.v4.1.22/), [NBM 5.0 notice](https://www.weather.gov/media/notification/pdf_2026/scn26-24_Updated_NBM_V5.0_aac.pdf). Heights and patch notes: Actions run 52456187182.
