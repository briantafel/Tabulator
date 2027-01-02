# Tests, week of 2027-01-02

What is recorded. Nothing here was scored for this report. Minimum samples are counted in storms, which means reading values, so they are not counted here.

Data feeds as checked on 2027-01-02.

| test | stage | last ran | next look | our estimate | goal |
|---|---|---|---|---|---|
| issued | testing | never | 2027-02-02 | can't estimate | goals not in this copy |
| midpoint | testing | never | 2027-04-14 | Late April 2027, if it passes | goals not in this copy |
| wet-snow | testing | never | 2027-05-01 | May 2027 for the limit, May 2028 for the ratio | goals not in this copy |
| ne-factors | live | never | 2027-05-01 | Live since December 2026 | goals not in this copy |
| ens-row | live | run 52467726401, 2026-12-29 | none set | Sierra live since January 2027 | goals not in this copy |
| ewg-1-f | waiting | never | 2027-05-01 | can't estimate | goals not in this copy |
| ewg-2 | design | never | 2027-01-10 | February 2027 at best: top half only, opt-in estimate | goals not in this copy |
| any-snow-2024 | stopped | run 52578987937, 2026-12-29 | none set | can't estimate | goals not in this copy |
| replay-2024 | stopped | never | none set | can't estimate | goals not in this copy |
| nbm-line | live | run 53326545891, 2027-01-02 | 2027-01-15 | Live since December 2026 | goals not in this copy |
| nbm-line-far | testing | run 53326572485, 2027-01-02 | 2027-01-15 | January 2027, if the review says keep | goals not in this copy |
| refit | testing | never | 2027-01-08 | can't estimate | goals not in this copy |
| wind-past | stopped | run 52545381813, 2026-12-29 | none set | can't estimate | goals not in this copy |
| wind-live | design | never | 2027-01-04 | can't estimate | goals not in this copy |
| wind-live-d2 | design | never | 2027-01-05 | can't estimate | goals not in this copy |
| wind-dev | testing | run 52627380031, 2026-12-29 | 2027-01-21 | can't estimate | goals not in this copy |
| ecmwf-9 | trial | never | none set | May 2027 or later | goals not in this copy |
| verify-redesign | design | never | none set | can't estimate | goals not in this copy |
| tahoe-map | parked | never | none set | can't estimate | goals not in this copy |
| tahoe-snow | parked | never | none set | can't estimate | goals not in this copy |
| cascades-map | parked | run 50930689747, 2026-12-22 | none set | can't estimate | goals not in this copy |
| sheet-warm | parked | 2026-12-07 (an earlier run; this entry itself has not run) | 2027-03-01 | can't estimate | goals not in this copy |
| downscale | waiting | never | none set | can't estimate | goals not in this copy |
| buoy | waiting | never | none set | After winter 2028-29 | goals not in this copy |
| blend-ens | stopped | run 51531972662, 2026-12-24 | none set | can't estimate | goals not in this copy |
| ewg-1 | stopped | run 52448870389, 2026-12-29 | none set | can't estimate | goals not in this copy |
| bigday | stopped | run 52130394408, 2026-12-27 | none set | can't estimate | goals not in this copy |
| test-b | stopped | run 51245322641, 2026-12-23 | none set | can't estimate | goals not in this copy |
| test-c-result | stopped | run 51249998041, 2026-12-23 | none set | can't estimate | goals not in this copy |
| sheet-warm-first | stopped | run 47868582474, 2026-12-07 | none set | can't estimate | goals not in this copy |
| neighbour | stopped | run 46726877990, 2026-12-01 | none set | can't estimate | goals not in this copy |
| storm-type | stopped | run 46645590396, 2026-12-01 | none set | can't estimate | goals not in this copy |
| event-model-first | stopped | run 46489374122, 2026-11-30 | none set | can't estimate | goals not in this copy |
| nbm-member | stopped | run 45450719859, 2026-11-24 | none set | can't estimate | goals not in this copy |
| om-day1 | stopped | run 45475246392, 2026-11-24 | none set | can't estimate | goals not in this copy |
| canada-wet | stopped | run 45537283332, 2026-11-25 | none set | can't estimate | goals not in this copy |
| event-model | ready | 2026-11-30 (an earlier run; this entry itself has not run) | none set | No date | goals not in this copy |
| test-c | live | run 51249998041, 2026-12-23 | none set | Switched on December 29, 2026, Wasatch only | goals not in this copy |
| hrrr-member | stopped | run 45066700832, 2026-11-22 | none set | can't estimate | goals not in this copy |
| canada-eccc | stopped | run 52717953143, 2026-12-30 | none set | can't estimate | goals not in this copy |
| whistler-roundhouse | stopped | run 52816328209, 2026-12-30 | none set | can't estimate | goals not in this copy |
| lone-model | stopped | run 52553885962, 2026-12-29 | none set | can't estimate | goals not in this copy |
| nbm-hrrr | stopped | run 52553885962, 2026-12-29 | none set | can't estimate | goals not in this copy |
| gem-parts | trial | never | 2027-02-15 | Winter 2027-28 | goals not in this copy |
| block-6h | trial | never | none set | May 2027, the Sierra maybe 2028 | goals not in this copy |
| last-three | trial | never | none set | May 2027 | goals not in this copy |
| gefs-member | trial | never | none set | May 2027 | goals not in this copy |

