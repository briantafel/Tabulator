# product-ux memory (seeded 2026-12-21 from Project docs; correct anything that proves stale)
- Brian is the design director. Design values come from his Figma/PDF exports. Three reds are in play and unresolved (claude/open-questions.md #6): app accent #EF4A38, severity markers #FF383C, results-table leading row #FB2C36. Do not pick a winner; ask.
- Switches: site-wide public/flags.json plus a per-device Settings toggle (src/lib/flags.js); flags-check.yml guards it.
- Settings panel is a fixed overlay under the header and moves nothing; labels "Tabulator projections" / "Tabulator model" (2026-11-11).
- Temporary `skyFollowsSnow` in wx.js shows Snow-Forecast's snowy sky over a government sky when the chart shows >= 1 cm. Claude's view: it hides real disagreement and shows paid words; scoring it first was offered. Check whether it was resolved before touching the weather strip.
- 8 smoke checks were failing on clean main on 2026-12-11 (weather strip 380 inside a 402 sheet looks like a real clip; others stale). Check the current smoke state before trusting it.
- Terrain/3D: see claude/state-2026-12-18-3d-terrain-viewer.md and the 2026-12-19/20 glade-zone state docs. Maps with window total under 1 in say "Under 1 in" and draw flat when NBM has no pattern.
- Radar read-out: validation rules in claude/radar-readout-spec.md (every number must occur in the fact sheet; no off-limits places).
- Regional gate (2026-12-21): scenes.json snowLevel has 5 values. "n/a"/"passed" open; "unscored" opens for EVERYONE and every map of it says "Pattern not yet checked against stations" (still, sheet slot = same RegionalStill, fullscreen legend); "pending" = preview-only (radar.regionalPreview); "failed"/missing = off. Revert a region to "pending" to restore. scripts/maps/regional_app.py SNOW_LEVEL_OPEN is the Python twin: change both or the hourly build skips the scenes. Launch commit is a separate last commit (flip tahoe, coast, cascades), droppable.

