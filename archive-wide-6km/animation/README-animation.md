# Wasatch regional map animation (pilot)

Visual pilot. **The terrain downscale is NOT scored against SNOTEL**; no accuracy claim. Blend + public NBM only; Snow-Forecast data is never read.

- `wasatch.gif` 1024 px, 256 colours, 5.0 MB, 2 fps, last frame held 2 s, loops. `wasatch.mp4` 1080 px H.264 veryfast yuv420p. `frames-1080/`, `frames-1024/`, `animation.json`.
- Frame k = running total through day k (same look, caption and fixed 2-32 in ramp as the static map). Chip = the blend's running total at that resort.
- NBM cycle 2026-12-01T12:00:00+00:00; Tabulator blend fetched 2026-12-01T11:11:17.473Z.
- Final frame vs static map: max field difference 0.0e+00 in; matches the published static map wasatch.json: chips identical, field at chips within 4.4e-04 in.
- Frames whose biggest total is under 2 in (nothing coloured): ['2026-12-01']; days drawn "not terrain-adjusted" (no snow-vs-height gradient in NBM): ['2026-12-01'].

Running total at each chip, and what that day added (blend, inches, exact):

| Day | Snowbird | Alta | Brighton | Solitude | Park City | Snowbasin | Powder Mountain |
|---|---|---|---|---|---|---|---|
| 2026-12-01 | 1" (+1.3) | 1" (+1.2) | 1" (+1.3) | 1" (+1.3) | 1" (+0.5) | 1" (+0.7) | 1" (+1.1) |
| 2026-12-02 | 2" (+1.2) | 3" (+1.4) | 3" (+1.3) | 2" (+1.0) | 1" (+0.7) | 1" (+0.8) | 2" (+1.2) |
| 2026-12-03 | 3" (+0.2) | 3" (+0.2) | 3" (+0.2) | 2" (+0.2) | 1" (+0.1) | 2" (+0.2) | 2" (+0.1) |
| 2026-12-04 | 13" (+10.8) | 14" (+11.0) | 17" (+14.0) | 16" (+13.5) | 13" (+11.5) | 13" (+10.9) | 11" (+8.7) |
| 2026-12-05 | 18" (+4.6) | 19" (+4.7) | 20" (+3.7) | 20" (+3.6) | 16" (+3.1) | 16" (+3.5) | 16" (+4.9) |
