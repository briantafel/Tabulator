# DRAFT, NOT YET BINDING. Elevation water from long-term station ratios (test id `ewg-2`)

Written 2026-12-28 by the forecasting agent. Successor to `ewg-1` (`claude/prereg-elevation-water-2026-12-28.md`), which FAILED in run 52448870389.
**Revised again 2026-12-29** (rules for distance, station pool, winters per pair, storms, and section 11 on conflicts with other work). Those rules were committed on branch `data/ewg-2-station-count` before the new count was run.
**Verifier:** last check on 4d6bc4a3, 2026-12-29, PASS WITH CHANGES; those changes are in this text. **The sixth rule version (2026-12-29, later the same day) has not been checked.** It stays a DRAFT until the binding commit (section 9).
**Design only.** The only code and runs are three station-list counts (dates, no readings). Station positions and heights were read from the committed list `scripts/elevwater/lists.json`; no readings were opened. This binds only when Brian approves it, a verifier passes it, and it is committed to main. No live number changes.

**Redesigned 2026-12-29 on Brian's direction:** use the data sooner, confirm on schedule. Data is now sealed by station, not by calendar (section 5); a labelled estimate may ship early (section 12); the first verdict moves to May 2027. **Every rule marked [K] was written knowing ewg-1's result.**

## 1. In short

- **Idea.** ewg-1 took each day's height change from NBM. ewg-2 uses a fixed long-term ratio learned from many winters of mountain gauges.
- **Stage A, January 2027.** Winters 2004-05 to 2013-14 can test whether a ratio learned elsewhere works at a place we left out. No forecast is needed, because today's app is simply "ratio 1".
- **Use now:** above mid only, labelled an estimate, off by default. Anyone can turn it on in Settings. On for everyone only after a Stage A pass and Brian's separate yes (section 12).
- **Stage B, the verdict.** Top and shape: first look **2027-05-05**, second and last **2028-05-01**. A May 2027 verdict is possible, not likely, if binding slips past about 10 January. Base: 2028-05-01.
- **Main weakness: the base.** It does not ship early. Low snow boards are few, and a long-term ratio makes the base drier on every storm day.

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

1. **Training data:** SNOTEL precipitation gauge, November to April, **ten winters, 2014-15 to 2023-24**. Only days when both stations report. At least 6 shared winters.
   **Winter 2023-24 is back in** (Brian, 2026-12-29, recorded in the test list, `winter-2023-24-training`). It was held for a few hours for a replay that is now dropped (section 14). **The price is permanent:** once these slopes have learned from it, no height rule, alone or together with the any-snow model, may ever be judged on January to April 2024.
   **Where what we learn from it lives:** the readings stay in the archive with every other winter (R2 `archive/source=snotel/`, months 2023-11 to 2024-04) and under `elevwater/ewg-2/`; the slopes go in this test's frozen slopes file; the test list entry is the index for every model and agent.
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

1. **Two halves, two verdicts [K]:** above mid (g over 1) and below mid (g under 1; reversed if b is negative). The base cannot go live because the top passed.
2. **The base limit stays at 0.05**, the rule ewg-1 failed. It is not loosened.
3. **No level correction.** If the base fails because the blend's water is off, that is the blend's problem and needs its own test.
4. **The report splits any base miss** into shape error (couples) and level error (blend at mid), so a failure tells us what to fix.
5. **If only the top passes**, the base stays as in today's app and is labelled "Temperature only". The profile then has a kink at mid. Jackson's base, where most of the visible error seemed to be, would still look too high.

**Separate verdicts are a new rule and need Brian's approval.** Under ewg-1's rule, harm in any tier turned both halves off. ewg-1 stays FAIL. I propose the split knowing its result (section 10). Without his yes, ewg-1's rule stands.

## 5. What is unopened

| Data | Status | Use |
|---|---|---|
| 2024-25, 2025-26 | **Used.** Pairs and guard stations scored | None. Not for fitting or for a verdict |
| 2014-15 to 2023-24 | Winter totals of ewg-1's pairs used for its reference ratio. 2023-24 also scored the ensembles at mid stations | Training only. **Never a height verdict** |
| **2004-05 to 2013-14** | **Never scored by height, as far as I know. Not untouched:** `scripts/season/normals.json.gz` holds daily snow-water readings for these winters, including both ends of 7 test pairs (2 of them in Utah), and the app uses its long-term medians | **Stage A** |
| 2026-27 from 1 November, **high/low ratio at the sealed pairs** | **Not computed by anyone, as far as I know.** The error budget split boards by height, and compared gauges only where they stand 300 m or less apart, pooled over winters | **Stage B, shape only [K]** |
| 2026-27 up to the day this binds, all else | **Partly opened by height** (error budget, boards, to 12-25) | None. Left out of every tier and base verdict |
| **2026-27 after binding, and 2027-28** | Not yet fallen | **Stage B**, sealed set only |
| ewg-1's low-board snow scores, 2025-26 | Unopened, but too short (16 of 20 weeks). Water at low boards that winter was opened by the error budget | Stay closed |

### Sealed by station, not by calendar

Only a fixed set of places is reserved for this verdict. **Everything else is open today**, to PR #12, daily Verify, the error budget and anyone else.

| | Sealed | Open |
|---|---|---|
| SNOTEL (322 in the list) | **124:** both ends of the 42 pairs outside Utah (84), set T (8), and the guard stations outside Utah that are not already pair ends; plus Thaynes Canyon, 814:UT | **198:** the other 52 in Utah and 146 elsewhere |
| Low boards (208) | **198** | **10** that Verify and the wet-snow test already use: CO-GN-18, CO-SM-25, CO-SU-67, ID-BN-7, ID-TT-1, MT-FH-11, MT-GN-21, NM-SF-76, NM-TS-33, WY-TT-22 |

