# The watchdog overdue step exactly as it ran on main up to 2026-12-21 (baseline for test/ops-watchdog-replay.test.js)
set -euo pipefail
runs=$(gh api "repos/$REPO/actions/workflows/archive.yml/runs?per_page=10")
active=$(echo "$runs" | jq '[.workflow_runs[] | select(.status=="queued" or .status=="in_progress" or .status=="waiting" or .status=="pending")] | length')
if [ "$active" -gt 0 ]; then
  echo "An archive run is queued or running: nothing to do." | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
# "Last start" counts runs that really started: any finished or failed run, AND a cancelled run that started at least one
# job (a job that hits its timeout ends "cancelled"; if that did not count, hourly timeouts would start a full paid
# Snow-Forecast scrape every hour). NOT counted: a cancelled run with zero jobs (displaced from the concurrency queue
# before it started), skipped runs, and Snow-Forecast-only retries (run-name "(Snow-Forecast retry N)").
# The 13 h threshold itself is unchanged.
# The jobs lookup (which tells a timed-out run from a displaced one) is made ONLY when it can change the answer:
# not while a run is active (above), not when a finished run already makes us on time (below), and only for cancelled
# runs that started inside the last MAX_AGE_HOURS (an older one cannot make the archive on time). If such a count cannot
# be read (API error, empty, null, not a plain number) we cannot tell a timed-out run from a displaced one, and guessing
# "0 jobs" would start a paid scrape: fail loudly and start NOTHING this tick (the next step raises a deduped issue).
# An unreadable count for a run that cannot decide anything never fails the tick.
age_of() { echo $(( ($(date -u +%s) - $(date -u -d "$1" +%s)) / 3600 )); }
# newest start among runs that count without a lookup (not cancelled, not skipped, not a retry)
last=$(echo "$runs" | jq -r '[.workflow_runs[] | select(.conclusion != "skipped" and .conclusion != "cancelled") | select((.display_title // "") | test("retry") | not) | .run_started_at] | max // empty')
if [ -n "$last" ]; then age_h=$(age_of "$last"); else age_h=999; fi
if [ "$age_h" -ge "$MAX_AGE_HOURS" ]; then
  # overdue so far: only a cancelled run that started a job, inside the window, could still make us on time
  cands=$(echo "$runs" | jq -r --argjson max "$MAX_AGE_HOURS" '[.workflow_runs[] | select(.conclusion=="cancelled") | select((.display_title // "") | test("retry") | not) | select((now - ((.run_started_at // .created_at) | sub("\\.[0-9]+";"") | fromdateiso8601)) / 3600 < $max)] | sort_by(.run_started_at // .created_at) | reverse | .[].id')
  for id in $cands; do
    n=""
    if ! out=$(gh api "repos/$REPO/actions/runs/$id/jobs?per_page=1" --jq .total_count 2>&1); then
      echo "::error title=Watchdog cannot read the jobs of run $id::jobs API call failed: ${out:0:200}. Not starting an archive run this tick."
    else
      case "$out" in
        ''|*[!0-9]*) echo "::error title=Watchdog cannot read the jobs of run $id::expected a job count, got '${out:0:80}'. Not starting an archive run this tick.";;
        *) if [ "${#out}" -gt 9 ]; then echo "::error title=Watchdog cannot read the jobs of run $id::implausible job count '${out:0:20}'. Not starting an archive run this tick."; else n=$out; fi;;
      esac
    fi
    if [ -z "$n" ]; then
      echo "**Watchdog could not decide** whether run $id started (jobs lookup failed); no archive run was started this tick." >> "$GITHUB_STEP_SUMMARY"
      exit 1
    fi
    if [ "$n" -gt 0 ]; then
      last=$(echo "$runs" | jq -r --argjson i "$id" '.workflow_runs[] | select(.id==$i) | (.run_started_at // .created_at)')
      age_h=$(age_of "$last")
      break
    fi
  done
fi
echo "last archive run started: ${last:-never} (${age_h} h ago); active now: $active"
if [ "$age_h" -lt "$MAX_AGE_HOURS" ]; then
  echo "Archive is on time (${age_h} h since the last start)." | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
echo "::warning::Archive overdue: no run started in ${age_h} h. Starting one."
echo "**Archive overdue** (${age_h} h since the last start): started a run." >> "$GITHUB_STEP_SUMMARY"
gh workflow run archive.yml -R "$REPO" --ref main
