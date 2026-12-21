# Safe-change checklist (infrastructure)

Source: design of 2026-12-21 (Piece 5). Read it before any change to workflows, scripts that rebuild live data, the scheduler or the archive plumbing. It adds no workflow behaviour; it is the process.

## Before an infrastructure change merges to main

1. **CI suites pass in the runner environment, twice.** Run `npm ci`, `npm run lint`, `npm test` plain, then again with `CI=true GITHUB_ACTIONS=true GITHUB_OUTPUT=/tmp/gh_out GITHUB_STEP_SUMMARY=/tmp/gh_sum` (files created empty first), plus the Python tests in a fresh venv from `scripts/requirements-python-tests.txt`. Run actionlint on any changed workflow; it must be clean. Report every result.
2. **Dry run on real data.** Where a producer has a `dry_run` input, dispatch it and read the report: the decision must be publish and the metrics not worse than the live file. A dry run never scrapes Snow-Forecast, never commits, never uploads, never dispatches downstream work.
3. **Replay real history for any budget, limit or threshold change.** Use real fixtures and list every past run whose outcome would change. "Green once" is not "reliable".
4. **Independent Opus verifier** reviews the diff, the dry-run report and the replay. Each finding is fixed, or explicitly accepted by Brian.
5. **Do not push under paths that rebuild live data** unless that workflow's gate is enforcing: `scripts/temps/**`, `public/temp-model.json`, `scripts/verify/**`, `scripts/model/**`, `scripts/season/**`, `workers/scheduler/**`, normals/ENSO files, and anything `pages.yml` deploys. Otherwise work on a branch and test with a dry-run dispatch. (A test that parses each workflow's `on.push.paths` should generate this list; until it exists, check the workflow files by hand.)
6. **Standing rules.** No extra Snow-Forecast requests. Secrets are entered only by Brian, never in chat. New behaviour goes behind a switch in `flags.json`. Failures are loud: no quiet retries, no plausible wrong numbers, missing data is never zero. One-commit rollback: each change is small enough to revert alone.

## Before touching a workflow

Check what is running or queued first and never disturb a running job. Do not split or merge concurrency groups (archive+backfill, temps+promote-temps). Do not dispatch archive or forecast workflows to "test" them.

## Report format

Per item: the commit, the evidence (command, file, number), and what is not proven yet.