- **How it was chosen:** from positions, heights and existing use only. No reading was opened. **[K]** Utah is open because its slopes were already seen, which makes it the weakest judge. It is also where PR #12's stations are.
- **Why this size:** 34 of the 42 pairs passed the date count, in 5 ranges, so 9 can be lost before the 25-pair minimum. The top tier has only 6 stations anywhere and needs 5, so all 6 are sealed, Utah's one included. That leaves PR #12 with 13 of its 14 stations; it needs 8. Its station list is frozen, so dropping one needs a dated new version of its rules (dsg-1) before it scores any 2026-27 day.
- **What is closed:** at a sealed place, **for days from 2026-11-01 on**, any comparison by height: the ratio of a pair, or a score by tier. Earlier days are not closed by this rule, so training and Stage A can run. Pooled scores and scores at mid stay open everywhere.
- **The one exception:** the stop-only check in section 12, rule 3. It reads sealed top stations and prints one word.
- **A known leak:** Verify's `elevation_ratios.csv` divides open boards by the mid gauge near the same resort, and some of those gauges are sealed. It is pooled by region and compares a board with a mid gauge, never the two ends of a pair. Disclosed, not excluded: excluding it means changing a protected scoring file. If Verify starts using another low board, that board becomes open and leaves set L by id, whatever it says.
- **Until when:** the last look that uses it.
- **Enforcement:** a list `scripts/elevwater/ewg-2-sealed.json`, one shared function that refuses sealed ids for those days, called by every script that scores by height, and a test that fails if one does not. **It is built before any new by-height scoring at open stations starts.**
- **Fixed at binding, by fingerprint:** this text, the rules file, the station and board lists, the sealed list, the method, and the Stage A code. After training and before Stage A is scored: sigma, k, L and every slope, resort and test pair. The Stage B scorer is fingerprinted before 2027-03-01, on made-up data only, and may not add or change a rule.
- **No amendment after binding.** Verify already writes by-height tables for this winter every day, so there is no later moment when nobody could have seen something. A code error may be fixed only if no rule changes, with a dated note and the verifier's check.
- **What this costs:** Utah's 13 pairs leave the verdict. Storms cross borders: by the verifier's count, 107 of the 124 sealed stations are within 30 km of an open one, and 44 within 15 km. So open results do hint at sealed ones. That cannot bend the answer as long as the rules are frozen: **nothing seen at open stations may change this test.**

### Stage B dates, fixed now

- **Look 1, 2027-05-05: top and shape.** Shape uses sealed-pair storms from **2026-11-01** to 2027-04-30, about 26 weeks, against a minimum of 20. **[K]** About two months of those storms fell before binding, so this rests on nobody having opened them, not on it being impossible. As a guard, the average gain must also be positive on the days after binding alone. Tier checks (above and near mid) use only days after binding. They need 12 weeks with a 10 mm day. ewg-1's top stations had 21 such weeks in all of 2025-26 (run 52448870389), about 0.8 a week, so 12 take about 15 weeks. **Bind by about 10 to 12 January. That has almost no slack.** Later than that, a May 2027 verdict on the top is possible but not likely.
- **What look 1 can say.** The first line that fits, in this order:

| Outcome | When | What follows |
|---|---|---|
| **NOT SCORED** | Any minimum for shape, near mid or above mid is short | Nothing is computed. The look is not spent. Look 2 is then the only look, still at 97.1% |
| **FAIL, final** | Any of the three ranges wholly below 0; or LONG's signed error larger than LIVE's; or any harm limit broken near or above mid | The estimate comes off. No look 2 |
| **PASS** | Every shape rule and every above-mid rule holds | The top half may go on as confirmed. No look 2 |
| **UNINFORMATIVE** | Anything else: a range that includes 0, a gain under 10%, a sign that flips with one range left out or on the days after binding, or too few or non-positive cold storms on the pillow | Look 2 runs |

- **Look 2, 2028-05-01:** the same rules, with 2027-28 added, after NOT SCORED or UNINFORMATIVE only. It is the last.
  - **UNINFORMATIVE or NOT SCORED at look 2:** the test ends without a verdict for the top (for the base, see below), the estimate comes off for everyone, and nothing is claimed. Going on needs a new test on new days.
- **Harm limits at two looks:** they are not tightened, because **every route to a PASS has to clear the first scored look**, and breaking a limit there is final. The cost is on the other side: a harmless fix has two chances to fail by bad luck.
- **What the 0.05 limit does not do:** it is checked on the measured value, with no range around it. **A fix whose true harm sits exactly at 0.05 would pass about half the time,** and one a little worse would still pass sometimes. A PASS means "no harm above the limit was measured", not "no harm".
- **Price of two looks:** each uses 97.1% ranges instead of 95%, so the chance of a false pass stays about 5% in all. Ranges are about 11% wider. That is cheap here: ewg-1's by-week range was 0.018 either side, and would be about 0.020.
- **Why not a look in December 2027:** it adds about 6 storm weeks to look 1. It would cost strictness and tell us little.
- **Why not before May:** 20 storm weeks cannot exist before late March, and the tier checks end in April at best. Two or three weeks gained is not worth a third look.
- **Base:** 2028-05-01, one look, days after binding only. ewg-1's boards gave 16 storm weeks in a whole winter, so one winter cannot reach 20. **What can happen to it, fixed now:**

