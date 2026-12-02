# downscale-points: the terrain maps' per-station values, as issued

Why: the terrain map's snow-by-height (the NBM downscale, and the anchored map built on it) cannot be scored later unless
what it said at each SNOTEL station was saved when it was drawn. The maps themselves are overwritten every refresh.
So each NBM cycle the terrain refresh uses, this archive keeps, per SNOTEL station, the NBM cell value, the downscaled
value, the anchored map value and every input needed to recompute them. Scoring (against NRCS SNOTEL) is
`scripts/verify/downscale_score.py` with the gates in `claude/downscale-gates-2026-12-01.md`.

No paid-source value is in any row (`paid` is always 0). NBM (NOAA), the blend's public NWP inputs (ECMWF, GFS, GEM),
the Copernicus DEM and the station list are all public. `public/forecast.json` is from a paid source (snow-forecast.com) and is
read ONLY for the sheet's dates and the mid elevation; each anchored row says so in `inputs_from_paid_files`.

## Where (Cloudflare R2 bucket `tabulator-archive`)

```
downscale-points/v1/README.md                          this file
downscale-points/v1/cycle=<YYYYMMDDTHHZ>/points.jsonl.gz   one JSON object per station, for one NBM cycle
downscale-points/v1/cycle=<YYYYMMDDTHHZ>/_done.json        written last: counts, runtime, code and config versions
downscale-points/v1/stations/<config_sha>.json         the exact station config the rows were made with
```

A cycle with no `_done.json` was not archived (a failed run writes nothing). One archive per cycle: the first refresh that
uses the cycle (the blend as it was then). Read with DuckDB, hive-style:

```sql
SELECT station, nbm_cycle, unnest(days) AS d
FROM read_json('r2://tabulator-archive/downscale-points/v1/cycle=*/points.jsonl.gz', format='newline_delimited');
```

## One row (schema `downscale-points/1`)

Top level: `station` (SNOTEL triplet), `name`, `lat`, `lon`, `elev_ft` (surveyed, AWDB), `dem_ft_at_station` (the DEM the
map is built on, for comparison), `cell` (nearest NBM cell: lat, lon, km from the station), `nbm_cycle` (issue time, UTC),
`nbm_version` (from the cycle date and the pre-registered strata in `scripts/verify/downscale_gates.json`; `unlabelled`
outside them), `nbm_files` (bucket keys by lead hour), `tz`, `config_sha`, `git_sha`, `github_run`, `archived_at`, `paid` (0).

`days[]`: one object per local day (America/Denver) with at least one 6 h block. `complete` is true when all four blocks
(06Z to 06Z, lead end `lead_end_h`) are in the cycle; the first and last day usually are not, and must not be scored.

| field | meaning |
| --- | --- |
| `cell_apcp_mm`, `cell_asnow_in` | the nearest NBM cell: liquid (sum of the day's 6 h APCP) and NBM's own snow (sum of 6 h ASNOW) |
| `base_in` | the NBM snow field interpolated to the station (`sketch.downscale_parts` base) |
| `zbar_ft` | the smoothed NBM cell height at the station (cell-mean DEM height, interpolated) |
| `grad_raw_in_per_kft`, `grad_in_per_kft` | the local snow-vs-height gradient (>= 0); the second is what the map used (0 on a day with no positive gradient anywhere: `flat_day`) |
| `A_in` | `base_in - grad x zbar / 1000`: the map's height-free part |
| `station_ft` | the height the downscale is evaluated at (the station's surveyed height) |
| `asnow_ds_in` | `max(0, A + G x H)`: what the downscale gives at the station |
| `ds_liquid_mm` | `cell_apcp x asnow_ds / cell_asnow` (the gates' ds). `no_pattern` true when `cell_asnow_in < 0.1`: ds = cell. `ratio_undefined` when the cell has snow but APCP 0: ds = 0 (computed) |
| `ratio_mm_per_mm` | the cell's own snow-to-liquid ratio, `cell_asnow x 25.4 / cell_apcp` |
| `window_utc`, `blocks_end_lead_h` | the valid period and the 6 h blocks (lead hours) summed |

`anchored` (null when no app resort is within `resort_max_km`; then `anchored_note` says so): the anchored map value at the
station for the sheet's window, `F_in = S_in x rho`, `rho = clamp((N_in + 0.5) / (n_in + 0.5), 0, 1.5)`.
`S_in` = the blend's snow at the station's height (anchor.height_profile, exact at that height), `N_in` = the downscaled NBM
value at the station for the window, `n_in` = NBM's own line at the blend point evaluated at the station's height,
plus the per-day parts (`S_by_day_in`, `N_by_day_in`, `ref_A_in_by_day`, `ref_G_in_per_kft_by_day`) so any sub-window can be
recomputed, `blend_total_in` / `blend_total_cm` (the sheet's number), `blend_point`, `blend_point_mid_m`, `blend_fetched`,
`forecast_generated`, `blend_version`, `slr_version`, `blend_models`. `blur_applied: false`: the app's Gaussian blur is not
applied at a point, so F is the map's arithmetic without the blur. Valid period = `dates`; issue time = `nbm_cycle`.

## Rules the writer follows

Off unless `public/flags.json` has `"terrain.pointArchive": "on"`. A NaN at a station's cell, a missing 6 h block, a blend
input not classified public, or an anchor failure stops the run: nothing is written for the cycle and the workflow opens an
issue. Missing is never zero. Runs on its own runner after the refresh plan; the map publish never waits for it.

Station list and box: `scripts/archive/downscale_stations.json` (one file). Code: `scripts/maps/downscale_points.py`
(shared with the retrospective extractor `scripts/verify/downscale_extract.py`) and `scripts/maps/downscale_archive.py`.
