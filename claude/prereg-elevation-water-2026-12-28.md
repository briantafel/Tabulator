# Pre-registration: let water change with height (test id `ewg-1`)

Written 2026-12-28 by the forecasting agent. **Design only.** No code changed, nothing scored, no outcome of the test sets below opened, nothing pushed.
**Revised the same day, before any outcome was opened**, after the verifier's PASS WITH CHANGES: nine required changes and four smaller ones, listed at the bottom.
Brian then approved building and running the test, with the switch off until he sees the results. He has not approved a change to any forecast number.
The rules bind once this file is committed to main, before the job in step 3 runs. After that, a rule changes only by a dated amendment at the bottom, made before the look it affects.

**Not read (Project-only, no Projects tool here):** `finding-jackson-elevation-2026-12-28.md`, `plan-downscale-scoring-2026-12-01.md`, `plan-data-program-2026-12-28.md`. The first is covered through the task message and `/tmp/jh-gradient-report.md`. For the second I read its gates on branch `downscale-archive` (`claude/downscale-gates-2026-12-01.md`, version dsg-1). For the error budget I read the copy on branch `claude/error-budget-notes`. **The data-program plan has not been reconciled. The main session should check section 9 against it.**

**What shaped this.** The Jackson plot totals are why we are acting at all, and they shaped the method: a height gradient in water. They did not set a constant. They cannot be used as confirmation.

Machine-readable rules: `scripts/elevwater/ewg-1.json`. The scorer obeys that file; this text explains it.

## 1. The fault, in one paragraph

`anchor.py height_profile` gives every height the same water. Only the snow ratio changes with height. The map then multiplies by NBM's field divided by NBM's own line at the same height, so NBM's height increase cancels out. The result is too flat at most resorts: 26 of 31 by the verifier's top/base count against NBM. That count is disagreement with NBM, not proven error at each resort.

## 2. The arithmetic

For each resort and each local forecast day d:

