# State 2026-12-23: Bear Valley and June Mountain NOT merged (missed the 20:00Z push cutoff)

## What happened
- Approved: merge 29fbd17 at 12:45 MT (19:45Z), push by 20:00Z, else do not merge.
- Merge built locally on main 98a981f (d6fd432; one conflict in data-engineer MEMORY, both sides kept).
- The CI-environment `npm test` finished about 20:00:50Z (1247/1247). Too late, so nothing went to main and nothing was dispatched.

## Results on d6fd432
- `npm ci`, `npm run lint`, `npm test`: pass plain and with the CI env (1247/1247 both).
- python-tests.yml set, fresh venv: pass plain and with the CI env.
- Also passed both ways: test_regional_app, test_neighbour_shrink, test_phase_ranges_check, test_nbm_line_check.
- Not finished (stopped to free CPU): test_longrange and later extras, test_sheet_warm_check, test_warmcap_far_check.
- actionlint on the two changed workflows: clean.

## Open
- New window needed. main moved to d83b94e (wind-na, changes wind-stations.json; auto-merges, only the MEMORY conflict), so re-test the new merge commit.
- Pushing that merge starts verify.yml (~45 min).
- temps.yml timed out at 17:07Z (issue 55); temps.json is from 11:08Z. Next slot 23:07Z.
- "Open Issues & Questions" doc not updated from this session.