## issued: Our 3-day snow against the paid benchmark

- Last ran: never
- Found: Not read yet. Reading early would spoil it. (pointer: scripts/issued/prereg.json)
- Data: feeds arriving. So far: not counted. Needed: 40 independent events, 6 event blocks, 3 regions, no region over half; 80% of windows matched.
- Next: First look on the fixed date. (forecasting, Opus 5.6), 2027-02-02
- Could be used: can't estimate. Nothing to launch. It decides what we may claim. Second look April 14, 2027.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: Agree now what the result means for the paid subscription.

## midpoint: Midpoint when the blend stands far above

- Last ran: never
- Found: Not read yet. It may not reach its 30 dates in time. (pointer: scripts/issued/forward-prereg.json)
- Data: feeds arriving. So far: not counted. Needed: 30 triggered valid dates; 10 since the last material blend change; 80% of cases scorable.
- Next: One look on the fixed date. (forecasting, Opus 5.6), 2027-04-14
- Could be used: Late April 2027, if it passes. Basis: Fixed look date, then the verifier and your yes.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: If it passes: a "models disagree" note first, the number second.

## wet-snow: Wet-day snow ratio, and the 25 mm limit again

- Last ran: never
- Found: Not read yet. (pointer: prereg-wet-snow-2026-12-28.md)
- Data: feeds BEHIND. So far: not counted. Needed: A: 30 board-days and 12 storms West, 10 and 5 in CA+NV. B: acted days on 30 dates, 12 storms, 20 dates per lead.
- Next: First look on the fixed date. Report counts weekly so a shortfall shows early. (forecasting, Opus 5.6), 2027-05-01
- Could be used: May 2027 for the limit, May 2028 for the ratio. Basis: The error budget expects the limit to fail again.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## ne-factors: No correction in Vermont and New York, days 4-7

- Last ran: never
- Found: Live as a repair, not a proven gain. (pointer: prereg-northeast-factors-2026-12-23.md)
- Data: feeds arriving. So far: not counted. Needed: 30 dates with 10 mm or more on a primary board, 15 where the arms disagree.
- Next: First look on the fixed date. (forecasting, Opus 5.6), 2027-05-01
- Could be used: Live since December 2026. Basis: not stated
- Goal: goals not in this copy
- Make it better: Add government snow sites in both states.
- Put it to use: no suggestion yet Switch: forecast.northeastFactorOne = on in public/flags.json; turning it on needs Brian's yes.

## ens-row: Can the Beta label come off the odds row?

- Last ran: run 52467726401, 2026-12-29
- Found: Verifier check passed 2027-01-02. Sierra passed and holds under all three truths. Rockies passed the rule but fails with the app's own stations. Cascades and Wasatch failed. The Cascades live check could not be made: forecasts existed for 3 of the 4 resorts needed until Mount Hood joined 12-22. (pointer: run 52467726401 (2026-12-29), ECMWF held-out 2025-26: Sierra PASS, Rockies PASS, Cascades FAIL, Wasatch FAIL. A post hoc check (P1) cannot change a verdict)
- Data: feeds NOT CHECKED. So far: not counted. Needed: 5 storm cycles in 2025-26 per region; at least 20 live windows.
- Next: Beta is off for the whole-Sierra row only (Brian, 2027-01-02). It stays on the Rockies, Wasatch and Cascades. (nobody for the Sierra; the other regions need new evidence)
- Could be used: Sierra live since January 2027. Basis: not stated
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: Sierra: label removed, only when all nine scored resorts are in the row. Other regions: Beta.

## ewg-1-f: Height fix, second look this winter

- Last ran: never
- Found: Nothing yet. (pointer: scripts/elevwater/ewg-1.json)
- Data: feeds PARTLY CHECKED, not checked: NBM grids (no live collector for them). So far: not counted. Needed: same rules and minimums as ewg-1.
- Next: Cancel it when the long-record version is locked in. (forecasting, Opus 5.6), 2027-05-01
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## ewg-2: Height fix from long gauge records

