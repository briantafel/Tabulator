# First wind development score: five past winters (2026-12-29)

**On ordinary readings, three corrections beat plain HRRR on past winters (at hourly-peak stations none does: D2 and D5 tie it and D1 is below it). None may join the live test yet: the check on this winter's days (condition e) has not been read.** Best guess to join is D2, around January 21.

Run 52627380031 (`wind-dev.yml`, score-past, commit 9f506a72), scored once. 27,921 station-days at 45 stations, 1,347 of them windy (gust over 45 mph in lift hours), winters 2021-22 to 2025-26. All 906 HRRR runs were held. Every score is on a region and a winter left out of the fit. Development, not a verdict. Scores and step-up logic checked by the verifier. One more score-past run is expected, only to print the fitted numbers; it must reproduce these scores.

## The result
Ordinary readings: 14,802 station-days, 1,036 windy. This is the kind a resort would use.

| | Hit score (CSI) | Windy days caught | Warnings that were false | Warnings per windy day | Gain on today's HRRR (90% range) |
|---|---:|---:|---:|---:|---|
| D0: HRRR as locked | 0.334 | 63% | 58% | 1.50 | - |
| D0R: HRRR, multiplier refitted | 0.251 | 38% | 57% | 0.88 | -0.083 (-0.100 to -0.066) |
| D1: height gap | 0.373 | 53% | 44% | 0.95 | +0.040 (+0.027 to +0.052) |
| **D2: height gap and exposure** | **0.402** | 57% | 43% | 1.00 | **+0.068 (+0.056 to +0.080)** |
| D3: highest of 9 cells (25 cells: lower still) | 0.235 | 36% | 59% | 0.88 | -0.099 (-0.116 to -0.082) |
| D4: free wind at summit height | 0.282 | 42% | 53% | 0.89 | -0.052 (-0.070 to -0.034) |
| D5: high, middle or low place | 0.388 | 57% | 45% | 1.04 | +0.055 (+0.043 to +0.066) |

| | Step up? |
|---|---|
| D1, D2, D5 | Yes on past winters; (e), this winter, still open |
| D0R, D3 (both), D4 | No |

## What it shows
- **Where a place sits matters.** How far HRRR's ground is from the real height, and how exposed the spot is, explain a real part of its error at these stations.
- **The gain is mostly fewer false warnings.** D2 catches slightly fewer windy days than plain HRRR (57% against 63%) and cuts false warnings from 58% to 43%.
- **One new multiplier for everywhere does not work.** D0R is worse than plain HRRR and no better than "same as today". So "beats D0R" is a low bar. The gain on D0 is the number to quote.
- **Searching the cells around makes it worse.** Drop D3. My best guess for summits, D4, did not work alone.
- **It does not lean on Berthoud.** Without it, D2 still gains +0.061, D5 +0.054, D1 +0.041.
- **It holds at 30 mph:** D2 0.556 and D5 0.563, against 0.507.

