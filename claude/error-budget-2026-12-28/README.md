# Error budget for the snow forecast, 2026-12-28

Read-only. Nothing live changed. Public inputs only (paid rows filtered out). Observations read: valid to 2026-12-25 (issued to 12-24, so the registered forward test is untouched).
**This describes dates we have already seen. It is not proof, and no fix below is proven by it.**

Runs, all on `diag/error-budget-2026-12-28` (never merge): 52229403921 (`db4ecb5`: budget, place, truth limits, phase, totals), 52232680906 (`e22f92b`: place on big days, pillow split, alarms), 52243011004 (`7060ef5`: snow boards, Bear Valley, sample audit). Tables: `pairs.parquet` sha `346bf978…`, `wpairs.parquet` sha `33cc7885…`. Full outputs are beside this file.

## The answer

1. **Water totals are not too high on average.** Against the rain gauge, leads 1-3, 2025-26 and this season: West x1.01, California x0.95.
2. **On days we call 50 mm or more, we are x1.34 over the snow pillow but only x1.15 (California) or x1.14 (West) over the gauge beside it.** The rest is water the pillow never gained, nearly all of it on days that were rain or mixed at the station. The factors add x1.08 (California) to x1.10.
3. **Most of the x1.15 is one resort.** Bear Valley is scored on a station 17 km away and reads x1.8 to x1.9 in both winters. Without it, California is x1.03 (0.94-1.08) and the West x1.04 (0.97-1.12).
4. **A perfect forecast would look x1.11 to x1.19 too high here too.** Take one gauge as the forecast for another: on its 50 mm days the neighbour gets 0.90 (within 12 km) to 0.84-0.86 (12-25 km).
5. **The boards do not show that the snow ratio is too high.** Outside its fitting winter it made 0.79 (0.73-0.85) of the cm per mm that boards measured on 25 mm+ days. Very few boards.
6. **We already call too few big days.** At 50 mm we call 0.8 to 0.9 as many as fall, and on days that did reach 50 mm we forecast 0.75 to 0.81 of it. Shaving big numbers makes this worse, which is why the 25 mm limit failed.

So the earlier single causes (GEM, factors, raw water, ratio) were each partly right, and none was the main one. The two largest are rain counted as snow water, and the right amount put in the wrong place. **None of this says the 12-28 to 01-01 totals are wrong.** They are larger than nearly anything we have scored (largest 4-day forecast in the archive: 254 mm, Bear Valley; on 12-27 our 5-day totals were 295 to 350 mm at Palisades and 356 to 386 mm at Bear Valley), so the archive cannot vouch for them either.

## B. The budget (water)

Leads 1-3, 2025-26 and this season. x1.00 = no error. The five columns multiply to the total. 90% ranges resample storms.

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
| Rain or snow | On California 50 mm+ calls, 0.28 of the gauge water fell on days that were rain or mixed at the station, and 0.21 of the total never entered the pillow. Our 2 C rule called about half of the rain days snow: 8% of our "snow" water there was rain, 12% with mixed days at half (lead 4: 17% and 25%). Before NBM's line, which removes some. | 21 rain rows. Weak. |
| Pillow on snow days | It gains 0.05 to 0.07 MORE than the gauge (gauges miss blown snow). So the pillow is not simply reading low. | Fair |
| Snow ratio | CA + NV boards, 25 mm+ calls, 2025-26 and this season: cm called / cm measured **1.11 (1.00-1.19)** = water 1.40 x cm-per-mm **0.79 (0.73-0.85)**. 50 mm+: 1.35 (1.07-1.56) = 1.71 x 0.79 (0.68-0.93). Cold snow days only: 0.95 and 0.78. 2024-25 (fitted there): 25 mm+ 1.96 = 1.88 x 1.04. | 25 dates, 3 boards; 10 dates at 50 mm. Two boards sit below the resort, so their water reads high. No formula is proposed. |
| Place (point, cell, height, distance) | Errors repeat: correlation 0.83 between winters over 29 resorts. Extremes: Bear Valley 1.81, Brighton 1.60; Mt Rose 0.65, Northstar 0.67, Homewood 0.70. Height offset and distance do not explain them (r -0.09 and 0.12). | Strong that it repeats. We cannot tell our error from the station not being the resort. |
| Adding days | 3-day totals of 75 mm+: x1.08 West, x1.11 California over gauge. 120 mm+: x1.22, x1.24 (3 to 4 storms). Adding does not create error; choosing the biggest totals does. | Weak above 120 mm |
| 150 mm cut | 9 daily gains over 150 mm in 6 winters at 79 stations. On 2022-12-29 at Sierra-at-Tahoe both instruments agree (234 and 168 mm): **a real day was thrown away.** None on our judged days. | Fair |
| Missing truth | 25 mm+ calls: 129 of 1,600 rows have no pillow value, and are a little smaller than the rest. No sign of bias. | Fair |
| Settled depth | Sierra SNOTEL depth rises 5 to 7 cm per 10 mm at every storm size; boards about 11 to 12. Depth sensors cannot judge the ratio. (run 52226436800) | Fair |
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
- The Sierra line minus the shared line is 0.1 (-1.2 to 1.4) at -3 C: **no difference shown.** On today's table the code no longer promotes it. The app would change by about 1% at -3 C, so it is not a cause of the totals.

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
| 2 | **Rain or snow by 6-hour block**, using NBM's own min and max line, no fitted number | Largest removable link on big days. 0.28 of 50 mm+ water in California is on rain or mixed days | 40 rain and 40 snow station-days on 10+ warm dates per range; FAR 0.15, POD 0.85 | First look 2027-05-01; the Sierra may need 2028 |
| 3 | **Add NBM (leads 1-3) and HRRR (lead 1) for 20 mm+ days** | The only fix here aimed at placement. Seen once: +0.012 (0.005-0.019) and +0.027 (0.011-0.046) CSI at 20 mm. Both FAILED their 10 mm gate, and most of the gain went when an older run was used (NBM 0.001, HRRR 0.009) | 20 mm CSI as the main line, both NBM runs, 300 resort-days, 20 storms | 2027-05-01 |
| 4 | **GEM's factor and weight on big days** | Largest share of the excess after factors | Factor 1 for GEM above 25 mm, or less weight when it stands alone. 12+ storms, no loss at 40 mm | 2027-05-01 for the first; lone-GEM storms come about 4 a winter, so 2029 or later |
| 5 | **Per-resort amounts** | 25 mm CSI +0.050 (0.018-0.088), miss -1.8 mm. **Within 5 km of the station the miss barely moves: -0.3 mm (-0.7 to +0.1).** Most of the gain is learning a distant station | Only after 1, stations within 5 km | 2027-05-01 |
| 6 | Snow ratio on wet days (Test A) | Not shown to be too high | Registered | 2028-05-01 |
| 7 | 25 mm limit at leads 1-3 (Test B) | Failed once; we call too few big days already | Registered | 2027-05-01; expect a second FAIL |

