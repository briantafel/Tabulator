# Safe-change checklist (infrastructure)

The design behind this list (the publish gate and gap reader, 2026-12-21) lives in the Project docs, not in this repo. Read this before any change to workflows, scripts that rebuild live data, the scheduler or the archive plumbing. It adds no workflow behaviour; it is the process.

## Before an infrastructure change merges to main

1. **CI suites pass in the runner environment, twice.** Run `npm ci`, `npm run lint`, `npm test` plain, then again with `CI=true GITHUB_ACTIONS=true GITHUB_OUTPUT=/tmp/gh_out GITHUB_STEP_SUMMARY=/tmp/gh_sum` (files created empty first), plus the Python tests in a fresh venv from `scripts/requirements-python-tests.txt`. Run actionlint on any changed workflow; it must be clean. Report every result.
2. **Dry run on real data.** Where a producer has a `dry_run` input, dispatch it and read the report: the decision must be publish and the metrics not worse than the live file. A dry run never scrapes Snow-Forecast, never commits, never uploads, never dispatches downstream work.
   - **The publish gate does not exist yet.** "The decision must be publish" and "the gate is enforcing" (Rule 5) describe a future gate. Until it is built, no workflow can answer that question. The `gate` jobs in `archive.yml` and `forecast.yml` are schedule go/no-go jobs (should this scheduled run happen at all); they are not the publish gate and do not check a result before it goes live.
   - **Which workflows have a dry run** (checked against the `workflow_dispatch` inputs in `.github/workflows/`, 2026-12-20): `era5-history.yml`, `upper-air.yml`, `wind-backfill.yml`, `extra-models.yml`, `nbm.yml`, `nohrsc.yml`, `regional-eps.yml` (all `dry_run`), and `regional-map.yml` (input named `dry`), and `wind.yml` (input named `count`: reads and logs, writes nothing). Re-check with `grep -n "dry" .github/workflows/<file>` before relying on this list.
   - **These have NO dry run: `temps.yml`, `promote-temps.yml`, `verify.yml`, `season.yml`, `pages.yml`** (and `normals.yml`, `enso-history.yml`, `deploy-scheduler.yml`). "Test with a dry-run dispatch" is impossible for them. Instead: replay against real data locally (Rule 3), have the independent verifier (Rule 4) check the diff and the replay, and push only when no run of that workflow is running or queued (command below).
3. **Replay real history for any budget, limit or threshold change.** Use real fixtures and list every past run whose outcome would change. "Green once" is not "reliable".
4. **Independent Opus verifier** reviews the diff, the dry-run report and the replay. Each finding is fixed, or explicitly accepted by Brian.
5. **Do not push under paths that rebuild live data** unless that workflow's gate is enforcing (no gate exists yet, so in practice: unless nothing of that workflow is running or queued, the change is replay-tested, and the verifier has signed off). Otherwise work on a branch; a dry-run dispatch is only possible for the workflows listed in Rule 2. The paths, from each workflow's `on.push.paths` (re-derive by hand until a test generates this list):
   - `temps.yml`: `scripts/temps/**`, `public/temp-model.json`, `.github/workflows/temps.yml`
   - `verify.yml`: `scripts/verify/**`, `scripts/model/**` (minus a long list of excluded diagnostic files, see the file), `.github/workflows/verify.yml`
   - `season.yml`: `scripts/season/**`, `.github/workflows/season.yml`
   - `normals.yml`: `scripts/season/normals.js`, `.github/workflows/normals.yml`
   - `enso-history.yml`: `scripts/season/enso-history.js`, `.github/workflows/enso-history.yml`
   - `deploy-scheduler.yml`: `workers/scheduler/**`, `.github/workflows/deploy-scheduler.yml`
   - Editing a workflow's own `.yml` file is itself a trigger for the workflows above, so it counts as a push under that workflow's paths.
   - `pages.yml` has no `paths` filter: every push to main redeploys the site. For frontend pushes that is fast and fine (the deploy carries no scrape); the rule is about the workflows above, which rebuild live data. `promote-temps.yml` has no push trigger (dispatch only; it shares the `temps` concurrency group).
   - Other push triggers that only run tests or checks: `python-tests.yml` (any `scripts/**` push; read-only tests) and `flags-check.yml` (`public/flags.json`, `src/lib/flags.js`).
6. **Standing rules.** No extra Snow-Forecast requests. Secrets are entered only by Brian, never in chat. New behaviour goes behind a switch: the site-wide file `public/flags.json`, plus a per-device toggle in Settings wherever the feature is user-visible (see `src/lib/flags.js`). Failures are loud: no quiet retries, no plausible wrong numbers, missing data is never zero. One-commit rollback: each change is small enough to revert alone.

## Before touching a workflow

Check what is running or queued first and never disturb a running job. GraphQL is blocked, so use REST (`gh api`; an empty `workflow_runs` list means nothing is running or queued):

```
gh api "repos/briantafel/Tabulator/actions/runs?status=in_progress&per_page=100" --jq '.workflow_runs[] | [.name,.status,.created_at,.html_url] | @tsv'
gh api "repos/briantafel/Tabulator/actions/runs?status=queued&per_page=100"      --jq '.workflow_runs[] | [.name,.status,.created_at,.html_url] | @tsv'
```
 Do not split or merge concurrency groups (archive+backfill, temps+promote-temps). Do not dispatch archive or forecast workflows to "test" them.

## Report format

Per item: the commit, the evidence (command, file, number), and what is not proven yet.
