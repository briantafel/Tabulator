# Pre-registration: hindcast of the Looking ahead ensemble-odds row (2026-12-29)

Written and committed before any score of this event on past winters was computed or seen. Asked for by Brian ("go, and test calibration", relayed by the coordinating session). Code: `scripts/ensrow/`. Workflow: `.github/workflows/ensrow.yml`, by hand, two modes: `counts` (samples only, prints no skill) then `score`. Nothing in the app reads any output. A change after scores are seen is a dated amendment at the bottom, with its reason.

## 0. What was already seen (so this is not a clean room)
- Live scores of the row for 31 issues, 11-17 to 12-17 (state-2026-12-28-ensemble-beta-score.md): all four regions inconclusive, Rockies negative on both truths. The rules below were written knowing that.
- The daily verify report prints ECMWF, GEFS and AIFS skill at single resorts for 72 h liquid totals on 2025-26 (for example ECMWF at day 7: Sierra and Cascades 0.21, Rockies 0.18; day 10: 0.14, 0.12). So 2025-26 is held out from fitting, not unseen. This event (6 days, region mean, 30 cm) has not been scored on it.
- The snow ratio in `public/slr.json` was fitted on 2024-25 boards; its Sierra and Cascades line was accepted on 2025-26. It is used on both sides here, so it cannot favour the forecast.

## 1. Event
For a region and an issue date D (UTC date of the 00Z run): each member's new snow summed over the six resort-local days D+5 .. D+10, averaged over the region's resorts, is 30 cm or more. This is the row's window (62 published files checked: every morning build shows D+5 .. D+10; the few afternoon rebuilds show D+6 .. D+11 and are not used). In longrange.py's lead convention (local date of a 00Z run is the evening before) these are leads 6 to 11. Odds = share of members, exactly as `ensembleRow`.

**Snow, not liquid, is the primary.** The settling problem is in depth gain. The truth here is not depth gain: it is the pillow's water gain times our ratio, the app's own `dayNewSnowCm`, and settling does not change water. Forecast and truth use the same ratio line per resort (`slrLineFor`, then a + b*T clamped 5 to 25), so an error in the ratio largely cancels. What this therefore does NOT test is whether the ratio is right: it tests the water, the temperature and the odds. `dayNewSnowCm` in season.js uses the pooled line everywhere; here the resort's own line is used on both sides so the two match.

- Forecast side (dynamical.org members have water and temperature, no snowfall): per 6 h block, temperature = mean of block min and max moved from the model cell height to the resort's mid elevation at 6.5 C/km; snow share = the model's own percent frozen for GEFS where present, otherwise 1 at or below -1.5 C, 0 at or above +1.5 C, linear between; snow cm = mm x share x ratio / 10. This is `scripts/projections/build_dyn.py`, the existing dynamical.org version of the row's file. Blocks crossing local midnight are split pro rata.
- The live row uses Open-Meteo's hourly snowfall x ratio / 7. The hindcast mirrors the ratio but not Open-Meteo's own rain or snow split. That gap is measured in 7(c).
- Truth side: SNOTEL, per day: water gain (gauge if the pillow is missing) under 5 mm counts only if depth rose 1 cm or more; mean of high and low above +1 C is rain; else water x ratio(mean temperature). Gains over 150 mm are sensor faults and are missing.

## 2. Regions, resorts, missing data
Regions are `regionOf` over the 37 resorts with season data: the Sierra 9, the Cascades 7, the Wasatch 7, the Rockies 14 (list in `scripts/ensrow/hindcast.py`). Station per resort: the strict mid-tier SNOTEL pair of the newest verify run (within 25 km and 300 m). Resorts without one are not scorable.
- Missing is never zero. A resort-window counts only if all six days have truth and at least 90% of the model's members cover the whole window. Dropped otherwise.
- Forecast and truth are averaged over the same resorts in every window. A region-window needs at least 3 resorts and at least 60% of the region's scorable resorts.
- A region with fewer than 3 scorable resorts is NOT JUDGED (keeps Beta).
- Day alignment of SNOTEL (gain ends on its date) is what verify chooses from the data daily. The script checks it again against day-1 forecasts and stops if it disagrees.