Not worth time: lead weights, a cap at the top ensemble member, another flat shave.

**Correction to a note in circulation:** NBM HAS been scored as a benchmark (run 45450719859, 2025-26). Our blend beat it at 10 mm, leads 1-3, by 0.027 (0.008-0.046) CSI. At 20 mm there was no clear difference.

## D. Sanity alarm (design only)

**Rule: an alarm never changes a number and never becomes a tuning target.** It writes a line to a log (what we said, what set it off) and sends one message per storm. Every alarm is scored later.

| Alarm | Fires when | Replay, West, both winters | Use |
|---|---|---|---|
| NBM | Our day 25 mm+ and 2 x NBM | Leads 1-3: 37 of 591 rows, 15 storms, fell 0.79 of ours (0.61-0.95); others 1.04. Leads 4-7: 0.64 (0.53-0.81); others 0.98 | **Best separator.** US and southern Canada |
| Median | 25 mm+ and 2.5 x the 82-member median | Leads 4-7: 0.74 (0.57-0.92); others 1.02. Leads 1-3: 0.86 against 0.96 | Leads 4-7 only |
| Top member, day | 25 mm+ and above all 82 | Leads 4-7: 0.73 (0.56-0.92); others 0.95. Leads 1-3: fires 129 times, 0.89 against 0.96 | Exists in snow (`ensCheck`), preview. Weak on days 1-3 |
| Top member, 3 days | 50 mm+ and above every member's own total | 65 of 308, 0.88 (0.73-1.01); others 1.00 | Log only |
| Station record | 1 to 5-day total above the station's largest since 2020 | 2 to 4-day: 15 of 16 are Bear Valley. The other, Sun Valley, fell MORE than we said | Only where the station is within 5 km. **Untested** |
| Paid benchmarks | We are 2 x theirs | Not run here | In the sealed report only; the alert may say "far from a benchmark", no name or value |

**On 12-27** (water, mm):

| Pass (UTC) | What would have fired |
|---|---|
| 05:30 | Palisades 12-30: 153, top member 143. Palisades and Sugar Bowl 3-day above all members. Bear Valley 5-day 362, record 213 |
| 14:08 | Palisades 12-30: 155 against 143; 3-day 213 against 176. Bear Valley again. NBM alarm for 01-01 at 10 of 11 Sierra resorts (Bear Valley just under 2 x) |
| 22:08 | Only 01-01 (NBM, all 11 resorts; 51 against 19 at Palisades) and Bear Valley's record |

**After 22:08 no alarm questions the main days.** Palisades at 22:08 said 296 mm in 5 days. The top member said 338, the median 205, NBM 238. High, but inside the range. The 05:30 row uses the 00Z ensemble, which the app did not have yet.

## E. What I could not establish
- Whether the 12-28 to 01-01 totals are too high. No scored storm is this large, and I did not look at it.
- The rain share after NBM's line on big days, or phase at the resort rather than at the station.
- Whether place errors are ours or the station's.
- Ratio above 50 mm: 5 board-days, 1 station-day in 2025-26 cold snow.
- Anything firm for Oregon, Idaho, Montana, New Mexico, Vermont, New York or most of Canada.
- The error of day 3 as the app really shows it.
- Leads 5-7 in past winters.

## For the verifier
Check out `7060ef5`. Re-run nothing unless a number looks wrong: outputs are here.
1. The California 50 mm+ row: 173 rows; F 66.6, raw 61.5, gauge 58.1, pillow 49.5 mm. 1.17 x 1.08 x 1.00 x 0.91 x 1.17 = 1.34.
2. The same without Bear Valley: 142 rows, F 64.5, gauge 62.7, so 1.03.
3. 504 rows, 62 board-days, 38 dates, from `wpairs.parquet` with `slr.py`'s own filter.
4. The neighbour test (section C2 of the first run): independent code, please.
5. That no row valid after 2026-12-25, or issued after 12-24, was used.
6. The 12-27 alarms, against `scripts/diag/alarm_live.json` and the 00Z ensemble.
7. **Unit trap:** the "top member ... mm" in run 52130394408 is centimetres of snow. Compare it with our cm only.
