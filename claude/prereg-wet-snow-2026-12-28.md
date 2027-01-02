# Pre-registration: snow ratio on wet days, and the 25 mm limit at leads 1-3

Written 2026-12-28 UTC (late 12-27 Eastern), before any observation for valid day 2026-12-29. Brian asked for the work on 2026-12-27 ("Do what you think will get us the most accurate outcome"). Tests only: nothing live changes, and a PASS is a proposal to Brian, not a release. Code: `scripts/diag/wet_forward.py`. Settings frozen in `scripts/diag/wet_forward_params.json`. **Amended 2026-12-28 after the verifier's check; the text below is the amended rule, and the last section lists every change.**

Not fitted to, or scored against, OpenSnow or Snow-Forecast. All paid rows are filtered out. What prompted it: a big Sierra forecast on 12-27 that stood far above two competitors. That is a reason to look, not evidence.

## What was seen first

- Run 52226436800 (branch diag/wet-snow-ratio-2026-12-28, rule pushed before the run, pairs sha 346bf97): **no wet-day ratio formula could be frozen.** 2024-25, our water 25 mm+, cold snow days: California + Nevada 16 board-days in 7 storms, the whole West 23 in 11. The rule needed 30 and 12. The fitted exponent was 0.07 (0.00 to 0.31) and 0.05 (0.00 to 0.24): both ranges touch 0, no correction. 2025-26 gave 0.
- The sign is not even steady. California + Nevada 2024-25, observed / slr-v3: 0.75 at 25-50 mm (12 board-days), 1.13 above 50 mm (5 board-days).
- Run 52130394408: the 25 mm limit at leads 1-3 **already FAILED** on 2025-26 and this season to 12-24 (34 dates, 17 storms). It trimmed a real bias but lost 40 mm hits, which we already call too rarely. Test B is a fresh test of the same rule on new dates only. The old and new days are never pooled. A second FAIL is the likelier result.

## Dates, both tests

- First valid day 2026-12-29. The storm of 12-29 to 01-01 is the first one and counts as one storm. A storm = dates no more than 2 days apart.
- **Exactly two looks, enforced in code.** Look 1: from 2027-05-01, valid days to 2027-04-24. Look 2: from 2028-05-01, valid days to 2028-04-24. Each may be run once, within 30 days of its date, and only when the data is current (next line).
- **Current data, checked before a look is recorded.** Only complete rows count: all three models at each of leads 1, 2 and 3, plus the snow reading, the water reading and all three temperatures for a board, or the water for a station. The check comes before the 25 mm filter and ignores days after the last valid day. Boards: the newest complete day is within 3 days of the last valid day, and at least 11 of the 22 frozen boards have one within 7 days. Stations: the newest reaches the last valid day, and at least 25 of 31 have one within 3 days. In the week to 24 April, 14 of the 22 boards qualified in 2025 and 14 in 2026; of the stations 28 and 29 (run 52259300058, days only). `count` and `look` print every station's newest complete day. A refused look leaves no record and can be run again within its 30 days. If it still cannot run, it is entered as missed and the tests wait for look 2.
- Every look is written to `scripts/diag/wet_forward_looks.json` before anything is scored. That file must be committed with the result: a run that is not committed cannot be blocked later. A look on record is refused. A test with a verdict on record is not scored again. A test under its minimum prints NOT ENOUGH DATA and no score, and waits for look 2.
- A look 1 that never ran must be entered by hand as missed, with the reason, before look 2 can run. A crash after the start stays on record as "started", and clearing it takes a dated note here.
- `count` may be run any day: it prints sample sizes and newest days only.
- **Resorts and stations are frozen by id** (`stations_a`, `stations_b`): the pairs in the archive on 2026-12-28 (run 52247830867, ids only, newest station day 2026-12-26). Test A: 33 resorts on 22 boards. Test B: 35 resorts on 31 stations, among them Fernie and SilverStar in British Columbia. A resort or station added later, or a resort moved to another station, is not scored. A frozen pair that stops reporting only loses rows.
- **No verdict from this storm alone.** Each test needs at least 12 storms, so at least 11 more after this one.

## Test A: is slr-v3 too fluffy on wet days?

There is no candidate formula, so this measures the error; it does not choose a fix.

