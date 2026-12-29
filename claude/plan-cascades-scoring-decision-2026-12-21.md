# Can the Cascades maps be scored at stations outside the frame? Decision, 2026-12-21

Forecasting agent, DESIGN ONLY, written before any Cascades map value or score exists. Inputs: `claude/state-2026-12-21-cascades-station-inventory.md`
(PR #45), `claude/plan-tahoe-map-gate-2026-12-11.md` (PR #31, "the Tahoe gate"), `scripts/maps/regional_app.py`, `regional_anchor.py`, `anchor.py` on main
(after #44), `claude/results-2026-12-08-nbm-veto-allstrata.md`. Not read: Project-only docs (no Projects tool). Station geometry below is computed from
the census coordinates and scenes.json; it holds no forecast.

## Decision
1. **Yes, score on a wider grid, but it buys a claim about the METHOD, not about the map on screen.** "This way of spreading a resort's number held up at N
   stations near Crystal, Baker and Hood" is supportable. "This map was checked" is not, for any pixel set with no station in it.
2. **Pool the scenes into one Cascades verdict.** Only three of the five contribute stations. Stevens and Bachelor contribute none and get no claim.
3. **25 km is too loose.** Use 17.5 km plus the existing 300 m elevation rule. That leaves **11 candidate stations, not 18**.
4. **The Tahoe gate's thresholds stay unchanged for Tahoe.** The Cascades gate reuses its bars except the four items in section 3.

## 1. Why it is valid, and where it stops
**The frame is not the edge of the field's domain.** In a one-chip scene the field is `a x profile(H) x NBM pattern` everywhere within 25 km of the chip:
one anchor, no interpolation. Every pixel but the chip is already an extrapolation, inside the frame or out. What matters is distance from the chip and
height relative to the resort's mid, not the frame line. (Hood's three chips span about 7 km, so the same holds there.)

**But distance has a displayed limit.** The farthest displayed pixel is 16.9-17.1 km from its chip in the four single-resort frames, and 9.0 km at Hood.
A station at 22 km tests a distance no user sees.

A station counts only if ALL hold (fixed now; a station that misses is reported, never gated):
- **C1 distance:** 3 to 17.5 km from the nearest chip.
- **C2 height:** strict pair with a resort of its scene (`make_pairs`: <= 25 km and <= 300 m from that resort's mid), and inside the frame's own 5th-95th
  percentile terrain height, so the score never uses a height the map does not show.
- **C3 terrain cell:** |H - z| <= 150 m, as in the Tahoe gate.
- **C4 same field (parity):** the wide build must reproduce the display build inside the display frame: <= 0.02 in at chips, <= 0.1 in at every other
  pixel, on >= 20 scene-days including the 5 largest. Fail = no scoring. This is a real risk, not a formality; see section 5.
- **C5 same variant:** score exactly what ships (main's snow-line ramp, `nbm_ramp=True`, and one cap fixed in advance). The Tahoe plan's default is 1.5x;
  main sets no cap today. If the app ships uncapped, gate the uncapped field.
- **C6 no truth in the field:** two-stage hindcast then score, as in the Tahoe gate.

### Candidate stations (C1 and C2's strict pair applied; C2 percentile and C3 still need the terrain grid)
| scene | in frame | outside frame |
|---|---|---|
| Crystal | Morse Lake, Cayuse Pass, Corral Pass | none |
| Baker | Marten Ridge | Wells Creek, Easy Pass |
| Hood | Mud Ridge | Fifteenmile, Clear Lake, Red Hill, Blazed Alder |
| Stevens | none (Stevens Pass is 1.2 km from the chip) | none |
| Bachelor | none | none |

11 stations: 5 in frame, 6 outside. The wide grid adds stations at Baker and Hood only. Borderline: Morse Lake (3.0-3.1 km), Easy Pass (17.0 km, 300 m above mid).
Dropped: Fish Lake and Icicle Creek (about 22 km; Icicle has 114 days of record), Huckleberry (1,055 m below mid), Bumping Ridge (18.3 km), MF Nooksack (19.3 km),
Three Creeks Meadow (17.8 km, 602 m below mid), Clackamas Lake (22-23 km).
No station may be added after a score is seen.

**Census correction:** 2,090 is station-days for all 20 stations. The 18 held-out ones have **1,822** (Stevens Pass 102 and Mt Hood Test Site 166 are within 3 km of a chip).

## 2. Independence and effective sample
- **Station-days are not independent.** One Pacific storm hits all three scenes. If station-days within a storm correlate at 0.5, 11 stations are worth about
  1.8 per storm (11 / (1 + 10 x 0.5)); 0.5 is an illustration, not a measurement. Count storms, not station-days.
- **Bootstrap:** 1,000 resamples of 7-day blocks of local dates, **one block draw shared by all scenes, stations and leads**. Never resample per scene.
- **The usable sample is about two winters, not five.** The census counts 2021-26; the paired proxy sheet and NBM line start in November 2024. The veto run had 374 dates and
  102 resort-days >= 4 in at lead 1 for the Cascades. The map's own count is unmeasured.
- **Storms do not add places.** A date bootstrap cannot see that all 11 stations sit in three scenes. Hence the leave-one-out tests in G8.
- **Leave-one-station-out:** no station observation enters the field, so it is needed only for choices made from scores. The cap was the only one. It is fixed here
  in advance, so nothing is selected. Known leak, as in Tahoe: blend and snow ratios were fitted on pairs that include some of these stations.

## 3. The Cascades gate
Leads 1-3, single days, paired days, pooled station-days. Baselines `flat` and `sheet` as in the Tahoe gate. **In a one-chip scene they are normally the same number**,
so T1 and T2 are one test there, not two confirmations.

**Enough data (all, else NOT ENOUGH DATA):**
| | need | Tahoe gate | now |
|---|---|---|---|
| W1 | >= 8 stations passing C1-C3, each with a >= 4 in day; >= 2 in each of 3 scenes; >= 4 in frame | E1 (8), E4 (3 per scene) | 11 candidates (3 / 3 / 5), 5 in frame |
| W2 | >= 60 station-dates >= 4 in; no scene over 60 % of them | E2 (60) | unmeasured on paired days |
| W3 | >= 30 distinct 7-day blocks holding a >= 4 in station-day | none | unmeasured |
| W4 | >= 12 storms with >= 3 usable stations, in each of >= 2 scenes | E3 (12 storms, >= 5 stations) | unmeasured |

W3 is 30 because percentile intervals from fewer clusters run too narrow. W4 drops to 3 stations because Crystal and Baker have only three each.

**PASS = all of:**
- **T1, T2, T3, T5, T6, T7: Tahoe bars, unchanged.** T1/T2: CSI at 4 in, point >= 0 and 5th percentile >= -0.02.
- **T4 replaced.** Spearman needs 5 stations, and it is undefined against a flat map (all ties). Use pair order: for two stations in the same scene and storm whose observed
  totals differ by >= 2 in, the share the map orders correctly (tie = 0.5), scenes weighted equally. Pass: 5th percentile > 0.5, map minus flat 5th percentile >= -0.05,
  and point > 0.5 in at least 2 of 3 scenes. Limit: this is 16 station pairs at most, so it mostly tests the usual pattern, not each storm's.
- **G8 no one place decides it:** T1's point stays >= -0.02 with any one station removed, and with any one scene removed.
- **G9 the screen agrees:** T1's point on the in-frame stations alone is >= -0.02. If the wide stations pass and the in-frame ones do not, the result is NOT a pass.

Report, not gated: per scene, in frame vs outside, windward vs lee, distance bands, warm vs cold, all 20 stations, 2025-26 only. UNSTABLE rule unchanged.
If T1 fails only because its interval is wide (5th percentile < -0.02, 95th > 0), call it **NOT SHOWN**, not worse, and state the extra storm blocks needed
(interval width shrinks roughly with 1 / sqrt(blocks)).

These minimums are judgment, set before any score. They are not to be tuned afterwards.

## 4. What a result lets us say
| result | allowed | not allowed |
|---|---|---|
| PASS | "Method checked at N stations near Crystal, Baker and Hood: no worse than using the resort's number everywhere." | "This map is accurate"; "verified"; anything about Stevens or Bachelor |
| PASS, T1 or T4 difference above 0 at the 5th percentile | add "and adds skill at those stations" | "beats" any other product |
| PASS, and Crystal alone meets the T1 bar on its 3 in-frame stations | on Crystal only: "Checked at 3 stations on this map" | the same line on Baker or Hood (one held-out station each) |
| NOT ENOUGH DATA / NOT SHOWN | "Pattern not scored" stays | any skill wording |
| FAIL with T1's 95th percentile < 0 | the pattern is worse than a flat number; I recommend turning the pattern off | keeping it on with a softer caption |

**Always out of reach:** crests. No candidate is above 1,820 m, while the frames' largest amounts (field maximum 1.7-2.3x the resort number at Cascades scenes in the 12-08 dry run) sit on
high terrain. The claim also covers single days 1-3, not the running total through day 4 and later that the player can show.
Stevens and Bachelor keep "pattern not scored" whatever the pool says.

## 5. Cautions
**Wide build (for the builder).** Widening `bbox_lonlat` alone changes the field: `downscale_parts` runs on a box tied to the frame at a fixed pixel count, `profile_heights` nodes follow the
frame's lowest and highest terrain, and the DEM source can switch. Keep cell size, chip pixel, DEM source, profile nodes and NBM parts from the display build where they overlap,
and extend by multiples of 96 render px so the 6 px and 32 px grids stay aligned. C4 decides. Do not change scenes.json or the display frame.

**Hood.** Its displayed pixels end 9.0 km from a chip; the four outside stations are 11.5-15.4 km away. They test the method, **not Hood's screen**. In frame there is one
held-out station (Mud Ridge) and one next to Timberline. Hood was added on 2026-12-21: no as-issued history, no veto score, so its proxy sheet and NBM line must be rebuilt.
Fifteenmile is east of the crest; report it apart. If Hood cannot be rebuilt, W1 fails (6 candidates left) and the verdict is NOT ENOUGH DATA.

**Coast.** The app has two Coast scenes, but only Cypress has strict pillow pairs (3); Whistler has none. One resort, 45 days >= 4 in at lead 1, different truth network and
DEM. **Do not pool Coast with the Cascades and do not gate it.** Both Coast maps stay "pattern not scored". A Cascades pass says nothing about them.

**Truth.** Daily depth gain under-reads warm, settling snow, common here. Differences against flat are fairer than absolute scores; report warm and cold apart.

## 6. Tahoe gate (PR #31)
E1-E4 and T1-T7 stay as written, for Tahoe only; its census already met them inside the frames. One text sync, not a threshold: its section 3 describes a hard cut at the snow line, while main
since #44 draws a ramp above it. The Tahoe hindcast must use main's ramp too.

## 7. Next, ranked by value for effort
1. Terrain check and paired census for the 11 stations (C2, C3, W1-W4). Read-only. **Sonnet 5.5.** Stop here if any W fails.
2. One NBM backfill for Tahoe and the Cascades together: the messages are national, so the second region adds almost no transfer. Needs Brian's OK. **Sonnet 5.5.**
3. Wide build with the C4 parity test, then hindcast and score. **Sonnet 5.5** builds; **Opus 5.5** reviews the verdict.

More stations inside the frames would do more for the on-screen claim than any wide grid. NWAC sites are the first place to look (coverage and terms unchecked).

---
# Paired census of the 11 candidate stations (2026-12-21, data-engineer, read-only)
**Run:** Actions run 50930689747, workflow `regional-checks.yml` (id 444272809, registered), ref `tmp-cascades-census` (script `scripts/verify/cascades_paired_census.py` on that ref; an earlier identical-logic run, 50930014886, only differed in hiding Easy Pass). AWDB reads plus **R2 reads only** (archive reachable from the runner); nothing written, nothing merged.
**Station facts from AWDB itself** (161 WA+OR stations; id, lat, lon, elevation in ft x 0.3048). `|z - mid|` uses the resort mid in `sf-elevations.json` (strict pair: <= 25 km and <= 300 m). The DEM cell test C3 (|H - z| <= 150 m) and the 5th-95th percentile test are **not** applied (no terrain grid yet).
**Paired** = a lead-1, 2 or 3 proxy sheet (>= 2 models) **and** an NBM day line (12z cycle, `nbm-3`) exist in the archive for a strictly paired resort on that date (same build as `sheet_warm_check.py`; counts were identical for lead 1 alone). New snow >= 4 in = AWDB SNWD gain vs the day before >= 4 in (gain >= 30 in dropped, missing is missing). Winter = water year (WY2027 is partial, to 12-21). Archive forecast window found: 2024-11-02 to 2026-12-19 (Crystal, Baker).

| scene | station | z (m) | km to nearest chip | pair resort: km, abs(z-mid) m | frame | events all WY2022-27 | PAIRED WY2025 | WY2026 | WY2027* | paired total |
|---|---|---|---|---|---|---|---|---|---|---|
| crystal | Morse Lake 642 | 1645.9 | 3.07 | crystal: 3.0, 95 | in | 175 | 29 | 26 | 6 | 61 |
| crystal | Cayuse Pass 1085 | 1603.2 | 7.82 | crystal: 7.7, 138 | in | 185 | 32 | 30 | 8 | 70 |
| crystal | Corral Pass 418 | 1770.9 | 9.72 | crystal: 9.8, 30 | in | 137 | 25 | 22 | 5 | 52 |
| baker | Marten Ridge 999 | 1072.9 | 10.87 | mt-baker: 10.6, 236 | in | 149 | 28 | 17 | 7 | 52 |
| baker | Wells Creek 909 | 1231.4 | 8.72 | mt-baker: 8.7, 78 | out | 125 | 19 | 19 | 3 | 41 |
| baker | Easy Pass 998 | 1609.3 | 16.98 | mt-baker: 17.1, **300.34** | out | 233 | 40 | 38 | 10 | 88 (borderline: 0.34 m over the 300 m rule) |
| hood | Mud Ridge 655 | 1240.5 | 6.11 | skibowl: 6.1, 75 | in | 77 | 0 | 0 | 0 | 0 |
| hood | Fifteenmile 1314 | 1819.7 | 10.75 | meadows: 10.7, 18 (timberline 14.3, 91) | out | 102 | 0 | 0 | 0 | 0 |
| hood | Clear Lake 401 | 1161.3 | 14.19 | skibowl: 14.2, 155 | out | 57 | 0 | 0 | 0 | 0 |
| hood | Red Hill 712 | 1344.2 | 14.83 | skibowl: 18.5, 28 | out | 133 | 0 | 0 | 0 | 0 |
| hood | Blazed Alder 351 | 1115.6 | 15.48 | skibowl: 15.5, 200 | out | 111 | 0 | 0 | 0 | 0 |
Why Hood is 0: the archive holds **no** Open-Meteo previous-runs and no NBM rows for mt-hood-meadows, timberline or mt-hood-skibowl (0 rows each; added 2026-12-21). Events before 2024-11-02 are unpaired for every station (no archived forecast); that is 3 of the 5 winters.
Red Hill's nearest chip is Timberline (14.8 km) but its strict pair is Skibowl (18.5 km); both are inside the rules as written.

**Pooled, strict rule (Easy Pass excluded, 10 stations):** paired station-dates WY2025 133, WY2026 114, WY2027* 29 = **276**; 7-day storm blocks 19 / 20 / 4 = **43**; stations with a paired >= 4 in day **5** (4 in frame); by scene Crystal 183, Baker 93, Hood 0.
**With Easy Pass (11):** 364 station-dates, 46 blocks, 6 stations; Crystal 183 / Baker 181 / Hood 0.

| minimum | need | strict (10) | with Easy Pass (11) |
|---|---|---|---|
| W1 stations with a paired >= 4 in day | >= 8; >= 2 in each of 3 scenes; >= 4 in frame | **5, FAIL** (Hood 0 of 2; in frame 4 ok) | **6, FAIL** (Hood 0) |
| W2 paired station-dates, no scene > 60 % | >= 60 | 276 count ok, **Crystal 66 % FAIL** | 364 ok, Crystal 50 % ok |
| W3 storm blocks | >= 30 | 43 ok | 46 ok |
Verdict: **NOT ENOUGH DATA** (W1). Short **3 stations** (2 with Easy Pass); zero of three scenes are met at Hood. **More winters do not fix it**: the station count is capped by the geometry (Crystal 3 + Baker 2-3 = 5-6) and W2/W3 already pass on two winters. The only route is Hood history: rebuilding its proxy sheet and NBM line for 2024-11-02 on would add up to 158 station-dates, 5 stations, 33 blocks (upper bound, from AWDB events in that window), giving 10 stations / 434 station-dates / 51 blocks, which would clear W1-W3 on paper. W4 (storms with >= 3 usable stations) was not computed.
*WY2027 partial. Station-days can pair with more than one resort; the Fifteenmile pair uses either Meadows or Timberline.
