# Wind test on past winters: rules and design (2026-12-24, amended 2026-12-29)

Forecasting agent. **No score exists yet.** No forecast has been compared with a reading, and nobody has counted windy days. The exact rules are in `scripts/wind/prereg.json`; `test/wind-prereg.test.js` pins its hash. The independent verifier passed amendment 3 on 2026-12-29, so the rules are ready to be frozen by the first pull. That file does not change again. The dated note under "What had been seen" corrects its account of what had been looked at.

## For Brian

**Nothing needs an answer.** Your approval of the 500 m rule settled the last open point.

- **Berthoud Pass is back in**, at the summit of Colorado Mines Peak, 62 m from its published position.
- **Monarch Pass stays out.** No ground within 500 m comes within 36 m of its listed height, so either the height or the position is wrong. The search was run once and is not repeated. Only a position confirmed by the station's owner before the first pull could bring it back.
- **The test runs on four stations:** Wolf Creek, Copper Mountain, Berthoud Pass and Dakota Hill.

**Four things to know.**

- **The data can be used once.** The first pull freezes the rules. The first real counts run commits us to the official run. Any result, "unresolved" included, uses up those winters.
- **Wolf Creek's spot is likely, not proven, and it matters.** The pin on the state's own map is the only candidate at the right height, but the page's words say south of the highway. An error of about 260 m the wrong way would put it in another HRRR grid cell.
- **HRRR covers one day ahead only.** Its runs end partway through day 2.
- **The NBM half is history.** NBM 5.0, scheduled for 2026-04-30, changed how its gust is picked. A result here says nothing about today's NBM.

Nothing on screen changes whatever the result. A PASS only lets a source into this winter's live test. The "not worse" margins stay empty.

## The odds, on made-up weather

"Some ice" assumes 80% good days, but only 65% on windy ones. The real loss to ice and the real rate of windy days are unknown until the counts step. 300 made-up runs per line. "Ready" means every sample rule is met, not only 40 windy days.

"Clearly good" and "modestly good" are made-up sources, not HRRR or NBM. They are set by how closely the forecast follows the real wind (correlation): 0.85 and 0.70 at one day ahead; 0.80 and 0.62 at two; 0.75 and 0.55 at three. "Same as today" is 0.5, 0.25 and 0.125.

**HRRR, four stations, three judging winters**

| Weather | Station-days | Windy days | Storms | Reaches 40 | Ready | PASS if clearly good | PASS if modestly good |
|---|---:|---:|---:|---:|---:|---:|---:|
| 5% windy | 1,309 | 67 | 33 | 98% | 85% | 78% | 46% |
| 5%, some ice | 1,135 | 44 | 26 | 67% | 22% | 20% | 12% |
| 10% windy | 1,309 | 133 | 49 | 100% | 100% | 98% | 77% |
| 10%, some ice | 1,120 | 87 | 42 | 100% | 100% | 96% | 59% |
| 17% windy | 1,309 | 225 | 61 | 100% | 100% | 100% | 89% |
| 17%, some ice | 1,087 | 149 | 57 | 100% | 100% | 99% | 81% |

**NBM, three stations left in its one judging winter**

| Weather | Station-days | Windy days | Storms | Reaches 40 | Ready | PASS if clearly good | PASS if modestly good |
|---|---:|---:|---:|---:|---:|---:|---:|
| 5% windy | 461 | 24 | 11 | 4% | 0% | 0% | 0% |
| 10% windy | 461 | 47 | 17 | 70% | 51% | 49% | 40% |
| 10%, some ice | 421 | 34 | 15 | 26% | 7% | 7% | 6% |
| 17% windy | 461 | 79 | 20 | 100% | 100% | 99% | 86% |
| 17%, some ice | 415 | 60 | 20 | 95% | 92% | 90% | 78% |

**NBM depends on how often it is windy.** Near 17% it will probably get an answer. At 10% it is a coin flip without ice and unlikely with it. At 5% it has no real chance. An earlier version of this page said NBM on three stations "very likely ends without an answer". That was too strong: with two stations left in its judging winter it was ready 90% of the time at 17% windy, 46% with ice, and close to never at 10% or below.

These assume Copper Mountain drops out of 2025-26, Berthoud drops out of 2024-25, and every other station has enough data in every winter.

**Passing by luck.** A source no better than "same as today" passed 5 to 7 times in 100 for HRRR and up to 8 for NBM, and at least one of the two passed up to about 1 time in 7. The verifier's figures for the first layout were 7 to 10 and about 1 in 6. Quote the higher ones.

