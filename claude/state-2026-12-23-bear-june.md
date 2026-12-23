# State: Bear Valley and June Mountain (2026-12-23)

Branch `add-bear-june`. Not merged, not deployed, needs the verifier.

## Added
- Resorts 68 to 70. June Mountain: the Sierra / the Eastern Sierra. Bear Valley: the Sierra / the Central Sierra (new, one resort).
- Elevations from OpenSkiMap (run 51387380421), wind stations from the NWS probe (run 51387387335): June 8, Bear Valley 2 (both 23-32 km away and below the base).
- Snow-Forecast (paid) slugs and OnTheSnow paths come from search-result URLs, not fetched.
- Read-out: "central Sierra" as geography is no longer an off-limits place.
- wind-probe takes a `resorts` input. Terrain anchor list includes both.
- Test C (pre-registered) keeps June out of its Eastern Sierra population.
- No switch: the project has none per resort. Reverting the merge removes them.

## Open
- Forecasting: warnIn 12 (default), no neighbour group, no NBM snow line (same as Mammoth), one-resort groups compete for best bet on a single total, issued-score population includes both (state maps to "Sierra"), wind station exposure.
- After merge: history backfill (`backfill.yml`, resorts `june-mountain bear-valley`, about 380 Open-Meteo calls by the earlier estimate). No manual forecast run (it scrapes Snow-Forecast).
- Until the first forecast run they are not in the app, and their anchored terrain maps fail loudly. Until a blend covers them their sheet shows Snow-Forecast's numbers and the "ours" read-out is not written.
- Unverified until first runs: the two slugs, OnTheSnow paths, NWS points.
- Product-ux: no regional map for the Central or Eastern Sierra.