| By 2028-05-01 | Does the base get its look? | Which shape result it uses |
|---|---|---|
| Look 1 PASS | Yes | Look 1's |
| Look 1 FAIL **only** because of a harm limit above mid, with every shape rule met | **Yes.** The top is off for good; the base is judged alone | Look 1's |
| Look 1 FAIL on the shape, or on harm near mid | **No.** The test is over for both halves | - |
| Look 1 FAIL above mid, with the shape not established | **No.** FAIL is final, so there is no look 2 to settle the shape | - |
| Look 1 NOT SCORED or UNINFORMATIVE | Only if look 2, read first on the same day, meets every shape rule and near mid is checked and unharmed | Look 2's |

  - **The shape is scored at most twice, never a third time for the base.** The base look reads the saved shape result; it does not compute one.
  - **At look 2, if only the above-mid tier is short,** the shape and near mid are still scored, once, for the base. The top is "not checked" and comes off.
  - **At look 2, a harm break above mid alone** turns the top off and leaves the base its look. Harm near mid ends both, because mid is where the two halves meet.
  - **If the shape ends without a verdict at look 2, so does the base.** It is not scored, and the base stays as in today's app.
  - **If set L is short,** the base ends "not checked" and stays as in today's app. There is no later look.
- Only counts may be read before a look, apart from the stop-only check in section 12. No minimum is lowered.

**The pairs in the normals file:** 7, of which 2 are in Utah and outside the verdict. Of the other 5, only 3 are among the 27 that qualify: Beaver Ck Village / Vail Mountain, Dry Lake / Tower, and Chocolate Gulch / Lost-Wood Divide. They stay in Stage A. The result is also printed without them (24 pairs, sign only, no verdict), and must have the same sign. Nobody may compare their readings by height before the score.

**Is there an honest route sooner?** Only for the shape: Stage A. It cannot test the base, because we hold no blend forecasts for those winters. Rebuilding the blend from older model archives would score a different model mix, so I do not propose it.