## Winters

| | Fit | Judge |
|---|---|---|
| HRRR | 2021-22 and 2022-23 together | 2023-24, 2024-25 and 2025-26 together |
| NBM | 2024-25 | 2025-26 |

Each winter runs from 1 November to 30 April (182 lift days in 2023-24, else 181). HRRR needs 10 windy days in at least two of its three judging winters. Each is also printed alone and decides nothing.

**HRRR version.** NOAA dates version 4 to 2020-12-02 and calls it the last HRRR upgrade. Its change log shows nothing later. It was patched, though: a new computer in June 2022, new satellite inputs, and Great Lakes and smoke fixes. No patch note mentions wind or gusts. Seven patch versions have no note, so this is what NOAA documents, not proof.

## Stations

| Station | Position used | Ground against listed height | Distance to the grid cell's edge, HRRR / NBM | Status |
|---|---|---:|---|---|
| Wolf Creek, KCPW | 37.4930, -106.8011 (map pin) | -2.8 m | 258 m / 372 m | in |
| Copper Mountain, KCCU | 39.4750, -106.1525 | -11.5 m | 1,119 m / 273 m | in; probably too little data in 2025-26 |
| Berthoud Pass, K0CO | 39.7954, -105.7639 (terrain search) | -13.0 m | 549 m / 486 m | in; no February to April 2025 data |
| Dakota Hill, KC99 | 39.8689, -105.5533 | -4.3 m | 622 m / 902 m | in; a foothill summit, not a ski ridge |
| Monarch Pass, KMYP | none | -43.9 m | 628 m / 733 m at the written position | held out; readings not loaded |

**The terrain search.** The method was committed before it was run (`scripts/wind/terrain_search.py`). A station returns if ground within 500 m is within 15 m of its listed height, all of that ground is in one grid cell per model, and some of it is within 100 m of the place the page names. Berthoud had 42 matching points of 1,961, 39 of them at the summit. Monarch had none. This rule loosened the height rule after its result was known, and the one-cell part could not have failed, because the circles were already known to sit inside one cell. No forecast or reading was involved.

The same search at the other three is information only. It shows the exact spot matters for HRRR at Wolf Creek and for NBM at Copper Mountain.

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
- **No dry pull and no layout step.** Reading one forecast row at any listed, held-out or excluded station starts the freeze. The Breckenridge check and the positions step are safe.
- **Wolf Creek and Berthoud have new positions,** so set the config from the prereg and print the new grid points with the positions step.
- **Monarch readings** are not loaded.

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

- **Run 51516589462 (12-24):** row, wind and gust counts per station and year.
- **Run 51632981602 (12-24), a dry run of the pull:** the lowest, mean and highest forecast gust per model and month, all five stations pooled, from four runs (11.9 to 58.4 km/h). Also each station's grid points and HRRR's ground height there, and a match check at Breckenridge. No reading. It read Wolf Creek at the old position. I judge it harmless: no reading sits beside it and no threshold changed after it. The position changed because of its height, not because of those forecasts.
- **Run 52454763704 (12-29), a layout check:** one HRRR run in each of four winters at four stations, and the Breckenridge match check, which includes winter 2025-26. Counts and matches only.
- **Run 45230058614 (11-23):** row and gust-row counts for Wolf Creek and Copper Mountain, October 2023 to April 2024, which is now an HRRR judging winter. No values.
- **Run 51416503671 (12-23):** station positions.
- **Runs 45179973699, 45547628527 and 47703620641 (11-23, 11-25, 12-06):** the latest reading at Wolf Creek and Copper Mountain at that moment. This winter is not in the test.
- **Runs 52456187182, 52466828783 and 52467143674 (12-29):** ground heights, patch notes and map positions.

### Note of 2026-12-29, before the first pull

The rules file says "Only row counts per station and year, station metadata and made-up data were looked at." **That is not strictly true, and its `disclosures` list is not complete.** This note corrects both. The rules file stays as it is, so its hash does not change. Checked against the job logs on 2026-12-29:

