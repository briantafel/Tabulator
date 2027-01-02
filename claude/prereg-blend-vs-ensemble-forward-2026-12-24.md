# Forward test: midpoint when the blend stands far above the ensemble

Written 2026-12-24, before any day it covers. Brian approved setting it up on 2026-12-24. It changes no published number; a PASS is a
proposal to Brian, not a release. Rules in code: `scripts/issued/forward-prereg.json` and `forward.py`. Where the idea came from:
`claude/results-blend-vs-ensemble-2026-12-24.md` (those days are not reused).

## What is compared

- **Published:** the water (mm) in the forecast the app showed at 18:00 resort time, from git history. Never recomputed. Over 24 h old counts as missing.
- **Median:** ECMWF (51) and GEFS (31) members, half the weight each, from the newest 00Z run at least 12 h older than that forecast. The 12 h is a
  fixed allowance, so a run archived late can be refilled without changing the test.
- **Triggered:** leads 4-7, published 25 mm or more and at least 2.5 times the median. **Candidate:** the midpoint there, the published number everywhere else.
- **Truth:** daily water gain at the resort's strict mid-mountain SNOTEL or BC station. West only, Washington left out.
- Water only. The snow ratio and vetoes are the same for both.

## Dates

- First decision day 2026-12-25, first valid day 2026-12-29, last valid day 2027-04-12. One look, 2027-04-14.
- Expected: about 40 triggered dates. On this season's issued forecasts so far the rule triggered on 17 dates in 36 decision days (rehearsal run
  51627073983, counts only). An estimate, not a promise.

## PASS needs all four

1. On triggered days, fell / midpoint is closer to 1 than fell / published (|log ratio|), with the 90% range of the change wholly on that side.
2. Over all days at leads 4-7, the 20 mm CSI change has a 90% low end above -0.02.
3. On triggered days the midpoint's mean miss in mm is smaller.
4. Point 1 also holds, without a range, on the days since the blend's last material change, with at least 10 triggered dates there.

Ranges: 10,000 draws of whole date blocks, the wider of 7-day and 3-day, seed 20261224. Anything else is NO CHANGE.

## Too few dates

Under 30 distinct triggered valid dates: NOT ENOUGH DATA. The program stops before scoring, so nothing has been seen, and carrying the sample into next
winter stays possible with a dated amendment and Brian's yes. No lower bar and no second look this winter.

## If the blend changes

- The published number is scored as it was published, whatever made it.
- Every version of the settings behind our water at leads 4-7 (weights, factors, factor 1.0 lists, refit) has a key. A key not listed in `param_eras` makes
  the check fail until forecasting records it as material or not. Material: it moves western water at leads 4-7 by more than 5% on average.
- Northeast factor 1.0 (from 2026-12-24) cannot touch this test: no Vermont or New York resort is in it. Factor 1.0 at Cypress and Whistler was live before the first day.
- Resorts added later join from their first published forecast (Bear Valley and June Mountain were added on 2026-12-24).

## Missing data

- `forward.py check` fails and names the day if our forecast, any of the 82 members, or all truth (5 days on) is missing. It never prints what fell or a score.
- A missing ensemble run can be refilled from dynamical.org. A forecast we never published cannot: it is listed in `known_gaps` with the reason and dropped, never filled.
- The look refuses while check fails, or if under 80% of cases have both the ensemble and truth.
- One run. A rerun only for a documented error confirmed by the verifier; every run is kept.

The Northeast would inherit a PASS untested, and must be labelled so.

## The weekly job

Nothing new has to be collected. `.github/workflows/forward-check.yml` runs the check (Wednesdays 14:07 UTC, red run opens an issue).

- Weekly, after `issued-score.yml` (Wednesdays 13:07 UTC), `fetch-depth: 0`, same Python packages. Red run opens an issue. Not inside issued-score's skip.
- `python3 scripts/issued/weekly.py quiet --log <file> -- python3 scripts/issued/export_git.py "$RUNNER_TEMP/out" --repo .` (the export also holds paid rows: no artifact)
- Copy `verify/latest/pairs.parquet`, and `archive/source=dynamical-ens/month=2026-12` onward into `$RUNNER_TEMP/archive/`.
- `python3 scripts/issued/forward.py check --issued "$RUNNER_TEMP/out" --archive "$RUNNER_TEMP/archive" --pairs "$RUNNER_TEMP/pairs.parquet"`
- By hand on 2027-04-14: the same with `look --out "$RUNNER_TEMP/look.json"`, then copy that file to the private bucket under `issued/forward/`.

## Note, 2027-01-02 (approved by Brian, before any look)

A daily public scorecard scores our published forecast over all days at leads 4-7. The full list of what it publishes is in `amendments` in
`scripts/issued/forward-prereg.json`. So "nothing has been seen" under "Too few dates" no longer holds in full: our side over all days has been seen, the
triggered days and the midpoint have not. Carrying the sample over still needs a dated amendment and Brian's yes, must say this, and may not be
justified by the scorecard. No rule changed.
