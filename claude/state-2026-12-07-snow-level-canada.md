# State: snow-level check and Canada check for the regional map, 2026-12-07 (Opus 5.5)

Plan steps 4 and 5 of claude/plan-regional-multiregion-2026-12-06.md. Branch `regional-checks`. Report only: no app change, nothing
written to the bucket or the site. Workflow `.github/workflows/regional-checks.yml`. Run 1 was 47844369138: the snow level with the v1
truth, plus the dry run. Run 2 was 47845710959: the snow level with the v2 truth. Artifacts can't be downloaded from the sandbox
(blob host blocked), so every number below comes from the job logs.

## What was built
- `scripts/verify/snow_level_check.py` (+ test): it reads the archive in place (DuckDB on R2). For each station-day it compares two lines against the observed phase at the station's own height:
  - **ours**: the map's rule (anchor.height_profile). The blend's precipitation-weighted day temperature, moved by 0.0065 C/m, with snow at 2 C or colder. It is rebuilt from Open-Meteo Previous Runs day 1 (ECMWF, GFS and GEM, equal weight, as blend/lib.js does).
  - **NBM**: NBM's own snow level, a precipitation-weighted day mean from the 12z cycle the day before.
  - Truth comes from SNOTEL, BC pillows and ECCC daily. Stations are within 30-35 km of the resort (99 mapped).
  - It also writes the dry run's blend proxy and the Canada water table.
- `scripts/maps/regional_dryrun.py` (+ selftest): it replays the map's real build for hypothetical Canadian scenes and counts the days the app would hide. The build is the NBM terrain step, the height profile, pack/unpack and the field_window twin. Inputs are historical NBM 12z grids from NOAA, Copernicus terrain and the blend proxy.
- `regional_app.py`: **DEM fallback implemented**. `dem_source(scene, meta)` uses 3DEP only when the frame is wholly inside the US box (24-49 N, 125-66 W) and no chip is Canadian. Otherwise it uses Copernicus GLO-30, which covers both sides of the border, so a Baker frame that crosses 49 N also gets it. `terrain_on_grid(..., source)` adds `"dem": "copernicus"` to the cache key only for Copernicus, so the Wasatch caches stay valid. An unknown source is refused before the cache is read. Open-sea tiles read as 0 m and the build logs it. Copernicus is a 30 m DSM (tree tops), which is below what the map resolves (65-250 m cells, 2.5 km NBM). Tests are in test_regional_app.py. All Python tests pass.

## Snow level (step 4): verdicts
Gate (in the docstring, written before run 1):
- Population: station-days observed SNOW or RAIN on the range's warm-storm dates.
- PASS needs FAR ≤ 0.15, POD ≥ 0.85, and NBM's line not clearly better.
- "Clearly better" means the 90% 7-day-block bootstrap of HSS(NBM) − HSS(ours) is above 0.
- Enough data means ≥ 40 rain and ≥ 40 snow station-days on ≥ 10 dates.

**Truth amendment v2 (after run 1, before any v2 number; reason in the docstring).** v1 called a wet day "rain" whenever the depth didn't rise. Under that rule, Tahoe SNOTEL at 1,981-2,685 m showed more rain than snow days on warm dates. That isn't credible: settling of a deep pack reads as rain. v2 counts rain only if the depth didn't rise AND the station's day-mean temperature was ≥ 1 C. v1 also said NBM was clearly better in all three ranges, so the direction doesn't depend on the truth rule.

| range | verdict | rain / snow station-days (dates) | ours POD / FAR / HSS | NBM POD / FAR / HSS | HSS NBM−ours, 90% | ours − NBM line, median (m) |
|---|---|---|---|---|---|---|
| Cascades (10 SNOTEL, 1,049-1,771 m) | **FAIL**: NBM clearly better, but NBM fails too (FAR 0.19) | 508 / 361 (208) | 0.97 / 0.31 / 0.62 | 0.85 / 0.19 / 0.69 | +0.07 [0.03, 0.12] | −184 (n 716 wet resort-days) |
| Coast (BC pillows + ECCC, 7-1,835 m) | **FAIL, use NBM's line** (NBM passes) | 732 / 328 (219) | 0.96 / 0.29 / 0.72 | 0.87 / 0.09 / 0.84 | +0.13 [0.08, 0.17] | −254 (n 337) |
| Tahoe (16 SNOTEL, 1,981-2,685 m) | **FAIL, use NBM's line** (NBM passes) | 277 / 403 (93) | 0.98 / 0.22 / 0.61 | 0.97 / 0.11 / 0.83 | +0.22 [0.15, 0.29] | −78 (n 681) |

