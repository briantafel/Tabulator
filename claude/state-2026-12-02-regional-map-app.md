# State 2026-12-02: regional map in the app (Wasatch), behind radar.regionalMap

Branch `regional-map-app` (off main 4dbef55). Not merged. Built to Brian's Figma (bVflJsT7BKiMyMFNddfyQi, page 3: 4261:515, 4281:705).

## What changed
- **Tab rename, live, no switch** (own commit ead934c, revert it to undo): "mountains" reads "snow finder" with the snowflake icon (Figma 4278:489). Route id stays `mountains`. src/App.jsx (TAB_LABEL, ICON_BOX), test/smoke.mjs, docs/DESIGN.md, docs/HANDOFF.md.
- **Switch** `radar.regionalMap` (legacy name `regionalMap`): Settings row "Regional map" Off/On; public/flags.json `"off"`. "off" also skips the refresh job (no Actions time).
- **Editorial still** (Radar read-out, after the Wasatch paragraph): square 370 x 370, no rounded corners, black 28 px play button 12 px from the edges, caption constant `STILL_CAPTION`. Shows the Cottonwoods + Park City scene, running total over the whole window (first sheet day to the 5th). Does not animate; a tap opens the fullscreen view playing.
- **Fullscreen** (`components/RegionalMap.jsx`): title, close, scene dots, tabs, play/pause (Figma vectors), five day pills, legend with Brian's ramp stops, footer on the 2"/32" baseline. Each scene loops its own days (700 ms a day, last day held 1.4 s); tabs switch scene; no auto-jump.
- **Math**: `src/lib/regionalField.js` (multi-resort anchoring over any window of days), `src/lib/regionalDraw.js` (marching squares, chip layout, contour numbers in the safe band, the show/hide checks). Python twin `scripts/maps/regional_app.py`; parity fixtures `test/fixtures/regional-app/` (`python3 scripts/maps/regional_app.py selftest test/fixtures/regional-app`).
- **Data**: `public/regional/scenes.json` (scene geometry as data; second region / Canada = a new entry + relief), reliefs as WebP (pilot portrait renders, no Blender). Per run: terrain-refresh.yml job `regional` builds `<scene>.json` + two grid PNGs, published with the anchored wave to terrain-live `regional/` (served at `terrain/regional/`).

## Verified
- JS vs Python: field max diff 5e-11 in, geometry 7e-13 px, chip layout and contour numbers identical, on fixtures (test/regional-app.test.js).
- Real run (temporary workflow, NBM 2026-12-02 00Z, blend 05:18Z): every window from day 1 or 2 to each later day solved exactly at every chip (residual 0.000), scales 0.95-1.06. In the browser, all 12 chip numbers on screen equal round(blend running total).
- Flag off: radar page identical to main pixel for pixel except the renamed tab (docs/regional-map/flag-off-*.jpg).
- Mismatched blend (one Alta day +1 cm): still hidden, console.error, Settings status line, `window.tabulatorRegional.status`.
- Perf, headless Chromium at 4x CPU throttle (not a phone): first still 1.8 s after navigation; per-day compute 67-346 ms (idle slices after load); playback 60 fps, p95 frame 16.7 ms, 0 long tasks in 6 s.
- npm test 606 pass; lint clean; python map tests pass except test_terrain_pilot.py (fails on main too since 9e586bf: fake_dem lacks `rid`; untouched).
- Smoke suite (test/smoke.mjs): 13 of 21 checks fail on clean main and identically on this branch (stale suite), not touched beyond the tab name.

## Not verified / broken
- Terrain downscale still NOT scored against SNOTEL; the map's pattern is NBM's, the amounts are the blend's at the chips only.
- Not tried on a real phone (Safari multiply blend, iOS memory). Perf numbers are desktop CPU throttled, not a mid phone.
- The refresh job has run only as the temporary branch workflow (same script); first run on main needs `radar.regionalMap` set to "preview".
- Chip dots are at the pilot's snapped spots on a 65 m grid (pilot used 22 m): the anchoring is exact there; height there can differ a little from the blend's height.
- Label vertical offset copies the Figma import (text centre 5.4 px above the dot), which may be a Figma SVG-import artefact.

## Next
1. Brian: set flags.json `"radar.regionalMap": "preview"`, wait for the next terrain refresh, turn it on in Settings, judge on the phone (no model).
2. Real-phone perf and Safari blend check (Sonnet, cheap).
3. Score the downscale against SNOTEL before any accuracy claim (Opus for the design, Sonnet for the run).
4. Second region from scenes.json (Sonnet; needs a relief render, the one Blender job).
