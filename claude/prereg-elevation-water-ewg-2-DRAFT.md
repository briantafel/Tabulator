# DRAFT, NOT YET BINDING. Elevation water from long-term station ratios (test id `ewg-2`)

Written 2026-12-28 by the forecasting agent. Successor to `ewg-1` (`claude/prereg-elevation-water-2026-12-28.md`), which FAILED in run 52448870389.
**Revised the same day** after the verifier's PASS WITH CHANGES (list at the bottom). The verifier has not rechecked this version.
**Revised again 2026-12-29** (rules for distance, station pool, winters per pair, storms, and section 11 on conflicts with other work). Those rules were committed on branch `data/ewg-2-station-count` before the new count was run. Not yet checked by the verifier.
**Design only.** The only code and runs are two station-list counts (dates, no readings). Station positions and heights were read from the committed list `scripts/elevwater/lists.json`; no readings were opened. This binds only when Brian approves it, a verifier passes it, and it is committed to main. No live number changes.

## 1. In short

- **Idea.** ewg-1 took each day's height change from NBM. ewg-2 uses a fixed long-term ratio learned from many winters of mountain gauges.
- **Stage A, soonest.** Winters 2004-05 to 2013-14 can test whether a ratio learned elsewhere works at a place we left out. No forecast is needed, because today's app is simply "ratio 1". It can run once this is binding and built. It cannot turn the feature on.
- **Stage B, the verdict.** Only days after this file binds. Earliest look: **2027-12-15**. Results by height for this season are already open, so 2027-05-01 is not possible.
- **Main weakness: the base.** It will probably still be **not checked** on 2027-12-15, because low snow boards are too few. If it is checked it may fail again: a long-term ratio also makes the base drier, on every storm day.

## 2. What we already know (leakage)

These ewg-1 results shaped this design and cannot confirm it (near leads, 2025-26):

| Seen | Value |
|---|---|
| Today's app, average error in the high/low ratio (log) | 0.460 |
| NBM fix, gain over today's app | 0.074 (0.056 to 0.092) |
| Pairs' own 10-winter ratio, gain over the NBM fix | 0.099 (0.068 to 0.130) |
| High/low ratio: observed / NBM fix | 1.21 / 1.18 |
| Water bias (log) below mid, today to fix | +0.019 to -0.074 (failed: up 0.055, limit 0.05) |
| Water bias (log) near mid, today to fix | +0.127 to +0.124 |
| Water bias (log) above mid, today to fix | -0.061 to +0.028 (5 stations) |
| Error budget (run 52229403921), our water / board water, all days, leads 1-3, 2025-26 and this season to 12-25 | Rockies: 1.24 on slope boards, 1.80 at base and valley boards. California and Nevada: 1.35 and 1.44 |

What follows from that:

1. **A station's own long-term ratio beating today's app is close to a known result.** The open question is whether a ratio **learned from other places** does.
2. **The base is a level problem as well as a shape problem.** Today's water is about 13% too wet at mid stations and 2% at below-mid ones. The two groups cover different resorts, so this is a lead, not a cause. A correct shape can still make the base too dry. The boards point the other way, to a base that is too wet, so the two kinds of low gauge disagree.
3. **The NBM fix did nothing on 42% of pair-day-leads (no fit).** A fixed ratio acts on all of them, so its average cut at the base could be larger.
4. I also know the Jackson plot totals (steep below mid, gentler above) and the Wasatch slopes for December 2025 to February 2026. For that reason there is **no bend at mid** in the method: the only evidence for one is data we have seen.

## 3. The fix

**Water factor:** `g(h) = limit( exp( b x (h* - mid) ), 0.5 to 2.0 )`, and `water(h) = blend water x g(h)`.
`b` is one number per resort, the same for every storm and lead. g is exactly 1 at mid. The headline number, rankings, deal breakers, weights and factors do not move. Snow is then made as in ewg-1: today's ratio, rain rule and snow line, applied once.

### Where b comes from