- **The cleanest truth agrees.** ECCC manual stations measure snowfall against precipitation and need no depth or temperature rule. At the Coast (521 station-days, 382 rain): ours FAR 0.29, HSS 0.75; NBM FAR 0.09, HSS 0.91. ECCC automatic stations alone (184 days) show no difference.
- **What's wrong with our line.** It sits too LOW: median 180-250 m below NBM's in the Pacific Northwest and 80 m below in Tahoe. The map paints snow on slopes that got rain: 22-31% of the station-days it calls snow, on warm days. The false alarms sit a median 130-170 m above our line.
- **The 300 m agreement test (step 4.1).** It holds on 72% (Cascades), 59% (Coast) and 89% (Tahoe) of wet days.
- **Sample size is not the issue.** Every range has 5-15x the minimum. Station-days on one date are correlated; the date-block bootstrap covers that for the difference.
- **Caveats:**
  - Our line is rebuilt from Open-Meteo day-1 temperatures, close to the live blend's t but not byte-identical.
  - Lead day 1 only.
  - NBM history is v4.2/v4.3; live is v5.0.
  - v2 leaves out "unconfirmed" no-rise days below 1 C (284 Cascades, 79 Coast, 216 Tahoe). Some of those are likely rain the temperature rule misses.
  - Cascades stations top out at 1,771 m, so the upper Cascades are not sampled.

### Beyond the map (Brian should know)
The sheet uses the same rule, so this is not only a map problem. The blend's snowFrom uses "rain above 2 C" on the same day temperature, at mid. This check scores the rule at station heights, not the sheet's mid numbers, but the same rule calling snow on 22-31% of warm-day rain cases means the sheet likely over-calls snow on warm-storm days in these ranges. That deserves its own scored test on the sheet's snow (Opus 5.5). This check doesn't prove it.

### Sketch: use NBM's snow level in the map (NOT shipped)
1. **Fetch.** `regional_app.build_scene` reads NBM's SNOWLVL instants from the same cycle alongside ASNOW, at each chip's point. This is the same idx-pick code; the archive collector already matches the name with `SNOW_LEVEL_RE`. Day line = precipitation-weighted mean over the day's blocks (weights: NBM APCP), the same as snow_level_check.nbm_day_line.
2. **Profile.** `anchor.height_profile(..., snow_line_m=None)`: with a line given, the ratio at height h is `ratio(T(h))` for h ≥ line and 0 below. Without it, keep today's rule. Keep the `slr.hourly.promote` guard.
3. **Conflict at mid.** The anchor must equal the sheet at the chip. If NBM's line is above the blend's height on a day the sheet shows snow, the profile at mid would be 0 and the build refuses that scene. Proposed: a day where NBM says rain at mid but the sheet says snow (or the reverse) **hides the scene for that day**, never drawn. How often that happens is not measured yet (next step 2).
4. **Switch and gate.** Per-region switch, on only after the hide rate for that conflict is known. The Cascades still fail with NBM's line (FAR 0.19 > 0.15), so they stay off unless Brian accepts 0.19 or the line improves.

## Canada (step 5): verdicts
**Dry run (gate: hidden < 20% of snowy days).** 150 snowy dates replayed from 2024-25 and 2025-26 (spread evenly), 375 MB of NBM, 16 min:

| scene | frame w x h (km) | snowy days | hidden | days ≥ 4 in (hidden) | scale p5/p50/p95 | NBM at chip ÷ blend proxy (median) | verdict |
|---|---|---|---|---|---|---|---|
| Coast: Whistler + Cypress | 55.8 x 121.3 | 124 | 0% | 95 (0%) | 0.87 / 0.99 / 1.18 | 0.39 | PASS |
| Rockies: Sunshine + Norquay + Lake Louise | 47.9 x 104.0 | 77 | 0% | 35 (0%) | 0.95 / 1.01 / 1.12 | 0.73 | PASS |
| Kootenays: Whitewater + RED | 60.8 x 132.1 | 95 | 0% | 64 (0%) | 0.92 / 1.01 / 1.11 | 0.85 | PASS |

