# Error budget for the snow forecast, 2026-12-28

Read-only. Nothing live changed. Public inputs only (paid rows filtered out). Observations used: valid to 2026-12-25 (the board script's filter allowed 12-26; the newest board in the table is 12-25) (issued to 12-24, so the registered forward test is untouched).
**This describes dates we have already seen. It is not proof, and no fix below is proven by it.**

Runs, all on `diag/error-budget-2026-12-28` (never merge): 52229403921 (`db4ecb5`: budget, place, truth limits, phase, totals; **the run ended in failure**: its budget step finished, its alarm step crashed and was redone in the next run), 52232680906 (`e22f92b`: place on big days, pillow split, alarms), 52243011004 (`7060ef5`: snow boards, Bear Valley, sample audit), 52252790186 (`c78d3ea`: the verifier's own code). Tables: `pairs.parquet` sha `346bf978…`, `wpairs.parquet` sha `33cc7885…`. Full outputs are beside this file.

## What the numbers support

Tags: **likely** = clear in our numbers and the range agrees; **guess** = few storms, or the range allows the opposite. **Nothing here is proven.** All of it is seen dates.
"Over" = our water / what was measured, leads 1-3, 2025-26 and this season, unless said otherwise.

1. **Over the gauge, water is not too high on average in California or over the West together. [likely, for that gauge only]** California x0.95 (0.86-1.03), West x1.01 (0.96-1.06). **The West hides wet regions:** Wyoming x1.22 (1.12-1.37), Utah x1.12 (1.04-1.22), Colorado x1.09 (1.04-1.15). **Other measurements say too high:** over the pillow the West is x1.13 (1.03-1.25) and California x1.18 (0.97-1.44); over the CoCoRaHS gauges of California and Nevada we are x1.35 (1.23-1.50) at the one slope board and x1.44 (1.26-1.61) at the base and valley boards (run 52229403921, C6), some of it because those boards sit lower.
2. **On days we call 50 mm+ we run too high. [likely for all resorts together; guess once Bear Valley is left out]** Over the pillow x1.34 in both; over the gauge x1.15 (1.07-1.20) California, x1.14 (1.07-1.21) West. **Without Bear Valley the ranges include 1:** California x1.23 (0.92-1.53) over the pillow and x1.03 (0.94-1.08) over the gauge; West x1.25 (0.99-1.52) and x1.04 (0.97-1.12). California stations within 5 km: x1.30 (0.95-1.65) and x1.11 (0.95-1.21). One storm, 12-21 to 12-26 of 2025, is 73 of California's 173 rows; without it California is x1.16 over the pillow and x1.10 over the gauge.
3. **Part of the gauge excess belongs to one resort, and we cannot say how much is real. [guess]** Bear Valley is scored on a station 17 km away and reads x1.8 to x1.9 in both winters. Without it, 50 mm+ calls are x1.03 (0.94-1.08) in California, x1.04 (0.97-1.12) in the West. That does not clear us: California resorts with a station within 5 km still read x1.11 (0.95-1.21). Dropping Northstar and Homewood as well, whose stations make us look too DRY, gives x1.10 over the gauge and x1.20 over the pillow. Which resorts are left out moves the answer.
4. **Much of the gap between pillow and gauge is water that fell on rain or mixed days. [likely that it is these days; guess on the size]** On California 50 mm+ calls it is 0.21 of the gauge water. One storm carries much of it: without 12-21 to 12-26, gauge over pillow is x1.05, not x1.17.
5. **A perfect forecast would look too high here too. [likely]** Take one gauge as the forecast for another: on its 50 mm days the neighbour gets 0.90 (within 12 km) to 0.84-0.86 (12-25 km), so x1.11 to x1.19. The verifier's own code gives the same figures.
6. **The boards do not settle the snow ratio. [guess, both ways]** Calls of 25 mm+ in the winter after the fit and this season: we made 0.79 (0.73-0.85) of the cm per mm the boards measured, so too low. Cold snow days in 2024-25, California and Nevada, our water 25 to 50 mm: boards measured 0.75 of what the line gives, so too high (12 board-days); above 50 mm, 1.13 (5 board-days) (run 52226436800). The first number counts warm days and our rain rule; the second does not. Three boards.
7. **Whether we call 50 mm too often or too rarely depends on the measurement and the winter. [guess]** Our 50 mm calls per measured 50 mm day: over the gauge 0.80 West, 0.90 California; over the pillow 1.01 West, 1.15 California, 1.35 at California stations within 5 km; this season over the gauge 1.37 West, 1.20 California. No general claim either way. Cutting big numbers lost 40 and 60 mm hits in run 52130394408 and that test failed; it does not show that every cut must fail.
8. **Big totals are worse than big days. [guess, 3 to 4 storms]** 3-day totals of 120 mm+: x1.43 (West) and x1.46 (California) over the pillow, x1.22 and x1.24 over the gauge.

**No single link explains the big-day excess.** For California 50 mm+ over the pillow: pillow gap x1.17, placement x1.17, factors x1.08, size x0.91. The first two are the largest columns, but their ranges overlap 1 (pillow 0.94-1.43) or match what a perfect forecast would lose (placement), so neither is shown to be a fault we can fix. GEM is the largest model share of the excess, through its factor.

**None of this says the 12-28 to 01-01 totals are right or wrong.** They are larger than nearly anything we have scored (largest 4-day forecast in the two judged winters: 254 mm, Bear Valley; on 12-27 our 5-day totals were 296 to 350 mm at Palisades and 356 to 386 mm at Bear Valley). The nearest cases we have, item 8, ran high.

## B. The budget (water)

Leads 1-3, 2025-26 and this season. x1.00 = no error. The five columns multiply to the total. 90% ranges resample storms for 25 and 50 mm+, and 7-day blocks for all days.

| Days we call | independent station-days / dates / storms | Total over pillow | Pillow misses | Factors | Weights | Size | Placement | Over gauge |
|---|---|---|---|---|---|---|---|---|
| West, all | 20,601 rows / 234 / - | 1.13 (1.03-1.25) | 1.12 (1.03-1.23) | 1.17 (1.15-1.19) | 0.99 | 0.87 (0.83-0.92) | 1.00 | 1.01 (0.96-1.06) |
| West, 25 mm+ | 303 / 59 / 24 | 1.17 (1.01-1.39) | 1.10 (0.98-1.27) | 1.14 (1.12-1.18) | 0.99 | 0.81 (0.74-0.88) | 1.15 (1.10-1.22) | 1.06 (1.01-1.13) |
| West, 50 mm+ | 83 / 19 / 11 | 1.34 (1.07-1.65) | 1.18 (0.96-1.42) | 1.10 (1.09-1.14) | 1.00 | 0.86 (0.77-0.91) | 1.21 (1.17-1.31) | 1.14 (1.07-1.21) |
| California, all | 5,445 rows / 234 / - | 1.18 (0.97-1.44) | 1.24 (1.06-1.50) | 1.08 (1.07-1.08) | 1.01 | 0.87 (0.79-0.95) | 1.00 | 0.95 (0.86-1.03) |
| California, 25 mm+ | 156 / 31 / 14 | 1.22 (0.99-1.48) | 1.15 (0.97-1.39) | 1.08 (1.07-1.08) | 1.00 | 0.89 (0.77-0.96) | 1.11 (1.07-1.18) | 1.06 (0.97-1.13) |
| California, 50 mm+ | 70 / 15 / 8 | 1.34 (1.03-1.69) | 1.17 (0.94-1.43) | 1.08 (1.08-1.10) | 1.00 | 0.91 (0.81-0.97) | 1.17 (1.13-1.25) | 1.15 (1.07-1.20) |

Leads 4-7 (lead 4 in both winters, leads 5-7 this season only, with the 12-27 far-lead rules applied):

| Days we call | rows / dates / storms | Total | Pillow | Factors | Size | Placement | Over gauge |
|---|---|---|---|---|---|---|---|
| West, 25 mm+ | 368 / 57 / 23 | 1.23 (1.05-1.53) | 1.13 (0.97-1.35) | 1.19 (1.15-1.24) | 0.72 (0.64-0.82) | 1.29 (1.19-1.42) | 1.10 (1.01-1.25) |
| West, 50 mm+ | 58 / 15 / 7 | 1.48 (1.07-1.96) | 1.30 (0.94-1.72) | 1.08 (1.06-1.12) | 0.79 (0.67-0.86) | 1.36 (1.26-1.49) | 1.14 (1.01-1.28) |
| California, 25 mm+ | 200 / 31 / 16 | 1.29 (1.03-1.69) | 1.15 (0.98-1.38) | 1.09 (1.08-1.11) | 0.82 (0.72-0.94) | 1.26 (1.15-1.44) | 1.12 (0.98-1.34) |
| California, 50 mm+ | 48 / 11 / 5 | 1.46 (0.97-2.13) | 1.30 (0.91-1.83) | 1.06 (1.05-1.06) | 0.86 (0.78-0.92) | 1.25 (1.15-1.36) | 1.12 (1.05-1.17) |

What the columns mean, for F = our water, G = gauge, S = pillow, on the days F reaches the mark:
- **Pillow** = G / S. **Factors** = F / the same blend with factors 1. **Weights** = that blend / a plain mean.
- **Size** = plain mean / the station's N wettest days, N = days we call. Below 1: our biggest days are smaller than nature's biggest.
- **Placement** = the station's N wettest days / what fell on the days we picked. Never below 1. Lower it with skill, not with a factor.

### By model (California, 50 mm+, leads 1-3; gauge 58 mm, we said 67)
Raw: GFS 75, GEM 58, ECMWF 53. Share of the 8.5 mm excess after factors: **GEM +5.8, GFS +2.1, ECMWF +0.5**. GEM's part comes from its x1.35 to x1.50 factor (raw it is -0.2). Without GEM the same days read x1.06, not x1.15. West: x1.07, not x1.14.

### The other links

| Link | What the archive shows | How sure |
|---|---|---|
| Rain or snow | On California 50 mm+ calls, 0.28 of the gauge water fell on days that were rain or mixed at the station, and 0.21 of the total never entered the pillow. Our 2 C rule called about half of the rain days snow: 8% of our "snow" water there was rain, 12% with mixed days at half (lead 4: 17% and 25%). Before NBM's line, which removes some. | 21 rain rows. **Guess.** |
| Pillow on snow days | It gains 0.05 to 0.07 MORE than the gauge (gauges miss blown snow). So the pillow is not simply reading low. | **Likely** |
| Snow ratio | CA + NV boards, 25 mm+ calls, 2025-26 and this season: cm called / cm measured **1.11 (1.00-1.19)** = water 1.40 x cm-per-mm **0.79 (0.73-0.85)**. 50 mm+: 1.35 (1.07-1.56) = 1.71 x 0.79 (0.68-0.93). Cold snow days only: 0.95 and 0.78. 2024-25 (fitted there): 25 mm+ 1.96 = 1.88 x 1.04. The cold-snow count (run 52226436800) points the other way for 2024-25 at 25 to 50 mm: boards at 0.75 of our line. | 25 dates, 3 boards; 10 dates at 50 mm. Two boards sit below the resort, so their water reads high. **Guess.** No formula is proposed. |
| Place (point, cell, height, distance) | Errors repeat: correlation 0.83 between winters over 29 resorts. Extremes: Bear Valley 1.81, Brighton 1.60; Mt Rose 0.65, Northstar 0.67, Homewood 0.70. Height offset and distance do not explain them (r -0.09 and 0.12). | **Likely** that it repeats. We cannot tell our error from the station not being the resort. |
| Adding days | 3-day totals of 75 mm+: x1.08 West, x1.11 California over gauge. 120 mm+: x1.22, x1.24 over gauge, x1.43, x1.46 over pillow (3 to 4 storms). Adding does not create error; choosing the biggest totals does. | **Guess** above 120 mm |
| 150 mm cut | 9 daily gains over 150 mm in 6 winters at 79 stations. On 2022-12-29 at Sierra-at-Tahoe both instruments agree (234 and 168 mm): **a real day was thrown away.** None on our judged days. | **Likely** |
| Missing truth | 25 mm+ calls: 129 of 1,600 rows have no pillow value, and are a little smaller than the rest. No sign of bias. | **Likely** |
| Settled depth | Sierra SNOTEL depth rises 5 to 7 cm per 10 mm at every storm size; boards about 11 to 12. Depth sensors cannot judge the ratio. (run 52226436800) | **Likely** |
| App against archive | The app's day 3 GEM is a mix of two GEM models; every score uses one of them. Live / archived 1.17 West, 1.01 California. Not in this budget. (run 52188262282) | Open |

Other regions, 25 mm+, leads 1-3, over gauge: Utah x1.10 (0.99-1.27; factors x1.39, size x0.67), Colorado x1.06 (0.94-1.33, 8 storms), Wyoming x1.18 (1.07-1.49, 8 storms, mostly Grand Targhee GEM). Oregon has 7 dates. Idaho and Montana 6 rows. Vermont and New York have no strict station; their boards read x1.25 (1.16-1.72), 12 dates, mostly valley.

### Weaknesses of the method
- Days are picked by our own forecast, so high misses are picked too. That is what placement holds. It is a fair view of what a user sees on a big day, not proof of a biased model.
- The factors column is read on days the factors helped pick, so it is slightly high.
- The perfect-neighbour test and our forecast use different winters and pairings. Read "about as large as", not "equal to".
- The ranges cover storms we had. They do not cover a winter unlike these two.

## A. What we can measure

### Samples: rows are not days
Independent = one station on one day.

| Number | Rows | Independent station-days | Dates | Storms | Resampled by | Verdict |
|---|---|---|---|---|---|---|
| Snow ratio line, Sierra & Cascades | **504** | **62** (4 boards; one gives 31) | **38** | **20** | nothing: no range was ever given | **n was used as days. See below** |
| Snow ratio line, all regions (now) | 3,471 (shipped: 2,965) | 399 (21 boards) | 127 | 26 weeks | same | same |
| Sierra line judged, 10 cm days | 592 | 21 | 10 | 4 | dates | too few to choose a line |
| Our ratio against 7:1, 10 cm, per lead | 491 | about 125 (21 + 53 + 51 in the three main regions) | not counted | - | dates | holds by week |
| Warm cap, per 1 C bin | 30 needed | 33 to 71 | 27 to 49 | 16 to 22 | dates | holds by week |
| Region factors, California, wet days | 422 | 371 | 76 | 16 | none given | see below |
| Region factors, Utah, wet days | 446 | 316 (5 stations for 7 resorts) | 97 | 15 | none given | counts inflated 40% |
| Factors: Nevada / Idaho / Montana | 55 / 45 / 104 | same, 1 station each | 55 / 45 / 104 | 17 to 19 | none given | one station is a region |
| Lead weights | 5,907 per model and lead | 5,370 | 180 | 26 weeks | none given | x0.99-1.00: does not matter |
| Blend score, 10 mm, per lead | 692 | 622 | 119 | 15 | single dates | holds |
| Blend score, 20 mm, per lead | 325 | 279 | 73 | 22 | single dates | holds, one exception |
| 25 mm limit test, acted days | 293 | 130 | 34 | 17 | 7 and 3-day blocks | sound |
| 25 mm limit test, 60 mm+ | 123 | 33 | 14 | 8 | same | thin |
| 25 mm limit test, 80 mm+ | 30 | 8 | 5 | 3 | same | says nothing |
| Bands, 25 mm+ cell, leads 1-2 | 429 | 230 | 63 | 17 | single dates | holds |
| Temperature, highs and lows | 117,000 | 5,050 | 181 | 27 weeks | single dates | holds |
| Temperature, lift-hours low | 11,403 | 543 (3 stations) | 181 | 27 weeks | single dates | **leads 2 and 6 lose their promotion** |

**How 504 happened.** `slr.py` counts one row for each board-day, each of 3 models, each of 3 leads and each resort the board stands for, then labels the total "station-days". 504 rows are 62 board-days on 38 dates. The earlier "56" was 504 / 9, a guess. "38" is right as dates.

**What it does to the Sierra line.** Resampling whole storms across all boards (13 groups; 26 weeks give nearly the same), the ratio is 11.5 (10.6-12.3) at -1 C, 12.2 (11.5-13.7) at -3 C, 13.6 (11.7-17.1) at -6 C and 15.4 (11.9-22.0) at -10 C. Rows as days would give 12.4 (11.8-13.0) at -3 C, about half as wide. Two settings used the row count:
- An own line needs 150 "days". With 62 it should never have been fitted.
- It is pulled toward the all-region line by n / (n + 200): 0.72 with rows, 0.24 with board-days.
- The Sierra line minus the shared line is 0.1 (-1.2 to 1.4) at -3 C: **no difference shown.** On today's table the code as written no longer promotes it, **but with each board counted once it IS still promoted** (+0.00 to +0.01 CSI at 10 cm, on 21 board-days). The choice is a coin flip. The app would change by about 1% at -3 C, so it is not a cause of the totals.

**Did any published range treat rows as independent? No.** Every bootstrap in the chain resamples dates. The real fault is smaller: `blend.py`, `slr.py`, `temps.py`, `bands.py`, `refit.py`, `ensmean.py`, `blend_hrrr.py` and `digest.py` resample single dates, as if day 2 of a storm were a new storm. I re-ran the first four with 7-day blocks and one resort per station. Of 21 blend cells, the 2.5 mm gain at lead 2 is no longer clear of zero, and the 20 mm gain at lead 3 is not when each station counts once. The two lift-hours results above also go. Everything else holds. Not re-run: refit, ensmean, blend_hrrr, digest.

**The factors carry no published range, and it is wide.** Resampling weeks of 2024-25, California GEM at lead 3 is 1.24 (0.98-1.60) before shrinking, GFS 0.89 (0.65-1.23), ECMWF 1.03 (0.85-1.27).

### By link

| Link | Measurable now | Not measurable, and what would fix it |
|---|---|---|
| Raw water | ECMWF, GFS, GEM, 413 dates, 29 stations; GFS leads 5-7 this season only (55 dates) | GEM's three models apart: saved from 12-27 on. About mid-March for 10 storms |
| Factors, weights | Yes | - |
| Rain or snow | 21 to 59 rain rows on big calls | Hourly temperature and gauge at each station, already archived, not yet joined |
| Snow ratio | CA + NV, all winters: 39 board-days at 25 mm+ water, 5 at 50 mm+; 3 boards | Daily snow and water from sites near the resorts: Snow Lab, patrol study plots, avalanche centers |
| Place and height | One station per resort. We do not store the grid cell or its height | Store the cell with each reply; a second station per resort (California state sensors; Synoptic, issue #63) |
| Adding days | To 4 days; 5 to 7 days this season only | Time |
| Truth | See above | Allow over 150 mm when both instruments agree |

Storm counts by region, lead and winter are in section A of `run-52229403921.txt`.

## C. Fixes, ranked by accuracy gained per effort

Dates assume a winter like the last two: about 17 western storms with a 25 mm call, 7 to 8 Californian storms with a 50 mm call.

| # | Fix | Why | Test, written first, new dates | Decide |
|---|---|---|---|---|
| 1 | **Fix the yardstick.** Re-pair or drop Bear Valley, Northstar and Homewood; score water with a gauge-and-pillow rule; keep days over 150 mm when both agree; count station-days | Every later test reads this. Hours of work | None: written rule, both versions printed side by side | January |
| 2 | **Rain or snow by 6-hour block**, using NBM's own min and max line, no fitted number | 0.28 of the gauge water on California 50 mm+ calls is on rain or mixed days. **How much a better split would remove is not shown**: NBM's line already removes some, and we have not measured what is left | 40 rain and 40 snow station-days on 10+ warm dates per range; FAR 0.15, POD 0.85 | First look 2027-05-01; the Sierra may need 2028 |
| 3 | **Add NBM (leads 1-3) and HRRR (lead 1) for 20 mm+ days** | The only fix here aimed at placement. Seen once: +0.012 (0.005-0.019) and +0.027 (0.011-0.046) CSI at 20 mm. Both FAILED their 10 mm gate, and most of the gain went when an older run was used (NBM 0.001, HRRR 0.009). That test was on NBM v4.3; the live NBM is v5.0 | On live v5.0 pairs only. 20 mm CSI as the main line, both NBM runs, 300 resort-days, 20 storms | 2027-05-01 |
| 4 | **GEM's factor and weight on big days** | Largest share of the excess after factors | Factor 1 for GEM above 25 mm, or less weight when it stands alone. 12+ storms, no loss at 40 mm | 2027-05-01 for the first; lone-GEM storms come about 4 a winter, so 2029 or later |
| 5 | **Per-resort amounts** | 25 mm CSI +0.050 (0.018-0.088), miss -1.8 mm. **Within 5 km of the station neither gain is clear: CSI +0.038 (-0.010 to +0.095), miss -0.3 mm (-0.7 to +0.1). At 50 mm it got WORSE there: West CSI -0.037 (-0.068 to -0.001), California -0.049 (-0.090 to +0.024).** Much of the gain may be learning a distant station | Only after 1, stations within 5 km | 2027-05-01 |
| 6 | Snow ratio on wet days (Test A) | Not shown to be too high | Registered | 2028-05-01 |
| 7 | 25 mm limit at leads 1-3 (Test B) | Failed once: it lost 40 mm hits | Registered | 2027-05-01; expect a second FAIL |

Not worth time: lead weights, a cap at the top ensemble member, another flat shave.

**Correction to a note in circulation:** NBM HAS been scored as a benchmark (run 45450719859, 2025-26). Our blend beat it at 10 mm, leads 1-3, by 0.027 (0.008-0.046) CSI. At 20 mm there was no clear difference. That was NBM v4.3 (fitted on v4.2). The live NBM has been v5.0 since about 2026-05-05 and has not been scored against us.

## D. Sanity alarm (design only)

**Rule: an alarm never changes a number and never becomes a tuning target.** It writes a line to a log (what we said, what set it off) and sends one message per storm. Every alarm is scored later.

| Alarm | Fires when | Replay, West, both winters | Use |
|---|---|---|---|
| NBM | Our day 25 mm+ and 2 x NBM | Leads 1-3: 37 of 591 rows, 15 storms, fell 0.79 of ours (0.61-0.95); others 1.04. Leads 4-7: 0.64 (0.53-0.81); others 0.98. **California, leads 1-3: 5 fires, 2 storms, and 1.01 of ours fell; the alarm was wrong there** (others 1.06). California 4-7: 0.58 (0.21-0.98), 5 storms | Widest gap over the whole West. **Not shown for California days 1-3.** US and southern Canada |
| Median | 25 mm+ and 2.5 x the 82-member median | Leads 4-7: 0.74 (0.57-0.92); others 1.02. Leads 1-3: 0.86 against 0.96 | Leads 4-7 only |
| Top member, day | 25 mm+ and above all 82 | Leads 4-7: 0.73 (0.56-0.92); others 0.95. Leads 1-3: fires 129 times, 0.89 against 0.96. California, leads 1-3: 12 fires, 6 storms, 0.69 (0.45-0.95) fell; others 0.95 | Exists in snow (`ensCheck`), preview. Weak on days 1-3 |
| Top member, 3 days | 50 mm+ and above every member's own total | 65 of 308, 0.88 (0.73-1.01); others 1.00 | Log only |
| Station record | 1 to 5-day total above the station's largest since 2020 | 2 to 4-day: 15 of 16 are Bear Valley. The other, Sun Valley, fell more than we said by the gauge (94 mm against 76), less by the pillow (66 mm) | Only where the station is within 5 km. **Untested** |
| Paid benchmarks | We are 2 x theirs | Not run here | In the sealed report only; the alert may say "far from a benchmark", no name or value |

**On the 12-27 Sierra forecasts** (water, mm). Five alarms as in the table; "top" = highest of 82 members.

| Pass (UTC) | Top member, day | Top member, 3 days | Station record | NBM x2 | Median x2.5 |
|---|---|---|---|---|---|
| 12-27 05:30 | Palisades 12-30 (153, top 143); Bear Valley 12-29 (64, top 58) | Palisades, Sugar Bowl, Bear Valley | Bear Valley 3 and 5-day | Mt Rose 12-29 (30 against 14) | none |
| 12-27 14:08 | Palisades 12-30 (155, top 143) | Palisades (213, top 176), Bear Valley | Bear Valley 3 and 5-day | Mt Rose 12-29; 01-01 at 10 of 11 resorts (Bear Valley just under) | 01-01: Heavenly, Mt Rose, Mammoth |
| 12-27 22:08 | none | none | Bear Valley 3 and 5-day | 01-01 at all 11 | 01-01: Heavenly, Kirkwood, Mt Rose, Mammoth |
| 12-28 04:08 | Bear Valley 12-30 (162, top 160) | none | Bear Valley 3 and 5-day; Sugar Bowl 3-day (226, record 226) | Mt Rose 12-29 (31 against 14); 01-01 at all 11 | 01-01: Heavenly, Kirkwood, Mt Rose, Mammoth, June |

- **Replay, not history.** Every row uses the 12-27 00Z ensemble and the 12-27 12Z NBM. At 05:30 neither had reached us: the 12Z NBM run did not exist yet. So the 05:30 row could not have fired as shown. For 14:08 I did not check that the 12Z NBM was in the archive by then.
- **The main days were questioned in two passes at Palisades, and off and on at Bear Valley, Sugar Bowl and Mt Rose.** At 22:08 only Bear Valley's record touched them; at 04:08 three resorts did (the Bear Valley day and the Sugar Bowl total by 2 mm or less).
- **For most resorts the totals were high but inside the ensemble. The exception is Palisades at 05:30 and 14:08: 350 mm in 5 days, above every member (top 338).** That 5-day check is not one of the five alarms. At 22:08 Palisades was back inside: 296 mm in 5 days; top member 338, median 205, NBM 238.
- Record alarms at Bear Valley mean little while its station is 17 km away.

## E. What I could not establish
- Whether the 12-28 to 01-01 totals are too high. No scored storm is this large, and I did not look at it.
- The rain share after NBM's line on big days, or phase at the resort rather than at the station.
- Whether place errors are ours or the station's.
- Ratio above 50 mm: 5 board-days, 1 station-day in 2025-26 cold snow.
- Anything firm for Oregon, Idaho, Montana, New Mexico, Vermont, New York or most of Canada.
- The error of day 3 as the app really shows it.
- Leads 5-7 in past winters.

## Checks
- The verifier reran the 50 mm+ row and the neighbour test with its own code (`scripts/diag/indep.py`, run 52252790186). One change was needed: lead 0 left out, which has no weights and stopped the first try (run 52250748047).

| California, 50 mm+, leads 1-3 | Rows | Station-days / dates / storms | Ours / raw / gauge / pillow, mm | Over gauge | Over pillow |
|---|---|---|---|---|---|
| All | 173 | 70 / 15 / 8 | 66.6 / 61.5 / 58.1 / 49.5 | 1.15 | 1.34 |
| Without Bear Valley | 142 | 57 / 12 / 6 | 64.5 / 60.0 / 62.7 / 52.6 | 1.03 | 1.23 |
| Without Bear Valley, Northstar, Homewood | 117 | 47 / 12 / 6 | 65.5 / 60.6 / 59.4 / 54.5 | 1.10 | 1.20 |
| Without 2025-12-21 to 12-26 | 100 | 42 / 10 / 7 | 60.1 / 55.1 / 54.7 / 51.9 | 1.10 | 1.16 |

All four rows and every fell/said figure of the neighbour test match ours. Its pair counts are 27 and 44 where ours say 28 and 45: ours counted two pairs with too few shared days to be used.

- Product checks: 1.17 x 1.08 x 1.00 x 0.91 x 1.17 = 1.34.
- **Unit trap:** the "top member ... mm" in run 52130394408 is centimetres of snow. Compare it with our cm only.
- Checkout for the code: the diag branch at `c78d3ea`.