1. **Training data:** SNOTEL precipitation gauge, November to April, winters 2014-15 to 2023-24. Only days when both stations report. At least 6 shared winters.
   **Station pool:** every SNOTEL station in the ten western states in the list saved on 2026-12-28 (`elevwater/ewg-1/meta/stations.json`), open or closed today, near a resort or not. A slope learned from mountains does not depend on whether a lift stands on them.
2. **Training couples:** any two stations 200 m or more apart in height and 30 km or less apart on the ground, state lines ignored. For each: `s = ln(high total / low total) / height gap`.
   **Where a couple is:** at the midpoint between its two stations. Its slope is the average change from one end to the other, so the midpoint is the place it describes. No end is ever more than 15 km from it.
   **Distance**, everywhere in this file, runs from that midpoint to the target: the resort's forecast point, or the midpoint of a test pair. The same distance sets the weight in step 3 and the 100 km limit, so a couple can never count toward a minimum and then carry a different weight. Asking for both ends, or either end, inside the circle would measure where the stations are, not where the slope applies.
   **Why 100 km:** roughly one range and its lee side. Further out, a couple usually belongs to another barrier with other storms. This is a judgement, not a measured length. It is the same limit as step 7.
3. **Local slope:** the average of s over couples within 100 km of the target, weighted by (height gap)^2 x exp(-distance^2 / (2 x sigma^2)). Each station's total weight is capped at 1, so one busy station cannot dominate.
4. **Pull toward the West:** `b = (n x local + k x West) / (n + k)`, where n is the effective number of couples.
5. **Reliability:** multiply b by L, between 0 and 1. L is how much of a predicted ratio shows up at places left out.
6. **Only three numbers are fitted:** sigma from {50, 100, 200 km}, k from {2, 5, 10}, and L. All use training winters only. Each training couple is predicted with every station within 50 km of either of its ends left out. When a test pair is scored, they are chosen without any station within 50 km of any pair in its area ("area" is defined in section 6). After Stage A opens they are frozen.
7. **No reaching past the data:** `h*` is held between the lowest and highest training station within 100 km of the resort.

**Not allowed:** a base floor, half-strength factor, offset or bend chosen because ewg-1 failed by 0.055.

### A resort with no paired gauges: Jackson

- The committed resort list (322 stations) has 15 within 100 km of Jackson; the wider pool adds more, not yet listed here. The nearest are Phillips Bench (2,490 m, 10 km), Grand Targhee (2,822 m, 22 km) and Pine Creek Pass (2,045 m, 29 km). ewg-1's pairing rule gives none of them a partner.
- Jackson gets b from the wider couples around it, pulled toward the West. It is an estimate from neighbours, not a Jackson measurement.
- Its lifts run from 1,926 m to 3,169 m; the stations cover 2,045 m to 2,923 m. Beyond those heights water stays flat, so the lowest 119 m and top 246 m get no extra change.
- **Eligible** if there are at least 3 couples within 100 km (midpoint to resort) that share no station. Otherwise g = 1 and the sheet says so.
- Vermont, New York, Canada and overseas stay at g = 1.

### PRISM: a cross-check, not the main source

PRISM's 1991-2020 averages have an 800 m version, so they could give base, mid and top values on the mountain itself. They are not the main source for two reasons:

- **They leak.** PRISM's dataset document lists SNOTEL, COOP and CoCoRaHS as precipitation inputs. Its averages also cover Stage A's winters. It would look good at stations it was built from, which says little about a place with none.
- **The license is not fully clear.** The terms say data may be freely reproduced and distributed, with attribution. They do not mention commercial use or derived products. **FLAG: get a written answer from PRISM before anything built on it ships.**

**Fixed use:** if our base-to-top ratio and PRISM's differ by more than 1.25 times at a resort, that resort stays at g = 1 and is listed. This uses no outcome. PRISM's scores are printed separately for stations in and out of its station list, and carry no verdict. If PRISM is not approved, the check is dropped before the file binds and the report says so.

