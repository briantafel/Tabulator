# Pre-registration: Test B (warm cap, leads 4-6) and Test C (NBM's snow line in more ranges)

Written 2026-12-22 by the forecasting agent, before any code for these tests exists and before any result. It fixes section 4 of
`claude/plan-rain-snow-fix-2026-12-22.md` (Project doc, approved by Brian 2026-12-22). Points the design left open or that contradict
each other are settled in "Readings of the design" below. The script docstrings must point here and must not restate the gates differently.

**Already seen when this was written:** the 12-08 veto run (48199013693), the 12-07 snow-level run (47845710959) and the 11-22 board run
of the warm cap (below). No number for the warm cap against mountain stations at leads 4-6, and no phase score for any range in Test C.

## Common rules

- Public sources only. The script refuses a paid source and the workflow greps its output.
- Truth and pairing exactly as `scripts/verify/sheet_warm_check.py`: strict pairs (within 25 km, within 300 m of mid), pillow depth gain;
  a wet day with no rise is 0 snow only at a station day-mean of 1 C or warmer, otherwise dropped. Missing is dropped, never zero.
- Warm = observed temperature at mid of -1 C or warmer. Cold = below. Never split by observed phase.
- Main threshold 10 cm. 2.5 cm and 5 cm are reported and never gated.
- Ranges are 90%, 1,000 draws of whole date blocks shared by both arms, seed 20261222. On each side take the wider of 7-day blocks
  widened as in `scripts/issued/score.py` (`interval`, `widest`) and plain 3-day blocks.
- One run per test. No second run with other thresholds, regions or labels. A run that crashes before printing any score may be repeated.
- Verdicts: PASS, FAIL, UNRESOLVED, NOT ENOUGH DATA. The last two are never read as a pass.
- Inputs are pinned: `public/slr.json` and `public/blend.json` as at commit b12982f28a4e8eb00815b90b0bb59a38f29d883a.

## Test B: warm cap at leads 4-6

**Board cross-check, done before the run.** Leads 4-7, boards, winter 2025-26, plain line -> capped; from the log of promote-temps run
45107963417 (2026-11-23 03:46Z), which printed the report of verify run 45102422619:

| threshold | events | CSI | frequency bias | 90% range of the gain |
|---|---|---|---|---|
| 10 cm | 1762 | 0.205 -> 0.206 | 0.97 -> 0.75 | -0.009 to +0.010 |
| 15 cm | 991 | 0.189 -> 0.191 | 0.92 -> 0.68 | -0.011 to +0.015 |
| 30 cm | 155 | 0.112 -> 0.138 | 1.57 -> 1.03 | -0.000 to +0.044 |

None is wholly below 0, so the cross-check does not fail Test B and the run goes ahead. Also on record: the 2.5 cm line is wholly below 0
(0.359 -> 0.353, -0.012 to -0.001), which is why the cap was not promoted on 11-22, and warm-window volume went 1.37 -> 0.89. The design
chose not to use the 2.5 cm line. A PASS here therefore never means "better on light snow", and the report must print this table beside it.

- **Arms, same resort-days.** Baseline = today's rule at leads 4-6 plus the NBM veto at the 17 resorts `nbmLineResorts()` returns (a day
  with no NBM line keeps the 2 C rule and stays in). Candidate = the same with the ratio lowered to `R(t)`. Nothing else differs.
- **Judged winter:** 2025-26 (valid days 2025-11-01 to 2026-04-30). 2024-25 is not judged (the cap was fitted on it).
  This season is printed beside it, not gated.
- **Population:** every app resort with a strict pillow pair, leads 4, 5 and 6 pooled. The Cascades, Coast and Tahoe are also printed alone.
- **ENOUGH DATA (all three), else NOT ENOUGH DATA:** at least 100 distinct warm resort-days observed at 10 cm or more; those on at least
  30 dates; at least 30 distinct resort-days where the arms disagree at 10 cm at any of the three leads.
- **FAIL if any of:** the all-days CSI range at 10 cm is wholly below 0; the warm-day hit rate at 10 cm falls by more than 0.05; the
  all-days hit rate falls by more than 0.02; the all-days false alarm ratio at 10 cm is not lower.
- **PASS needs all of:** none of the FAIL conditions; all-days CSI at 10 cm not lower and the low end of its range above -0.01; warm-day
  volume ratio closer to 1 (smaller |ln ratio|); the low end of the all-days CSI range at 20 cm above -0.02.
- **UNRESOLVED:** anything else.
- Printed, never gated: lead 4 alone, leads 5-6 alone (see reading 4), 2.5 and 5 cm, frequency bias at 10 and 20 cm, volume by stratum,
  Brier 0/1.

## Test C: NBM's line in more ranges

Ranges, membership from `RANGES` in `src/lib/outlook.js`: the Northeast (14), the BC Interior (10), the Canadian Rockies (4), the Wasatch (7),
the central (7), southern (3) and northern Rockies (5), the Eastern Sierra (1). The Cascades, Coast and Tahoe are done and are not rescored.

### Stage 1: station count, no scores

- Counts only: RAIN and SNOW station-days per range on warm-storm dates, winters 2024-25 and 2025-26. A warm-storm date is one on which at
  least one of the range's stations observed RAIN or MIXED. This season is counted separately and does not count toward the bar.
