# Pre-written rule: should the 25 mm limit on wet-day factors also apply at leads 1-3?

Written 2026-12-27, pushed before the replay ran. Brian asked for the test on 2026-12-27. Test only, nothing live changes.

**What is known before the run.** Run 51864785887 printed a table "judged winters, leads 1-3" that contains this same limit. The person writing this rule has not opened that table, but it is on record, so this is not a blind test for the project as a whole. Read before writing: the lead-4 tables of that run (California: volume 1.14 to 1.11, 40 mm frequency bias 0.98 to 0.89, 40 mm CSI no change shown), and "days the blend is above every member, leads 1-3, blend 25 mm+: fell/blend 0.86". The value 25 mm is the live one. No other value is tried.

**Arms.** v1 = shipped at leads 1-3. L = raw + (v1 - raw) x 25 / raw when raw > 25 mm, else v1; raw = the unfactored blend (scripts/blend/lib.js). Cypress and Whistler keep factor 1.0. P (placebo) = v1 multiplied by one constant on days v1 is 10 mm or more, the constant chosen so P's total water equals L's.

**Days.** West, SNOTEL, strict pairs, mid tier, water, leads 1-3, forecasts issued to 2026-12-24. Judged: winter 2025-26 and this season. 2024-25 fitted the factors: shown, not judged. Ranges are 90%, whole-date blocks, the wider of 7-day and 3-day. "Acted" days: raw > 25 mm and L differs from v1 by 1 mm or more. This is chosen by the rule's own trigger, not by the number we printed.

**PASS needs every line. Leads are pooled unless a line says "each lead".**

1. Sample: acted days on 30 or more distinct dates and 12 or more storms (a storm = acted dates no more than 2 days apart), and 20 or more dates at each lead. Fail here = NOT ENOUGH DATA.
2. Acted days: mean absolute miss smaller, range wholly good. Mean squared miss smaller (it does not reward low forecasts), at each lead too.
3. Acted days: abs ln(fell / forecast) smaller, at each lead too.
4. All days, volume: abs ln(forecast / fell) not larger; at no lead larger by more than 0.02.
5. All days, 10, 20 and 40 mm, each lead: CSI not down by more than 0.01, POD not down by more than 0.05, FAR not up by more than 0.01.
6. All days, 10, 20 and 40 mm, pooled: low end of the CSI change above -0.02, POD not down by more than 0.03.
7. All days, frequency bias at 10, 20 and 40 mm: abs ln bias not larger by more than 0.02 pooled, or 0.05 at any lead.
8. Right days: on all days, mean squared miss of L no larger than that of P. If shaving every wet day does as well, the limit is not the reason.
9. Not one storm or one winter: line 2's squared and absolute changes keep their sign in each judged winter alone and with any one storm left out.

FAIL if any of 2-9 is broken. A range too wide to clear line 6 is reported as "not shown", which is not a pass. No second run with another limit, threshold or set. Lines 5-7 at 10 and 20 mm can barely move, because the limit only touches days above 25 mm: 40 mm is the real test, and it is stated so that the easy cells are not counted as evidence.

Readings only: 60 and 80 mm, California and Nevada, 2024-25, days that measured 40 mm or more.