- **Rows:** CoCoRaHS boards paired to our western resorts, snow and water over the same 24 h window, leads 1-3, one row per station, window and lead. Our water 25 mm+, measured water 2.5 mm+, snow above 0, forecast temperature at the board 0 C or colder, ratio 1-50.
- **Why our water picks the days:** measured water is the divisor of the ratio, so picking on it makes wet days look dense by itself.
- **Measure:** observed snow / (measured water x slr-v3). 1.00 is right; 0.75 means 12:1 should be 9:1.
- **Verdict:** TOO HIGH if the West's 90% range is wholly below 0.90 and California + Nevada is below 0.90. NOT TOO HIGH if the West's range is wholly above 0.90 and California + Nevada is 0.90 or more. Otherwise UNRESOLVED. The range is for the West only. California + Nevada is a point value with no range, from perhaps ten board-days, so it can be wrong by chance.
- **Minimum:** 30 board-days and 12 storms in the West, with 10 and 5 in California + Nevada. The past two winters gave 23 board-days in 11 storms and 13 in 7, so expect two winters.
- **Which line is tested:** every California, Nevada, Oregon and Washington board is judged against the promoted Sierra & Cascades line. In the live app five resorts there are missing from slr.json's region list and use the pooled line instead: Bear Valley, June Mountain, Mt. Hood Meadows, Timberline and Mt. Hood Skibowl. Near -2 C the two lines differ by about 2%. The other 15 of the 22 frozen boards (Rockies, Utah and New Mexico) are judged against the pooled line, as they are live. The West verdict therefore covers both lines together; only 7 boards test the Sierra line. The two groups are printed apart as a reading, with no range and no verdict.
- **After TOO HIGH:** a formula may be fitted on these days, and then needs its own test on later ones.
- **Settled depth is not truth here.** SNOTEL depth gain per water in the Sierra was 5 to 7 at every storm size in both past winters, about half of what boards read, because snow settles and the old pack sinks. It cannot tell 9:1 from 12:1. SNOTEL is used for water only (Test B).
- **Readings, no verdict:** the same at 40 and 50 mm; water fell / forecast; CSI and frequency bias of our snow at 15 and 30 cm.
- **Limits:** four volunteer boards stand for California and Nevada, and only three gave usable days so far; two of the four were current in late April of each past year. The data check does not ask for a set number of them. Gauges under-catch in wind, which makes observed ratios run high.
- **What the ratio means:** measured water is all precipitation, rain included, as in slr-v3's own fit. A day that starts as rain therefore reads as dense snow. That matches how the app uses the ratio (all our water x ratio), so TOO HIGH means our water-to-snow step gives too much snow. It does not by itself prove the snow was dense: any fix must first separate the two with the boards' own snow-water reading (new_snow_water_24h, archived, unused so far).
- **Independent days:** rows repeat a board-day at up to three leads. Minimums count board-days and storms, never rows, and ranges resample dates. slr-v3's "504 days" for the Sierra and Cascades are rows too: 38 board-days where all three models are present, counted in run 52226436800.

## Test B: the 25 mm limit at leads 1-3

