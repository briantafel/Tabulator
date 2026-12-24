# Issued-forecast export: row schema (issued-1)

Written by `scripts/issued/export_git.py` from the git history of `public/blend-forecast.json`
(our forecast) and `public/forecast.json` (the app's copy of the paid source).
Capture only: nothing here is scored or compared.

    python3 scripts/issued/export_git.py <outDir> [--repo <full clone>]

`<outDir>` must be outside the repository (the script refuses otherwise). Needs full history.

## Files

| Path under `<outDir>` | What |
| :-- | :-- |
| `issued/source=tabulator-blend/blend.ndjson.gz` | our forecast, public data only |
| `issued/source=snow-forecast/paid.ndjson.gz` | **paid**: private R2 only, never the repo, a public log or a public artifact |
| `issued/params/<params_hash>.json` | the parameter files behind each `params_hash` |
| `issued/manifest.json` | counts, date range, skipped commits with the reason |

Gzipped NDJSON, one value per row. A missing value has no row (never 0).
Values are as issued, faults included: two of our issues of 2026-11-17 hold 7 slightly negative amounts (-0.1, -0.2).
`score.py` treats a negative snow or water amount as missing (never 0) and counts it: apart if its period ended by local
midnight on the first scored day, otherwise as a fault in the sample (`prereg.json`, `missing_data`).
A published file with no values at all gets one marker row (variable `issue_without_values`, no resort or tier), so that the
scorer knows it replaced the file before it.
Kept apart from `archive/source=...` so existing verification queries do not pick these up.

## Scrapes from the R2 archive (`export_r2.py`, rule A6)

    python3 scripts/issued/export_r2.py <outDir> --store s3://<bucket>     # after export_git.py, same folder

Adds `issued/source=snow-forecast/scrapes.ndjson.gz` (**paid**) and `issued/scrapes-manifest.json` (counts, hash of the
unzipped file). Same columns. Snow only (`am|pm|night|daily`, mid tier), one archive run per issue:
`run_id` is the archive run id, `issued_at` = `fetched_at` = the run's start, `committed_at` = when it counts as
available (start + the paid source's run time + 1 s; it was not "committed" anywhere). `score.py` refuses to run without
it. A run recorded as good with no rows in the bucket, or a row count that differs from its run record, stops the export.

## Official looks (`ledger.py`, rule A7)

`score.py look ... --record s3://<bucket>` writes `issued/looks/look<N>/run<k>/{claim.json,result.json,reports}`; nothing
there is overwritten. A rerun needs `--rerun` (what was wrong) and `--confirmed-by`; the latest finished run is the
verdict and its report lists every earlier one. Only an `s3://` record is accepted. Run by hand with `.github/workflows/issued-look.yml`.

## In the bucket

`.github/workflows/issued-score.yml` (weekly) copies `<outDir>/issued/` to `issued/` in the private bucket, beside
`issued/counts/<date>.txt` (sample counts, no scores), `issued/state.json` (skip marker) and `issued/errors/`.
It refuses to overwrite a stored export with one that holds fewer issues.

## Columns (every row has all of them)

| Column | Type | Meaning |
| :-- | :-- | :-- |
| source | text | `tabulator-blend` or `snow-forecast` |
| paid | bool | true for every `snow-forecast` row |
| kind | text | `forecast` |
| resort_id | text | `src/data/resorts.json` id |
| tier | text | `mid` for the blend; the file's `tier` for the paid source |
| elevation_m | int or null | paid: the page's height for that tier. Blend: null (the file does not state one) |
| station_id | text or null | paid: URL slug(s) joined with `+`. Blend: null |
| local_date | date | the resort-local day as written in the file |
| valid_start, valid_end | UTC ISO | see "Windows" |
| period_label | text | `daily`; paid also `am` / `pm` / `night` rows |
| periods_present | text or null | paid daily rows: e.g. `pm,night`. Fewer than three means a part day |
| issued_at | UTC ISO | the file's `generatedAt` |
| fetched_at | UTC ISO | blend: `fetchedAt` (model pull). Paid: `generatedAt` |
| committed_at | UTC ISO | committer time of the FIRST commit holding this issue. Earliest it could have been public; the Pages deploy is later and is not recorded |
| lead_as_issued | int or null | blend: the file's `lead` (days from the fetch's local date). Paid: null |
| started_before_issue | bool | valid_start < issued_at: the window had partly passed when issued |
| variable | text | below |
| value | number or null | |
| value_text | text or null | |
| unit | text or null | metric |
| run_id | text | `git-<7 chars of the publishing commit>` |
| params_hash | text or null | blend only: sha256 (16 hex) of the parameter files, see below. Paid: null |
| params_changed_at_publish | bool or null | blend only: true if the publishing commit held different parameters than `params_hash` |
| model_runs | text or null | blend only: JSON of the file's `modelRuns` (ECMWF / GFS / GEM / HRRR run times) |
| blend_version | text or null | blend only: the file's `version` |
| parser_version | text | `issued-1`; paid files older than the 2026-10-28 parser fix: `issued-1-pre-2026-10-28` |

Lead time is not stored as a computed column: use `lead_as_issued`, or `valid_start - committed_at`.

## Variables

Blend, `period_label=daily`: `precip` (mm, file `water`), `snow` (cm), `snow_2c` (cm, old-rule shadow),
`temp_precip_weighted` (C, file `t`; NOT a high or low), `models_used` (count), `nbm_snow_line` (m),
`nbm_cycle` (value_text), `snow_src` (value_text), `nbm_why` (value_text),
`snow_p10|p25|p75|p90` (cm, only if the file carries `band`).

Either source: `issue_without_values` (value_text `no rows`): the marker for an empty file.

Paid, `period_label=daily`: `snow` (cm), `temp_max`, `temp_min` (C), `wind_speed_max` (km/h),
`freezing_level_min`, `freezing_level_max` (m).
Paid, `am|pm|night`: `snow`, `temp_max` (C), `wind_speed` (km/h), `wind_dir` (value_text),
`freezing_level` (m), `phrase` (value_text).

## Veto inputs

Raw inputs only; no veto is computed here. Wind, high and low are the paid daily rows
`wind_speed_max`, `temp_max`, `temp_min`. The blend file carries **no wind and no high/low**.
The app's cold veto can use a lift-hours low from our temperature model, which is in neither file.

## Windows

- Blend: the resort-local calendar day, 00:00 to 24:00.
- Paid periods: the archive's ASSUMED windows, am 06-12, pm 12-18, night 18-06 (local).
- Paid daily: start of the first period present to end of the last. A full day is 06:00 to 06:00 next day.
- The two sources' days therefore differ by about 6 hours. Truth windows must follow each row's own window.

## Parameter hash

sha256 of the canonical JSON (sorted keys) of: `blend.json` (or `blend-refit.json` when the file has a
`refitCutoff`, or both when it also has `refitLeads`), `slr.json`, `bands.json` (only when the file has `bands`), and the `forecast.*` keys of
`flags.json`, plus `blend-factor-overrides.json` when that commit has it (resorts built with water factor 1.0; the file
itself also marks them `waterFactor: 1`, or `waterFactorOneLeads: [...]` where only some leads are meant, 2026-12-23). The two switches `forecast.blendRefitNear` and `forecast.blendRefitFar` are left out while
they are off (added 2026-12-22; off is the same as missing, so adding them starts no new version). `forecast.summitWind`
is left out in every state (off, preview, on): wind never feeds the blend. Read from the newest first-parent commit at or before `fetched_at`, which is what the build
checked out. This is an inference from commit times, not a record written by the build.

## Which row is "the forecast"

One issue = (source, issued_at). Several issues can cover one day; the scorer chooses by `committed_at`.
