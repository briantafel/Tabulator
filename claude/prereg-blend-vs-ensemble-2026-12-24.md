# Big storms: published blend or ensemble median? Test plan

Written 2026-12-24 (UTC) before the replay below was run. Asked for by Brian 2026-12-23. Investigation only: no weight, switch or published
number changes on the result.

**Already seen.** The verify report of run 51505147094: on 2025-26, leads 4-7, 20 mm/day, three corrected models CSI 0.27, corrected GEFS mean
0.25, raw GEFS mean 0.20, raw ECMWF mean 0.21. The ensemble MEDIAN, the two ensembles pooled, 40 mm and the "we disagree" days have not been scored.
Stratton 2026-12-28 prompted the question and is not in the sample.

## Arms (water, mm per day; the snow ratio is the same for every arm, so it cannot separate them)

- BLEND: `public/blend.json` weights and factors, ECMWF + GFS + GEM all present. BLEND1: same weights, factor 1.0 (what Vermont and New York get at leads 4-7).
- MED, MEAN, P75: ECMWF ENS (51) + GEFS (31) members, each model half the weight, percentiles as in `scripts/projections/build_dyn.py`. No correction, as the app shows them.
- Same resort-days for every arm. Lead = 24 h steps from run to day. The 00Z ensemble is about 8 h newer than the blend at the same lead; the ensemble one lead older is a sensitivity.

## Truth and sample

- West: strict mid-tier SNOTEL / BC pillow water gain. Washington left out, as in earlier work (gauge pairs there read far too low).
  Judged on 2025-26 and 2026-27 to date (factors were fitted on 2024-25; that winter is shown, never judged).
- Northeast: CoCoRaHS 24 h water at the board paired in `wpairs`, forecasts summed over the board's own window. Main set: height class slope or
  upper, within 25 km. All boards: reading only. BLEND1 only; the factor test of `prereg-northeast-factors-2026-12-23.md` is not touched.
- Known fault: past-winter GFS at leads 5-7 held only about a quarter to a third of its water. Lead 4 is clean, so it is reported on its own; so is this season.

## Scores and verdict

- POD, FAR, CSI, frequency bias, Brier (0/1 call; member share for the ensemble) at 10, 20, 40 mm; forecast / observed water. Also CSI with each arm cut
  where it calls exactly as many events as happened, which removes dry or wet bias and leaves skill.
- 90% ranges: 1,000 draws of whole date blocks, wider of 7-day and 3-day, seed 20261224.
- MAIN: CSI(BLEND) - CSI(MED), West, leads 4-7, 20 mm. BLEND BETTER if the range is wholly above 0, MEDIAN BETTER if wholly below, else NO DIFFERENCE SHOWN.
- STRATTON-LIKE: days where the blend is 25 mm or more and at least 2.5 times MED. Reported: observed / blend, observed / MED, which was closer, how often
  the blend's amount was reached. The blend is TOO WET THERE if the range of observed / blend is wholly below 0.8.
- NOT ENOUGH DATA for any cell with under 30 distinct event dates (Stratton-like: under 30 distinct dates).
- One run. A rerun only for a documented error.