- **Run 51404222827 (12-23, dry run of the history load)** printed single readings, mean and gust, at Copper Mountain and Berthoud Pass: about the first three hours of 1 October 2023 and of 1 October 2024, UTC. That is the evening of 30 September in Colorado, a month before any winter in the test starts and outside every lift day. The author of these rules saw them on 2026-12-29 while checking this note, after the rules were final.
- **Run 45185908295 (11-23, history probe)** printed how many reports, wind values and gusts Wolf Creek and Copper Mountain had in one January week (10 to 17 January) of 2024, 2025 and 2026. Counts only. All three weeks are in winters HRRR is judged on; 2025 is in NBM's fit winter and 2026 in its judging winter.
- **Run 45187278734 (11-23, history probe)** printed the same kind of count from another archive, for the January 2025 week, at the same two stations.
- **Runs 45185379879 and 45185908295 (11-23)** also asked the Weather Service feed for 10 to 12 January 2024, 2025 and 2026 at Wolf Creek. It returned nothing, so those lines are all zeros and say nothing about wind. They gave counts for 20 to 23 November 2026.
- **History loads and their reports** printed yearly row, wind and gust counts like the ones already listed: 45191015482 (11-23), 51404222827, 51430048673 and 51430473885 (12-23), 51479595185 (12-24).
- **Runs 51420693987 and 51416319277 (12-23, summit station probes)** printed the highest wind and gust at Wolf Creek and Copper Mountain over up to a week of December 2026. This winter is not in the test. The author of these rules saw those values on 2026-12-29 while checking the logs, after the rules were final. Any live-season 2026-27 rules must disclose this too, because Wolf Creek may be in that test.

No Monarch Pass reading appears in any of these logs.

**Why this does not start the freeze.** All of these runs came before the rules file was first written later on 24 December, and the freeze rule was written on 29 December. The freeze rule looks forward. Nothing here is a wind value from a fit or judging winter, a count of windy or valid days, or a forecast. The January counts come closest: they show how often a gust was reported in three single weeks, not how strong it was. The yearly counts helped choose which stations to propose and to leave out, as the rules file says. Nothing else here shaped a rule.

One gap in the wording, said openly: the rule exempts "the reads listed in disclosures", and these are not listed there. That changes nothing in practice, because no rule has changed since the verifier passed the file and none will.

### Second note of 2026-12-29, before the first pull: how the scorer reads the rules

Written by the forecasting agent after reviewing the scorer at 04788798, on made-up data only, and brought level the same day with its later changes up to 80d047f0. The rules file does not change. Where this note and the rules file differ, the rules file wins.

**Which verdict counts after a rerun.** A rerun is only to correct a documented error in code or data, with a written reason and the independent verifier's confirmation before it. The latest finished run then gives the verdict, whether it helps or hurts a source. A run is finished once its verdicts are written. They are written before the diagnostics, so a diagnostic that crashes changes nothing. Every earlier run, and its verdict if it reached one, is shown beside the latest.

**A rerun request sets the old verdicts aside at once.** From the moment it is made, with its reason and the verifier's reference, no verdict counts, even if that attempt ends before it is on record. The old verdicts never come back by themselves, only by a rerun that finishes. That holds for a mistaken request too: a rerun on the same code and data gives the same verdicts again. A rerun that is on record and then stops can also be closed as UNRESOLVED, as below. The set-aside verdicts stay on show with the reason, so an unwelcome result cannot quietly disappear.

**What a stop means.** Some faults stop the run instead of giving a verdict, such as a fitted multiplier under 0.5 or over 3. A stop hits both sources, because one run judges both.

- **Before the run is on record:** nothing has been scored. It uses nothing up and needs no record of its own. If counts has already run, the official run is still owed.
- **After it is on record, before its verdicts are written:** the stop is recorded with its reason. A job that was killed shows as "started, never finished, reason unknown". There are two ways on. If an error is found and confirmed, it is corrected and the run is made again under the rerun rule. If none is found, the run is closed as stopped (`close-stopped`), with a written reason and the verifier's reference: both sources are recorded as UNRESOLVED and their judging winters are used up.
- **Until one of the two is done, there is no verdict that counts,** also when an earlier run did finish: that run was being replaced because of a confirmed error.
- **Counts that stopped or never finished,** with no official run on record: fix a documented error and run counts again, or, if no error is found, close it the same way. That records both sources as UNRESOLVED and uses up the winters.
- A run whose verdicts are written cannot be closed as stopped.

**The seven readings, as confirmed:**