SNOTEL is federal data we already use. I believe it is free of restrictions, but I did not check its terms today.

### Map

Height must be counted once. On days with an NBM water fit, the pattern is NBM water over NBM's water line at that height, so the pattern carries no height change and g supplies it. On other days today's snow pattern stays. **Known gap:** today's snow line cannot fall with height, so a falling day could be counted twice. The build must hold g x pattern within 5% of the true value on rising, falling and rain-at-base test mountains, or the map keeps today's profile that day.

## 4. The base, decided now

1. **Two halves, two verdicts:** above mid (g over 1) and below mid (g under 1; reversed if b is negative). The base cannot go live because the top passed.
2. **The base limit stays at 0.05**, the rule ewg-1 failed. It is not loosened.
3. **No level correction.** If the base fails because the blend's water is off, that is the blend's problem and needs its own test.
4. **The report splits any base miss** into shape error (couples) and level error (blend at mid), so a failure tells us what to fix.
5. **If only the top passes**, the base stays as in today's app and is labelled "Temperature only". The profile then has a kink at mid. Jackson's base, where most of the visible error seemed to be, would still look too high.

**Separate verdicts are a new rule and need Brian's approval.** Under ewg-1's rule, harm in any tier turned both halves off. ewg-1 stays FAIL. I propose the split knowing its result (section 10). Without his yes, ewg-1's rule stands.

## 5. What is unopened

| Data | Status | Use |
|---|---|---|
| 2024-25, 2025-26 | **Used.** Pairs and guard stations scored | None. Not for fitting or for a verdict |
| 2014-15 to 2023-24 | Winter totals of ewg-1's pairs used for its reference ratio | Training only |
| **2004-05 to 2013-14** | **Never scored by height, as far as I know. Not untouched:** `scripts/season/normals.json.gz` holds daily snow-water readings for these winters, including both ends of 7 test pairs (2 of them in Utah), and the app uses its long-term medians | **Stage A** |
| 2026-27 up to the day this binds | **Partly opened by height.** The error budget split slope and base boards through 12-25, pooled with 2025-26 | None. Left out of every verdict |
| **2026-27 after binding, and 2027-28** | Not yet fallen | **Stage B** |
| ewg-1's low-board snow scores, 2025-26 | Unopened, but too short (16 of 20 weeks). Water at low boards that winter was opened by the error budget | Stay closed |

**Stage B dates, fixed now:**

- **Top and shape:** storms from the day after binding to 2027-12-10, November to April only. One look on **2027-12-15**. January to April gives about 17 weeks and November to 10 December about 6, so 20 of about 23 must have a storm. That is tight. **Binding on about 20 January 2027 leaves zero slack: about 20 weeks remain, and every one would need a storm. Later than that, 20 cannot be reached and the look moves to 2028-05-01.** Binding in the first days of January leaves about 3 weeks to spare. If it is still short, the look moves to 2028-05-01.
- **Base:** opened only once set L meets its minimums. Until then no below-mid score is computed. ewg-1's boards gave 16 storm weeks in a whole winter, so the base will **probably stay unchecked on 2027-12-15**. Its next date is 2028-05-01, using all days since binding.
- Only counts may be read before a look. No minimum is lowered.

**The pairs in the normals file:** 7, of which 2 are in Utah and outside the verdict. Of the other 5, only 3 are among the 27 that qualify: Beaver Ck Village / Vail Mountain, Dry Lake / Tower, and Chocolate Gulch / Lost-Wood Divide. They stay in Stage A. The result is also printed without them (24 pairs, sign only, no verdict), and must have the same sign. Nobody may compare their readings by height before the score.

**Is there an honest route sooner?** Only for the shape: Stage A. It cannot test the base, because we hold no blend forecasts for those winters. Rebuilding the blend from older model archives would score a different model mix, so I do not propose it.