1. **NBM water line.** P = NBM liquid (APCP), summed over the 6-hour blocks whose middle falls in the local day (the map's existing rule). Fit `P = A + B x height` over NBM cells within 10 km of the forecast point. Weights are Gaussian with sigma 5 km. Cell height = mean terrain in the cell. At least 8 cells, and height variance of at least 0.05 (kft squared). This is the method in `sketch.downscale_parts`, with two changes stated here:
   - No cell is dropped for being dry. The snow version drops cells under 0.5 in, which removes low, dry cells and bends the slope.
   - B may be negative. Forcing it to zero or more would turn noise into a false increase. In the app, falling days stay at g = 1 until the pattern in step 5 is built and passes its tests.
   - **If the line gives less than 2.5 mm at mid, the day counts as unfitted.** The average over the cells does not decide this; wet summits must not rescue a day that is dry at mid.
2. **No reaching past the data.** `h* = h`, held between the lowest and highest cell height used in the fit. Above and below that, water stays at the end value. NBM's summits are smoothed, so the top of a big mountain will still tend to read low.
3. **Water factor.**

       g_d(h) = limit( (max(0, A + B h*) + c) / (max(0, A + B mid*) + c) )      c = 1.27 mm, limit = 0.5 to 2.0
       water_d(h) = W_d x g_d(h)                                               W_d = the blend's water, unchanged

   g is exactly 1 at mid.
4. **Snow.** Today's rules, unchanged, applied to the new water: `snow_d(h) = snow_d x g_d(h) x ratio(T(h)) / ratio(T(mid))`. If it rains at mid, `water_d(h) x ratio(T(h)) / 10`. Same 6.5 C per km, same 2 C rain rule, same NBM snow line and ramp, same warm cap where it is on. Zero below the line stays zero. g uses total water, not snow, so the snow ratio and the rain line are counted once.
5. **Map: height must be counted once.** Today's rho is NBM's snow over NBM's snow line, and `sketch.py` never lets that line fall with height. When water falls with height, rho would still carry the fall and g would add it again: a true 1.28 / 0.72 (base / top) becomes about 1.6 / 0.5. So on days with a fitted water line, rho is made from the same water and the same line as g:

       rho_w = limit( (P at the pixel + c) / (P line at the pixel's height + c), 0 to 1.5 )
       P at the pixel = NBM water smoothed to the pixel + B x (pixel height - cell height), heights held as in step 2

   Then `g x rho_w = (P at the pixel + c) / (P line at mid + c)`: the line cancels whether it rises or falls. Rain at the base cannot leak in either, because rho_w has no snow in it. Tests on rising, falling and rain-at-base mountains hold g x rho_w within 5% of the true value (`scripts/elevwater/test_core.py`).
   Unfitted days keep today's snow rho with g = 1. For a window: `map = (snow of fitted days x their rho_w) + (snow of unfitted days x their rho)`. With no fitted day, that is today's map exactly.
6. **Bands.** Likely and possible ranges at a height = the mid water ranges x g, through the same ratio.

**What never changes:** the blend's water, snow and temperature at mid; the headline number; rankings; deal breakers; weights; factors.

**Where the constants come from.** c is today's 0.5 in snow softening written as water at 10:1. The limits are the range already allowed in `regional_anchor.py`. The 10 km, 5 km, 8 and 0.05 are in `sketch.py`. None was fitted, and none may be tuned after a look. I had already seen the Jackson plots when I chose which existing constants to reuse. No Jackson, Wasatch or benchmark ratio appears anywhere. The limits are a safety stop, not a target: the run logs every time one binds.

**Made-up example (not a real resort).** Mid water 20 mm. NBM's line gives 14 mm at the base, 20 at mid, 26 at the top. g = 15.27/21.27 = 0.72 at the base, 27.27/21.27 = 1.28 at the top. Water = 14.4, 20.0, 25.6 mm. The snow ratio then acts as it does now.

### Missing or weak data (never zero)

| Case | What happens | Recorded as |
|---|---|---|
| Day's line fits and gives 2.5 mm or more at mid | Use the day's line | `nbm-day` |
| Day too dry at mid, too flat, or too few cells | g = 1: today's profile exactly. Same rule in the test and the app | `flat: no-fit` |
| A 6-hour block the cycle should have is missing, any NaN, or the line file is over 24 h old | App: g = 1 for that day, with a loud warning and a health alert. **Test: the pair-storm is dropped and counted, never scored as g = 1** | `flat: missing` |
| Resort not eligible (below) | g = 1, no warning | `flat: not-covered` |

Blocks before the cycle start do not exist for today; the blocks that do exist are used, because only the shape is taken. g = 1 means "we do not know the change", not "there is none", and the sheet says so.

### Which resorts

- **Western US (40): eligible**, after the test, by range (section 5).
- **Vermont and New York (10): g = 1.** Almost no paired mountain stations. So **this does not answer Brian's Whiteface question.** Whiteface and Stowe were also the two resorts not flatter than NBM in the diagnosis.
- **Canada (20): g = 1**, even where NBM's grid reaches, because NBM can carry fill near its edge and no pair test exists there. The later route is BC snow pillows and a Canadian 2.5 km model, with its own pre-registration.
- **Europe, Japan, Georgia, South America (51): g = 1.** No NBM. ECMWF at about 28 km cannot resolve a ski hill, so it may not be used instead.

## 3. What is shown, and the switch

- **Switch `forecast.elevationWater`: off / preview / on**, in `public/flags.json`, default **off**, with a per-device Settings toggle. Off gives today's maps and sheet byte for byte (a test must prove it).
- **One source of truth.** A new file, `public/elevation-water.json`, holds each resort-day's A, B, height range, mid factor, source label and NBM cycle. The sheet and both maps read that one file. If the map's profile at base or top differs from the sheet by more than 0.02 in, the build stops.
- **Sheet:** a Base / Mid / Top row in inches for each day and for the total. Mid is the headline number. Today the sheet has tier words but no tier inches, so base and top inches are new numbers that have never been scored. Label base inches "estimate" until section 5 clears them. **Top inches keep the label "estimate" even after a PASS**, because no station sits at a summit. Where g = 1, the row says "Temperature only: no water-by-height data here".
- **Snow by terrain and regional maps:** the profile in each map file already drives the drawing. Files carry both the old and the new profile, plus the water pattern of step 5, and the switch picks. The app's drawing code needs the two-part sum of step 5. Colours stay as Brian set them on 2026-12-28: one scale per region.
- **Regional maps need a dry run first.** They force each resort's dot to equal its sheet number. A steeper profile makes a dot placed at the wrong height matter more, and could push a resort past the 0.5 to 2 check that hides a map. List every newly hidden map and every dot more than 60 m off mid. No map may go missing because of this.

## 4. Data

**Already seen, so it cannot confirm anything:**
- Wasatch observed slopes, December 2025 to February 2026.
- Jackson study-plot totals: 2021, two in 2023, December 2024, February 2025, and the long-term means. Rendezvous/base 57/22, 46/16 and 70/23 are confirmed from Buckrail. The 6,510 ft height and the measuring method are not.
- Region-wide water totals over gauge and pillow, both winters (error budget), including California and Nevada boards split into slope and valley. That hints at slope there.
- This storm's forecast (12-28 to 01-01), but not what fell.

**The test sets. I have not looked at height differences in any of them.**

| Set | What | Winters | Role |
|---|---|---|---|
| **P: SNOTEL pairs** | One higher and one lower station, 1,000 ft or more apart in height, 15 km or less apart on the ground, both within 75 km of an app resort. **No Utah.** Ranges: Sierra (CA, NV), Cascades (WA, OR), Northern Rockies (ID, MT), Wyoming, Colorado, New Mexico | 2025-26 decides (NBM v4.3); 2024-25 must agree in sign (NBM v4.2) | **Decides** |
| **L: low boards** | CoCoRaHS and NWS COOP sites within 15 km of a western resort and 150 m or more below mid. **Outside California, Nevada and Utah** | Same | **Can veto the below-mid part** |
| **F: forward** | Set P plus Utah, and set L, on the live NBM v5.0 | November 2026 to April 2027 | **Keep or remove** |
| **S: study plots** | Jackson patrol plots, daily, if the Bridger-Teton Avalanche Center agrees; confirmed heights and methods required. Seen storms left out | Any | Report only: one resort |

- **Picking pairs uses station lists only, never readings.** Each station is used once: take the largest height gap first, ties by distance. The list is frozen in a committed file before any reading is joined.
- **Truth for water: the SNOTEL precipitation gauge (PREC).** Rain counts, so the melt rule that sank dsg-1's data gate (0.449 usable against 0.8) is not needed. The pillow (WTEQ) is the second truth, used only on storms with both stations' daily high at or below 1 C on every storm day.
- **Getting it with NRCS blocked here:** one manual Actions job. It reads our R2 archive first, then fetches only the missing stations from NRCS (AWDB). An Actions run reached AWDB on 2026-12-02. Our archive keeps at most three stations per resort, so many low partners will be new.
- **NBM water:** the archive has one point per resort, which cannot give a slope. The job reads the free NOAA grids once, cuts out the western boxes and saves them to R2, so no later test repeats the pull. Size: 12Z cycle, four forecast days, 34 messages a cycle, about 12,500 in all (amendment A5). At the 2026-12-02 speed (about 970 in 275 s) that is about an hour of fetching.
- **Day edges do not line up, stated and not corrected.** NBM days run 06Z to 06Z. AWDB daily readings close at 08Z in Utah, where stations report in UTC-8; the job must print each station's offset. Whole-storm totals soften the 2-hour gap. CoCoRaHS and COOP boards are read around 7 am, so NBM water and the blend's water are both taken over that 7 am to 7 am day (amendment A4).
- **Daily checks:** a missing reading drops that station-day and is counted. Drops below -5 mm and gains over 150 mm are dropped, except that a gain over 150 mm is kept when gauge and pillow both exceed 100 mm. If either station misses a storm day, or NBM misses a day or lead, the pair-storm is dropped.

## 5. The test

**Unit: a pair-storm.** A storm day is one when at least half of a range's reporting stations (3 or more reporting) gain 2.5 mm or more. Consecutive storm days merge across a one-day gap; storms are cut at 5 days. The pair's average must be 10 mm or more. Averages are taken within a range-storm first, so a range with many stations does not count more.

**Forecasts compared at each pair:**
- **LIVE:** same water at both heights (ratio 1). This is today's app.
- **FIX:** g(high) / g(low), section 2 centred on the pair's midpoint. Day values are weighted by NBM's daily water at the midpoint. Unfitted days count as g = 1.
- **CLIMO (reference, never shipped by this test):** the pair's own ratio of total water over the winters 2014-15 to 2023-24 (those both stations have). If CLIMO beats FIX clearly, the long-term gradient should be designed next.

**Lead groups.** Near = leads 1, 2 and 3 (days ending 42, 66 and 90 h after the 12Z cycle), averaged within each pair-storm. It decides leads 0 to 3; lead 0 follows lead 1. Far = lead 4 only (114 h). Near is tested first. Far is read only if near passes, and a far pass applies to **lead 4 only**. g = 1 at leads 5 and up until those days are scored under their own dated rules.

**Main measure (carries the verdict).** Observed ratio R = (high + 1.27 mm) / (low + 1.27 mm).
`gain = |ln R - ln LIVE| - |ln R - ln FIX|`. Positive means FIX is closer.
Range: 95%, 2,000 draws of whole 7-day blocks shared by all ranges, seed 20261228. Use the wider of 7-day blocks with the small-sample widening and 3-day blocks (the `score.py` rule). Station-days never count as independent.

**Guard measures (yes/no, by lead, tier and storm type).** At stations within 15 km of a western resort: LIVE = blend water; FIX = blend water x g. Water thresholds 10 and 20 mm (roughly 4 and 8 in at 10:1); 40 mm printed only. At set L boards: actual new snow at 4 and 6 in; 12 in printed only. POD, FAR, CSI, frequency bias and Brier (for a yes/no forecast this is the error rate: misses plus false alarms over all cases) (amendments A1, A3). Tiers: below mid by 150 m or more, near mid, above by 150 m or more. At each SNOTEL guard station the map's own value, water x g x rho, is printed beside today's. Storm types: cold (daily mean at mid below -1 C) and warm.
- Leads 1 to 4 only for past winters. Past GFS rows at leads 5 to 7 are known to be bad, so those wait for set F.
- Judged on 2025-26 only, because the blend's weights were fitted on 2024-25.
- All arms use public inputs. No paid value is read, so the paid-off score is the only score.

**Also printed:** pooled high/low ratio (observed, LIVE, FIX, CLIMO); average signed error; how often the g limits bind at the pairs, and the g limits and the 1.5 pattern cap at the guard stations; the share of pair-days with each source label; the gain by range and by distance (0-5, 5-10, 10-15 km). None of these carries a verdict (amendments A1, A2).

### Enough data?

| Needed (near group, 2025-26) | Minimum |
|---|---|
| Separate weeks with a qualifying storm | 20 (dsg-1's number); 12 in 2024-25 |
| Range-storms | 15 |
| Pairs / ranges | 25 pairs in at least 4 ranges |
| Usable pair-storms / NBM cycles present | 70% / 90% |
| Set L | 20 weeks, 15 boards, 30 cases where the arms disagree at 4 in |
| Each guard tier | 30 observed station-days of 10 mm or more, in 12 weeks |

A tier below its minimum is **"not checked"**, never passed.

With 20 weeks we can detect (80% power) an average gain of about 0.63 of its week-to-week spread. November to April has only 26 weeks, so the best one winter can do is about 0.55. The spread is not known. I do not know the pair count either: the counts step prints it.

### Verdicts

**PASS (near), all of:**
1. The range of the gain is wholly above 0 on the gauge.
2. The gain is at least 10% of LIVE's average error.
3. Same sign in 2024-25, and same sign on the pillow in cold storms (5 range-storms or more).
4. The gain stays positive with any one range left out.
5. FIX's average signed error is no larger than LIVE's. This catches overshooting.
6. No harm: no tier has CSI at 10 or 20 mm worse by 0.02 or more with its 90% range wholly below 0, and in no tier does |ln(forecast/observed water)| rise by more than 0.05.

**FAIL:** the range of the gain is wholly below 0, or 5 or 6 is broken. The switch stays off. No second try with other constants on these winters.

**UNINFORMATIVE:** anything else, or below the minimums. Not a gain and not a harm. It goes no further than preview, and set F decides.

**Above mid.** The switch stays off if the map's wet bias at above-mid stations (water x g x rho) is worse than today's by more than 0.05 in log terms. Becoming less dry is not a wet bias. If the above-mid tier is not checked, that half stays at preview only. After a PASS the label "estimate" stays.

**By range:** after a PASS, a range with 8 or more storms and a negative average gain keeps g = 1. A range with no pairs follows the pooled result and is labelled "not checked here".

**Below mid (set L).** g = 1 below mid **unless all of these hold**: set L meets its minimums; the below-mid SNOTEL tier is checked and unharmed; FIX's average log error on base water is lower than LIVE's; CSI at 4 in is not lower. Average log error = mean of |ln((forecast + 1.27) / (observed + 1.27))| over board-days where LIVE, FIX or the board has 2.5 mm or more. If any is not met, the below-mid half is preview only. If set L shows harm, it is off. **Harm at set L** = snow CSI at 4 in **or at 6 in** worse by 0.02 or more with its 90% range wholly below 0, or |ln(forecast/observed base water)| up by more than 0.05. To clear, only 4 in is asked, because 6 in days may be too few to show a gain (amendment A3).

**Set F, one look on 2027-05-01.** Same rules, all of November to April, live NBM v5.0. FAIL = switch off. UNINFORMATIVE = leave the switch where it is, no accuracy claim, next look 2028-05-01. NBM versions are never pooled for a verdict.
Before "on", one check that uses no observations: the median |ln g| at base and top in v5.0 must be within half to twice v4.3's, **compared over the same calendar months** (for example January 2027 with January 2026). If not, wait for set F.

### Stop conditions

- **Counts first.** The job prints only counts (pairs, weeks, storms, missing shares). If a minimum fails, it stops and no gain is computed. A dated amendment to the pairing distance is allowed at that point only.
- One scoring run per set. A crash before any result prints may be rerun; anything after may not.
- Any unit error, duplicate station-day, paid row, or g different from 1 at mid stops the run with no score.
- Once live: off the same day if a mid number ever moves, if map and sheet disagree, or if over 20% of eligible resort-days fall to `flat: missing` for two cycles in a row.
- **Benchmarks are alarms, never tuning targets.** Study plots and paid services may prompt a check. They may not change a constant.

## 6. What this cannot prove

- **Summits.** SNOTEL stations sit in sheltered clearings, mostly below the lift tops.
- **Wind.** Bowls that load and ridges that strip are not modelled. Nothing here can judge them.
- **Jackson itself.** A pooled PASS is not proof there. Study plots are snow depth, so they mix water, density, settling and wind.
- **Height or place?** NBM's line mixes height with position across the range (rain shadow). A pair test shares that mix, so a PASS says the shape is closer, not why.
- **Valley cold pools.** We still assume 6.5 C per km. In an inversion the base is colder than we say, and our base ratio is too low. That is a separate fix.
- **Independence.** As I understand it (not verified), NBM's precipitation is calibrated against analyses that use SNOTEL gauges. The score could then flatter it at stations compared with slopes that have none.
- **The rest of the gap.** The earlier 16 / 48 / 36% split compared one forecast with four past storms. It is an illustration, not a forecast of how much this will fix.

## 7. Risk to the base number

Lowering the base is the biggest visible effect and has the least truth behind it. Ways it can go wrong:
- **Mid already too dry.** Then the base, now cut, gets drier still. Rule 6 and set L watch for this.
- **Stable or blocked storms, and upslope storms on the plains side.** The base can get as much as the top. B may be negative, so NBM can say so, but NBM can miss it.
- **NBM's valleys.** Its smoothed terrain may put valley floors too high or too low. In the Jackson run NBM's base also looked high against past storms.
- **Low truth is poor.** Set L boards are few, sit in towns, and use a different gauge from SNOTEL.

Protection: mid never moves; the below-mid half can be turned off alone; base is labelled an estimate until set L clears it; one switch restores today's app.

## 8. How it fits earlier plans

- **dsg-1 (2026-12-01)** stays as written. It asked whether the terrain step beats the nearest NBM cell. This asks whether our profile should change water with height, so it is a new test. Kept: no pooling of NBM versions, 20 weeks, 15 storms, shared week blocks. Changed: gauge truth, pairs instead of a line across one range, and no Utah, whose slope has been seen. dsg-1's stored Utah scores stay unopened.
- **Error budget (2026-12-28)** found water at mid about right on average over the gauge, with errors by region and on big days. This changes none of that. Its first fix, the yardstick, comes first where they touch: the guard measures use its corrected station pairings if merged before the scoring run. If not, Bear Valley, Northstar and Homewood are left out of the guard measures.
- **Rain or snow by 6-hour block** would change the rain line, not g. Never switch both on in the same week.

## 9. Build steps

Brian said yes to steps 1 to 5. Steps 6 to 8 wait for the result and a separate yes. Each step ends with the verifier (Opus 5.6).

| # | Step | Owner | Model |
|---|---|---|---|
| 1 | Commit this file and a machine-readable copy of the rules. Freeze the pair and board lists from station metadata only | forecasting | Opus 5.6 |
| 2 | Extractor: archive first, then missing AWDB stations; NBM water cut-outs saved to R2; add `PREC` and low partners. `cocorahs`, `nws-coop` and `snotel` sources already exist | data-engineer | Sonnet 5.6 |
| 3 | Manual Actions job, skip-if-present, counts-only mode by default | ops | Sonnet 5.6 |
| 4 | Scorer, tested on synthetic data: finds a planted gain, passes a null about as rarely as it should, refuses short samples | forecasting | Opus 5.6 |
| 5 | Counts, then one scoring run. Verifier recounts with its own code | forecasting, verifier | Opus 5.6 |
| 6 | Only after PASS or UNINFORMATIVE: `elevation-water.json` writer, `height_profile` change, the water pattern of step 5, both versions in the map files, switch off | forecasting designs; data-engineer builds | Opus 5.6; Sonnet 5.6 |
| 7 | Tier row, labels, toggle, map profile choice, preview on Brian's phone | product-ux | Sonnet 5.6 |
| 8 | Turn on the as-drawn station archive (`terrain.pointArchive`, still on a branch) with set P stations, so the live map can be scored | ops | Sonnet 5.6 |

**Tests the build must pass:** switch off is byte-identical; g = 1 at mid; rising, falling and rain-at-base fields keep g x rho within 5% of true (no double counting), and a window with no fitted day draws today's map; missing NBM gives today's profile plus an alert; the JS and Python copies agree.
**Guard:** `anchor.py`, `regional_app.py`, `flags.json` (`forecast.*`) and others are protected, so step 6 needs Brian's approval and the trailer. The new file and its writer should join the protected list, which also needs his yes. The switch needs an entry in `OFF_IS_ABSENT`, so that being off does not change the parameter hash.

## 10. Decision for Brian

**After a PASS on the two past winters, turn it on then, or wait for the live NBM version to be scored on 2027-05-01?**
- **Recommended: turn it on after a PASS**, labelled an estimate, with 2027-05-01 as keep-or-remove. Mid does not move, and it is reversible in one switch. The cost: it will have been proven on NBM v4.3, not on the v5.0 we use.
- Waiting is stricter, and keeps a profile we have good reason to think is too flat for the rest of this winter.

## Changes made before any data (2026-12-28)

Required by the verifier:
1. Double counting on falling days: rho is made from water on fitted days (section 2, step 5). This goes one step past "remove the fitted trend from the snow pattern", because a straight line cannot remove a rain line from snow.
2. Under 2.5 mm at mid = unfitted.
3. No window fallback line.
4. A missing NBM block drops the pair-storm.
5. A far pass covers lead 4 only.
6. Below mid needs set L to clear it.
7. Thin guard tiers are "not checked".
8. Top stays "estimate"; the map value is printed and its wet bias can stop the switch.
9. Bias rule reworded.

Smaller: what Jackson shaped; 26 weeks, not 30; same-month NBM comparison; the 08Z / 06Z day edges.
Added by the forecasting agent: near now scores leads 1, 2 and 3 instead of letting lead 1 stand for all three. Same reason as change 5.

## Amendments

All dated 2026-12-28, made after the build was checked and before any outcome was opened.

- **A1. Brier is the yes/no error rate.** It was going to come from the shipped bands scaled by g. The replay does not carry bands to the stations, and Brier has no part in the verdict. This gives up a check of the probability ranges at height: nothing here tests them.
- **A2. No results by side of a crest.** Station lists do not say which side a station is on, and sorting pairs by hand would be a choice we could bend. So this test cannot tell height from rain shadow, as section 6 says. Limits, source labels, range and distance are printed.
- **A3. 6 in counts for harm at set L.** The text named 4 and 6 in as guard thresholds, but the rule and the scorer used only 4 in. Harm is now judged at both; clearing still needs only 4 in.
- **A4. Boards use the 7 am day, for the blend as well as NBM.** Before, the blend's water was the midnight-to-midnight day while the board and NBM ran 7 am to 7 am. Both arms get the same day, so this lowers noise and favours neither.
- **A5. NBM fetching is 34 messages a cycle, about 12,500 in all, not 16 and 5,800.** 17 six-hour blocks (the boards' day needs one more) of two fields: water, and the snow that today's pattern needs.

A change after an outcome has been opened is not allowed on these winters.

**A6 (2026-12-28, before any data was opened).** Replaces the rerun rule under "Stop conditions". The score job writes a one-time "started" marker to R2 before computing. Any crash after the marker blocks a rerun until Brian decides, even if no result was printed. If saving to R2 fails, the result is recovered from the run's uploaded file, never recomputed.
