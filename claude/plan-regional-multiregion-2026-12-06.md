# Plan: regional snowfall maps for more ranges (Opus 5.5, 2026-12-06)

Brian: maps live in the editorial, one animated map per read-out region, like Wasatch; Colorado first; then the ranges getting this week's snow (Cascades, Coast). Range rule: claude/regional-map-range-rule-2026-12-06.md.

## What the code assumes today (read 2026-12-06, main a4ba804+)
- `useRegionalMap`: one region only. `Object.entries(cfg.regions)[0]` picks the still; warm order uses the first region's still.
- `Radar.jsx:166`: the still goes under the read-out section whose key equals `regional.region.readoutKey`.
- `RegionalFullscreen`: tabs and autoplay over all good scenes (`rm.scenes`), not per region.
- Read-out section keys are fixed: `sub ?? range` from `RANGES` in src/lib/outlook.js ("the Wasatch", "Tahoe", "the central Rockies", "the Cascades", "the Coast Mountains", "the Kootenays", ...). **No new name list is needed**: a region in scenes.json just uses that key as `readoutKey`. (Earlier I said the writer's wording drifts; it doesn't, the headings come from this table.)
- `regional_app.py`: scenes come from scenes.json; NBM is read once per window and shared; `terrain_on_grid` reads USGS 3DEP only (US). The per-resort terrain maps already render Canadian resorts, so a non-US DEM path exists elsewhere (sketch.py uses Copernicus 30 m).
- The anchor (`anchor.height_profile`) already handles rain: snow at each height = the sheet's number x (snow ratio at that height / at mid), from the blend's daily temperature and a fixed lapse rate, **0 where it rains**. So snow level is not missing; it is crude (one temperature per day).

## Step 1: multi-region support (Sonnet 5.5, ~half a day, behind the existing switch)
1. Hook returns `regions: { [readoutKey]: { still, stillDay, scenes } }`, each region gated on its own (sheet match, 4 in peak, re-check). One region failing never hides another.
2. Radar: a still under every section whose key has a ready region.
3. Fullscreen opens with the tapped region's scenes only; autoplay cycles within that region.
4. Warm order: each region's still day first, then the rest.
5. Settings status line and `window.tabulatorRegional` list problems per region.
6. Tests: two regions, one dropped; region with no read-out section; quiet region.
Done = Wasatch unchanged on the live site, plus a test fixture with a second region.

## Step 2: Colorado (Sonnet 5.5 build, ~half a day incl. relief renders)
Read-out key: "the central Rockies". Proposed scenes (distances to verify from resort coordinates):
- **Summit + Vail:** Vail, Breckenridge, Arapahoe Basin (~35 km).
- **Elk Mountains:** Aspen Highlands, Crested Butte (~30 km, opposite sides of the Elks: a good orographic contrast).
- Telluride, Steamboat, Wolf Creek stay without a map (no second resort near them).
Work: scenes.json entries, portrait bbox, relief renders (Blender, cached), chip positions, grids in regional-map.yml. Colorado storms are cold, so the snow-level gap below does not block it. It will be hidden this week anyway (under 4 in).

## Step 3: rule fix the Cascades and Coast need (Brian's call)
Test 3 ("2+ resorts within ~40 km") was set from Wasatch, whose scene is 13 x 28 km. The ranges getting this week's snow fail it, not the data test:
- Cascades: Stevens Pass to Crystal ~90 km (nearly north-south, fits a portrait frame); Baker and Bachelor are alone.
- Coast: Whistler to Cypress ~80 km, also north-south.
Proposal: test 3 becomes "2+ tracked resorts inside one portrait frame up to ~100 km tall". NBM is 2.5 km, so a bigger frame actually has more NBM cells across it than Wasatch's (11 cells tall); terrain detail comes from the DEM either way. Kootenays (Whitewater + RED ~60 km) and Canadian Rockies (Sunshine, Norquay, Lake Louise if tracked, ~50 km) also pass under this version.

## Step 4: snow level for rain-mixed ranges (Opus 5.5 design + run, Sonnet 5.5 wiring)
Cascades, Coast, and Tahoe in warm storms. The map already zeroes snow below the line; the risk is the line is wrong:
- One temperature per day: an atmospheric river whose snow level rises 1,000 m mid-storm gets one line for the whole day.
- Fixed lapse rate: maritime storms are often near-isothermal, so the line can be far lower or higher than the lapse rate says.
Plan, each gate written before its run:
1. **Compare** our implied snow line per day with NBM's own snow level (archived every 6 h since 2026-11-11) on past Cascades/Coast/Tahoe storm days. Gate: median disagreement under ~300 m. If it fails, the map's line uses NBM's snow level (6 h, already archived) instead of the daily lapse rule.
2. **Verify against stations at several heights**: SNOTEL in the Cascades and Tahoe, BC pillows and ECCC at Whistler (incl. Roundhouse 1,835 m). Score "snow vs rain" at each station's height (hit rate, false alarms) for the map's line vs NBM's line. This is the evidence the snow-level fix needs; without it the caption says unscored.
3. Promote to sub-daily only if 1-2 show the daily rule is the problem (`height_profile` refuses to run if slr.json promotes the sub-daily split, so that change is deliberate).
4. Per-region switch on only after 2 passes; Cascades first.

## Step 5: Canada (Opus 5.5 check, Sonnet 5.5 build)
- **Data:** NBM's CONUS grid does reach southern BC/Alberta (the archive has NBM rows at all Canadian resorts, real values, not stored zeros; checked 2026-11-25). But NBM catches only ~half the observed water at BC pillows. The map uses NBM only for the pattern (amounts come from the blend), so a low bias mostly cancels; the risk is the scale gate (scales outside 0.5-2 hide the day) firing often. Check: a dry run over the backfilled winters counting how many days each Canadian scene would be hidden. Gate: under 20% hidden. If it fails, try HRDPS (2.5 km, Canadian) as the pattern source.
- **Terrain:** `terrain_on_grid` needs the Copernicus 30 m path for non-US boxes (small change).
- **Truth:** BC pillows + ECCC daily exist; Panorama and a few others have none.

## Order and effort
| # | Step | Model | Unblocks |
|---|---|---|---|
| 1 | Multi-region support | Sonnet 5.5 | everything |
| 2 | Colorado scenes | Sonnet 5.5 | Colorado |
| 3 | Rule change: frame up to ~100 km | Brian | Cascades, Coast, Kootenays, Canadian Rockies |
| 4 | Snow level: compare + station check | Opus 5.5 (design, verdict), Sonnet 5.5 (scripts) | Cascades, Coast, Tahoe in warm storms |
| 5 | Canada: hidden-day dry run + DEM | Opus 5.5 verdict, Sonnet 5.5 build | Coast, Kootenays, Canadian Rockies |
| 6 | Tahoe scenes (North: Palisades, Northstar, Homewood; South: Heavenly, Kirkwood) | Sonnet 5.5 | Tahoe (cold storms now, warm after 4) |

Steps 3-5 can run in parallel with 1-2. Fastest path to a map for this week's snow: 1, 3, then 4 for the Cascades (Stevens + Crystal), probably a week of work including the station check, so likely after this storm.

## Decisions for Brian
1. Test 3: allow a portrait frame up to ~100 km tall?
2. Should a range that fails the snow-level check stay off, or ship with a "rain line estimated" note? (Recommend: stay off.)
