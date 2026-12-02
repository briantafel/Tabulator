# State 2026-12-02: regional map grids published in their own fast workflow

## What was broken
The regional snowfall map (switch radar.regionalMap) was hidden about a third of every hour. The app shows a scene only when every
chip's per-day numbers equal the forecast sheet's (correct, unchanged). The sheet reaches the site seconds after blend.yml pushes it,
but the grids were published by `publish-first` in terrain-refresh.yml, which waits for ~60 resort renders: 14-18 min later.

## What changed
- New `.github/workflows/regional-map.yml`: builds the grids (same command as before, ~45 s), publishes ONLY `regional/*` to the orphan
  branch `regional-live` (one force-pushed commit), then dispatches pages.yml. Own concurrency group `regional-map` (never queues behind
  terrain-refresh). Gated by radar.regionalMap (off = nothing built). Failure: red run + issue "Regional map: grids not refreshed";
  scenes that did build are still published. Input `dry` builds and tests the fold but pushes/deploys nothing.
- `terrain-refresh.yml`: the `regional` job is deleted and `publish-first` no longer needs it. (Only two edits.)
- `pages.yml`: after the terrain-live fold, `public/terrain/regional/` is replaced by the contents of `regional-live` (if the branch exists).
- `blend.yml`, `forecast.yml`: a step before "Redeploy the site" starts regional-map.yml when the switch is preview/on (dispatch side
  checks the flag too, so off costs zero minutes).
- `scripts/maps/refresh_publish.py`: `--regional-only LIVE STAGE` (reuses publish_regional: all three files present, never older than live,
  empty result is an error). Tests in scripts/maps/test_refresh_workflow.py updated and extended.

## Why it cannot race
`regional-live` has one writer (regional-map.yml, one run at a time). `terrain-live` has the same writers as before (the two terrain
publishers, serialized); nothing writes regional files there any more. pages.yml reads both at deploy time; stale regional files that
are still inside terrain-live are deleted from the bundle before regional-live is copied in, so a deploy never mixes two builds.

## What the app shows in the gap
If the sheet deploys before the grids: the scene is hidden with the reason in the Settings status line ("the map was built from X cm,
the sheet shows Y cm") and a console.error. No wrong number is ever drawn. Expected gap now: 0 to ~2 min.

## Open / next
- First real run needs a Pages deploy after the merge to be visible; check Settings > Regional map status is empty and the still shows.
- Option (not done, needs Brian's call): have blend.yml dispatch regional-map first and let IT dispatch the single Pages deploy. Gap = 0,
  one fewer deploy per hour, but the sheet then goes live ~1 min later and a regional failure would need an always() fallback.
- PR #12 also edits terrain-refresh.yml and flags.json; this PR does not touch flags.json.
