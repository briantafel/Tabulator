# Canada water factors refit on ECCC truth: plan, frozen rule, result

Written 2026-12-30. **This page and its test-list entry were added after the first result.** The rule below was fixed before the first run, in `scripts/model/canada_water.py` on main (commit 3cb05bf, 2026-11-23).

## Question
Do Canada water factors refit on Environment Canada daily precipitation beat the v1 factors?

## Frozen rule
Refit on 2024-25 only (same shrink and clamp as blend.py). Judge on the 2025-26 test winter, per lead group (1-3, 4-7) and pooled 1-7. BETTER only if all three hold:
- a: the 90% range of CSI(refit) - CSI(v1) at >= 10 mm is above 0
- b: the volume ratio moves closer to 1
- c: no threshold's range lies below 0 (95th percentile >= 0 at 2.5, 10 and 20 mm)

Ranges are 7-day date-block bootstrap. Gauges undercatch snow, so volume ratios read wet.

## Result: not shown (refit is not better). v1 factors stay.
Leads 1-7, test winter:

| Read | Resorts | Forecast rows >= 10 mm observed | CSI >= 10 v1 -> refit | Volume v1 / refit |
|---|---|---|---|---|
| 2026-11-23, run 45234880808 | 2 | 448 | 0.48 -> 0.44 (-0.07 to -0.01) | 0.88 / 0.66 |
| 2026-12-30, run 52717953143 | 5 | 834 | 0.44 -> 0.41 (-0.06 to 0.00) | 1.02 / 0.76 |

The row counts are lead-day rows (one station-day appears once per lead, 1-7), so the independent station-days are about 64 and 119. Storms were not counted. The report's "events" column and its "events needed" figures count the same way.

Both reads fail all three rules in every lead group. The second read is not a fresh sample: it is the same test winter with three Quebec resorts added (the station height limit went from 300 m to 350 m on 2026-12-08).

The report still runs in every verify. A later reading does not reopen this result; a new test needs its own entry.
