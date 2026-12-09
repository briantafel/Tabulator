# State: one scene per resort for the Cascades and the Coast Mountains (2026-12-07/08, Sonnet 5.5)

Branch `regional-scenes-single`. It supersedes PR #23 (Tahoe tooling, gate) and PR #24 (snow-level and Canada checks, `dem_source`): it is built on #23's branch with #24 merged in. Nothing is on: every region except the Wasatch stays `"snowLevel": "pending"`, so none of this is visible in the app.
Note: `claude/state-2026-12-07-regional-scenes-west.md` (named in the brief) is not on the Tahoe branch; the Tahoe facts here come from #23's run 47845310310 log.

## What was built
- Six single-resort scenes, one per tab: Coast Mountains (Whistler, Cypress), Cascades (Stevens Pass, Crystal, Mt. Baker, Mt. Bachelor). Definitions: `scripts/maps/regional-west-scenes.json` (`frame_width_km` 13, so every frame is 13.0 x 28.26 km, the Wasatch scene 1 size; the frame is centred on the resort, then moved 50 css px south as in the Wasatch).
- Tahoe's two scenes (from #23's run) are now in `public/regional/scenes.json` too, pending.
- Range rule: "2+ resorts per scene" is now "1+" (`rangeRule.tests`, `minResortsPerScene`). `sceneShapeProblem` needs at least one resort (it never needed two). Single-chip captions: still "Snowfall pattern around <resort> · NOAA NBM, Tabulator terrain-adjusted · anchored to one forecast, pattern not scored"; fullscreen keeps the source line and adds one line "Pattern around <resort>: NBM and terrain, anchored to one forecast, not scored". Wasatch text unchanged (tested).
- Four tabs: the old CSS fixed tabs at 110 px, so four (440 px) ran off the 372 px card. Tabs now shrink (flex 0 1 110 px, min-width 0): 93 px each, short names Stevens / Crystal / Baker / Bachelor. Not seen on a phone (gated off); the arithmetic says it fits.
- Merge of #24: conflicts in `regional_app.py` and its test; kept #24's `dem_source`/`terrain_on_grid(source)`/`sample_grid`, deleted #23's `dem_tile_urls` and its test.
- `regional_app.build` skips scenes of gated regions (`region_is_open`) unless `--include-pending` / `REGIONAL_INCLUDE_PENDING=1`. Reason: otherwise the hourly publish would build 8 scenes nobody sees, and a failure there (Canada, Baker) would turn the Wasatch publish red. When a region is flipped on, its grids appear on the next hourly build (up to an hour of "hidden").
- `regional-map.yml`: new input `include_pending`; a dry run no longer uploads the DEM cache to the terrain-base release.
- Tooling: `regional_scene_build.py` fixed width for single scenes, `tp.NON_US` for Canadian/`dem: copernicus` scenes (the pilot's 3DEP read would reach north of 49 N for Baker and fail), a 25-35 km height check, and a `merge` mode the render workflow runs to put rendered scenes into scenes.json (new regions gated). Mt. Baker has `"dem": "copernicus"`: its frame ends at 48.97 N, but the relief's terrain read crosses 49.

## Geometry (run 47875206935, 1.7 min; frame 13.0 x 28.26 km each)
| scene | dot css (x, y) | label box right edge | margins l / r / t / b (css px, dot + label) | DEM |
|---|---|---|---|---|
| coast-whistler | 197.7, 407.7 | 300 | 181.7 / 85.9 / 328.2 / 270.2 | Copernicus |
| coast-cypress | 194.3, 378.3 | 361 | 178.3 / 24.7 / 298.8 / 299.5 | Copernicus |
| cascades-stevens | 215.0, 391.0 | 350 | 199.0 / 36.3 / 311.5 / 286.9 | 3DEP |
| cascades-crystal | 200.3, 382.3 | 367 | 184.3 / 18.7 / 302.8 / 295.5 | 3DEP |
| cascades-baker | 202.3, 381.7 | 313 | 186.3 / 73.2 / 302.2 / 296.2 | Copernicus |
| cascades-bachelor | 205.0, 382.3 | 340 | 189.0 / 46.3 / 302.8 / 295.5 | 3DEP |
Tightest margin is Crystal's label, 18.7 px from the right edge of the safe zone (labels use a two-digit total, the widest case). Dots sit near the screen's vertical middle, so the header, tabs and card never touch them.

## Renders (run 47875636808, one run, 43.7 min wall, one Blender render per scene, no retries)
Whistler 399 s, Cypress 351 s, Stevens 453 s, Crystal 417 s, Baker 448 s, Bachelor 307 s. The workflow committed the six webp files and the merged scenes.json to the branch (commit 7f803d6). Pins checked by eye on an overlay (dot, safe box): Cypress is on the Howe Sound coast with water to the west; Bachelor sits on the volcano's flank; the rest on ridge/valley terrain where the resorts are. Whistler's dot (snapped to the blend's mid height within 2 km) is not the village; fine for a height-matched anchor, worth a look when someone sees it.

## Dry run of regional-map.yml (run 48186850946, dry, include_pending, 2.8 min; nothing pushed)
All 10 scenes built, all windows, residual 0.0 at every chip. NBM 2026-12-08 18Z. Last-window numbers (chip total in, scale, field max in):
Whistler 52 / 1.028 / 120; Cypress 17 / 0.893 / 94; Stevens 30 / 0.994 / 62; Crystal 28 / 1.029 / 49; Baker 42 / 1.007 / 98; Bachelor 17 / 0.999 / 29.
Scales are inside 0.5-2 everywhere. Copernicus terrain read fine (Cypress min 0 m = open water, tolerated).

## How the single-chip math was checked (nothing is visible in the app)
- With one chip the Shepard weight is 1 everywhere and a = total / F_0(chip): unit tests in test_regional_app.py (field_window on a one-resort synthetic scene: chip equals the blend total in all 5 windows, the scale gate hides a 3x blend, a zero blend with a dry profile passes, a zero blend with snowy NBM is hidden; RA.anchored_field n=1 by hand).
- JS twin: `selftest` now also writes a one-chip fixture (same grids, first resort) into expected.json; test/regional-single.test.js holds computeRegionalWindow to it at 1e-6, plus the gate, sceneWindow day-match (one column, mismatch refused), shape rule, captions, config.
- Real dry run above (real NBM and blend, 6 single-chip scenes).

## Unverified / watch
- **The field max is 2-3x the chip total** (Whistler 120 in vs 52 at the dot, Baker 98 vs 42, Cypress 94 vs 17). With one anchor the amount at height comes from the blend's height profile times NBM's pattern (rho up to 1.5), and nothing else constrains it. It is not scored. Before any of these go live someone should look at the picture and decide whether a number like 120 in on a ridge is believable; the caption says "not scored" but not "can run 2x the resort number".
- Phase: all of these ranges still fail or await the snow-level work (plan step 4). Gates stay pending.
- Tab row, caption wrap and the fullscreen note were not seen on a phone.
- Four-tab fix was not run in a browser.

## Decisions for Brian
1. Is the 2-3x field max over one anchor acceptable, or cap the field at e.g. 1.5x the chip total for single-anchor scenes?
2. Hourly builds skip gated regions (my choice, cost and safety). Say if you want them built always.
3. Flip order and when: nothing flips until the snow-level work is live.

Next: (Sonnet 5.5) look at a fullscreen render of a pending scene in preview with a local flag; (Opus 5.5) decide the single-anchor cap and the snow-level plan step 3.
