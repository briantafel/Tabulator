set -euo pipefail
runs=$(gh api "repos/$REPO/actions/workflows/archive.yml/runs?per_page=10")
active=$(echo "$runs" | jq '[.workflow_runs[] | select(.status=="queued" or .status=="in_progress" or .status=="waiting" or .status=="pending")] | length')
if [ "$active" -gt 0 ]; then
  echo "An archive run is queued or running: nothing to do." | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
# "Last start" counts runs that really started: any finished run, a failed run that reached Collect (see SETUP_RETRY above),
# AND a cancelled run that started at least one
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
last=$(echo "$runs" | jq -r --arg sr "$SETUP_RETRY" '[.workflow_runs[] | select(.conclusion != "skipped" and .conclusion != "cancelled") | select(($sr != "1") or (.conclusion != "failure" and .conclusion != "startup_failure")) | select((.display_title // "") | test("retry") | not) | .run_started_at] | max // empty')
setup_failed=0
if [ -n "$last" ]; then age_h=$(age_of "$last"); else age_h=999; fi
if [ "$age_h" -ge "$MAX_AGE_HOURS" ]; then
  # overdue so far: only a cancelled run that started a job, or (SETUP_RETRY=1) a failed run that reached Collect, inside
  # the window, could still make us on time. Newest first; the first one that counts decides.
  cands=$(echo "$runs" | jq -r --argjson max "$MAX_AGE_HOURS" --arg sr "$SETUP_RETRY" '[.workflow_runs[] | select(.conclusion=="cancelled" or ($sr=="1" and (.conclusion=="failure" or .conclusion=="startup_failure"))) | select((.display_title // "") | test("retry") | not) | select((now - ((.run_started_at // .created_at) | sub("\\.[0-9]+";"") | fromdateiso8601)) / 3600 < $max)] | sort_by(.run_started_at // .created_at) | reverse | .[] | "\(.id) \(.conclusion)"')
  while read -r id kind; do
    [ -n "$id" ] || continue
    if [ "$kind" = "cancelled" ]; then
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
      reached=$n
    else
      # a failed run: did its Collect step ever start? (steps after the first red step are "skipped"; no steps at all = never ran)
      reached=""
      if ! jobs_json=$(gh api "repos/$REPO/actions/runs/$id/jobs?per_page=100" 2>&1) \
         || ! reached=$(echo "$jobs_json" | jq -e '.jobs | if type=="array" then ([.[].steps[]? | select(.name=="Collect" and .conclusion!="skipped")] | length) else error("no jobs array") end' 2>/dev/null); then
        echo "::error title=Watchdog cannot read the steps of failed run $id::jobs API answer unusable: ${jobs_json:0:200}. Not starting an archive run this tick."
        echo "**Watchdog could not decide** whether failed run $id reached Collect (jobs lookup failed); no archive run was started this tick." >> "$GITHUB_STEP_SUMMARY"
        exit 1
      fi
      if [ "$reached" -eq 0 ]; then
        setup_failed=$((setup_failed + 1))
        echo "::warning title=Archive run $id failed before Collect::it died in setup and collected nothing, so it does not count as a start."
        echo "Run $id failed before the Collect step (nothing was collected): not counted as a start." >> "$GITHUB_STEP_SUMMARY"
      fi
    fi
    if [ "$reached" -gt 0 ]; then
      last=$(echo "$runs" | jq -r --argjson i "$id" '.workflow_runs[] | select(.id==$i) | (.run_started_at // .created_at)')
      age_h=$(age_of "$last")
      break
    fi
  done <<< "$cands"
fi
echo "last archive run started: ${last:-never} (${age_h} h ago); active now: $active"
if [ "$age_h" -lt "$MAX_AGE_HOURS" ]; then
  echo "Archive is on time (${age_h} h since the last start)." | tee -a "$GITHUB_STEP_SUMMARY"
  exit 0
fi
if [ "$setup_failed" -ge "$SETUP_CAP" ]; then
  # the cap: this many runs in the window died before Collect. Not a one-off blip: start NOTHING more, go red, say why.
  echo "reason=setup-cap" >> "${GITHUB_OUTPUT:-/dev/null}"
  echo "::error title=Archive runs keep failing before Collect::${setup_failed} archive runs in the last ${MAX_AGE_HOURS} h died during setup (checkout, setup, secrets) and collected nothing. The cap of ${SETUP_CAP} is reached, so the watchdog starts no more. Open the failed archive runs and read the first red step."
  echo "**Archive overdue (${age_h} h) and ${setup_failed} runs failed before Collect**: cap of ${SETUP_CAP} reached, NO run started. Fix the setup failure." >> "$GITHUB_STEP_SUMMARY"
  exit 1
fi
if [ "$setup_failed" -gt 0 ]; then
  # a replacement for a run that collected nothing; skip it when the Worker's own archive start is imminent
  if ! mins=$(node scripts/ops/archive-slot.js) || [ -z "$mins" ] || [ -n "${mins//[0-9]/}" ]; then
    echo "::error title=Watchdog cannot find the next archive slot::got '${mins:0:80}'. Not starting a replacement run this tick."
    echo "**Watchdog could not read the Worker schedule**; no replacement archive run was started this tick." >> "$GITHUB_STEP_SUMMARY"
    exit 1
  fi
  if [ "$mins" -le "$SLOT_WAIT_MIN" ]; then
    echo "::warning title=Archive overdue, replacement waits::${setup_failed} archive run(s) died before Collect, but the scheduler starts the next archive run in ${mins} min: no replacement started."
    echo "**Archive overdue** (${age_h} h; ${setup_failed} run(s) died before Collect): the scheduler starts the next archive run in ${mins} min, so no replacement was started." >> "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
fi
echo "::warning::Archive overdue: no run started in ${age_h} h. Starting one."
if [ "$setup_failed" -gt 0 ]; then
  echo "**Archive overdue** (${age_h} h since the last start that collected anything; ${setup_failed} run(s) died before Collect): started a replacement run." >> "$GITHUB_STEP_SUMMARY"
else
  echo "**Archive overdue** (${age_h} h since the last start): started a run." >> "$GITHUB_STEP_SUMMARY"
fi
gh workflow run archive.yml -R "$REPO" --ref main
