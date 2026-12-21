# Publish gate rollout plan (2026-12-21, gate-3)

Status: **the gate is OFF and nothing calls it.** This doc says how it gets wired into its first producer (temps.yml), what
evidence moves it from one stage to the next, and what only a real GitHub run can show. No workflow is changed by this branch.

Code: `scripts/ops/publish-gate.mjs` (rules), `scripts/ops/gated-commit.sh` (commit/push with the gate),
`scripts/ops/publish-gate.json` (settings), switch `ops.publishGate` in `public/flags.json` (off | preview | on).
Tests: `test/ops/*.test.js` (gate-tests.yml). The step contract is proven by `test/ops/workflow-steps.test.js` against a model of
GitHub's `if:` rules; the shallow-checkout fix by a real depth-1 clone in `test/ops/gate3.test.js`.

## What changed in gate-3 (second verifier round)

| Defect | Fix |
|---|---|
| D2 no outputs, exit 2 skipped later steps | Outputs `status, exit_code, pushed, commit, red, held, would_hold, kept_newer, overwrote` on every exit path. Exit codes 0 pushed, 3 nothing, 4 held, 2 gate-error, 1 failed. `--defer-exit` turns 0/2/3/4 into 0 so a hold or gate error never skips later steps; the run goes red in one added last step. |
| D3 shallow checkout made live age wrong | The gate reads the live file's commit time from git and, when the answer hits the shallow boundary inside the 48 h window, deepens for that window only (`--shallow-since`, then `--deepen`). Still unknown: report says so, run red. No `fetch-depth: 0` needed (the full history is ~565 MB packed; the verifier measured a depth-1 clone of github.com deepened for temps in 2.0 s, .git 50 -> 52 MB). |
| D6 silent overwrite with the switch off | Keep-newer runs for every named file in every mode, switch off included. Any file replaced on origin that changed there since the run's checkout gets a `::warning::OVERWRITING`, a summary line and the `overwrote` output. |
| D1 unbounded coverage holds | A candidate with at least as many resorts as live is never held. Below live: the gate's unusable-file floor (producerMinRatio) vs LIVE (fatal), hold vs max(live, most published in the last 48 h). The app's resort list only warns. |
| D4 editorial check skipped | Always computed for an artifact with a `beside` setting, against origin's forecast when the forecast is not in the call; re-checked if origin moves before the push. |
| D5 future candidate counted as fresh | Candidate age must be >= 0 to count as fresh. |
| Mis-wiring | A checkout with local commits not on origin: `::error::MIS-WIRED`, exit 1, nothing published. |

### gate-4 (third verifier round)
| Item | Fix |
|---|---|
| 1 duplicated ids | Resorts are counted by UNIQUE id: a live file listing each resort twice no longer freezes the next file (it was a fatal hold), and a candidate padded with duplicates is judged by its real count (with a warning). Weather counts only entries that carry data (`dataOnly`): a key with `{}` is not a covered resort. |
| 2 baseline not a time window | The baseline is now the most resorts in EVERY version committed in the last 48 h (gate-5: read in one `git cat-file --batch`, no sampling; `history.maxVersions: 400` is a hard guard: above it the newest 400 are read and the run goes red). The old 8-version cap let hourly blend-forecast ratchet down in about 9 h. |
| 4 first fetch | 3 tries with backoff, then exit 1 loudly. |
| 5 name/path mismatch | Never gated with another file's rules. gate-5 decision: see below. |
| 6 silent red in shadow | The verdict step sits BEFORE the failure-issue step and also covers the shadow step (below). |
| 7 | Boundary test (equal to live is never a coverage hold); producerMinRatio wording corrected (below); `--gate-only` no longer says "published". |
| 8 push landed, client error | If a commit this run tried is on origin at the next look, it WAS published: `pushed=true`, the redeploy runs. |

