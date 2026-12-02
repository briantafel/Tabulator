# Regional snowfall map pilot: Wasatch: Cottonwoods + Park City

> **The committed read-out paragraph does NOT match these chips.** `public/editorial-ours.json` was written from Snow-Forecast's numbers (`scripts/write-readout.js` does not drop past days before `applySnowfall`, so while `forecast.json` still lists yesterday every resort stays on Snow-Forecast). The chips are the blend's totals, which is what the app shows. Mismatches: Snowbird paragraph 7″ vs blend 18″; Brighton paragraph 7″ vs blend 20″.

**Visual pilot, not an accuracy claim.** The terrain downscale is **not scored against SNOTEL yet**; nothing here shows the map is
more accurate than NBM or the blend. Not wired into the app.

- Render: `wasatch-cottonwoods.png` (square 3072 px, 47.614 km), `wasatch-cottonwoods.svg` (layered: relief raster, snow fill, lines, labels, chips, legend), `wasatch-cottonwoods-vectors.svg`, `wasatch-cottonwoods-relief.png`, `wasatch-cottonwoods.json` (every number below), `facts.json`.
- Caption: **NOAA NBM • Tabulator terrain-adjusted**
- Window: 2026-12-01 to 2026-12-05 (the read-out's days). NBM cycle 2026-12-01T06:00:00+00:00; Tabulator blend fetched 2026-12-01T11:11:17.473Z (generated 2026-12-01T11:20:55.637Z); forecast.json 2026-12-01T06:07:45.055Z; read-out written 2026-12-01T11:21:00.310Z.
- Colour scale: fixed 2″ to 32″ (edges [2, 4, 8, 12, 18, 24, 32]), identical for every region. Nothing is coloured under 2″.
- Data: Tabulator blend + public NOAA NBM only. Snow-Forecast data is never read.

## Anchoring and the check

Each chip prints the blend's total for that resort over the window (what the app shows). The snow field is the blend's own snow at each
height times NBM's local pattern, per resort, blended by distance and solved so the drawn field at each chip's pixel equals that resort's blend total.
A chip may sit up to 2000 m from the resort's forecast point, at the pixel whose terrain height is nearest the blend's own height, so the colour under it is the height its number is for.

- max |chip - rounded blend total|: **0″**
- max |chip - exact blend total|: **0.496″** (rounding only)
- max |drawn field at the chip's pixel - exact blend total|: **0.0″** (before contours are smoothed for drawing)

| Resort | chip | blend (in) | field at chip (in) | chip moved | scale a |
|---|---|---|---|---|---|
| Snowbird | 18″ | 17.992 | 17.992 | 654 m | 1.027 |
| Alta | 19″ | 18.504 | 18.504 | 31 m | 1.004 |
| Brighton | 20″ | 20.433 | 20.433 | 541 m | 1.007 |
| Solitude | 20″ | 19.528 | 19.528 | 378 m | 1.005 |
| Park City | 16″ | 16.024 | 16.024 | 281 m | 1.008 |

Not mapped (outside the frame) but named in the paragraph's region: Snowbasin 16″, Powder Mountain 16″.

## Not verified

The terrain downscale vs SNOTEL; NBM's pattern vs observed snow; the blend's accuracy; any claim this map beats another source.