ewg-1 reserved a look on 2027-05-01. That fix has failed, so the look must be **cancelled** when this binds: opening it would spoil Stage B. **It is still live on main** (`"look": "2027-05-01"` in `scripts/elevwater/ewg-1.json`, and in ewg-1's text). The commit that binds ewg-2 must also cancel it there, by a dated amendment. Not edited now. The NBM fix is only a reference in Stage B.

## 6. Test sets and held-out stations

| Set | Rule | Role |
|---|---|---|
| **P** | ewg-1's frozen pairs: 42 outside Utah (1 has no high gauge), 13 in Utah | Decides. Utah: Stage B only; in Stage A it is printed separately |
| **T: Teton and Yellowstone** | New: 200 m or more, 30 km or less, within 100 km of Jackson, state lines ignored, each station used once | Wyoming's own check, outside the pooled verdict |
| **G** | SNOTEL within 15 km of a western resort, by tier, as in ewg-1 | Harm check, Stage B |
| **L** | Snow boards below mid, as in ewg-1. 30 of the 208 are in Wyoming | Clears or blocks the base, Stage B |
| **S** | Jackson patrol plots, if permission is given | Printed only |

**Set T from positions and heights alone:** Base Camp and Two Ocean Plateau (671 m apart in height), Granite Creek and Gros Ventre Summit (606 m), Pine Creek Pass and Phillips Bench (445 m), Snake River Station and Thumb Divide (326 m). The list is frozen before readings are joined. Only one of the four is in the Tetons near Jackson.

**Holding out:** for every test pair, all training stations within 50 km of either station are removed, along with the pair. This is harsher than real use, where Jackson may use Phillips Bench. The as-used version is printed beside it and carries no verdict.

**Area, fixed 2026-12-29, not counted:** two test pairs are in the same area if their midpoints are 50 km or less apart, and chains join (A near B, B near C: one area). State and range lines are ignored. **Why 50 km:** it is the hold-out distance. This file already treats ground within 50 km as too close to be a new place, so pairs that close cannot count as two new places either. The by-area range resamples whole areas. **Fewer than 10 areas is too few to resample, and the stage is UNINFORMATIVE.** Limit: areas 50 to 100 km apart can still share training couples, so this range may be somewhat too narrow. Rule 4 (leave a range out) is the second guard.

**Winters per test pair, Stage A:** the pair needs at least **5 shared winters** in 2004-14, so that no winter is more than about a fifth of its record and the mix of pairs stays much the same from year to year. It also needs 6 shared winters in 2014-24, because rule 3 compares with the pair's OWN ratio and that is the training rule.
**Stage B, Utah included:** both gauges still reporting, and at least **5 usable storms** for the pair when the counts are read (so no storm is more than a fifth). Dates cannot show that; the counts step will.
**A range counts toward the 4 only with 2 or more such pairs.** One pair is a place, not a range.

**Minimum after holding out:** at least 3 couples within 100 km of the pair (midpoint to midpoint) that share no station, the same rule a resort must meet. A pair with fewer is left out of the verdict and counted; it is never scored on the West average alone. At least 25 pairs in 4 ranges must remain, or the stage is UNINFORMATIVE.

**SNOTEL coverage is not proven.** Some records start late: in the normals file, Grand Targhee's snow-water readings begin in winter 2006-07. **Before binding**, count the precipitation-gauge winters for every station in both periods, from station lists only, never values. Listed dates are upper bounds, because a gap inside a record does not show. The real count is read again at the counts step, and a stage that falls short there stops.

**Second count, run 52459854326 (2026-12-29, commit 9f7f4e16, dates only; the rules were committed first, in 0a83143a):**

| | Needed | Listed dates allow |
|---|---|---|
| Training | - | 816 stations, 752 couples |
| **Stage A** (42 pairs outside Utah) | 25 pairs, 4 ranges | **27 in 4:** Cascades 10, Colorado 6, Northern Rockies 6, Sierra 5 |
| **Stage B** (55 pairs with Utah) | 25 pairs, 4 ranges | **47 in 6:** Utah 13, Cascades 12, Colorado 7, Northern Rockies 7, Sierra 6, New Mexico 2 |
| Set T | 3 pairs | All 4, with ten winters in both periods |
| Resorts with 3 couples | - | 39 of 40, Jackson included; Mammoth has too few and stays at g = 1 |

- **Stage A clears by 2 pairs only.** Gaps inside records could still sink it. If fewer than 25 are left at the counts step, **Stage A is dropped for good:** nothing is scored, no rule is changed, no other version is counted, and it is reported as UNINFORMATIVE. Stage B still runs, with no preview.
- **The pool was widened AFTER the first count failed.** The reason (a slope does not depend on a lift) stands on its own, but it was not written before that failure.
- **Like for like, 5 or more winters: 19 pairs in 3 ranges before, 27 in 4 now.** The first count's headline of 22 in 3 asked for only 1 winter.
- **Rule versions seen: four.** Midpoint on 322 stations (run 52454998697) and this one are in run logs. "Both ends" (19 pairs) and "either end" (up to 27 in 5 ranges) came from the verifier's own side calculation; no run log holds them. There will be no fifth.
- 9 of the 13 Utah pairs would also qualify for Stage A. They stay out of its verdict, as before.

## 7. Rules

**Compared at each pair-storm** (daily checks and 1.27 mm softening as in ewg-1).

**Storm:** a storm day is ewg-1's: at least half of a range's reporting stations gain 2.5 mm or more. Storm days no more than 2 days apart are one storm, which is the house rule on main and the grouping of the wet-snow test. ewg-1 cut long storms at 5 days. Totals here keep that cut, but **the pieces of one storm stay together and count once**, in every minimum and every resampling. Samples are reported three ways: pair-storm rows, independent station-days and independent storms.


- **LIVE:** ratio 1, today's app. The main baseline.
- **LONG:** this fix, with all stations within 50 km of the pair held out.
- **OWN:** the pair's own 2014-24 ratio, the climatology baseline. LONG should not be expected to beat it, because a place with no gauge cannot have it.
- **NBM fix:** Stage B only, for reference.

**Main measure:** `gain = |ln R - ln LIVE| - |ln R - ln LONG|`, where R is the observed high/low ratio. 95% ranges, 2,000 draws, seed 20261228. Resampled three ways: **by storm** (the house rule), **by week across all ranges** (ewg-1's rule, because one storm can cross several ranges) and **by area**, because the claim is about new places. All three must pass.

### Minimums

| | Stage A | Stage B |
|---|---|---|
| Storm weeks | 100 | 20 |
| Pairs / ranges (2 or more pairs each), after holding out | 25 / 4 | 25 / 4 |
| Shared winters, or usable storms, per pair | 5 winters | 5 storms |
| Held-out training couples per pair | 3 | 3 |
| Areas | 10 | 10 |
| Range-storms, uncut | 100 | 15 |
| Usable pair-storms | 70% | 70% |
| Each guard tier | not tested | 30 station-days of 10 mm or more, 12 weeks |
| Above-mid tier, also | not tested | 5 stations in 3 ranges, no station with over 40% of the 10 mm station-days |
| Set L | not tested | 20 weeks, 15 boards, 30 cases where the arms disagree at 4 in |
| Set T (for "Wyoming checked") | 3 pairs, 30 storms | 3 pairs, 8 storms |

The list holds only 6 above-mid stations in 4 ranges, Utah included, so losing two makes the top "not checked".

Below a minimum means "not checked", never passed. Counts are printed and read before any score.

### Stage A: PASS needs all of
1. All three ranges of the gain are wholly above 0.
2. The gain is at least 10% of LIVE's error.
3. LONG keeps at least half of OWN's gain over LIVE. If not, a ratio does not travel well enough to use at resorts without gauges.
4. The gain stays positive with any one range left out.
5. LONG's average signed error is no larger than LIVE's.

**FAIL** (any of the three ranges wholly below 0, or rule 3 or 5 broken): ewg-2 ends and Stage B is not run. **Anything else is UNINFORMATIVE:** Stage B still runs, with no preview.
**Set T:** a negative average gain in Stage A keeps Wyoming at g = 1.

### Stage B: verdict
Near leads 1 to 3 decide leads 0 to 3. Leads 4 to 7 are read only if near passes, and must pass the same harm rules. Forecasts are the blend **as issued**, public inputs only, so the score with paid inputs off is the only score.

- **Shape, needed for either half:** Stage A's rules 1, 2, 4 and 5 on Stage B's days, and a positive gain on the pillow in cold storms (5 range-storms or more).
- **Above mid passes if** the above and near-mid tiers are checked; CSI at 10 or 20 mm is not worse by 0.02 or more with its 90% range wholly below 0; |ln(forecast/observed)| rises by no more than 0.05; and the map's wet bias rises by no more than 0.05.
- **Below mid passes if** the same tier rules hold below mid; set L meets its minimums; error in base water is lower than LIVE's; CSI at 4 in is not lower; and there is no harm at 4 or 6 in.
- POD, FAR, CSI, frequency bias and Brier are printed by lead, tier and storm type (cold, warm).
- **A half that fails is off. A half not checked is preview at most.** No second try with other constants on any winter used here.
- **Wyoming:** g = 1 if set T's average gain is negative. If set T is short, a passing half may still apply there, labelled "not checked here".

**Stops:** one scoring run for Stage A, one for the top and shape, and one for the base, each with ewg-1's "started" marker (amendment A6). Any unit error, duplicate station-day, paid row, or g other than 1 at mid stops the run. Everything is saved under `elevwater/ewg-2/`; `elevwater/ewg-1/` is frozen and only read. Benchmarks and Jackson totals are alarms, never tuning targets.

**Can Stage B see a gain?** ewg-1's 26 weeks gave a range of about 0.018 either side. A gain near 0.05 should show by week. The by-area range will be wider, and I do not know by how much.

## 8. What this cannot prove

- **Jackson's summit or base.** No set T station is on the resort.
- **Storm-to-storm change.** One ratio for every storm will be wrong in blocked or upslope storms, where the base can get as much as the top.
- **Height or position.** Couples up to 30 km apart mix height with rain shadow, more than ewg-1's pairs did.
- **Wind, drifting and summits.** SNOTEL gauges sit in sheltered clearings and miss some blown snow. If high gauges miss more, the true ratio is steeper than ours.
- **Which stations survive.** Stage A can use only stations with 5 shared winters in 2004-14: 27 of 42 pairs at most. New Mexico has none, and Wyoming is only in set T.

## 9. Now, later, and cost

| When | Step | Owner and model |
|---|---|---|
| Done | Count SNOTEL gauge winters, dates only (runs 52454998697 and 52459854326) | forecasting, Opus 5.6 |
| Then | Verifier review; bind on main | verifier, Opus 5.6 |
| After binding | Rules file, set T list, slope fitting and scorer, tested on made-up data (finds a planted gain, passes a null about as rarely as it should) | forecasting, Opus 5.6 |
| After binding | Extractor: R2 first, then only missing station-winters | data-engineer, Sonnet 5.6 |
| After binding | Manual job with skip-if-present and counts mode by default | ops, Sonnet 5.6 |
| After binding | Stage A: counts, one score, independent recount | forecasting and verifier, Opus 5.6 |
| Both winters | Check that as-issued blend, gauges and boards are being saved for Stage B. **Counts only** | data-engineer, Sonnet 5.6 |
| 2027-12-15 | Stage B, top and shape, one look | forecasting and verifier, Opus 5.6 |
| 2028-05-01 | Stage B, base, if set L is full by then | forecasting and verifier, Opus 5.6 |
| Only after a pass and a separate yes | App and map change behind `forecast.elevationWater`, which stays off until then | product-ux and data-engineer, Sonnet 5.6 |

**Data cost.** Training now needs up to 816 stations x 10 winters (fewer, since only stations in a couple count); Stage A adds up to 110 pair stations x 10, plus set T. That is at most about 9,300 station-winters, twice the earlier plan, less what ewg-1 already saved in R2. NRCS limited our requests on 2026-12-28, so the pull must be paced and resumable. Stage A needs no NBM files. Stage B needs NBM cut-outs for its days, for the map check and the reference arm. PRISM would be one small set of grids, size not checked. No new paid service.

## 10. Decisions for Brian

1. **Register ewg-2 and run Stage A?** The count is done and is just enough on paper. Recommended: yes, after the verifier passes this version. It can end a weak idea months early.
2. **Judge top and base separately?** This is a new rule. Recommended: yes, knowing the likely result is at best a changed top and an unchanged base. If no, nothing goes live until the base is checked, 2028-05-01 at the earliest on current board counts, and one failed half turns both off.
3. **Accept a verdict no earlier than 2027-12-15, and cancel ewg-1's 2027-05-01 look?** Recommended: yes. Results by height for November and December 2026 are partly open, so those days cannot count.
4. **PRISM:** may we use it as a cross-check, and will you send the license question?
5. **After a Stage A pass, allow a preview on your device only,** labelled "estimate, base not checked"? Recommended: yes. It would not be a claim of better accuracy.
6. **Hold the terrain-map scoring of 2026-27 until after 2027-12-15, and leave this winter's by-height tables from Verify unread until 2028-05-01?** You keep the digest and the paid benchmark; only four named files in the report stay closed. (Section 11.) Recommended: yes. Otherwise Stage B is no longer a clean test.

## 11. Other work this could collide with (checked 2026-12-29)

**Must be held or blinded, or Stage B is spoiled:**

1. **Verify, every day at 09 UTC**, holds this winter by height in six files:
   - In the encrypted report and the private bucket: `truth_windows.md`, `truth_scores.csv`, `matched_scores.csv`, `elevation_ratios.csv` (boards by height class, and low boards against the mid gauge).
   - In the private bucket only: `wpairs.parquet` (boards, with height class) and `pairs.parquet`, whose rows for the bottom and top tiers can hold SNOTEL gauges. So this touches the gauge stations as well as the base.
   - None of it is in the public log.

   **Closed from binding until the last Stage B look (2028-05-01 as planned):** the four report files, and any reading of the two tables by height, or of `pairs.parquet` rows other than mid, for days after binding.
   **Open as always:** the rest of the report, including `digest.md` with the paid benchmark, `report.md`, and the snow-ratio, blend, band and temperature reports. The digest scores snow and water at mid only. Jobs, and the tests listed below, may read the two tables if they print nothing by height.
   **How it is enforced:** today only by this rule and by what people open. The report may be decrypted; the four named files are then deleted unopened. Nothing in the code stops anyone. **A code change is advised before binding, not made here:** have `scripts/verify/open-report.sh` skip the four files by name, or have Verify seal them in a second bundle. That is safer, and a change to `verify.yml` is for ops with Brian's approval. The scores themselves do not change.
   **If one is read:** the date, the reader and what was seen are written here, and the affected result carries the note.
2. **The terrain-map plan** (`claude/plan-downscale-scoring-2026-12-01.md`, step 11; PR #12, dsg-1's G2, G3 and G4) would score the high/low ratio on 2026-27 in spring 2027. That is the same outcome as Stage B. **Rule: it waits until after the 2027-12-15 look. Saving the map values (PR #12) may go on; scoring them on 2026-27 may not, G2 included: it compares yes/no hits at stations of different heights.**
3. **The error budget** split boards by height once, by hand. It must not be rerun by height on days after binding.
4. **ewg-1's look on 2027-05-01** is still live in `scripts/elevwater/ewg-1.json` on main. It must be cancelled there in the commit that binds ewg-2 (section 5). Its code must not be run on 2026-27.

**Shares stations or days, but compatible:**

- **Wet-snow tests** (branch `claude/prereg-wet-snow-2026-12-28`; looks 2027-05-01 and 2028-05-01). 10 of its 22 boards are in our set L. Of its 31 stations, 24 are guard stations and 8 are ends of test pairs. It prints pooled water and snow scores, not by height and not by pair. Accepted and disclosed. **The base result is also printed without those 10 boards, and must have the same sign.**
- **Weekly refit, issued-forecast score, forward test:** mid stations only. A refit may change the blend. Both arms use the blend as issued, so both change together.
- **Ensemble-row hindcast** (on main since 2026-12-29 05:53 UTC, `scripts/ensrow/`, started by hand): mid stations only. It scores past winters, and its live check reads this winter's 6-day odds at those mid stations. Nothing by height.
- **Season file, daily and public:** shows each nearby station's snow water as a percent of its median, with its height. That is a season total, not a storm ratio or a score. Accepted and disclosed. Nobody compares it for the two ends of a test pair.
- **Lone Mountain check of the 3D viewer:** one mid station, no second height.
- **Cascades and Tahoe designs (PR #25, #31, #39, #45, #46) and snow-lab imports (PR #78):** past winters or no score of 2026-27 by height today. If one is later run on days after binding and split by station height, rule 2 applies. The snow-lab history is not used here.

**No overlap:** the wind test (ridge gusts, its own bucket folder).

**Plumbing:** ewg-2 must not share ewg-1's bucket folder, "started" marker or result file. `held.py`, `extract.py` and `pull_metadata.py` have `elevwater/ewg-1/` written into them, so ewg-2 needs its own prefix there before anything is built. The `elevwater` job queue holds one waiting run; a third start cancels the one waiting. Start ewg-2 jobs one at a time.

## Sources
- PRISM terms: https://prism.oregonstate.edu/terms/ (stored copy, retrieved 2026-12-28)
- PRISM datasets, networks and 800 m access: https://data.prism.oregonstate.edu/PRISM_datasets.pdf
- ewg-1 result: run 52448870389 and `claude/state-2026-12-28-elevation-test-result.md`
- This season's exposure: `claude/error-budget-2026-12-28.md`

## Changes after the verifier's review (2026-12-28)

1. 2026-27 by height is partly open: earliest verdict 2027-12-15 (sections 1, 5, 9, decision 3).
2. 2004-14 is "never scored by height", not untouched.
3. Separate halves are a new rule for Brian; station and range minimums added above mid.
4. The base will probably stay unchecked at the first look.
5. A minimum for held-out couples.
6. SNOTEL coverage is counted before binding.

Added by the forecasting agent while applying these: the base's own date (2028-05-01), the cancelled ewg-1 look, and the error budget's board results in section 2.

## Changes on 2026-12-29 (written before the second count)

1. Distance is defined once: couple midpoint to target, 100 km, for the weight and the minimum alike. This is the reading the first count used. The verifier's side calculation also tried "both ends" (19 pairs) and "either end" (up to 27 in 5 ranges); the one that passes was **not** chosen.
2. Training pool widened from the 322 stations near resorts to every SNOTEL station in the ten states.
3. New minimums: 5 shared winters per Stage A pair, 6 training winters for its OWN ratio, 5 usable storms per Stage B pair, 2 pairs for a range to count. All make passing harder.
4. The same rules apply to Stage B, with Utah.
5. Storms follow the house rule and are never split for counting or resampling. Resampling by storm is added.
6. Conflicts with other work: section 11.
7. "Area" is now defined (section 6): test pairs chained within 50 km, at least 10 areas. Not counted.
8. Pine Creek Pass is 695:ID, so its name is looked up in the whole list, not only in Wyoming.

**After the verifier's second PASS WITH CHANGES (on 68bcd5b1, same day):** area defined; Stage A is dropped, not redesigned, if short; the unread rule covers six files and leaves the digest open; the pool's timing and the like-for-like count disclosed; normals pairs corrected; dsg-1's G2 held; ensemble-row hindcast listed; ewg-1's look flagged as still live on main; zero slack on 20 January. The 10-area minimum is the forecasting agent's addition and has not been checked. No count, run or reading was made for these changes.