### gate-5 (fourth verifier round)
| Item | Fix |
|---|---|
| 1 size vs a doubled live file | `minBytesRatio` is now against the MEDIAN size of live and every version of the last 48 h, each scaled to its unique resorts. A live forecast listing every resort twice (441,848 B) no longer holds the correct 219,679 B file for a staleness period. |
| 2 fallback holds left the bad file in the tree | Every hold (gate, fallback for unreadable/unknown/disabled/mismatched settings, missing candidate) puts the live copy back in the working tree, so later steps of the job read what is live. |
| 3 test gaps | Tests for the fatal floor vs live (M16), dataOnly through the CLI (M11), and the landed-push check after the retry loop (M12). |
| 4 paths and names | `./public/x.json` is normalised to `public/x.json`. Decision on a wrong name: if the PATH belongs to an artifact, the file is gated with THAT artifact's rules (`::error`, run red; with the switch off only a `::warning`); if no artifact owns the path, the safest default (fail-closed paths held, others published ungated), red unless the switch is off. Replay sampling (only used in replays now) always keeps the version with the most resorts. |
| 4 holds that never lift | Deliberate, see "Releasing a hold by hand" below; the log and the step summary now say how. |
| 5 | Every network git call in gated-commit.sh runs under `timeout 120`, and the gate's own history fetch has a 120 s limit. Doc facts corrected (temps/build.js, history size, busiest file). |

## Releasing a hold by hand (deliberate)
Some holds never lift by themselves: an unusable file (no resorts block, not JSON, below the producer floor measured against
live), an editorial that describes a forecast that is not live, a missing input (provenance), and a candidate stamped in the
future that cannot otherwise be fresh. That is on purpose: an automatic timer would eventually publish a broken file over a
usable one. The gate says so in the log (`::error::... This hold does not lift by itself ... To release it ...`) and in the step
summary ("how to release"), and the hold opens an issue once stage 3 wires `gate-issue.mjs`. To release, after looking at the file:
1. set `"mode": "dry"` for that artifact in scripts/ops/publish-gate.json (or `ops.publishGate` to `"preview"`) and re-run the
   producer; a dry gate never holds;
2. for resorts that are gone on purpose, add an allow-list entry with an expiry in scripts/ops/publish-gate-allow.json instead;
3. put the setting back afterwards.

## The step contract (how a workflow uses gated-commit.sh)

```yaml
      - name: Commit temps.json (gated)
        id: commit_gated
        run: |      # a block scalar: "temps: ..." in a plain scalar is invalid YAML (actionlint caught it)
          bash scripts/ops/gated-commit.sh --defer-exit -m "temps: $(date -u +%Y-%m-%dT%H:%MZ)" temps=public/temps.json

      - name: Redeploy the site                       # unchanged `if:` style
        if: steps.commit_gated.outputs.pushed == 'true'
        ...

      - name: Publish gate verdict                    # after every other step, BEFORE "Open an issue on failure"
        if: ${{ !cancelled() && steps.commit_gated.outputs.red == 'true' }}
        run: |
          echo "::error::the publish gate could not do its job (see the commit step); the file was published or held as its settings say"
          exit 1
```

Rules for the workflow author:
- The run line must be a `run: |` block: the commit message contains `: `, which a plain YAML scalar does not allow. The stage 1
  steps below, applied to a scratch copy of temps.yml, pass actionlint 1.7.12.
- Never `git commit` before the call: the script publishes working-tree files. A local commit is a loud MIS-WIRED failure.
- Always `--defer-exit` in a workflow. Without it a gate error (exit 2) or a hold (4) or nothing-to-push (3) fails the step,
  and GitHub then skips every later step whose `if:` has no status function (that includes plain
  `if: steps.commit.outputs.pushed == 'true'`). The negative-control test shows exactly that.
- Exit 1 (push failed 3 times, fetch failed 3 times, mis-wired) fails the step. That is LOUDER than today, not the same:
  temps.yml's loop today ends on `sleep 10`, so three failed pushes exit 0 and the run is GREEN with nothing published (a silent
  failure on main today). forecast.yml's loops do check and exit 1.
- The verdict step must come before the existing "Open an issue on failure" step (`if: failure() ...`): a step's failure is only
  seen by `failure()` in LATER steps. Put after it, a red gate would turn the run red without opening the issue.
- A hold is not a red run: it raises a tracked issue (`scripts/ops/gate-issue.mjs reports`, to be wired with the producer).

## Stage 1: SHADOW on temps.yml

