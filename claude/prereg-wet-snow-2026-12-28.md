# Pre-registration: snow ratio on wet days, and the 25 mm limit at leads 1-3

Written 2026-12-28 UTC (late 12-27 Eastern), before any observation for valid day 2026-12-29. Brian asked for the work on 2026-12-27 ("Do what you think will get us the most accurate outcome"). Tests only: nothing live changes, and a PASS is a proposal to Brian, not a release. Code: `scripts/diag/wet_forward.py`. Settings frozen in `scripts/diag/wet_forward_params.json`.

Not fitted to, or scored against, OpenSnow or Snow-Forecast. All paid rows are filtered out. What prompted it: a big Sierra forecast on 12-27 that stood far above two competitors. That is a reason to look, not evidence.

## What was seen first

- Run 52226436800 (branch diag/wet-snow-ratio-2026-12-28, rule pushed before the run, pairs sha 346bf97): **no wet-day ratio formula could be frozen.** 2024-25, our water 25 mm+, cold snow days: California + Nevada 16 board-days in 7 storms, the whole West 23 in 11. The rule needed 30 and 12. The fitted exponent was 0.07 (0.00 to 0.31) and 0.05 (0.00 to 0.24): both ranges touch 0, no correction. 2025-26 gave 0.
- The sign is not even steady. California + Nevada 2024-25, observed / slr-v3: 0.75 at 25-50 mm (12 board-days), 1.13 above 50 mm (5 board-days).
- Run 52130394408: the 25 mm limit at leads 1-3 **already FAILED** on 2025-26 and this season to 12-24 (34 dates, 17 storms). It trimmed a real bias but lost 40 mm hits, which we already call too rarely. Test B is a fresh test of the same rule on new dates only. The old and new days are never pooled. A second FAIL is the likelier result.

## Dates, both tests

- First valid day 2026-12-29. The storm of 12-29 to 01-01 is the first one and counts as one storm. A storm = dates no more than 2 days apart.
- First look 2027-05-01. A test under its minimum then prints NOT ENOUGH DATA and no score, and is carried to one last look on 2028-05-01. A test scored at the first look is not scored again. No other look, threshold or region.
- `count` may be run any day: it prints sample sizes only.
- **No verdict from this storm alone.** Each test needs at least 12 storms, so at least 11 more after this one.

## Test A: is slr-v3 too fluffy on wet days?

There is no candidate formula, so this measures the error; it does not choose a fix.

- **Rows:** CoCoRaHS boards paired to our western resorts, snow and water over the same 24 h window, leads 1-3, one row per station, window and lead. Our water 25 mm+, measured water 2.5 mm+, snow above 0, forecast temperature at the board 0 C or colder, ratio 1-50.
- **Why our water picks the days:** measured water is the divisor of the ratio, so picking on it makes wet days look dense by itself.
- **Measure:** observed snow / (measured water x slr-v3). 1.00 is right; 0.75 means 12:1 should be 9:1.
- **Verdict:** TOO HIGH if the West's 90% range is wholly below 0.90 and California + Nevada alone is below 0.90. NOT TOO HIGH if the range is wholly above 0.90. Otherwise UNRESOLVED.
- **Minimum:** 30 board-days and 12 storms in the West, with 10 and 5 in California + Nevada. At 13 to 23 board-days a winter, expect two winters.
- **After TOO HIGH:** a formula may be fitted on these days, and then needs its own test on later ones.
- **Settled depth is not truth here.** SNOTEL depth gain per water in the Sierra was 5 to 7 at every storm size in both past winters, about half of what boards read, because snow settles and the old pack sinks. It cannot tell 9:1 from 12:1. SNOTEL is used for water only (Test B).
- **Readings, no verdict:** the same at 40 and 50 mm; water fell / forecast; CSI and frequency bias of our snow at 15 and 30 cm.
- **Limits:** three boards stand for California and Nevada, all volunteers. Gauges under-catch in wind, which makes observed ratios run high.
- **What the ratio means:** measured water is all precipitation, rain included, as in slr-v3's own fit. A day that starts as rain therefore reads as dense snow. That matches how the app uses the ratio (all our water x ratio), so TOO HIGH means our water-to-snow step gives too much snow. It does not by itself prove the snow was dense: any fix must first separate the two with the boards' own snow-water reading (new_snow_water_24h, archived, unused so far).
- **Independent days:** rows repeat a board-day at up to three leads. Minimums count board-days and storms, never rows, and ranges resample dates. slr-v3's "504 days" for the Sierra and Cascades are rows too: about 56 board-days.

## Test B: the 25 mm limit at leads 1-3

- **Arms:** v1 = the frozen factors as live now. L = raw + (v1 - raw) x 25 / raw when raw is above 25 mm, else v1. raw = the unfactored blend. Cypress and Whistler keep factor 1.0.
- **Rows:** western resorts without Washington, strict mid-mountain SNOTEL or BC stations, daily SWE gain, archived Previous Runs, leads 1-3. "Acted" = raw above 25 mm and the arms at least 1 mm apart.
- **Minimum (line 1):** acted days on 30 dates and 12 storms, and 20 dates at each lead. Fewer = NOT ENOUGH DATA.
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
