# State: regional scenes west (Tahoe built; Cascades and Coast do not fit), 2026-12-07

## Changed (branch regional-scenes-west)
- **Snow-level gate.** Each region in public/regional/scenes.json has `snowLevel`: `n/a` (Wasatch), `passed`, `pending`, `failed`. Anything but `passed`/`n/a` (including a missing field) is OFF: `useRegionalMap` returns state `off-pending` for that region, fetches none of its scenes, draws no still or fullscreen map, and leaves a one-line note in `window.tabulatorRegional.regions[<id>].note` (no Settings warning, no retry, no "estimated" caption). Turning a range on = change its `snowLevel` to `"passed"` in scenes.json (one line). Code: `regionGate`, `openScenes` in src/lib/regionalDraw.js; test/regional-gate.test.js.
- **Tahoe scenes**, region `tahoe` (read-out key "Tahoe"), `snowLevel: pending`:
  - tahoe-n North Tahoe: Palisades, Homewood, Northstar, Sugar Bowl, Mt. Rose. Frame 44.5 x 96.75 km. Smallest dot gap 119.8 css px; safe-zone margin (dots and labels) 3.7 px right, 5.7 px left.
  - tahoe-s South Tahoe: Heavenly, Kirkwood, Sierra-at-Tahoe. Frame 19.0 x 41.31 km. Smallest gap 271.2 px; margin 5.7 px bottom, 6.6 px left.
  - One Blender render each (330 s and 350 s), reliefs public/regional/tahoe-{n,s}-relief.webp. Geometry is the pilot's rule (narrowest frame in which every dot and label fits the safe zone, dots snapped to the resort's blend height, centre moved 50 css px south as Wasatch); labels fitted with a two-digit total.
- **Tooling:** scripts/maps/regional_scene_build.py (+ regional-west-scenes.json, test_regional_scene_build.py) and the workflow regional-scenes-build.yml (workflow_dispatch only; mode geometry or render; overlays the pilot's regional_map/regional_portrait/regional_anim from branch regional-map-pilot, nothing merged; render mode commits the webps to the branch it runs on, never main).
- **Per-run grids:** regional-map.yml builds every scene in scenes.json, so Tahoe is included with no workflow change. A dry run from the branch built tahoe-n and tahoe-s (NBM 2026-12-07 06Z) and published nothing. The first real run reads USGS 3DEP for the two boxes (about 1 min) and then caches them in the terrain-base release.
- **Canada terrain:** `dem_tile_urls` in regional_app.py picks 3DEP in the US and Copernicus GLO-30 elsewhere (small, separate function). **Not run on a Canadian scene**: no Canadian scene exists yet. The portrait pilot's `load_dem` (used for the Coast geometry run) does read Copernicus for the Whistler/Cypress box.

## Does not fit: Cascades and Coast Mountains
Real geometry run (DEM-snapped), same rule as Wasatch (dots and labels inside y 72-684, x 16-386 on 402 x 874):
- Coast (Whistler + Cypress, 78 km N-S): frame 53.25 x 115.77 km. Over the 100 km limit.
- Cascades (Stevens Pass + Crystal, 90 km N-S): no width up to 60 km fits, which means a frame over about 130 km tall (a no-DEM estimate gave 61.5 x 133.7 km).
The safe band is 612 css px of the 874, so a 100 km frame holds resorts at most about 69 km apart N-S. Options for Brian: raise `maxFrameKm` and MAX_FRAME_M to about 135 km (cost: the pins sit closer together on screen per km, terrain detail is the same, NBM gets more cells); or give each range two single-resort views, which defeats the point; or leave both without a map. Nothing was rendered for either (no Blender spent).

## Not verified
- The Tahoe scenes have not been seen in the app (the range is gated off, by design). The hook change is covered by pure-function tests (regionGate, openScenes), not by a rendered hook test.
- Tahoe pins and reliefs were checked by eye on an overlay (lake, Northstar, Homewood, Sugar Bowl, Mt. Rose, Heavenly, Kirkwood sit where they should), no more.
- The snow-level check itself (plan step 4) is another agent's job (branch regional-checks); `pending` flips to `passed` only after it.
- Scoring: no SNOTEL stations were counted per Tahoe scene; the "not scored" caption stays.