Why temps first: one file, one writer, runs many times a day (enough evidence fast), fail-open, and its partial files are the
gate's best-documented catch (15 in the history, all warnings).

The change to temps.yml (to be made in a later, separate PR; NOT in this branch):

```yaml
      - name: Read the publish gate switch
        id: gate_switch
        run: echo "mode=$(node scripts/ops/publish-gate.mjs flag --flags public/flags.json)" >> "$GITHUB_OUTPUT"

      - name: Publish gate (shadow, changes nothing)
        if: steps.gate_switch.outputs.mode == 'preview'
        continue-on-error: true
        timeout-minutes: 3
        run: bash scripts/ops/gated-commit.sh --gate-only temps=public/temps.json

      - name: Upload the gate reports
        if: always() && steps.gate_switch.outputs.mode == 'preview'
        uses: actions/upload-artifact@v4
        with: { name: gate-reports, path: "${{ runner.temp }}/gate-reports", retention-days: 30, if-no-files-found: warn }

      - name: Commit temps.json                        # TODAY'S STEP, byte for byte
        id: commit
        if: steps.gate_switch.outputs.mode != 'on'
        run: ...unchanged...

      - name: Commit temps.json (gated)                # stage 2 and later only
        id: commit_gated
        if: steps.gate_switch.outputs.mode == 'on'
        run: |      # a block scalar: "temps: ..." in a plain scalar is invalid YAML (actionlint caught it)
          bash scripts/ops/gated-commit.sh --defer-exit -m "temps: $(date -u +%Y-%m-%dT%H:%MZ)" temps=public/temps.json

      - name: Redeploy the site
        if: steps.commit.outputs.pushed == 'true' || steps.commit_gated.outputs.pushed == 'true'
        ...

      - name: Publish gate verdict                    # BEFORE "Open an issue on failure", so failure() sees it
        if: ${{ !cancelled() && (steps.commit_gated.outputs.red == 'true' || steps.shadow.outputs.red == 'true' || steps.shadow.outcome == 'failure') }}
        run: |
          echo "::error::the publish gate could not do its job (see the shadow or gated commit step)"
          exit 1

      - name: Open an issue on failure                 # today's last step; its TEXT must change (below)
```
(`id: shadow` goes on the shadow step.)

The failure issue's text today says "public/temps.json ... was not refreshed". With the gate wired, a run can be red because the
GATE failed while temps.json WAS published, so the issue must say which. Wiring for the issue step's script:

```yaml
        env:
          PUSHED: ${{ steps.commit.outputs.pushed == 'true' || steps.commit_gated.outputs.pushed == 'true' }}
          GATE_RED: ${{ steps.commit_gated.outputs.red == 'true' || steps.shadow.outputs.red == 'true' || steps.shadow.outcome == 'failure' }}
        # in the script:
        #   const what = process.env.PUSHED === "true"
        #     ? "public/temps.json WAS published. The publish gate could not do its job (see the gate step and its report)."
        #     : "public/temps.json (the app's temperature numbers) was not refreshed; the app keeps showing the last good file.";
```

- Switch `off`: today's path, because this wiring runs today's own commit step and never calls gated-commit.sh (tested). That is
  what makes off safe. Called directly with the switch off, the script is NOT today's loop: it commits whole files (never a
  rebase merge), keeps origin's newer copy of a named file, never deletes a named file, commits as github-actions[bot] unless the
  workflow set a name, and fails the step when a push fails (exit 1). So: never call it when off.
- Switch `preview`: shadow + today's commit step. What is pushed does not change, even when the gate crashes (tested). The gate's
  report goes to the run's artifacts. A gate that crashes or reports red turns the RUN red at the end and opens the usual
  failure issue (tested), so a broken gate is never silent; a would-hold is a report only.
- What shadow can prove: the PLUMBING (the step runs, reads the live file and its git history correctly in a real shallow
  checkout, writes reports, stays under its time limit, never changes what is pushed). What it CANNOT prove: the hold rules.
  temps/build.js exits 1 below 90 % of the app's resorts (it writes the file first, but the failed step skips the commit), and
  the gate's hold line is 0.9 x baseline, so in shadow a
  temps coverage problem shows up as a warning, essentially never as a would-hold. Evidence for the hold rules has to come from:
  the replay of the real commit history (pairwise and chained, test/ops/replay.test.js), synthetic chained replays (e.g. the
  hourly ratchet in gate4.test.js), and a second producer in shadow whose own guard is looser than the gate (weather.json:
  fetch-weather.js writes at 80 %; or projections/calibration, which have two writers and exercise keep-newer).
