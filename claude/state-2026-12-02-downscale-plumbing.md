# State 2026-12-02: plumbing to score the terrain downscale against SNOTEL (ops agent)

Branch `downscale-archive` (on top of `downscale-scoring`). Draft PR, not merged. Nothing on main changed. Live refresh untouched.

## Built
- **Archive of the maps as drawn** (job 1). `scripts/maps/downscale_archive.py` + `downscale_points.py`: per NBM cycle, per SNOTEL station
  (Wasatch, 14 stations): nearest cell (APCP, ASNOW), terrain downscale (base, gradient, cell height, value at the station's height),
  S(H), N, n(H), rho, anchored F, blend total, cycle, version, issue and valid times. Uses `terrain_pilot.per_day_snow` (and so
  `sketch.downscale_parts`) unchanged; `anchor.py` for S(H). JSON lines gz to R2 `downscale-points/v1/cycle=<YYYYMMDDTHHZ>/`, marker
  `_done.json` written last. README: `scripts/archive/downscale-points-README.md`. Station list and box: ONE file,
  `scripts/archive/downscale_stations.json` (frozen from AWDB by `--resolve`, 14 active UT stations in the box).
- **Wiring** (not live): `.github/workflows/terrain-points.yml` (own concurrency group, marker check first, issue on failure) and an
  `archive-points` job in `terrain-refresh.yml` that only dispatches it (needs `plan` only; nothing waits for it). Behind the new
  site-wide switch `terrain.pointArchive` (flags.json, **off**; registered in `src/lib/flags.js` and the flags test).
- **Retrospective extractor** (job 2): `scripts/verify/downscale_extract.py` (NBM v4.3 gridded -> station values, AWDB daily dSWE and QC,
  G0 checks incl. parity, then `downscale_score.py`), `scripts/verify/downscale_counts.py` (G1 and discordant counts only, no skill numbers).
- Tests: `scripts/maps/test_downscale_points.py` (offline, synthetic grid), `test_refresh_workflow.py` updated. `npm test` 601 pass, lint clean.

## Runtime added to the live refresh
Zero on the map path: one switch-read step in `plan` (<1 s) and an `archive-points` job (~10 s) that no render or publish job waits for.
The archive itself runs in its own workflow on its own runner: measured 34 s of work (fetch 6 s, DEM 12 s, compute 22 s), ~1.4 min with setup.

## Retrospective run (NBM v4.3, 12z, lead 42 h = the 24-48 h bin, 14 Wasatch stations, 2025-12-01..2026-03-31)
Files: `claude/downscale-run-run-1/` (station_days.csv, g0.json, parity.json, g1_counts.json, cycles.json, timing.json, run.log).
- Cycles present 121/121. Rows 1694; scorable (obs, cell, ds all present) 760.
- **G0: FAILED as pre-registered, so no skill score was computed or reported.** Parity passed (2 cases, 0.004 and 0.010 in vs 0.05 limit;
  Snowbird, the two largest-ds cycles). Integrity of cycles and paid sources passed. The failing item: station-day QC pass share 0.449
  (limit 0.8): 41% of station-days dropped by the TMAX > 4 C melt rule (a warm winter), 14% by dSWE < -5 mm. If the TMAX rule is read as a
  deliberate exclusion rather than a data-quality loss the share is 0.859. That reading is the forecasting agent's call (a new dated gate
  version), not ops's.
- **G1 (counts only):** obs-yes station-days 135 of 150, event 7-day blocks 10 of 20, stations 14 of 8 (pass), discordant pairs 8 of 30.
  Discordant pairs: Dec 3, Jan 4, Feb 1, Mar 0 (about 2 a month; 351 of 760 station-days differ at any amount, but only 8 cross 7.6 mm).
  At this rate one full Nov-Apr season gives about 10-12, so G1 for this stratum is not reachable from one season and one region.

## Found on the way
- AWDB says every Utah SNOTEL station reports in UTC-8 (`dataTimeZone` -8): the day boundary is 08Z, 2 h after the 06Z window, not 1 h
  as the gates doc says. Stated, not corrected.
- NBM APCP is quantised to 0.254 mm; a cell can have ASNOW >= 0.1 in with APCP exactly 0. The gates' ds formula then gives 0 (computed),
  flagged `ratio_undefined`.
- `public/forecast.json` is a snow-forecast.com (paid) file; the archiver reads it only for the sheet's dates and the mid elevation and says so
  in each anchored row. The blend's inputs are checked against an allow-list of public models and the run refuses an unknown one.
- The anchored value F is computed at the station WITHOUT the map's Gaussian blur (cannot be done at a point); `blur_applied: false`.
- v4.2 / 00z / other bins are one control-file edit away (below), about 9 Actions minutes each.

## Actions minutes spent: 11.7 measured (13 billed, rounded up per job): resolve 1, retrospective 8.6, archiver test 1.4 (+ one 3 s failed YAML run).

## R2 test data
`downscale-points/v1-pilot/cycle=20261202T00Z/` (one real archived cycle, 14 stations, 5 anchored) and `.../v1-pilot/stations/`. Harmless; delete when convenient.

## Next
1. Brian: decide to turn it on (see below). 2. Forecasting agent: decide the G0 QC reading (new dated gate version), then score
`claude/downscale-run-run-1/station_days.csv`; extend with 00z, v4.2, more regions. 3. Remove the pilot workflow before the PR is marked ready.

## To go live (needs main)
Merge the PR, then set `"terrain.pointArchive": "on"` in `public/flags.json`. No new secret: it reuses R2_ACCOUNT_ID, R2_BUCKET,
R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (already in GitHub Secrets for nbm.yml; the pilot write to R2 worked). Before merging:
delete `.github/workflows/downscale-pilot.yml` and `scripts/verify/downscale_pilot.json`.