## 3. Winters
Issues 1 November to 20 April (last day in April). Test: 2025-26, ECMWF IFS ENS, nothing fitted or chosen on it. 2024-25 is the only ECMWF winter to fit on.

## 4. Reference and measures
Climatology: same region, share of windows at or over the threshold whose first day is within 15 calendar days of this window's first day, in the OTHER past winters (SNOTEL from 2020-21; never this season). Needs 3 winters and 60 windows. Skill: BSS = 1 - sum (p-o)^2 / sum (c-o)^2. Reliability in three bins: 0-30, 30-60, 60-100%.

**Range.** Daily issues share five of six days, so single days may not be resampled. Circular blocks of 10 and of 20 consecutive issue dates, 4,000 draws each, 5th to 95th percentile; the wider end of the two is taken and its distance from the estimate multiplied by 1.25. Reason, from synthetic data only (177-day winter, base rate 0.36, five-winter climatology): with zero true skill the low end is above 0 in 24% of winters when single days are resampled, 12% with 6-day blocks, 5% with this rule. **Power is limited:** by the same simulation a true BSS of 0.15 passes about 1 winter in 3 and 0.30 about 7 in 10. A FAIL therefore means not shown, not shown to be useless. With four regions tried, up to one chance in five that some region passes with no skill.

**Storm cycle.** A run of days with region-mean new snow of 2.5 cm or more, with no gap longer than 2 days, totalling 30 cm or more, among days inside scored windows. This merges more than the live write-up's definition (one dry day), so it counts fewer; that count is printed beside it and decides nothing.

## 5. Pass rule, per region (all three)
1. At least 5 storm cycles in 2025-26.
2. Low end of the 90% range of BSS above 0 on 2025-26, ECMWF, raw odds.
3. Live check. Take the row as actually issued (projections.json, first morning build of each UTC date from 2026-11-17, `membersSlr` when every day has it) on the same resorts, against the same kind of truth, with all past winters as climatology. Let L be the span of its issue dates that have full truth. Compute the hindcast's BSS over every stretch of L consecutive issue dates in 2024-25 and 2025-26 (at least 80% present). **Consistent = live BSS at or above the 5th percentile of those stretches.** Above the 95th is flagged, not failed. Fewer than 20 live windows = cannot be checked = no pass. This check is weak (stretches of a few weeks swing widely) and is worded so: it can catch a broken feed, not prove a good one.

PASS = Beta can come off for that region (Brian decides). Anything else = Beta stays. No other result can change this.

## 6. Calibration
Forms are longrange.py's: spread, logit q = b logit p~; slope, logit q = a + b logit p~, with p~ = (np + 0.5)/(n + 1) and the same ridge. One fit for all four regions together (a region alone has too few storms in one winter). ECMWF is fitted on 2024-25 only.
Calibrated odds replace raw odds in the row (as a recommendation; not built here) only if ALL hold:
1. On 2025-26, ECMWF, four regions pooled, the gain BSS(calibrated) - BSS(raw) has the low end of its range (section 4 rule, dates resampled with all regions together) above 0.
2. The gain is below 0 in at most one region.
3. The same form on GEFS, leave one winter out over 2020-21 to 2025-26: pooled gain range above 0, and better in all but at most one winter (the existing rule).
Spread is tried first because one winter cannot teach a constant honestly. Slope is considered only if spread fails, and then needs the 2.5th percentile in place of the 5th in points 1 and 3 (second try). If both fail the row keeps raw odds. The Beta verdict is on raw odds, the row as shipped; if only calibrated odds would pass section 5, Beta stays and that is reported.