- The shadow step runs BEFORE the old commit step (which commits locally; after it the script would rightly refuse as mis-wired).
- Caveat: the switch is global. Setting `preview` affects only producers that call the gate, which is temps alone at this stage.

### Evidence to move shadow -> stage 2 (gated, dry)
- At least 2 weeks AND at least 50 temps runs in shadow.
- Every `would_hold` reviewed by a person: a real problem file, or a rule to fix. Zero unexplained would-holds in the last 7 days.
- `liveCommittedAt` in each report matches `git log -1 --format=%cI origin/main -- public/temps.json` at that time (spot-check
  10 runs, including at least one where temps had not been committed for 12 h+). `history.exact` true in every report.
- The shadow step's run time under 60 s on every run (p100), including the history deepen.
- No `red=true` from the shadow step except failures we caused on purpose.

## Stage 2: gated commit, temps in dry mode (switch `on`, temps `mode: dry`)
The gated commit replaces today's step. It never holds (dry), but it now does keep-newer and the overwrite warnings, and its
outputs drive the redeploy. Evidence to move on: 2 more weeks / 50 runs, every redeploy happened when `pushed=true`, no run where
the old file overwrote a newer one, temps.yml and promote-temps.yml (same concurrency group `temps`) never collide in a way
the reports cannot explain.

## Stage 3: enforce (temps `mode: enforce`)
Holds are real. Wire `scripts/ops/gate-issue.mjs reports` so a hold opens one tracked issue. Watch the first 10 holds by hand.

## What the tests cannot show (only a real Actions run can)
- GitHub's own expression engine. `workflow-steps.test.js` models the documented `if:` rules (implicit `success()`,
  continue-on-error, missing outputs = empty string); real GitHub could differ in an edge we did not model.
- actions/checkout's shallow clone against github.com: the deepen is tested against a local `file://` origin in CI. The verifier
  measured one manual case against github.com (temps: 2.0 s, .git 50 -> 52 MB); on a real runner, and for the busiest file
  (editorial-ours, ~54 versions per 48 h, all read), it is still unmeasured.
- Pushes made with GITHUB_TOKEN do not start other workflows: pages.yml must still be started explicitly by the redeploy step,
  as today. Nothing in the gate changes that, but it is the reason the `pushed` output must be right.
- The shared concurrency group `temps` (temps.yml + promote-temps.yml): queued runs are serialised by GitHub, which a local test
  cannot reproduce. The keep-newer check covers the case where both write temps.json anyway.
- Runner clock skew, GitHub API outages during fetch/push, and the run-time budget (< 60 s) on a real runner.

## Weather policy (D1 follow-up, proposal only)
The verifier's chained replay showed whole weather files held while a few resorts were missing. Gate side (done): never hold a
candidate with at least as many resorts as live. Producer side (proposal, needs its own change to scripts/fetch-weather.js and
is NOT in this branch): when NWS fails for a few resorts, carry those rows forward from the previous file marked `carried: true`
with their original time, so the file stays whole and the app can show the row as older. The gate already counts carried rows
as present and reports them separately.

## Open decisions for Brian
1. Approve stage 1 (shadow on temps.yml) as a separate PR, and set `ops.publishGate` to `preview` when it lands. (Your call)
2. Holds: an issue per held artifact (current design) or one daily digest issue? (Your call)
3. The history window is 48 h. A longer window guards better against slow coverage drift but makes the shallow deepen download
   more. Keep 48 h for now? (Your call)
4. Producer-side carry-forward for weather.json (proposal above): worth doing before weather is gated? (Your call)

Best model for the follow-up PR (wiring the shadow step into temps.yml): Claude Opus, since it touches a live producer workflow
and needs the careful read of today's steps; the review of shadow reports can be done with Claude Sonnet.