ewg-1 reserved a look on 2027-05-01. That fix has failed, so the look must be **cancelled** when this binds: it would open the sealed pairs. The same goes for its fallback look on 2028-05-01. **It is still live on main** (`"look": "2027-05-01"` in `scripts/elevwater/ewg-1.json`, and in ewg-1's text). The commit that binds ewg-2 must also cancel it there, by a dated amendment. Not edited now. The NBM fix is only a reference in Stage B.

## 6. Test sets and held-out stations

| Set | Rule | Role |
|---|---|---|
| **P** | ewg-1's frozen pairs: 42 outside Utah (1 has no high gauge), 13 in Utah | The 42 decide, in both stages. Utah is open and never decides; in Stage A it is printed separately |
| **T: Teton and Yellowstone** | New: 200 m or more, 30 km or less, within 100 km of Jackson, state lines ignored, each station used once | Wyoming's own check, outside the pooled verdict |
| **G** | SNOTEL within 15 km of a western resort, by tier, as in ewg-1; Utah left out except Thaynes Canyon | Harm check, Stage B |
| **L** | Snow boards below mid, as in ewg-1. 198 of the 208 are sealed and count; the 10 open ones do not | Clears or blocks the base, Stage B |
| **S** | Jackson patrol plots, if permission is given | Printed only |

**Set T from positions and heights alone:** Base Camp and Two Ocean Plateau (671 m apart in height), Granite Creek and Gros Ventre Summit (606 m), Pine Creek Pass and Phillips Bench (445 m), Snake River Station and Thumb Divide (326 m). The list is frozen before readings are joined. Only one of the four is in the Tetons near Jackson.

**Holding out:** for every test pair, all training stations within 50 km of either station are removed, along with the pair. This is harsher than real use, where Jackson may use Phillips Bench. The as-used version is printed beside it and carries no verdict.

**Area, fixed 2026-12-29 before it was counted:** two test pairs are in the same area if their midpoints are 50 km or less apart, and chains join (A near B, B near C: one area). State and range lines are ignored. **Why 50 km:** it is the hold-out distance. This file already treats ground within 50 km as too close to be a new place, so pairs that close cannot count as two new places either. The by-area range resamples whole areas. **Fewer than 10 areas is too few to resample, and the stage is UNINFORMATIVE.** **The verifier's count, from positions:** Stage A has 15 areas (13 at worst after losing two pairs; 9 if the distance were 100 km), Stage B has 17. The distance stays 50 km for the reason above, not because of that count. Limit: areas 50 to 100 km apart can still share training couples, so this range may be somewhat too narrow. Rule 4 (leave a range out) is the second guard.

**Winters per test pair, Stage A:** the pair needs at least **5 shared winters** in 2004-14, so that no winter is more than about a fifth of its record and the mix of pairs stays much the same from year to year. It also needs 6 of the 10 shared winters from 2014-15 to 2023-24, because rule 3 compares with the pair's OWN ratio and that is the training rule.
**Stage B, Utah left out:** both gauges still reporting, and at least **5 usable storms** for the pair when the counts are read (so no storm is more than a fifth). Dates cannot show that; the counts step will.
**A range counts toward the 4 only with 2 or more such pairs.** One pair is a place, not a range.

**Minimum after holding out:** at least 3 couples within 100 km of the pair (midpoint to midpoint) that share no station, the same rule a resort must meet. A pair with fewer is left out of the verdict and counted; it is never scored on the West average alone. At least 25 pairs in 4 ranges must remain, or the stage is UNINFORMATIVE.

**SNOTEL coverage is not proven.** Some records start late: in the normals file, Grand Targhee's snow-water readings begin in winter 2006-07. **Before binding**, count the precipitation-gauge winters for every station in both periods, from station lists only, never values. Listed dates are upper bounds, because a gap inside a record does not show. The real count is read again at the counts step, and a stage that falls short there stops.

**Second count, run 52459854326 (2026-12-29, commit 9f7f4e16, dates only; the rules were committed first, in 0a83143a):**

| | Needed | Listed dates allow |
|---|---|---|
| Training | - | 816 stations, 752 couples |
| **Stage A** (42 pairs outside Utah) | 25 pairs, 4 ranges | **27 in 4:** Cascades 10, Colorado 6, Northern Rockies 6, Sierra 5 |
| **Stage B** (55 pairs with Utah) | 25 pairs, 4 ranges | **47 in 6** when counted; **34 in 5** now that Utah is open: Utah 13, Cascades 12, Colorado 7, Northern Rockies 7, Sierra 6, New Mexico 2 |
| Set T | 3 pairs | All 4, with ten winters in both periods |
| Resorts with 3 couples | - | 39 of 40, Jackson included; Mammoth has too few and stays at g = 1 |

- **Stage A clears by 2 pairs only.** Gaps inside records could still sink it. If fewer than 25 are left at the counts step, **Stage A is dropped for good:** nothing is scored, no rule is changed, no other version is counted, and it is reported as UNINFORMATIVE. Stage B still runs, and the estimate stays opt-in.
- **The pool was widened AFTER the first count failed.** The reason (a slope does not depend on a lift) stands on its own, but it was not written before that failure.
- **Like for like, 5 or more winters: 19 pairs in 3 ranges before, 27 in 4 now.** The first count's headline of 22 in 3 asked for only 1 winter.
- **Rule versions seen: four.** Midpoint on 322 stations (run 52454998697) and this one are in run logs. "Both ends" (19 pairs) and "either end" (up to 27 in 5 ranges) came from the verifier's own side calculation; no run log holds them. That was meant to be the last. **A fifth follows, below.**
- **Fifth version, 2026-12-29: one change, winter 2023-24 leaves training.** The reason came from outside this count: that winter is needed unread for the replay of our own forecast. It was decided before its count was run and can only remove couples, never add them. The table above is the fourth version. The fifth version's count, run 52473614948 (commit 9d412a40, the rule was committed before it in the same branch; dates only):

| | Fourth version | **Fifth version** |
|---|---|---|
| Stations with 6 or more training winters / couples | 781 / 752 | **779 / 751** |
| Stage A | 27 pairs in 4 ranges | **27 in 4,** the same pairs. Still only 2 to spare |
| Stage B, Utah left out | 34 in 5 | **34 in 5** (47 in 6 with Utah) |
| Set T | 4 of 4 | **4 of 4,** nine training winters each |
| Resorts with 3 couples | 39 of 40 | **39 of 40,** Jackson included |

  Every pair keeps the held-out-couples answer it had. These are still upper bounds from listed dates.

- 9 of the 13 Utah pairs would also qualify for Stage A. They stay out of its verdict, as before.

## 7. Rules

**Compared at each pair-storm** (daily checks and 1.27 mm softening as in ewg-1).

**Storm:** a storm day is ewg-1's: at least half of a range's reporting stations gain 2.5 mm or more. Storm days no more than 2 days apart are one storm, which is the house rule on main and the grouping of the wet-snow test. ewg-1 cut long storms at 5 days. Totals here keep that cut, but **the pieces of one storm stay together and count once**, in every minimum and every resampling. Samples are reported three ways: pair-storm rows, independent station-days and independent storms.


- **LIVE:** ratio 1, today's app. The main baseline.
- **LONG:** this fix, with all stations within 50 km of the pair held out.
- **OWN:** the pair's own ratio over the same ten winters, 2014-15 to 2023-24, the climatology baseline. LONG should not be expected to beat it, because a place with no gauge cannot have it.
- **NBM fix:** Stage B only, for reference.

**Main measure:** `gain = |ln R - ln LIVE| - |ln R - ln LONG|`, where R is the observed high/low ratio. 95% ranges for Stage A and the base, 97.1% for each of Stage B's two looks; 2,000 draws, seed 20261228. Resampled three ways: **by storm** (the house rule), **by week across all ranges** (ewg-1's rule, because one storm can cross several ranges) and **by area**, because the claim is about new places. All three must pass.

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

The list holds only 6 above-mid stations in 4 ranges, Utah included. All are sealed. Losing two makes the top "not checked".

Below a minimum means "not checked", never passed. Counts are printed and read before any score.

### Stage A: PASS needs all of
1. All three ranges of the gain are wholly above 0.
2. The gain is at least 10% of LIVE's error.
3. LONG keeps at least half of OWN's gain over LIVE. If not, a ratio does not travel well enough to use at resorts without gauges.
4. The gain stays positive with any one range left out.
5. LONG's average signed error is no larger than LIVE's.

**FAIL** (any of the three ranges wholly below 0, or rule 3 or 5 broken): ewg-2 ends and Stage B is not run. The estimate comes off every device the same day. **Anything else is UNINFORMATIVE:** Stage B still runs, and the estimate stays opt-in.
**Set T:** a negative average gain in Stage A keeps Wyoming at g = 1.

### Stage B: verdict
Near leads 1 to 3 decide leads 0 to 3. Leads 4 to 7 are read only if near passes, and must pass the same harm rules. Forecasts are the blend **as issued**, public inputs only, so the score with paid inputs off is the only score.