## What it does not show
- **That it works at ski summits.** Only 12 of the 45 stations are sharply exposed. How many of them send ordinary readings is not settled: the Colorado four and Monte Cristo do, and four fire-weather stations in the pool are also classed ordinary; if two of those are the sharp ones (likely, not proven), the count is seven.
- **A wide result.** The Colorado four supply about 7 in 10 of the windy days in the table above (estimated from the past test's counts, run 52542696847).
- **A gain at the fire-weather stations.** Their readings are the highest gust of the past hour (13,119 station-days, 311 windy). There D2 scores 0.193 and D5 0.191, level with plain HRRR at 0.192 (D1 is well below, at 0.132), though HRRR gets there with 4.0 warnings per windy day against about 1. D2 is still wrong in 68% of its warnings there.
- **That D2 beats D5.** They are 0.014 apart and no range was made for that gap.
- **How wide the doubt really is.** The ranges come from resampling weeks, not stations. They do not cover how a new mountain might differ. Seven candidates were tried, so the best looks better than it is.
- **Which winters and regions gained.** The run says the bars were met (4 of 5 winters, over half the regions). The split is in the private result file, not in the log.
- Anything about this winter, day 2 or later, lift closures, or a paid forecast.

## Does one join the live test now? No
The rules set before any score say: nothing steps up while (e) is open, and open is not a pass. (e) needs a weekly run that shows at least 20 windy station-days this winter. The first weekly run (52635505205, started by hand) counted 3 windy station-days of 57, over 24-27 December, and no fire-weather station; that gap is being traced. The fitted numbers are also only in the private bucket (`fit.json` of this run), and the rules file must quote them exactly. So no rules file is written, not even a draft that could be taken for one.

**When.** The first weekly run shows about 0.75 windy station-days a day, from only 3 windy days, so the date is a guess. At that rate the 20th windy day falls around 19-20 January and shows in a run about 21 January (runs score days two days back). A run started by hand on 21-22 January would let the rules count about 97 of the main test's 117 days; waiting for the next Tuesdays would mean the 26 January run and about 93. Same May look.

**Added after a print-only rerun (run 52647854528, 2026-12-30), whose 48 score rows are identical to the first run.** The fitted numbers and the winter and region gains are now in its log. Against D0R (the weaker reference, not D0), D2 gains in all 5 winters (+0.103 to +0.163) and in 4 of the 5 regions with 20 or more windy station-days. **D2 is worse than D0R in New Mexico (-0.024 on 99 windy station-days), where D5 gains (+0.106).** Wherever this page says the split or the numbers are only in the private file, or that one more run is expected, this replaces it.

**Which one, decided now, before this winter's days are seen:**
- **D2 takes one place** if its (e) holds on the latest weekly run when its rules file is written, which needs at least 20 windy station-days.
- **D1 does not:** it is D2 without exposure, and scored lower.
- **D5 does not:** it uses the same exposure in a rougher form, so it would mostly repeat D2 and add its own chance of a lucky pass. It steps in only if D2's (e) fails and its own holds.
- **The second place stays free** for a new idea from the list below. After about mid-February too few days are left for the May look.

**What its rules file will have to say:**
- Compared with HRRR as locked and the same floors, two groups, two verdicts, looks 2027-05-10 to 06-15 and, if unresolved, 2028.
- Lucky pass: up to 11 in 100 per group, about 1 in 5 for at least one of the two. That is the main test's figure; it must be simulated again for D2 against HRRR.
- Rough odds: with about 100 windy days in a group, a gain as large as here (+0.07) would show about 9 times in 10, half that gain about 4 in 10. Scaled from this run's range, not simulated.
- The new summits are the fair question. The Colorado four's past winters helped fit D2.

## What to try next, by expected gain for the effort
Sizes are guesses. Each idea adds to the count of tries, now seven, on the same five winters.

| # | What | Why | Guess at the gain | Effort | Who |
|---|---|---|---|---|---|
| 1 | Put the weekly job on its Tuesday schedule, and fix the missing fire-weather days | Opens the way for D2 | None itself; it unlocks +0.07 | Small; the schedule needs Brian's approval | ops and data-engineer, Sonnet |
| 2 | Print the fitted numbers and the gains by winter and region in the log | The rules file needs the first; we are blind to the second | None itself | Small | data-engineer, Sonnet |
| 3 | Exposure measured wider: 1, 2 and 5 km, not only 500 m | Exposure was the largest step after height (+0.029 from D1 to D2) | +0.01 to +0.03 | Heights at 45 + 15 points, no new weather data | forecasting, Opus; data-engineer, Sonnet |
| 4 | Later HRRR run (00z, out in the evening), alone and averaged with 18z | Six hours fresher; averaging calms single-run noise. For day 1 it still arrives the evening before | +0.01 to +0.03 | One pull, about 30 minutes | data-engineer, Sonnet |
| 5 | Free wind inside D2: D4's idea with height and exposure added | D4 beat D0R by +0.031 on ordinary readings but lacks the height and exposure terms | 0 to +0.02 | Code only, data held | forecasting, Opus |
| 6 | Wind direction against the ridge line | A ridge gusts most when the wind crosses it | 0 to +0.02, easy to overfit | Medium | forecasting, Opus |
| 7 | GFS for days 2 to 5 | Nothing for day 1; it is the only way to learn whether days 2 to 5 are worth showing | New days, not a better day 1 | Medium pull | data-engineer, Sonnet |

**Not worth more time:** D3, or another single multiplier. **The largest thing missing cannot be hurried:** a winter of readings from sharp summits. The 15 locked stations give that after the May look.