- Last ran: never
- Found: Nothing scored yet. The verifier called the design sound but not ready to lock in. It trains on ten winters again, 2023-24 included, since Brian's yes of 2026-12-29. (pointer: Branch data/ewg-2-station-count)
- Data: feeds NOT CHECKED, not checked: historical station records. So far: not counted. Needed: see the draft's Minimums section; not final.
- Next: Final check, then your yes to lock it in and run the old-winters stage. (verifier, Opus 5.6), 2027-01-10
- Could be used: February 2027 at best: top half only, opt-in estimate. Basis: Needs the old-winters stage to pass and working turn-off rules. A real verdict comes in May 2027 at the earliest for the top, and May 2028 for the base.
- Goal: goals not in this copy
- Make it better: Pull the training records early, before it is locked in.
- Put it to use: Opt-in estimate above mid-mountain, plus the gauge fact line.

## any-snow-2024: Any snow, checked on early 2024

- Last ran: run 52578987937, 2026-12-29
- Found: No answer. The model scored 0.028 higher than our blend, but with 8 storms the range runs from 0.010 lower to 0.067 higher, so it could be no gain at all. It used 26 resorts: Kirkwood's and Telluride's gauges did not exist yet. (pointer: run 52578987937 (2026-12-29): NO ANSWER)
- Data: feeds NOT CHECKED. So far: not counted. Needed: 6 storms, 10 weeks, 20 resorts, 90% of station-days.
- Next: Done. It is never run again. (forecasting, Opus 5.6)
- Could be used: can't estimate. No answer is not a pass, so nothing goes live from it.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## replay-2024: Replay our blend on January to April 2024

- Last ran: never
- Found: Never run. The past model runs start only in February 2024: about 10 storm weeks at the tops, where 12 were needed. (pointer: claude/ideas-elevation-faster-2026-12-29.md (branch data/ewg-2-station-count))
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Dropped. The any-snow half is its own test now. (forecasting, Opus 5.6)
- Could be used: can't estimate. Dropped before it ran.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## nbm-line: NBM snow line in the sheet, days 1-3

- Last ran: run 53326545891, 2027-01-02
- Found: Live. In the 12-08 test its combined hit score at 10 cm on day 1 went from 0.50 to 0.56. (pointer: scripts/verify/nbm_line_check.py)
- Data: feeds arriving. So far: not counted. Needed: 21 days live AND 12 warm-day storms, whichever is later.
- Next: Too early on 2027-01-02 (14 of 21 warm scored dates, 10 of 12 warm-storm dates). Run once more about 2027-01-15: keep or revert. (forecasting, Opus 5.6), 2027-01-15
- Could be used: Live since December 2026. Basis: not stated
- Goal: goals not in this copy
- Make it better: Read the review on time.
- Put it to use: no suggestion yet Switch: forecast.nbmSnowLine = on in public/flags.json; turning it on needs Brian's yes.

## nbm-line-far: NBM snow line on days 0 and 4-6

- Last ran: run 53326572485, 2027-01-02
- Found: Too early on 2027-01-02, no score seen. As coded, lead 0 can never be scored: the last file of each day has no NBM line. (pointer: scripts/verify/nbm_line_check.py)
- Data: feeds arriving. So far: not counted. Needed: 21 scored dates, 12 warm-storm dates, 20 observed 10 cm resort-days at leads 4-6.
- Next: Brian rules on how lead 0 is scored, then run it once with the review about 2027-01-15. (forecasting, Opus 5.6), 2027-01-15
- Could be used: January 2027, if the review says keep. Basis: Also needs enough warm storms. If there are too few, it waits.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: The switch already exists and is off. Switch: forecast.snowLineFar = off in public/flags.json; turning it on needs Brian's yes.

## refit: Weekly refit of the blend weights

- Last ran: never
- Found: No gain shown so far. Days 4-7 are on hold because old US model data was faulty. (pointer: public/refit-report.json)
- Data: feeds arriving. So far: not counted. Needed: 14 official scored days (MIN_DAYS).
- Next: Monthly review against its gate. (forecasting, Opus 5.6), 2027-01-08
- Could be used: can't estimate. Runs until the gate says promote or revert.
- Goal: goals not in this copy
- Make it better: Resample whole storms, not single days.
- Put it to use: no suggestion yet Switch: forecast.blendRefit = off in public/flags.json; turning it on needs Brian's yes.

## wind-past: Wind gusts on past winters

