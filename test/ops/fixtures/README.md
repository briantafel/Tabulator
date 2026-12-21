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
only complete source). Over the line limit (`--max`), the builder keeps that many evenly spaced commits (first and last always) AND
every commit that looks like an event: the resort SET changes (not just the count: a 54 after a 54 with different resorts missing
is still a partial file), the file size changes by more than 20 %, a timestamp the gate checks goes backwards, or the file is
unreadable. A transition in the replay is therefore a step between two KEPT lines; commits between them were not replayed.

- temps: rebuilt 2026-12-21 with `--max 400`: all 175 commits, nothing sampled. (The first build sampled 155 of 174 and kept only
  resort-COUNT changes, which is why it showed 11 partial files instead of 15.)
- blend-forecast: 648 commits (hourly checks), 162 kept (150 even + 9 events). Sampled: the live age the replay computes for it is
  the time since the previous KEPT commit, so it is overstated.
- editorial-ours: 720 commits, 150 kept (even spacing only; no events fired).

`expected.jsonl`: the app's resort ids (src/data/resorts.json without archiveOnly) after each of the 13 commits that changed that
file (23 -> 27 -> 40 -> 56 -> 57 -> 65). The replay uses the list in force at each commit as the coverage baseline's "expected" side.

| artifact | file | commits | lines kept | added as events | first to last commit |
|---|---|---|---|---|---|
| forecast | public/forecast.json | 138 | 138 | 0 | 2026-08-21 to 2026-12-20T22:42Z |
| weather | public/weather.json | 130 | 130 | 0 | 2026-08-27 to 2026-12-20T22:42Z |
| reports | public/reports.json | 126 | 126 | 0 | 2026-08-25 to 2026-12-20T22:42Z |
| temps | public/temps.json | 175 | 175 | 0 | 2026-11-11 to 2026-12-21 |
| blend-forecast | public/blend-forecast.json | 648 | 162 | 9 | 2026-11-17 to 2026-12-21T03:41Z |
| projections | public/projections.json | 68 | 68 | 0 | 2026-11-03 to 2026-12-20T10:02Z |
| projections-dyn | public/projections-dyn.json | 52 | 52 | 0 | 2026-11-11 to 2026-12-20T10:08Z |
| longrange | public/longrange.json | 29 | 29 | 0 | 2026-11-22 to 2026-12-20T11:08Z |
| calibration | public/calibration.json | 68 | 68 | 0 | 2026-11-03 to 2026-12-20T10:02Z |
| editorial | public/editorial.json | 115 | 115 | 0 | 2026-10-31 to 2026-12-20T22:42Z |
| editorial-ours | public/editorial-ours.json | 720 | 150 | 0 | 2026-11-18 to 2026-12-21T03:41Z |

Not replayed (no history worth replaying, or not in git): history.json (gated since gate-2, kind "document"; its history is a
rolling window that is rebuilt with the forecast), season.json (owned by the season agent), terrain/index.json, the model-parameter
files, verify/latest (R2, and disabled). Those are covered by synthetic cases in test/ops/publish-gate.test.js and defects.test.js.

## What the history says (pinned in replay.test.js, gate-2)

- temps: 15 partial files, 2026-11-13 to 2026-12-03, every one missing resorts of the California cluster (palisades, heavenly,
  kirkwood, sugar-bowl, northstar), 51 to 56 of 56 or 57. All warnings (published, with an issue). Files that look short but were
  complete when made: 56 without park-city (11-17/18, park-city joined resorts.json 11-18T15:02) and 57 of 65 (12-05/06, the 8 new
  resorts joined 12-06T19:41).
- weather: a synthetic demo file older than live (2026-08-28) and an empty file (2026-10-29T02:29) are held; the 4 files of
  2026-10-29 without the 4 Canadian resorts (the weather source was US-only then) are WARNINGS since gate-3: each had at least as
  many resorts as the live file, and the app's list only warns (gate-2 held them).
- projections: a 10-of-56 file (2026-11-11T12:42) and a 21-of-56 file 2.5 h later, both below the producer's minimum: held.
- blend-forecast: 9 files before modelRuns existed (2026-11-18 to 21): 4 held, 5 published by the bounded-hold rule; 9 files with
  null model-run stamps (2026-11-26 to 12-03) are warnings. None since.
- forecast, reports, projections-dyn, longrange, calibration, editorial, editorial-ours: every sampled transition publishes.
- The replay is pairwise: after a hold it compares the next file with the held one, not with what would have stayed live.