- **Shape, needed for either half:** Stage A's rules 1, 2, 4 and 5 on Stage B's days, a positive average gain on the days after binding alone, and a positive gain on the pillow in cold storms (5 range-storms or more).
- **Above mid passes if** the above and near-mid tiers are checked; CSI at 10 or 20 mm is not worse by 0.02 or more with its 90% range wholly below 0; |ln(forecast/observed)| rises by no more than 0.05; and the map's wet bias rises by no more than 0.05.
- **Below mid passes if** the same tier rules hold below mid; set L meets its minimums; error in base water is lower than LIVE's; CSI at 4 in is not lower; and there is no harm at 4 or 6 in.
- POD, FAR, CSI, frequency bias and Brier are printed by lead, tier and storm type (cold, warm).
- **A half that fails is off.** A half not checked **at look 1** may stay opt-in until look 2. A half still not checked **at look 2** comes off (section 5). No second try with other constants on any winter used here.
- **Wyoming:** g = 1 if set T's average gain is negative. If set T is short, a passing half may still apply there, labelled "not checked here".

**Stops:** one scoring run for Stage A, one per look for the top and shape, and one for the base, each with ewg-1's "started" marker (amendment A6). Any unit error, duplicate station-day, paid row, or g other than 1 at mid stops the run. Everything is saved under `elevwater/ewg-2/`; `elevwater/ewg-1/` is frozen and only read. Benchmarks and Jackson totals are alarms, never tuning targets.

**Can Stage B see a gain?** ewg-1's 26 weeks gave a range of about 0.018 either side. A gain near 0.05 should show by week. The by-area range will be wider, and I do not know by how much.

## 8. What this cannot prove

- **Jackson's summit or base.** No set T station is on the resort.
- **Storm-to-storm change.** One ratio for every storm will be wrong in blocked or upslope storms, where the base can get as much as the top.
- **Height or position.** Couples up to 30 km apart mix height with rain shadow, more than ewg-1's pairs did.
- **Wind, drifting and summits.** SNOTEL gauges sit in sheltered clearings and miss some blown snow. If high gauges miss more, the true ratio is steeper than ours.
- **Water at a resort's top (Stage A).** Stage A tests the ratio between two gauges, not our forecast's water above mid. Only 3 of the 27 pairs have a high end classed as above mid at a resort.
- **Which stations survive.** Stage A can use only stations with 5 shared winters in 2004-14: 27 of 42 pairs at most. New Mexico has none, and Wyoming is only in set T.

## 9. Now, later, and cost

| When | Step | Owner and model |
|---|---|---|
| Done | Count SNOTEL gauge winters, dates only (runs 52454998697, 52459854326, 52473614948 and 52572416089) | forecasting, Opus 5.6 |
| 1. By 31 Dec | Brian's yes; verifier rechecks this text | Brian; verifier, Opus 5.6 |
| 2. By 2 Jan | Rules file `ewg-2.json`; frozen station pool, couples, test pairs, areas, set T; sealed list, refusal function and its test | forecasting, Opus 5.6 |
| 3. By 4 Jan | `slopes.py`: couples, weights, pull toward the West, sigma, k, L, hold-outs. Tests on made-up data: recovers a planted slope, never uses a held-out station, gives 0 where there is none | forecasting, Opus 5.6 |
| 4. By 5 Jan | Gauge pull: PREC only, saved copies first, 20 stations a request, paced, resumable, stops on a refusal, own folder `elevwater/ewg-2/`. **Training years 2014 to 2023.** It asks for gauges only, never for past model runs of January to April 2024: those stay held for the any-snow check. Counts mode reads completeness only | data-engineer, Sonnet 5.6 |
| 5. By 7 Jan | Stage A scorer: uncut storms, three resamplings, OWN, rules 1 to 5, "started" marker. 1,000 made-up runs: a null passes about as rarely as it should, a planted gain is found | forecasting, Opus 5.6 |
| 6. By 8 Jan | Job modes: train-pull, train, test-pull, counts, score; locks as in ewg-1; skips what is saved | ops, Sonnet 5.6 |
| 7. By 9 Jan | One verifier check of 2 to 6 | verifier, Opus 5.6 |
| **8. By 10 Jan** | **Bind on main:** text, rules, lists, Stage A code, fingerprints, and ewg-1's two looks cancelled | ops commits; Brian approves |
| 9. 10 to 12 Jan | Training pull, winters 2014-15 to 2023-24, up to about 8,160 station-winters; fit; fingerprint every slope | data-engineer; forecasting |
| 10. 12 to 14 Jan | Test pull, about 1,000 station-winters of 2004-14 or fewer; counts read; if the minimums hold, one score; independent recount | forecasting and verifier, Opus 5.6 |
| Side by side, from step 9 | Estimate above mid, opt-in: map fix, label, STOP fallback in the build, weekly pull and checks (section 12) | product-ux and data-engineer, Sonnet 5.6; forecasting checks the numbers |
| Weekly | Pace check, counts only (section 13) | ops builds, Sonnet 5.6 |
| 2027-05-05 | Stage B look 1, top and shape | forecasting and verifier, Opus 5.6 |
| 2028-05-01 | Stage B look 2 if needed; base, if set L is full | forecasting and verifier, Opus 5.6 |