## 7. Exploratory (cannot change any verdict)
(a) GEFS alone in each of six winters; ECMWF 2024-25; on 2025-26 AIFS ENS alone, ECMWF+GEFS and ECMWF+GEFS+AIFS (each model equal weight, as the row does), each against ECMWF alone on the same windows. (b) BC and border-Rockies resorts with a strict pillow, as one group, at least 2 resorts, one other winter as reference. (c) This season: Open-Meteo's ECMWF members from the archive, dynamical.org's ECMWF on the same windows. (d) NOHRSC 24 h snowfall analysis at the same resorts, 2024-25 and 2025-26, one other winter as reference: measured new snow in cm, but mostly model background in mountains. SNODAS and CoCoRaHS are skipped: SNODAS needs a second water-to-snow step, boards sit in valleys. (e) 15 cm. (f) 24 mm of water in place of 30 cm, which takes ratio and rain-or-snow out. (g) The run one day older (days D+6 .. D+11), in case the row is built from an earlier run.

## 8. Reporting
Samples three ways: windows, distinct station-days, storm cycles. Known limits of the hindcast as evidence for the live row: other feed (7c), ECMWF model upgrades between winters, truth is an estimate from pillows, one held-out winter.

Built as its own hand-run workflow, not a step of verify.yml: `scripts/verify/**` and `verify.yml` are guarded paths that need Brian's own approval trailer, and this test needs nothing in them changed.

## Amendments
**A1, 2026-12-29, before any score.** Found by the counts run (52459923591) and the coverage run (52463739819), which print no skill:
- The archive has no SNOTEL high or low before 2024-25. The app's rule would then turn every older day's water into snow at 13.1 to 1 and call no rain, so the climatology would run high.
- The three Mount Hood resorts, Bear Valley and Santa Fe joined the live collector only in December, so the Cascades had no live truth at all and point 3 could not be checked there.
Fix: `scripts/ensrow/fill_awdb.mjs` reads just those readings from NRCS (highs, lows and water for the four older winters, this season for the four late stations). They fill holes only; the archive always wins, and the run stops if the water both hold does not match day for day. No rule, threshold or minimum moved.
Known and left: Icicle Creek (Stevens Pass), Alta Lakes (Telluride) and Lost Lakes (Kirkwood) are new stations with little or no history, so those resorts are missing from older winters' climatology. The Cascades climatology rests on winters from 2022-23 (Fifteenmile, used by two of its six resorts, starts then).

**Note, 2026-12-29, before any score (counts run 52465618755).** A1 filled the holes (water agreed on 22,965 of 22,971 days both hold). The Cascades still have no live window: the Mount Hood resorts were not in the row or in the forecast archive until December, so only three of six scorable resorts have live forecasts, and one of those (Icicle Creek) has no history for a climatology. The minimum is not loosened. Point 3 cannot be met there, so the Cascades cannot pass this test whatever the hindcast shows; the hindcast part is still reported.

**P1, 2026-12-29, AFTER the scores (run 52467726401). A post hoc check, not an amendment: it cannot change a verdict.** The live row's score in the Rockies turned from -0.37 (12-28 write-up) to +0.47 here. The main difference in truth is the station: section 2 takes the station nearest the resort's middle height; the app's season panel (and the 12-28 write-up) takes the highest of the three nearest, about 190 m above mid-mountain on average in the Rockies and 30 to 125 m in the Sierra and the Wasatch. P1 repeats everything with the app's stations to show how far the result rests on that choice.

**Correction C1, 2026-12-29, AFTER the scores.** Section 3 is wrong that ECMWF members exist for 2024-25 and 2025-26 only: the archive holds all 51 for six winters, 2020-21 on. Nobody noticed before freezing. The verdicts and the calibration rule stand as frozen (fit on 2024-25, judged on 2025-26). In runs 52467726401 and 52471771804 the exploratory row labelled "both" under ECMWF is therefore all winters, not two; the script now prints one row per winter. Skill over the other winters is reported as post hoc evidence and changes no verdict.