- Last ran: run 52545381813, 2026-12-29
- Found: HRRR passed: one day ahead it caught 63 of 100 windy days, 36 of 100 warnings were false, and it clearly beat "same as today". NBM has no verdict: it warned too rarely and its lead could be luck. Four Colorado stations only. (pointer: run 52545381813 (2026-12-29): HRRR PASS (day 1, winters 2023-24 to 2025-26), NBM UNRESOLVED (days 1-3, winter 2025-26). Verifier confirmed. claude/results-wind-past-winter-2026-12-29.md)
- Data: feeds NOT CHECKED, not checked: one-off past-winter pull (no live feed). So far: not counted. Needed: 40 events, 8 storms, 2 stations; see sample_rules.
- Next: Done. HRRR may enter the live-season wind test. (forecasting, Opus 5.6)
- Could be used: can't estimate. It allows HRRR into the live-season test. It does not make the 45 mph rule ready: HRRR still misses 37 of 100 windy days.
- Goal: goals not in this copy
- Make it better: More ridge stations.
- Put it to use: A public source to replace paid wind.

## wind-live: Wind gusts this winter

- Last ran: never
- Found: Rules passed the independent check and are locked. Nothing counted. (pointer: claude/prereg-wind-live-2026-12-29.md)
- Data: feeds arriving. So far: not counted. Needed: Per group: 40 windy station-days, 8 storms, 6 windy weeks; 70% good days per station.
- Next: Counting starts 2027-01-04; first look from 2027-05-10. (data-engineer, Sonnet 5.6), 2027-01-04
- Could be used: can't estimate. Nothing in the app changes on a verdict.
- Goal: goals not in this copy
- Make it better: The weekly development track can bring up to two better candidates into the same May look.
- Put it to use: A PASS at the new summits makes HRRR the public day-1 gust source for later wind work.

## wind-live-d2: Corrected wind gusts at summits

