# Replay fixtures for the publish gate

Metrics only. One JSON line per commit that touched a data file on main, oldest first: `{ sha, at, metrics }`. The metrics are what
`extract()` in scripts/ops/publish-gate.mjs keeps: resort counts and ids, timestamps (generatedAt, model runs), file size, the median
number of days per resort, top-level key names. No forecast values, no resort content, no paid values, no raw files.
Resort ids are written only on a line where the set differs from the line before it (the replay carries them forward).

Built by `node scripts/ops/build-gate-fixtures.mjs --out test/ops/fixtures` from the GitHub REST commit list
(`GET /repos/briantafel/tabulator/commits?path=<file>`, every page) and the file as it was at each commit
(`GET /repos/.../contents/<file>?ref=<sha>`). Read-only; nothing was fetched from Snow-Forecast or any source. Built 2026-12-21.
It can be re-run at any time to extend the history; the replay tests in test/ops/replay.test.js pin exact outcomes, so a re-run with
newer commits is meant to be reviewed, not silently accepted.

## What was reachable and what was sampled

REST reached every commit that touched each file, back to the first one (the clone used for development is shallow, so this is the
only complete source). The limit is 150 lines per artifact. Over the limit, the builder keeps 150 evenly spaced commits (first and last
always) AND every commit that looks like an event: the resort count changes, the file size changes by more than 20 %, a timestamp the
gate checks goes backwards, or the file is unreadable. A transition in the replay is therefore a step between two KEPT lines; commits
between them were not replayed. Three artifacts were over the limit:

- temps: 174 commits, 155 kept (150 even + 5 events). Every resort-count change is kept, so all partial files are in.
- blend-forecast: 648 commits (hourly checks), 162 kept (150 even + 9 events).
- editorial-ours: 720 commits, 150 kept (even spacing only; no events fired).

| artifact | file | commits | lines kept | added as events | first to last commit |
|---|---|---|---|---|---|
| forecast | public/forecast.json | 138 | 138 | 0 | 2026-08-21 to 2026-12-20T22:42Z |
| weather | public/weather.json | 130 | 130 | 0 | 2026-08-27 to 2026-12-20T22:42Z |
| reports | public/reports.json | 126 | 126 | 0 | 2026-08-25 to 2026-12-20T22:42Z |
| temps | public/temps.json | 174 | 155 | 5 | 2026-11-11 to 2026-12-20T23:08Z |
| blend-forecast | public/blend-forecast.json | 648 | 162 | 9 | 2026-11-17 to 2026-12-21T03:41Z |
| projections | public/projections.json | 68 | 68 | 0 | 2026-11-03 to 2026-12-20T10:02Z |
| projections-dyn | public/projections-dyn.json | 52 | 52 | 0 | 2026-11-11 to 2026-12-20T10:08Z |
| longrange | public/longrange.json | 29 | 29 | 0 | 2026-11-22 to 2026-12-20T11:08Z |
| calibration | public/calibration.json | 68 | 68 | 0 | 2026-11-03 to 2026-12-20T10:02Z |
| editorial | public/editorial.json | 115 | 115 | 0 | 2026-10-31 to 2026-12-20T22:42Z |
| editorial-ours | public/editorial-ours.json | 720 | 150 | 0 | 2026-11-18 to 2026-12-21T03:41Z |

Not replayed (no history worth replaying, or not in git): history.json (not resort-shaped), season.json (owned by the season agent),
terrain/index.json, the model-parameter files, verify/latest (R2). Those are covered by synthetic cases in test/ops/publish-gate.test.js.

## What the history says (pinned in replay.test.js)

- temps: 11 partial files (51 to 55 of 56 or 57 resorts), all published today; 2026-12-03T05 (54 of 57) is one of them, not the only one.
- blend-forecast: 9 files before modelRuns existed (2026-11-18 to 21); 9 files with null model-run stamps (2026-11-26 to 12-03). None since.
- weather: a synthetic demo file (2026-08-28, older generatedAt than the live one) and an empty file with 0 resorts (2026-10-29T02:29).
- projections: a 10-of-56 file on 2026-11-11T12:42, the day the carry-forward fix landed.
- forecast, reports, projections-dyn, longrange, calibration, editorial, editorial-ours: every sampled transition publishes.