- **Arms:** v1 = the frozen factors as live now. L = raw + (v1 - raw) x 25 / raw when raw is above 25 mm, else v1. raw = the unfactored blend. Cypress and Whistler keep factor 1.0, but neither is on the frozen list. Resorts that share a station count separately, as in the first test; ranges resample dates.
- **Rows:** the frozen resorts (western, without Washington; no Vermont or New York), strict mid-mountain SNOTEL or BC stations, daily SWE gain, archived Previous Runs, leads 1-3. "Acted" = raw above 25 mm and the arms at least 1 mm apart.
- **Minimum (line 1):** acted days on 30 dates and 12 storms, and 20 dates at each lead. Every lead must also have at least one measured day and one v1 forecast at 10, 20 and 40 mm. Otherwise NOT ENOUGH DATA, never FAIL.
- **PASS needs every line, as in the first test:**
  - 2. Acted days: mean absolute miss smaller, range wholly good; mean squared miss smaller, at each lead too.
  - 3. Acted days: abs ln(fell / forecast) smaller, at each lead too.
  - 4. All days: volume error not larger; at no lead by more than 0.02.
  - 5. 10, 20 and 40 mm, each lead: CSI not down more than 0.01, POD not down more than 0.05, FAR not up more than 0.01.
  - 6. The same, pooled: low end of the CSI change above -0.02, POD not down more than 0.03.
  - 7. The same: abs ln frequency bias not up more than 0.02 pooled, or 0.05 at any lead.
  - 8. All days: squared miss no larger than that of a flat shave with the same total water.
  - 9. Line 2 keeps its sign with any one storm left out. (The first test's winter-by-winter half is dropped: there may be one winter.)
- 10 and 20 mm can hardly move, because the limit acts above 25 mm. They are not evidence.
- **Readings:** fell / forecast at 25 and 40 mm+ for both arms.
- **Limits:** SWE reads low in warm storms. The archive's lead 3 GEM is not the mix the app shows on day 3, so this scores the rule, not the app's exact number.

## Changes and missing data

- If live factors, weights or slr-v3 change, both tests go on with the frozen copy and the report says the app has moved on.
- A row missing a model, a temperature or truth is dropped, never set to zero.
- Any change to this text or the code: a dated note here before the look, seen by the verifier. A rerun only for a documented error.
- Ranges are 90%, 2,000 draws of whole date blocks, the wider of 7-day and 3-day, seed 20261228.

## What to expect (the verifier's estimates, not computed here)

- Neither test is likely to reach its minimum by look 1, 2027-05-01.
- Test A would probably detect only an error of about 25% or more. UNRESOLVED would not show that 12:1 is right.

## Amendment, 2026-12-28

Made after the verifier checked commits 37d7be0f and 892aca46. No observation valid on 2026-12-29 or later existed, and no competitor number was used. The frozen weights, factors, slr-v3 numbers, thresholds and minimum counts are unchanged.

1. Looks: the code let a look run on any later day, with no cutoff and no block on scoring twice. Now two looks with fixed last valid days, recorded and enforced.
2. Resorts and stations: Test B left out only Washington, so Vermont rows got in, and new stations would have joined. Both lists are now frozen by id.
3. Test A could say NOT TOO HIGH with California + Nevada below 0.90. That is now UNRESOLVED. The text says which number has a range.
4. Said which five resorts use another line in the live app.
5. Test B with no 40 mm day at a lead now says NOT ENOUGH DATA. The same goes for 10 and 20 mm, and for a lead where v1 never forecast the amount.
6. Record corrected: "about 56 board-days" was 504 / 9 and never counted. The log shows 38.

## Second amendment, 2026-12-28

After the verifier's second check, on commit 42c8b465. Still before any observation valid on 2026-12-29 or later, and with no competitor number used. No verdict rule, threshold, minimum or list changed.

1. (Tightened again by the third amendment.) A look checked only that some mid-mountain station in one file was current, so it ran and recorded a verdict on boards that had stopped on 2027-03-10. Now the frozen boards and the frozen stations must both be current, and both files are read before the look is recorded.
2. `count` and `look` print how many frozen pairs were found and the newest day of each, and refuse if there are none.
3. The text said a Test A verdict is about the Sierra line. It covers both lines. The two groups are now printed apart as a reading.

## Third amendment, 2026-12-28

After the verifier's third check, on commit 44a7285e. Still before any observation valid on 2026-12-29 or later, and with no competitor number used. No verdict rule, threshold, minimum or list changed.

1. "Current" counted a day with a snow reading and any one model, so a look still ran when only GFS went on or when the boards' water readings had stopped. Now only complete rows count, from the same code that feeds the tests.
2. One current board was enough. Now 11 of 22 boards and 25 of 31 stations must be current. The numbers were set from the late April counts of 2025 and 2026.
3. Days after the last valid day could make old data look new. They are now ignored.

## Fourth amendment, 2027-01-02

Before any look, approved by Brian. No verdict rule, threshold, minimum, list or date changed.

1. A daily public scorecard (`scripts/scorecard/build.py`, `public/scorecard.json`) scores our issued water at leads 1-3 against strict stations from 2026-11-18 on. That includes stations and days of Test B from 2026-12-29. It is an exception to scoring nothing outside the two looks, for this scorecard only.
2. It shows our issued number (close to arm v1) and the public models: hit scores at 10 mm and the ratio of what we said to what fell, over all days. For the newest day it also lists what we said the evening before and what fell, per resort. It never computes arm L, a comparison of the two arms, or a score at 20, 25 or 40 mm. It reads no board, so Test A is untouched.
3. It is not a look and gives no verdict. No recipe change, and no change, stop, extension or re-setting of these tests, may be justified by it.