- Last ran: never
- Found: Nothing scored. On made-up weather the test can hardly tell the two apart: all 15 stations are exposed, so the correction changes HRRR there by -11% to +5% (if HRRR's ground is level with or below each station, which was not read). Even a correct D2 passes about 16 times in 100 by 2028. (pointer: scripts/wind/live-d2-DRAFT.json)
- Data: feeds arriving. So far: not counted. Needed: as wind-live-season, per group.
- Next: Your call whether D2 takes one of the two places. If yes, one week run by hand from 2027-01-02, then lock. (forecasting, Opus 5.6, then verifier, Opus 5.6), 2027-01-05
- Could be used: can't estimate. Nothing in the app changes on a verdict.
- Goal: goals not in this copy
- Make it better: Give the place to an idea that changes from day to day, such as a later HRRR run.
- Put it to use: Would show the correction does no harm at summits.

## wind-dev: Making wind better every week

- Last ran: run 52627380031, 2026-12-29
- Found: First score, five past winters: correcting HRRR for height and exposure (D2) lifts the hit score from 0.33 to 0.40, mostly by cutting false warnings from 58 to 43 in 100. Few of these stations are sharp summits, and this winter is not checked yet. (pointer: run 52627380031 (2026-12-29), past winters only; checked by the verifier. claude/results-wind-dev-2026-12-29.md)
- Data: feeds arriving. So far: not counted. Needed: No minimum: open development, never a verdict. A candidate steps up only on five left-out past winters, plus a season so far that is not clearly worse (20 windy station-days or more).
- Next: Build the Iowa source for the fire-weather stations, then weekly runs on this winter's days. At 20 windy station-days, freeze D2's own rules so it joins the live test. (data-engineer, Sonnet 5.6, to build; ops, Sonnet 5.6, for the weekly runs; then forecasting, Opus 5.6), 2027-01-21
- Could be used: can't estimate. A candidate still needs its own test on later days.
- Goal: goals not in this copy
- Make it better: Exposure measured over a wider area, and a later HRRR run. Sharp summits are what it lacks: their free history goes back only 7 days.
- Put it to use: Finds the candidate that replaces plain HRRR.

## ecmwf-9: ECMWF 9 km instead of 25 km

- Last ran: never
- Found: Collected since December 22, not used. (pointer: design-trial-track-2026-12-29.md)
- Data: feeds arriving. So far: not counted. Needed: not stated.
- Next: Pull its history back to October 2025. (data-engineer, Sonnet 5.6)
- Could be used: May 2027 or later. Basis: Only one old winter exists, so proof needs new days.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: Fetching the history starts it.

## verify-redesign: Scoring rules for the new Verify

- Last ran: never
- Found: Draft only. (pointer: prereg-amendment-draft-2026-12-22.md)
- Data: feeds NOT CHECKED, not checked: plan is only in the Project; not read when this entry was made. So far: not counted. Needed: not stated.
- Next: Finish the draft. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: Include the trials from the start.
- Put it to use: no suggestion yet

## tahoe-map: Tahoe regional map

- Last ran: never
- Found: Enough stations were found, but it was never scored. (pointer: plan-tahoe-map-gate-2026-12-11.md)
- Data: feeds NOT CHECKED, not checked: NBM grid backfill. So far: not counted. Needed: 8 stations, 60 station-dates of 4 in, 12 storms, 3 stations per scene (census met them).
- Next: Pull the old NBM grids. (data-engineer, Sonnet 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## tahoe-snow: Tahoe new snow against the Snow Lab board

- Last ran: never
- Found: Never run. Access to the data was blocked. (pointer: plan-newsnow-truth-gate-2026-12-21.md)
- Data: feeds NOT CHECKED, not checked: CSSL data (access was blocked). So far: not counted. Needed: 30 cold board days of 10 cm in 10 storms (6 cold), over 2 winters.
- Next: Import the Snow Lab file. (data-engineer, Sonnet 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: PR #78 may hold the import.

## cascades-map: Cascades map at outside stations

- Last ran: run 50930689747, 2026-12-22
- Found: Not enough data. The Hood history is missing. (pointer: Census 50930689747)
- Data: feeds NOT CHECKED, not checked: Hood history. So far: not counted. Needed: 8 stations, 60 station-dates of 4 in, 30 storm blocks, 12 storms.
- Next: Find the Hood history. (data-engineer, Sonnet 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## sheet-warm: Do we call snow on warm days?

- Last ran: 2026-12-07 (an earlier run; this entry itself has not run)
- Found: Not run again. The first check found over-calling on warm days; the coast needs about 52 more warm dates, which that report put at one to two winters. (pointer: Run 47868582474)
- Data: feeds BEHIND. So far: not counted. Needed: Coast was about 52 warm dates short.
- Next: Stays its own open test until it has a result. It may be run inside the 6-hour trial. (forecasting, Opus 5.6), 2027-03-01
- Could be used: can't estimate. March 2027 is the proposed rerun date, likely too early for the coast.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## downscale: Fine terrain detail against gauges

- Last ran: never
- Found: Never scored. The code that pulls its data was never written. (pointer: PR #12)
- Data: feeds NOT CHECKED, not checked: extractor never written. So far: not counted. Needed: 150 observed station-days, 20 event weeks, 8 stations, 30 discordant pairs.
- Next: Save the map values now, so they can be scored later. (ops, Sonnet 5.6)
- Could be used: can't estimate. Its Wasatch stations give 10 to 12 deciding cases a season, and it needs 30.
- Goal: goals not in this copy
- Make it better: Add more ranges than the Wasatch.
- Put it to use: Turn on saving of map values. The branch needs updating first.

## buoy: Powder Buoy

- Last ran: never
- Found: Not read yet. (pointer: scripts/research/buoy-stats.js)
- Data: feeds PARTLY CHECKED, not checked: buoy readings (not archived by us). So far: not counted. Needed: 3 live winters.
- Next: Needs three live winters. (forecasting, Opus 5.6)
- Could be used: After winter 2028-29. Basis: Three winters from 2026-27.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## blend-ens: Blend or ensemble middle in big storms

- Last ran: run 51531972662, 2026-12-24
- Found: The blend stays. The ensemble middle ran too dry in big western storms. (pointer: claude/results-blend-vs-ensemble-2026-12-24.md (run 51531972662): BLEND BETTER)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## ewg-1: Height fix from the national blend

- Last ran: run 52448870389, 2026-12-29
- Found: Failed. It got the gap between high and low gauges closer to real, but made water below mid-mountain worse. The switch stays off. (pointer: run 52448870389 (2026-12-29): FAIL)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: None. Its lessons went into the long-record version. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## bigday: 25 mm limit on days 1-3, first try

- Last ran: run 52130394408, 2026-12-27
- Found: Failed. It lost real 40 mm days. (pointer: run 52130394408: FAIL)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. A second version is inside the wet-snow test. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## test-b: Warm cap on days 4-6

- Last ran: run 51245322641, 2026-12-23
- Found: Not enough data: 99 warm days of the 100 needed. The hit rate also fell, so one more day would not have saved it. (pointer: run 51245322641: NOT ENOUGH DATA, closed for 2025-26)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Closed for last winter. Needs a new plan to retry. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet Switch: forecast.warmCapFar = off in public/flags.json; turning it on needs Brian's yes.

## test-c-result: NBM snow line in more ranges (Test C)

- Last ran: run 51249998041, 2026-12-23
- Found: Wasatch passed stage 2 and stage 3; Northeast and BC Interior failed; the northern Rockies had too little data. (pointer: run 51247353098 stage 2 (2026-12-23): Wasatch PASS, Northeast FAIL, BC Interior FAIL, northern Rockies NOT ENOUGH DATA; run 51249998041 stage 3: Wasatch ACCEPT. The Wasatch switch decision is the open entry snow-line-wasatch-decision)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. The Wasatch decision is tracked separately. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: The northern Rockies were short of rain days. Add a winter.
- Put it to use: no suggestion yet Switch: forecast.snowLineWide = on in public/flags.json; turning it on needs Brian's yes.

## sheet-warm-first: Does the sheet over-call snow on warm days (2026-12-07)

- Last ran: run 47868582474, 2026-12-07
- Found: The sheet over-called snow on warm days in the Cascades and, barely, in Tahoe. Cypress also ran high but had too few warm days for a verdict. (pointer: run 47868582474 (claude/state-2026-12-07-sheet-warm-days.md): warm-day over-calling FAIL in the Cascades and, barely, in Tahoe; Cypress NOT ENOUGH DATA for the warm-specific verdict; Colorado control NOT ENOUGH DATA, Wasatch control FAIL too)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. Its rerun is tracked separately. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## neighbour: Per-mountain amounts from neighbors

- Last ran: run 46726877990, 2026-12-01
- Found: Failed. Neighbors added nothing beyond a mountain's own record. (pointer: run 46726877990 (2026-12-01): PASS-AMOUNT FAIL, PASS-PRIOR FAIL)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Retry only with stations within 5 km, once pairing is fixed. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## storm-type: Correct by storm direction

- Last ran: run 46645590396, 2026-12-01
- Found: Failed. It worked with the wind that happened, not with the wind that was forecast. (pointer: runs 46643829349 and 46645590396 (2026-12-01): FAIL-F at 10 mm, leads 1-3 (the direction from observed wind did not carry over to forecast wind))
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## event-model-first: Event model vs blend-v1

- Last ran: run 46489374122, 2026-11-30
- Found: In November method 2 passed its gate and method 1a failed. (pointer: run 46489374122 (2026-11-30): method 2 PASS, method 1a FAIL (the last gate block in the log is the real one). Its next step, a rerun on this season, is the open entry event-model-rerun)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. The rerun is tracked separately. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## nbm-member: NBM as an everyday fourth model

- Last ran: run 45450719859, 2026-11-24
- Found: Failed at 10 mm. Our blend beat NBM there last winter. (pointer: run 45450719859 (2026-11-24): NBM as a fourth member, leads 1-3, FAIL; NBM alone beats blend-v1, FAIL)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Done. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## om-day1: Timing of day-1 model runs

- Last ran: run 45475246392, 2026-11-24
- Found: The result is in the run log and needs a plain summary. (pointer: run 45475246392 (2026-11-24): NBM latest, NBM earliest and HRRR latest UNKNOWABLE; HRRR first REAL (the day-1 lead of the blend holds); Test B (archive equals API) FAIL)
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Match run ages in every comparison. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## canada-wet: Is the BC interior too wet?

- Last ran: run 45537283332, 2026-11-25
- Found: Not too wet last winter, but that rests on three resorts. The winter before was mixed. (pointer: run 45537283332 (2026-11-25): MIXED / NOT TOO WET (2024-25 MIXED; 2025-26 NOT TOO WET))
- Data: feeds NOT CHECKED. So far: not counted. Needed: -.
- Next: Add more pillows. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## event-model: Chance of any snow

- Last ran: 2026-11-30 (an earlier run; this entry itself has not run)
- Found: Passed in November on both old winters: a small gain at 2.5 mm on days 1-3, none at 10 mm. Two checks on 2026-12-29: no sign on the old winters (the luck check is not cleared), and no answer on early 2024. (pointer: Run 46489374122)
- Data: feeds arriving. So far: not counted. Needed: not stated.
- Next: Do NOT start event-model.yml: it has no date cut and would print and upload this season's live scores. Wait for the 2026-12-24, days 1-3 cut. (forecasting, Opus 5.6)
- Could be used: No date. Basis: Early 2024 gave no answer. It needs new storms, a new plan, the verifier and your yes.
- Goal: goals not in this copy
- Trial event-model-1: no sign. Do NOT start event-model.yml: it has no date cut and would print and upload this season's live scores. Wait for the 2026-12-24, days 1-3 cut.
- Make it better: Not ready as a printed percent: its level moved between winters.
- Put it to use: Trial 1. Helps "will it snow", not powder days.

## test-c: NBM snow line in more ranges

- Last ran: run 51249998041, 2026-12-23
- Found: The Wasatch passed every stage: a small gain, with the combined hit score at 10 cm going from 0.537 to 0.547 on day 1. The Northeast and BC Interior failed because the line sits too high there and would erase real snow. (pointer: Test C stage 3 ACCEPT (run 51249998041); approved by Brian 2026-12-29; forecast.snowLineWide turned on for the Wasatch, leads 1-3 (commit 017b9a36))
- Data: feeds NOT CHECKED. So far: not counted. Needed: nothing more to collect.
- Next: Check the first forecast built with it. Then write a rule for when to turn it off. (Claude, then forecasting, Opus 5.6)
- Could be used: Switched on December 29, 2026, Wasatch only. Basis: The first forecast built with it has not been checked yet.
- Goal: goals not in this copy
- Make it better: The Northern Rockies were 2 rain days short. Add a winter.
- Put it to use: Used at seven Wasatch resorts on days 1-3. One switch turns it off. Switch: forecast.snowLineWide = on in public/flags.json; turning it on needs Brian's yes.

## hrrr-member: HRRR as an everyday fourth model

- Last ran: run 45066700832, 2026-11-22
- Found: Failed at 10 mm. (pointer: run 45066700832 (2026-11-22): FAIL (lead 1 at 10 mm, v2 minus v1 5th percentile -0.004, needed above 0; at 2.5 mm -0.001, needed above -0.02))
- Data: feeds NOT CHECKED. So far: not counted. Needed: not stated.
- Next: Done. (forecasting, Opus 5.6)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## canada-eccc: Do refit Canada water factors do better?

- Last ran: run 52717953143, 2026-12-30
- Found: The new factors did worse, so the old ones stay. Entry added 2026-12-30, after the result. (pointer: runs 45234880808 (2026-11-23) and 52717953143 (2026-12-30): NOT SHOWN, refit not better at any lead group; v1 factors stay)
- Data: feeds NOT CHECKED. So far: not counted. Needed: not stated.
- Next: Nothing. A new test needs its own entry. (forecasting)
- Could be used: can't estimate
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## whistler-roundhouse: Whistler against its own mountain gauge

- Last ran: run 52816328209, 2026-12-30
- Found: At 10 mm, days 1-3, our water without the Canada factors scored lower than with them (0.53 against 0.58), because it calls fewer such days. No difference shown at 2.5 or 20 mm, or against NBM. One gauge, 355 m above the forecast point. (pointer: run 52816328209 (2026-12-30, code 671955de): x1.0 LOWER than the Canada factors at 10 mm, leads 1-3; NO DIFFERENCE SHOWN against NBM)
- Data: feeds NOT CHECKED. So far: not counted. Needed: each winter: 60 station-days, 20 of 10 mm or more, 8 storms.
- Next: Brian decides whether to design a proper test of the Whistler factor. Nothing changes until then. (forecasting, Opus 5.6)
- Could be used: can't estimate. One gauge above the forecast point cannot set a factor.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## lone-model: Middle of three when one model stands alone

- Last ran: run 52553885962, 2026-12-29
- Found: No sign on the old winters. It lost 13 of our 230 correct calls on 40 mm days. (pointer: trials.json, run 52553885962)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: Nothing to build. Retest only for a changed idea written down first. (forecasting, Opus 5.6)
- Could be used: can't estimate. No date. The 2024 replay is not its proof. It may be saved live, but not scored until wet-snow Test B has a result, 2027-05-01 at the earliest.
- Goal: goals not in this copy
- Make it better: Watch that it doesn't cut real 40 mm days.
- Put it to use: no suggestion yet

## nbm-hrrr: Add NBM and HRRR on big days only

- Last ran: run 52553885962, 2026-12-29
- Found: No sign when the model runs are the same age. With runs 7 hours newer, one winter of two leans its way. (pointer: trials.json, run 52553885962)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: No live comparison of these two as members. The open question is run age: how much a fresher run of our own three models gains. (forecasting, Opus 5.6)
- Could be used: can't estimate. Needs new days on the current NBM version.
- Goal: goals not in this copy
- Make it better: Compare model runs of the same age. Much of the old gain was just a newer run.
- Put it to use: no suggestion yet

## gem-parts: Canada's three models, scored apart

- Last ran: never
- Found: Collecting since December 28. (pointer: design-trial-track-2026-12-29.md)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: Wait for about 30 storm dates. (forecasting, Opus 5.6), 2027-02-15
- Could be used: Winter 2027-28. Basis: First lead about mid-February, proof next winter.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## block-6h: Rain or snow by 6-hour block

- Last ran: never
- Found: Nothing yet. On big California days, over a quarter of the water fell on rain or mixed days. (pointer: design-trial-track-2026-12-29.md)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: Join the station temperatures already saved, then run old winters. (data-engineer, Sonnet 5.6)
- Could be used: May 2027, the Sierra maybe 2028. Basis: First lead in late January. Few warm storms.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## last-three: Average our last three forecasts

- Last ran: never
- Found: Nothing yet. (pointer: design-trial-track-2026-12-29.md)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: Run on the two old winters. (forecasting, Opus 5.6)
- Could be used: May 2027. Basis: Needs days up to 2027-05-01. Uses older data, so it has to win clearly.
- Goal: goals not in this copy
- Make it better: Watch for big days being smoothed away.
- Put it to use: no suggestion yet

## gefs-member: US ensemble average as a fourth model

- Last ran: never
- Found: Known small gain: 0 to +0.02 in hit rate on last winter. (pointer: design-trial-track-2026-12-29.md)
- Data: feeds no trial run yet. So far: not counted. Needed: not stated.
- Next: Wait behind the first three trials. (forecasting, Opus 5.6)
- Could be used: May 2027. Basis: Needs days up to 2027-05-01. Last winter's result has already been seen.
- Goal: goals not in this copy
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## Ideas

<!-- ideas:begin -->
From `claude/ideas-ledger.json`. The weekly Claude step adds entries there (on a branch) and runs this script again.

### New this week

- replay-2024 (replay-2024, new): Rebuilds the forecast we ship on a part-winter we never pulled, then scores it once. Status: dropped. Outcome: Dropped before it ran. The height half is gone for good: the height ratios now learn from that winter. The any-snow half is the test any-snow-2024. That test was scored once on 2026-12-29: no answer (run 52578987937).. Expected gain: unknown. Effort: medium. Risk: One part-winter, six top stations, one of which may be lost. Owner: data-engineer, Sonnet 5.6. Next: None..
- fact-line (fact-line, use): Shows how much more water a high gauge catches than a lower one nearby. It changes no forecast. Status: open. Expected gain: unknown. Effort: small. Risk: Readers may take it as a forecast, or "the top" as the summit. Owner: data-engineer, Sonnet 5.6. Next: Run the fixed checks on each resort's gauge record..
- gefs-old (gefs-old, new): Tests the height ratio on 2020-21 to 2022-23 using the US ensemble instead of our blend. Status: parked. Expected gain: unknown. Effort: medium. Risk: A coarse model's errors are not our blend's errors. Owner: forecasting, Opus 5.6. Next: Parked. The 2024 replay it backed up was dropped on 2026-12-29. Consider only if ewg-2's old-winters stage passes and more support is wanted; its ratios would have to be trained on winters before 2020-21..
- lidar (lidar, new): Compares our base-to-top ratio with 50 m snow maps measured from aircraft, 2013 to 2019. Status: parked. Expected gain: unknown. Effort: medium. Risk: Melt at the base makes the ratio look too steep. Owner: forecasting, Opus 5.6. Next: Pick usable flights after the old-winters stage..
- synoptic (synoptic, use): Stations on the ski hill at several heights, such as Jackson, Alta and Crystal. Status: open. Expected gain: unknown. Effort: small. Risk: A few storms look like a pattern. Owner: You. Next: Start the trial and add the token to GitHub Secrets. Ask about history first: a second trial usually isn't given..

### What happened to last week's ideas

- none

### Open ideas and their age

- fact-line: 4 days old
- synoptic: 4 days old

### Rejected or dropped (do not propose again without a new fact)

- replay-2024 (replay-2024, new): Rebuilds the forecast we ship on a part-winter we never pulled, then scores it once. Status: dropped. Outcome: Dropped before it ran. The height half is gone for good: the height ratios now learn from that winter. The any-snow half is the test any-snow-2024. That test was scored once on 2026-12-29: no answer (run 52578987937).. Expected gain: unknown. Effort: medium. Risk: One part-winter, six top stations, one of which may be lost. Owner: data-engineer, Sonnet 5.6. Next: None..

<!-- ideas:end -->

## Waiting on Brian

- Accept weekly trial reports that show only the change from our live forecast?
- Ensemble-odds row: Sierra and Rockies passed, Cascades and Wasatch failed. What happens to the Beta label?
