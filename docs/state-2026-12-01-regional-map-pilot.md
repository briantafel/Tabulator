# State 2026-12-01: regional map pilot (Wasatch)

Branch `regional-map-pilot` (code), orphan branch `regional-maps` (render). Not wired into the app, no flags, main untouched.

## What changed
- `src/lib/regionalMaps.js` + `test/regional-maps.test.js`: eligibility rule as a pure function. Constants at the top: enter 12 in, keep 9 in, max 4 maps, 2 in floor. These are judgment calls, not evidence.
- `scripts/maps/regional_facts.mjs` + `test/regional-facts.test.js`: the chips' numbers from the read-out's own code path (blend only). Fails on a stale blend, a read-out written from another blend, a resort the blend does not cover, or a paragraph that quotes other numbers.
- `scripts/maps/regional_anchor.py`: multi-resort anchoring (blend height profile x NBM pattern per resort, Shepard blend, exact solve at the chips).
- `scripts/maps/regional_map.py`: `relief` stage (Blender, cached) and `snow` stage (composite per run), fixed 2-32 in scale, chips, legend, caption, README and JSON.
- `.github/workflows/regional-map-pilot.yml`: runs on dispatch and on push to the pilot branch (dispatch needs the file on main). Delete the `push:` block before any merge.

## Findings
- The committed `editorial-ours.json` quotes Snow-Forecast numbers: `write-readout.js` does not drop past days before `applySnowfall`, so while forecast.json still lists yesterday every resort stays on SF. Dec 1: paragraph says Snowbird and Brighton 7 in, blend says 18 and 20 in. The app (App.jsx dropPast first) shows the blend. Chips follow the app.
- Chip vs blend: 0 in rounded, field at chip vs blend 0.000 in. Not an accuracy claim.

## Broken / not verified
- Terrain downscale not scored against SNOTEL. NBM pattern not scored. Blend accuracy not assessed.
- Snowbasin and Powder Mountain are in the paragraph's region but outside the frame.
- `test_terrain_pilot.py` fails on main (fake_dem lacks `rid`), unrelated to this work.
- Zero-total chip case: refused loudly if colour would sit over a 0; never seen in real data.

## Next
1. Fix write-readout.js to drop past days first (Sonnet; small, testable).
2. Brian judges the look; adjust type sizes (SIZES in regional_map.py), chip placement (Sonnet).
3. Second region to test the fixed scale and eligibility (Sonnet); Canada needs an NBM coverage check (Opus for the method).
4. Score the downscale against SNOTEL before any accuracy claim (Opus for the design, Sonnet for the run).

## Update: animation (same day)
- `scripts/maps/regional_anim.py` (+ `test_regional_anim.py`): running total per local day, Dec 1-5, as GIF (1024, 5.0 MB) and MP4 (1080, H.264), frames kept. Published under `animation/` on `regional-maps`; static files untouched.
- Per day: blend's per-day snow height profile summed over days <= k x NBM 6 h blocks summed over the same days (terrain-downscaled on the sum), solved exact at the chips each day. A missing blend day or NBM day fails loudly.
- Final frame == static map, asserted in the build (max field difference 0.0 in, chips 18/19/20/20/16, field at chip 0.000 in) and compared with the published static JSON.
- Chose not to draw per-resort increments (clutter); each frame says the range added that day at the chips; full table in animation.json and README-animation.md.
- Surprising: Dec 1-3 are under 2 in at every chip (the storm is Dec 4: +11 to +14 in); Dec 1 frame has no colour. The first days' per-resort scale test is skipped when nothing is coloured.
- `test_terrain_pilot.py` also fails on clean main (fake_dem lacks `rid`).