- **Why 0% is expected, and what it does and doesn't prove.**
  - With the chip snapped to the blend's height, the scale is about ratio(mid)/ratio(H_chip) ÷ rho. rho = NBM at the chip ÷ NBM's own height line at the same point.
  - So NBM's amount bias cancels. Wasatch live scales show the same thing (0.98-1.06).
  - Low NBM water therefore doesn't hide scenes. The gate checks NBM's grid coverage (no refusals, no flat days in 296 scene-days) and its local smoothness, not its accuracy.
  - Whether NBM's PATTERN is right in Canada is untested: no dense truth inside the scenes.
- **The 100 km rule fails for all three as framed.** Chip dots kept 24 css px inside the safe area need frames of 104-132 km. Whistler-Cypress needs 112 km even with zero margin, because the safe area is only 70% of the frame's height. Brian has to decide (below).
- The Coast's NBM snow at the chip is 0.39 of the blend proxy, while NBM water at pillows is ~1.0 (below). NBM makes less SNOW from about the same water, which fits its snow line sitting higher.

**NBM water vs observations (step 5.2), strict pairs** (≤ 25 km, within 300 m of mid; day 1):

| pair | days | resorts | volume ratio | CSI 10 mm |
|---|---|---|---|---|
| NBM vs BC pillows | 878 | cypress, fernie | 0.99 | 0.42 |
| NBM vs ECCC | 1,061 | blue-mountain, cypress, silverstar, sun-peaks | 0.96 | 0.41 |
| GEM vs pillows / ECCC | 652 / 1,093 | same | 1.26 / 1.37 | 0.44 / 0.39 |
| HRDPS (live since 11-18) | 35 / 40 | same | 1.05 / 0.96 | thin |

- **"NBM catches ~half" is NOT confirmed at strict pairs.** NBM is within 1-15% of observed water. On the same days vs pillows: NBM 0.85, GEM 1.22.
- Coverage is thin: 2-4 resorts. Whistler has no strict pair (Roundhouse at 1,835 m is 355 m above its 1,480 m mid), and the interior resorts behind the earlier "half" finding mostly have only loose pairs.
- **Is HRDPS needed as a fallback?** Not for the gate. The anchor makes the map depend on NBM's pattern only, and coverage held everywhere. HRDPS would matter only if NBM's pattern proves wrong, and there's no truth to test that yet.

## What Brian must decide
1. **Coast and Tahoe snow level.** Approve building the map's line from NBM's snow level, as sketched (Sonnet 5.5 build, Opus 5.5 review of the mid-conflict rule)? Until then both stay off, per your rule.
2. **Cascades.** Off even with NBM's line (FAR 0.19 vs the 0.15 bar). Accept 0.19 for the Cascades, or keep them off?
3. **Frame size.** All three Canadian scenes need 104-132 km frames. Options:
   - allow up to ~135 km;
   - allow chips closer to the safe-area edge, which still gives ≥ 112 km for the Coast;
   - use smaller pairs, e.g. Sunshine + Norquay only (~15 km). Lake Louise and the Coast pair can't fit 100 km.
4. **Sheet phase.** Should the sheet's own warm-day snow (same 2 C day rule) get a scored phase test? Recommended.

## Next
| # | step | model |
|---|---|---|
| 1 | Sheet phase test: the blend's warm-day snow at mid vs SNOTEL/ECCC snow truth, and NBM's line as the phase switch | Opus 5.5 (design + verdict) |
| 2 | Measure the mid-conflict rate (NBM line above mid while the sheet shows snow) from the archive. It is a few lines in snow_level_check.py (nbm1 vs blend proxy) | Sonnet 5.5 |
| 3 | If 1-2 approve: NBM SNOWLVL in regional_app + anchor `snow_line_m`, tests, behind the per-region switch | Sonnet 5.5 build, Opus 5.5 review |
| 4 | Canadian scenes.json entries once the frame rule is settled (Coast also needs 1 and 3) | Sonnet 5.5 |
| 5 | NBM pattern truth in Canada (pillows/ECCC inside a scene vs the anchored field) before calling Canada "scored" | Opus 5.5 |

Broken or open: nothing new is broken. The existing pyflakes warnings in regional_app.py (unused `io`, `side_h`) are untouched. The claude.ai open-issues doc was not updated from this session; the items above need adding there (Your call: 1-4; Claude: next 1-5).
