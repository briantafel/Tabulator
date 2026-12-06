# Regional map: which ranges get a map (decided 2026-12-06, Brian)

Maps live inside the editorial, under the matching region's read-out section (no standalone card or tab). A range gets a map only if it passes all five tests.

1. **Data.** NBM covers the range at useful resolution. US ranges yes. Canada (Coast, Kootenays, Canadian Rockies, Quebec) unverified: needs a coverage check or a Canadian source (HRDPS/GEM) first.
2. **Relief.** Terrain must change the answer: about 500 m or more of elevation difference across a scene's resorts. Low-relief areas (Northeast, Quebec) do not qualify.
3. **Resorts.** Two or more tracked resorts within about 40 km, else nothing to compare.
4. **Snow level.** Rain-mixed ranges (Coast, Cascades, low Sierra) qualify only after the map handles snow level (no snow painted below it) and that is tested. Needs design and review (Opus 5.5).
5. **Scoring.** A few SNOTEL stations inside the scene. Without them the map still ships, with the "not scored" caption.

**Per-run rule (in code): MIN_PEAK_IN = 4.** A range is shown only if its snowiest resort gets at least 4 in over the window (running total through the last day). Below that the hook returns state "quiet": no still, no status line, no retry. Why 4: the colour scale runs 2-32 in, so at 3 in a range is one pale band; 4 in is where terrain contrast shows and where a skier changes plans. One constant; 3 is the fallback if 4 hides too much.

Every shown scene also passes the existing checks: NBM run under 30 h old, days match the sheet, each day within max(3 cm, 30%) of the sheet, the field reaches every chip, otherwise dropped (re-checked, no tab left).

## Maps follow the read-out (Brian, 2026-12-06)
A region the read-out writer covers gets its map when a verified scene exists. The writer's own cutoff decides coverage: a region joins when one of its resorts gets 6 in or more over the window (CUTOFF_IN in src/lib/readout.js, proposed 2026-10-30, **not confirmed by Brian**), plus the headline's best-bet region at any total. So the 4 in map gate only ever bites on the best-bet region in a quiet week; no code change was needed. Open: Brian wants major weather events to take precedence over snowfall amount in what the writer covers. That is a writer-rule change (Opus 5.5 to design), not a map change.

## Where each range stands
- Wasatch: live.
- Tahoe, Colorado (Aspen Highlands, Breckenridge, Telluride, Wolf Creek): yes after small work (scene config + relief + grids).
- Cascades: after the snow-level work.
- Coast, Kootenays, Canadian Rockies: not yet (data).
- Northeast, Quebec: not yet (low relief).

## Still to build
- Multi-region support: the hook and Radar are single-region today (`Object.values(cfg.regions)[0]`). Needs one still per region under its read-out section, fullscreen tabs limited to the tapped region's scenes, autoplay within a region.
- Fixed region-name list shared by the read-out writer and the scenes (the writer's wording drifts).
- Writer rule (open question to Brian): always write a section for any region with a verified map and at least 4 in.