1. **Gust look-back:** exactly 30 days, the moment 30 days earlier included. It sees only data from 31 days before the winter's first day, so for the last three days of October, used only for "same as today", it can be up to about three days shorter.
2. **At least two stations:** a station counts if it has at least one used row.
3. **Calls matched to events:** this table uses the fit's cut and its rule for ties, but not the 0.5 to 3 limits. Those apply only to the multiplier fitted on the fit winters. The scorer first applied them here too, which could have erased a verdict; that has been corrected.
4. **Days lost:** no report in lift hours; a windy report but under 6 valid hours; under 6 valid hours otherwise. Ice losses count lift-hour reports, station-hours and lift days, for each rule by itself and for all three together. Printed only.
5. **Storms:** counts prints them for each station by itself and for all stations that are in that winter together. The storm rule that decides uses the used rows of the judging winters.
6. **Diagnostics:** leaving a station out keeps the multiplier. Forecast against observed gust is the median, by station and lead, of the forecast before any multiplier over the day's highest lift-hour gust, leaving out reports marked by ice and gusts below their own mean. The block that "helps most" is the one whose removal lowers the difference most. None of these decides anything.
7. **Rerun:** the scorer asks for the written reason and the verifier's reference as text. It cannot check the reference itself; a person must.

Only reading 3, as first built, could realistically have changed a verdict.

**The last six hours of 30 April must be read.** Files are kept by UTC month, so 18:00 to midnight Colorado time on 30 April sits in the May file. The rules use those hours in two places: the share of reports that carry a gust ("over all hours from first to last valid day"), and the ice rules, whose runs are found "over all hours of the day, before lift hours are cut". An ice run that starts late in the lift day can need the evening to reach its 3 or 6 hours.

So the rules as written require the May file, for each winter. Counts and the official run must refuse if a pool station's May is not marked as loaded, or is marked as holding rows that cannot be read, as for every other month. A May that is loaded and empty is a gap at the station, not a reason to refuse. Nothing of May after 30 April Colorado time is used.

Leaving those hours out could change two things: one lift day per station and winter, because 30 April could keep reports that the ice rules remove, and the 10% gust share, by about 0.1% of a winter's reports, which could put a station sitting right on that line in or out of the whole winter. Either could move a verdict only if a count, a share or a range sat right on its line, so it is very unlikely but not impossible. An earlier draft of this note said no lift day is touched. That was wrong; data-engineer found it on made-up reports.

**When a month of observations counts as loaded.** Each station-month needs its done marker. A marker that says where its month ends covers the whole month. An older marker without that counts only if it was written after its month had ended, which is the loader's own rule. Counts refuses, before it makes any record, if a month marked as holding rows has none that can be read. For that check it reads station names and months only.

**Checking the markers before the freeze** (`pre-layout`) does not start the freeze. It is not counts, opens no observation or forecast file, tallies nothing about wind, and prints only present, missing or not usable. The marker files themselves also hold monthly counts of hours with a gust, so nobody should open or print them by hand before the freeze.

**Reloading a month that cannot be read, after the freeze,** needs no amendment. It repairs the data and changes no rule. It must be the same source, station and loader, for the whole month, because the month cannot be read and not because of what it shows. A dated note says which month, why and when. Once counts or the official run has used that month, a reload is a data correction: a documented error and the verifier's confirmation come first, then counts or the official run is made again. Nothing else about the pool, the winters or the other months changes with it.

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
| 1 | Reader and scorer with `counts`, `self-test` and `judge` modes, tested on made-up data only | data-engineer, Sonnet |
| 2 | Check the build and the self-test output | verifier, Opus |
| 3 | Station pull. The rules freeze here | data-engineer, Sonnet |
| 4 | `counts`, which commits the look, then the one official run | forecasting, Opus |
| 5 | Check the result | verifier, Opus |

Sources: [state station list](https://codot.gov/programs/aeronautics/mtnawos), [Wolf Creek page](https://codot.gov/programs/aeronautics/mtnawos/CPW), [Lobo Overlook](https://www.fs.usda.gov/r02/riogrande/recreation/lobo-overlook), [HRRR at EMC](https://vlab.noaa.gov/web/emc/hrrr), [NCEP change log](https://www.nco.ncep.noaa.gov/pmb/changes/), [HRRR patch notes](https://www.nco.ncep.noaa.gov/pmb/codes/nwprod/hrrr.v4.1.22/), [Mines Peak summit](https://listsofjohn.com/peak/1320), [NBM 5.0 notice](https://www.weather.gov/media/notification/pdf_2026/scn26-24_Updated_NBM_V5.0_aac.pdf). Heights and patch notes: Actions run 52456187182. Terrain search: 52467143674. Tram position: OpenStreetMap contributors.