**Must exist before binding** (the verifier's list; none of it exists yet):

- [ ] `ewg-2.json`, the rules file
- [ ] Frozen lists: station pool, couples, test pairs, areas, set T
- [ ] `ewg-2-sealed.json`
- [ ] The refusal function, wired into every script it must stop, with its test
- [ ] `slopes.py`, with its tests
- [ ] The gauge pull under its own prefix, `elevwater/ewg-2/`
- [ ] The Stage A scorer, with 1,000 made-up runs read
- [ ] Job modes and locks
- [ ] A check whether anyone has opened the high/low ratios of the sealed pairs since 2026-11-01. If someone has, those days leave the shape sample
- [ ] Brian's answers to the open decisions in section 10
- [ ] **One binding commit** that adds the fingerprints, cancels both ewg-1 looks and updates this test's row in the test list

These dates are targets with no slack. Steps 2 to 5 can overlap. Training data (2014-15 to 2023-24) may be pulled before binding if step 4 is ready early, because it opens no test day. The 2004-14 pull may not.

**Live rule changed on main, 2026-12-29 (017b9a36):** NBM's snow line now decides rain or snow in the Wasatch on days 1 to 3 (`forecast.snowLineWide` on, one entry in `public/snow-line.json`). It changes snow, not water, so the water tests here are untouched, and Utah's pairs do not decide. The build must apply the height factor to water first and that rule after it. **Build note:** the extractor's input hash covers `blend.json`, `slr.json`, `flags.json` and the factor overrides, but not `public/snow-line.json`. Add it, so a change there gives a new data stamp.

**Data cost.** Training now needs up to 816 stations x 10 winters (fewer, since only stations in a couple count); Stage A adds up to 110 pair stations x 10, plus set T. That is at most about 9,300 station-winters, about twice the first plan, less what ewg-1 already saved in R2. NRCS limited our requests on 2026-12-28, so the pull must be paced and resumable. The one full pull on record (run 52354111897) asked for 1,072 station-winters in about 18 minutes, 20 stations a request. At that pace 9,300 is about 470 requests and 2.6 hours. That is an estimate, and a refusal would stop it. Stage A needs no NBM files. Stage B needs NBM cut-outs for its days, for the map check and the reference arm. PRISM would be one small set of grids, size not checked. No new paid service.

## 10. Decisions for Brian

**All of these are OPEN. Brian has not answered them.** They include three that change the rules: judging the halves separately (2), counting November and December for the shape (3), and PRISM (5). Without a yes: one failed half turns both off; days before binding do not count, so May 2027 falls away; and the PRISM check is dropped.

1. **Register this redesign and run Stage A,** once the verifier passes it? Recommended: yes.
2. **Offer the top half early as an opt-in estimate?** Off by default; **anyone** who finds the row in Settings can turn it on, not only you. Recommended: yes. It means judging top and base separately. **[K]** ewg-1's own rule turned both off, and the note after its result said not to ship only the top half. This is another fix with its own test, but the choice is made knowing that result.
   **Turning it on for everyone is a separate yes, asked only after a Stage A pass.** Before you give it, know two things. Stage A shows that a ratio between gauges travels to new places; it does not show that our water above mid gets better, and only 3 of its 27 pairs reach above mid at a resort. And our water near mid already ran wet last winter (+0.127 in log terms, about 13%), so multiplying it up may make some tops worse, even with a correct ratio.
3. **Count November and December 2026 for the shape,** so the first verdict is May 2027? Recommended: yes, if the verifier agrees nobody has opened those pairs.
4. **Turn on saving of the map values from PR #12 now?** Recommended: yes, by ops through the change checklist. Its live-map test (G4) has no data until that is on, and lost days cannot be rebuilt exactly.
5. **PRISM:** may we use it as a cross-check, and will you send the license question?

## 11. Other work this could collide with (checked 2026-12-29)

**No other work is held any more. Only sealed places are closed, and only by height (section 5):**

1. **PR #12 and the terrain-map plan (G2, G3, G4):** open at all open stations as soon as the refusal function exists and dsg-1 has its dated new version without Thaynes Canyon. An honest limit: opening it does not give it a verdict soon. Its own first run found about 10 to 12 deciding cases a season in the Wasatch, and G2 needs 30. More open stations outside Utah would help. G3 needs 15 storms and may be within reach this winter; I have not counted.
2. **Verify by height, daily:** the whole report is open, by-height tables included, because its boards are now outside set L. One limit: rows of `pairs.parquet` for the bottom and top tiers may hold sealed SNOTEL stations. Drop sealed ids before reading those by height.
3. **Error budget:** may be rerun by height at open stations and boards once the refusal function exists.
4. **ewg-1's look on 2027-05-01** is still live in `scripts/elevwater/ewg-1.json` on main, and its text names 2028-05-01 as a fallback. Both must be cancelled there in the commit that binds ewg-2. Its code must not be run on 2026-27.

**Shares stations or days, but compatible:**

- **Wet-snow tests** (branch `claude/prereg-wet-snow-2026-12-28`; looks 2027-05-01 and 2028-05-01). 10 of its 22 boards were in set L; they are now open and out of it. Of its 31 stations, 24 are guard stations and 8 are ends of test pairs. It prints pooled water and snow scores, not by height and not by pair. Accepted and disclosed.
- **Weekly refit, issued-forecast score, forward test:** mid stations only. A refit may change the blend. Both arms use the blend as issued, so both change together.
- **Ensemble-row hindcast** (on main since 2026-12-29 05:53 UTC, `scripts/ensrow/`, started by hand): mid stations only. It scores past winters, and its live check reads this winter's 6-day odds at those mid stations. Nothing by height.
- **Season file, daily and public:** shows each nearby station's snow water as a percent of its median, with its height. That is a season total, not a storm ratio or a score. Accepted and disclosed. Nobody compares it for the two ends of a test pair.
- **Lone Mountain check of the 3D viewer:** one mid station, no second height.
- **Cascades and Tahoe designs (PR #25, #31, #39, #45, #46) and snow-lab imports (PR #78):** past winters or no score of 2026-27 by height today. If one is later run on days after binding and split by station height, it leaves out sealed places. The snow-lab history is not used here.

**No overlap:** the wind test (ridge gusts, its own bucket folder).

**Plumbing:** ewg-2 must not share ewg-1's bucket folder, "started" marker or result file. `held.py`, `extract.py` and `pull_metadata.py` have `elevwater/ewg-1/` written into them, so ewg-2 needs its own prefix there before anything is built. The `elevwater` job queue holds one waiting run; a third start cancels the one waiting. Start ewg-2 jobs one at a time.

## 12. Use now, confirm later

**What ships early: water above mid only, from this fix, labelled "Estimate, not yet confirmed".** The mid number, rankings, deal breakers and totals do not move.

| Part | Early? | Why |
|---|---|---|
| **Above mid, opt-in** (off by default; anyone can turn it on in Settings) | **Yes, about mid to late January** (my estimate) | Today's app says top and mid get the same water. ewg-1 showed high stations got 1.21 times the low ones, in all five ranges, and saw no harm above mid, though at only 5 stations **[K]** |
| **Above mid, on for everyone** | **Only after a Stage A pass and Brian's separate yes: late January to February at the earliest** | A pass shows that gauge ratios travel to new places. It does not test our water above mid: only 3 of the 27 pairs have a high end above mid at a resort |
| **Below mid, anyone** | **No. Not before 2028-05-01** | ewg-1 made low stations worse by 0.055 against a limit of 0.05. This fix makes the base drier on every storm day, so it may do worse. Low gauges and low boards also disagree on whether we are too wet there **[K]** |
| ewg-1's NBM fix as a stopgap | **No** | It failed, and each pair's own long-term ratio beat it. It would also mean building the map change twice |

**It could make some tops worse.** Water near mid already ran wet at the gauges last winter (+0.127 in log terms). The fix multiplies that same water by more than 1 above mid. A right ratio on a wet start gives a top that is too wet.

**There is no device limit.** The app's `preview` setting lets any phone switch the row on, and the repository is public. The label has to be good enough for a stranger.

**Season:** the slopes come from November to April, so g = 1 outside those months.

**Not a claim of accuracy.** The label stays until a Stage B pass. Known side effects: a kink at mid, and Jackson's base still looks too high.

**Before it goes on any device:** the height-counted-once check in section 3 passes on the map, resorts without 3 couples stay at g = 1, and the verifier has checked the numbers.

**The slopes are frozen before Stage A is scored,** and the estimate uses exactly those. Its result cannot change them.

**There is no replay any more** (section 14), so no early check of our own water at the tops exists before rule 3 speaks.

**Rollback, fixed now.** Two results come out of every check: OK or STOP, or NOT ENOUGH DATA.

| Rule | Data | Test | Schedule |
|---|---|---|---|
| **1. Stage A** | - | STOP on FAIL | Once |
| **2. Open ratio** | The 13 Utah pairs, gauges, storms from the day after binding, always from that same start | LONG as in the test, with stations within 50 km of the pair held out. STOP if the average gain is below 0. Needs 8 uncut Utah storms and 5 usable pairs | Mondays |
| **3. Sealed tops, stop-only [K]** | The 6 above-mid stations. Blend as issued, public inputs only, leads 1 to 3 pooled. All days from the day after binding, cumulative | STOP if the abs ln(total forecast / total gauge) with the fix is worse than without it by more than 0.10. Needs 20 different station-days of 10 mm or more, from at least 4 stations, none with over 40% of them | 1st of the month |
| **4. Faults** | Every build | STOP if a slope is missing or outside its limits, or mid changes at all | Every build |

- **When they can first speak.** Rule 3: 6 stations give about 17 station-days in 4 weeks at ewg-1's rate (95 a winter from 5 stations), so 20 take about 5 weeks. Bound on 10 January, that is the check of 1 March. Rule 2: when 8 Utah storms have fallen; I have not counted how long that takes.
- **NOT ENOUGH DATA is shown,** in the Settings row next to the label and in the weekly report. It is never shown as OK.
- **Limit without a working check:** if rule 3 has not given an OK within 8 weeks of the estimate first appearing, or rule 2 within 8 weeks, the estimate pauses (g = 1) until it does. After the first OK, it also pauses if rule 2's newest result is over 14 days old, or rule 3's over 35.
- **How it goes off the same day, without touching `public/flags.json`** (the guard protects that file and would undo the change): each check writes its result to `elevwater/ewg-2/estimate-state.json` in the bucket. Every forecast and map build reads it. STOP, a pause, a stale or an unreadable file all give g = 1, with a loud line in the log and an alert. The switch itself stays where Brian put it. Building this fallback changes protected files once, with Brian's approval.
- **A STOP is final until a verdict.** A pause ends when the check works again. No other constants are tried. A STOP under 2 or 3 does not end the test.
- **New weekly pull (data-engineer):** the 26 Utah pair ends and 6 top stations, PREC, from NRCS, two requests, saved in the bucket, skipped if current. No job gets these today: by the verifier's check, the season job's list holds 5 of the 26, and the daily collector takes at most 3 stations per resort within 30 km.
- **How good these rules are is not known.** How often they would stop a good fix, or miss a bad one, is measured on made-up data before the estimate appears, and written here.

**The monitor is never evidence that it works,** and the app must not say so.

### What is traded, plainly

| Faster by | Cost |
|---|---|
| Sealing places, not dates | Utah leaves the verdict: 34 pairs, not 47. Open results hint at sealed ones |
| First verdict May 2027, not December | Two looks at 97.1%, and part of the shape sample fell before the rules bound |
| Top half offered before a verdict | A number that may be wrong is on screen for months, for anyone who turns it on. Rules 1 to 4 limit the damage; they do not remove it |
| Top without base | A kink at mid, and a new rule made knowing ewg-1's result |

**Earliest realistic dates** (estimates, if approved and bound in early January): Stage A result mid January if every step in section 9 holds, late January more likely; opt-in estimate about the same time; on for everyone late January to February, if Brian says yes; top and shape verdict 2027-05-05; base 2028-05-01. ewg-1 was built, pulled and scored in about a day, but most of its gauge data was already saved. This time the code is new and the pull is about 8 times larger. NRCS has limited us before. Those are the main risks to January.

## 13. Keeping this and other unmerged plans alive

**Weekly pace check for ewg-2, counts only.** It prints storm weeks so far, usable pairs and ranges, 10 mm station-days by tier, boards reporting, whether the as-issued blend was saved, and weeks left before the next look. It never prints a ratio, bias, gain or direction.
**It opens an alarm if:** more than 20% of sealed stations have sent nothing for 3 days; a day of the as-issued blend is missing; or weeks so far plus weeks left fall below a minimum. It warns when fewer than 3 weeks are spare.

**The same for every waiting plan (proposal for ops, not built here):** one register, one line per plan, with its branch, a fingerprint of its rules, its next look, its counts command, the last count and an owner. One weekly job runs each plan's counts, checks that its tests still pass against main, and raises an alarm if a plan is behind, broken or has no next date. Each plan keeps its own rules file and bucket folder, so none can change another. The wet-snow test already has a counts mode, and the forward test already has a weekly job to copy.
**Rules and code should reach main, switched off,** once a verifier passes them. A plan left on a branch falls behind main, a new hand-run job that exists only there cannot be started, and nothing guards its rules.

## 14. The 2024 replay is dropped

An earlier version planned to score our blend with this fix on January to April 2024. **It is dropped, for good** (Brian, 2026-12-29).

- **Why:** the past model runs start on 2024-02-04 (probe run 52547657979). At ewg-1's rate that is about 10 storm weeks at the tops, and 12 were needed. "Not checked" was the likely answer, and holding the winter cost the slopes a year of training.
- **What it costs:** no test of our own water at the tops before this winter's own days. Nothing replaces it. A HARM result can no longer take the early estimate off; rules 1 to 4 in section 12 have to do that alone.
- **What stays held:** the past model runs of those months, for one frozen check of the any-snow model at mid stations (`any-snow-2024`, frozen on main in cd36005a before this version was written). This test may not read them, and its results may not change that check.

## 15. What could honestly bring the dates forward

Nothing here loosens a rule.

| Date | What would help | What would not |
|---|---|---|
| Stage A result | Build steps 2 to 5 at the same time; pull training data before binding | Skipping the made-up-data tests |
| Look 1, May 2027 | Binding in the first week of January: each week earlier adds about 0.8 of a storm week at the tops. A stormy spring | Counting days before binding for the tiers; fewer weeks; an extra look |
| Base, May 2028 | More low snow boards that report daily, added **before** binding from positions only | Using low gauges in place of boards |
| Everyone on | A clear Stage A result | Treating Stage A as proof about our own water at the tops |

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
7. "Area" is now defined (section 6): test pairs chained within 50 km, at least 10 areas. Counted afterwards by the verifier: 15 and 17.
8. Pine Creek Pass is 695:ID, so its name is looked up in the whole list, not only in Wyoming.

**After the verifier's second PASS WITH CHANGES (on 68bcd5b1, same day):** area defined; Stage A is dropped, not redesigned, if short; the unread rule covers six files and leaves the digest open; the pool's timing and the like-for-like count disclosed; normals pairs corrected; dsg-1's G2 held; ensemble-row hindcast listed; ewg-1's look flagged as still live on main; zero slack on 20 January. The 10-area minimum is the forecasting agent's addition and has not been checked. No count, run or reading was made for these changes.

## Redesign on 2026-12-29 (Brian's direction; not checked by the verifier)

Replaces the calendar holds listed above. Sealing by station; Utah and 10 boards opened; first look moved from 2027-12-15 to 2027-05-05 and a second on 2028-05-01, at 97.1% each; November and December 2026 count for shape; early estimate above mid with rollback; stop-only check; weekly pace check. **No minimum was lowered.** Station numbers come from positions in the committed list and the count already run. No new count, run or reading.

**After the verifier's PASS WITH CHANGES on c073d13a:** bind by about 10 January; look-1 outcomes defined, with FAIL final; rollback rules made exact, with a build fallback and a limit on running unchecked; "your device" corrected to opt-in for anyone; what Stage A does not show; seal limited to days from 2026-11-01, with fingerprints and no amendment; PR #12 needs a dated new version; areas counted; both ewg-1 looks cancelled at binding; dated build list. No minimum changed.

**After the verifier's PASS WITH CHANGES on e655b6e4:** nine training winters, with 2023-24 held for the replay and returned to training in the next version; disclosed as a fifth rule version; what happens at look 2 without a verdict; the replay's role; the harm limit's weakness; the live Wasatch rule; what could bring dates forward. No minimum changed.

## Sixth rule version, 2026-12-29 (not checked by the verifier)

**One change: winter 2023-24 returns to training, so ten winters train, and the 2024 replay is gone.** Brian's yes that day is the approval of record. An earlier line in our notes called the hold "settled (Brian)" before he had answered; that line was wrong. The reason comes from outside the counts: the past model runs turned out to start in February. The change can only add couples and training winters, never remove them. It is the fourth version's set of winters again, whose count is already known (27 pairs in 4 ranges, 34 in 5), so nobody can call it blind to the count. No minimum, distance, limit or look changed.

**Its count, run 52572416089 (commit 25f6e118, the rule was pushed first; dates only, no reading opened):** 781 stations with 6 or more training winters, 752 couples. Stage A 27 pairs in 4 ranges, still only 2 to spare. Stage B 34 pairs in 5 ranges without Utah, 47 in 6 with it. Set T 4 of 4, ten training winters each. 39 of 40 resorts, Jackson included; Mammoth stays at g = 1. Every pair gets the same answer as in the fifth version. These are upper bounds from listed dates.
