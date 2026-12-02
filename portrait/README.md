# Portrait scenes 402:874 (1206 x 2622 px), pilot

Visual pilot: the terrain downscale is NOT scored against SNOTEL. Blend + public NBM only. One folder per scene; each has its own README.md and scene.json.

# Cottonwoods + Park City, portrait 1206 x 2622 px (402 x 874 css at 3x)

Visual pilot. **The terrain downscale is NOT scored against SNOTEL**; no accuracy claim. Blend + public NBM only; Snow-Forecast data is never read.

- Frame 13.00 x 28.26 km, 10.78 m per px (32.3 m per css px), centred on the chips' bounding box.
- Farthest pixel from any chip: 14.75 km (corners {'top_left': 14.75, 'top_right': 11.2, 'bottom_left': 11.37, 'bottom_right': 13.29}); share of the frame over 10 km: 16%, over 20 km: 0%. Blend radius cap not enabled.
- Labels flipped left of their dot: ['park-city']; on a leader line: none.
- Final frame equals the static map to 0.0e+00 in; chips equal the blend.
- `day-MMDD-composite.png` relief + bands + contours + numbers + chips, nothing else; `-labels.png`; `-bands-contours.png` (bands as 85 % normal blend);
  `-bands-multiply.png` (opaque ramp colours: Figma layer set to Multiply, 85 % opacity gives the exact composite look); `-vectors.svg` (bands, contours, numbers, chips; real text).
  `relief.png` no snow, no labels. `final-captioned.png` and `scene.gif` carry the legend, caption, scene name and day label. `far-corner-*.png`, `scene.json`.
- Fonts: Inter if installed (the Actions runner installs it), else a sans fallback.

- `day-1201-bands-contours.png` 12 kB
- `day-1201-bands-multiply.png` 12 kB
- `day-1201-composite.png` 3179 kB
- `day-1201-labels.png` 54 kB
- `day-1201-vectors.svg` 3 kB
- `day-1202-bands-contours.png` 153 kB
- `day-1202-bands-multiply.png` 75 kB
- `day-1202-composite.png` 3301 kB
- `day-1202-labels.png` 61 kB
- `day-1202-vectors.svg` 158 kB
- `day-1203-bands-contours.png` 164 kB
- `day-1203-bands-multiply.png` 80 kB
- `day-1203-composite.png` 3316 kB
- `day-1203-labels.png` 63 kB
- `day-1203-vectors.svg` 172 kB
- `day-1204-bands-contours.png` 463 kB
- `day-1204-bands-multiply.png` 233 kB
- `day-1204-composite.png` 3311 kB
- `day-1204-labels.png` 76 kB
- `day-1204-vectors.svg` 771 kB
- `day-1205-bands-contours.png` 457 kB
- `day-1205-bands-multiply.png` 245 kB
- `day-1205-composite.png` 3209 kB
- `day-1205-labels.png` 84 kB
- `day-1205-vectors.svg` 850 kB
- `far-corner-bottom_right.png` 390 kB
- `far-corner-top_left.png` 376 kB
- `final-captioned.png` 3239 kB
- `relief.png` 3159 kB
- `scene.gif` 2577 kB
- `scene.json` 12 kB
- `wasatch-s1-portrait-heightmap16.png` 10870 kB
- `wasatch-s1-portrait-meta.json` 0 kB
- `wasatch-s1-portrait-relief.json` 1 kB
- `wasatch-s1-portrait-relief.png` 6868 kB
- `wasatch-s1-portrait-tiles.json` 1 kB

# Northern Wasatch, portrait 1206 x 2622 px (402 x 874 css at 3x)

Visual pilot. **The terrain downscale is NOT scored against SNOTEL**; no accuracy claim. Blend + public NBM only; Snow-Forecast data is never read.

- Frame 15.75 x 34.24 km, 13.06 m per px (39.2 m per css px), centred on the chips' bounding box.
- Farthest pixel from any chip: 15.22 km (corners {'top_left': 13.15, 'top_right': 7.06, 'bottom_left': 10.45, 'bottom_right': 15.22}); share of the frame over 10 km: 20%, over 20 km: 0%. Blend radius cap not enabled.
- Safe zones (css px on 402x874): top 72 reserved (header + scene dots), bottom 190 reserved (tabs + card + margin), 16 left/right. Every dot and its whole label box lies in y 72 to 684; dot y (css): {'snowbasin': 627.0, 'powder-mountain': 149.7}. Terrain and bands run full bleed behind the UI; `debug-safe-band.png` shows the band.
- Labels flipped left of their dot: ['powder-mountain']; on a leader line: none.
- Final frame equals the static map to 0.0e+00 in; chips equal the blend.
- `day-MMDD-composite.png` relief + bands + contours + numbers + chips, nothing else; `-labels.png`; `-bands-contours.png` (bands as 85 % normal blend);
  `-bands-multiply.png` (opaque ramp colours: Figma layer set to Multiply, 85 % opacity gives the exact composite look); `-vectors.svg` (bands, contours, numbers, chips; real text).
  `relief.png` no snow, no labels. `final-captioned.png` and `scene.gif` carry the legend, caption, scene name and day label. `far-corner-*.png`, `debug-safe-band.png`, `scene.json`.
- Fonts: Inter if installed (the Actions runner installs it), else a sans fallback.

- `day-1202-bands-contours.png` 12 kB
- `day-1202-bands-multiply.png` 12 kB
- `day-1202-composite.png` 3307 kB
- `day-1202-labels.png` 37 kB
- `day-1202-vectors.svg` 2 kB
- `day-1203-bands-contours.png` 12 kB
- `day-1203-bands-multiply.png` 12 kB
- `day-1203-composite.png` 3307 kB
- `day-1203-labels.png` 37 kB
- `day-1203-vectors.svg` 2 kB
- `day-1204-bands-contours.png` 717 kB
- `day-1204-bands-multiply.png` 337 kB
- `day-1204-composite.png` 3707 kB
- `day-1204-labels.png` 57 kB
- `day-1204-vectors.svg` 1034 kB
- `day-1205-bands-contours.png` 657 kB
- `day-1205-bands-multiply.png` 319 kB
- `day-1205-composite.png` 3622 kB
- `day-1205-labels.png` 57 kB
- `day-1205-vectors.svg` 1076 kB
- `debug-safe-band.png` 3411 kB
- `far-corner-bottom_right.png` 397 kB
- `far-corner-top_left.png` 399 kB
- `final-captioned.png` 3636 kB
- `relief.png` 3298 kB
- `scene.gif` 1635 kB
- `scene.json` 7 kB
- `wasatch-s2-portrait-heightmap16.png` 10185 kB
- `wasatch-s2-portrait-meta.json` 0 kB
- `wasatch-s2-portrait-relief.json` 1 kB
- `wasatch-s2-portrait-relief.png` 7050 kB
- `wasatch-s2-portrait-tiles.json` 1 kB