- Beside them, also counts: MIXED and unconfirmed days, stations and heights by network, and how many scored station-days have both our
  line and NBM's available. The stage must not compare any line with any observation.
- **Under 40 RAIN or 40 SNOW station-days, or under 10 warm-storm dates: NOT ENOUGH DATA, that range stops.**
- One run counts every range.

### Stage 2: phase at the station's own height, lead 1

- `scripts/verify/snow_level_check.py` method and gate, unchanged: our line against NBM's (12z cycle of the day before), on warm-storm
  dates, the two past winters. Truth in the Northeast is snow boards and ECCC manual snowfall.
- **PASS ("use NBM's line") needs all of:** at least 40 RAIN, 40 SNOW station-days and 10 dates among days that have both lines; NBM false
  alarm ratio at or below 0.15; NBM hit rate at or above 0.85; range of HSS(NBM) - HSS(ours) wholly above 0.
- **FAIL:** enough data and NBM misses either bar, or the HSS range is wholly below 0. **UNRESOLVED:** NBM meets both bars but the HSS range includes 0.
- Leads 2 and 3 are printed in the same run and not gated. A pass covers lead 1.
- The Northeast runs first, alone. Each later range runs once.

### Stage 3: the resort number, only where strict pairs exist

- The all-strata gate of 12-08 (`sheet_warm_check.py` docstring), unchanged, at least 40 observed 10 cm resort-days at lead 1.
  ACCEPT covers leads 1-3; "ACCEPT AT LEAD 1 ONLY" covers lead 1.
- The Northeast cannot reach stage 3. Its boards sit in valleys, so a stage 2 pass means "NBM's line is better at 100-600 m", never
  "our Stowe number is right".

### Snow boards (CoCoRaHS): how a board day is classified and matched

`snow_level_check.py` does not read boards today, so this is new and is fixed here.

- P = `precip_24h` (mm), S = `new_snow_24h` (cm), same station and same 24 h window; both must be present. Trace is stored as 0 and stays 0.
- Same rule as ECCC manual stations: P at least 5 mm; SNOW if S >= 0.6 x P, RAIN if S <= 0.1 x P, otherwise MIXED. P or S above 150 is a fault, dropped.
- The board day is the board's own window (usually about 7 am to 7 am), not midnight to midnight. Both lines are built from the four 6-hour
  blocks whose midpoints fall in the window; fewer than four blocks, or a block missing precipitation, means no line for that day.
- The window's date is the local date of its start. NBM cycle: 12z of the UTC date one day before that date. Ours: `previous_day1`.
- Mapped stations only (up to 5 per resort within 30 km). A station counts once, with its nearest resort.
- ECCC stations in the Eastern time zone use local standard time (UTC-5), as the western ones already do.

## Readings of the design (settled here, before any result)

1. **Resort-days are distinct days.** Leads 4, 5 and 6 of one day share one observation. The design quoted 415 warm events from the 12-08
   run; that figure counts each lead, so it is about 138 distinct days over two winters. Test B's bar of 100 counts a day once. This is stricter,
   and NOT ENOUGH DATA is a real possibility.
2. **20 cm.** The design says 20 cm is "never gated" and also lists it in PASS. The PASS list wins, because it is stricter.
3. **Strata.** Where the design gives no stratum, CSI and false alarms are all days (warm, cold and unknown temperature together).
4. **GFS at leads 5-6.** The past-winter GFS archive holds roughly 0.2-0.4 of day-1 water at leads 5-7 and blend-v1 doubles it; this
   season's GFS is sound. So past-winter amounts at leads 5-6 are not a clean copy of today's. Lead 4 alone is printed for that reason.
5. **Ranges.** The common rule (wider of 7-day and 3-day) also applies to stages 2 and 3, whose older code used plain 7-day blocks.
6. **Many ranges.** Eight ranges are tested one by one, so one lucky HSS result is plausible. The two absolute bars must hold as well.
7. **Missing history.** Resorts added in December may lack past-winter archive. They are listed as missing, never counted as dry or as passing.

## Amendment 1, 2026-12-22 (approved by Brian the same day; written before either change was run)

**Seen when this was written:** Test B run 51201004089, which stopped at its self-check and computed no capped arm, and the Test C
stage 1 counts (run 51201008446). The failed check read 11,535 rows, CSI 0.38 -> 0.43 and FAR 0.58 -> 0.51. No score of the capped
arm and no line-against-observation score for any Test C range.

1. **Test B self-check population.** Run 48199013693 scored every archived day up to the day it ran, not the two past winters only.
   The self-check now uses every archived day through 2026-12-08 (same 14 resorts, leads 4-6, days with an NBM line). It must have
   11,990 rows within 1% as well as reproducing the four numbers within 0.02. One repeat; if it misses again the test stops.
   The arms, the judged winter and the gates are unchanged.
2. **Test C snow boards (availability only).** Some resorts added on 12-06 have no past-winter NBM line, so a board whose nearest
   resort is one of them could never be scored. Each mapped board is now assigned to its nearest resort within 30 km that has both
   past-winter lines (ours and NBM's, lead 1). The set of boards is chosen as before. A board with no such resort is dropped. The
   report prints, by resort, what moved and what was lost. Eligibility looks only at whether a forecast line exists.
