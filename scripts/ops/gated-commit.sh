#!/usr/bin/env bash
# Commit-and-push helper that runs the publish gate on each file first (design: publish gate, 2026-12-21).
# NOTHING calls this yet. A workflow opts in by replacing its own commit/push loop with one call, and even then the gate
# does nothing until public/flags.json "ops.publishGate" is "preview" (report only) or "on" (each artifact's own mode).
#
#   gated-commit.sh -m "<commit message>" [--gate-only] [--forecast-file P] [--blend-file P] <artifact>=<path> ... [<ungated path> ...]
#
# Steps: fetch; read the global switch from origin's flags.json; gate each named artifact against origin's copy (one report
# each in $GATE_REPORT_DIR); put the live copy back over any file the gate holds (other files still go); commit; then up
# to 3 times: fetch, rebase onto origin (`-X theirs`: a conflict goes to OUR file, which is how an older build beat a newer
# one before), RE-CHECK FRESHNESS (if origin's copy of a gated file is newer than ours, take theirs and drop ours), push.
# If the push still fails after 3 tries: ::error and exit 1. Nothing is ever dropped quietly.
#
# A broken gate must never block fresh data: a gate step that crashes, times out (100 s) or leaves no report publishes for a
# fail-open artifact (loudly, ::error) and holds only a fail-closed one. A hold needs a readable report that says hold.
#
# Environment (all optional): GATE_REMOTE (origin) GATE_BRANCH (main) GATE_REPORT_DIR GATE_CONFIG GATE_ALLOW GATE_RESORTS
#   GATE_NODE (node) GATE_PUSH_SLEEP (seconds per try, default 3; tests use 0).
# --gate-only: run the gate and write reports, change nothing (a dry_run dispatch).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${GATE_NODE:-node}"
GATE_JS="$HERE/publish-gate.mjs"
REMOTE="${GATE_REMOTE:-origin}"; BRANCH="${GATE_BRANCH:-main}"; REF="$REMOTE/$BRANCH"
REPORTS="${GATE_REPORT_DIR:-${RUNNER_TEMP:-/tmp}/gate-reports}"
MSG=""; GATE_ONLY=0; FORECAST_FILE=""; BLEND_FILE=""
ITEMS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -m) MSG="${2:-}"; shift 2 ;;
    --gate-only) GATE_ONLY=1; shift ;;
    --forecast-file) FORECAST_FILE="${2:-}"; shift 2 ;;
    --blend-file) BLEND_FILE="${2:-}"; shift 2 ;;
    *) ITEMS+=("$1"); shift ;;
  esac
done
if [ -z "$MSG" ] && [ "$GATE_ONLY" = 0 ]; then echo "::error::gated-commit.sh needs -m <message>"; exit 1; fi
if [ "${#ITEMS[@]}" = 0 ]; then echo "::error::gated-commit.sh needs at least one file"; exit 1; fi

CFG=(); [ -n "${GATE_CONFIG:-}" ] && CFG=(--config "$GATE_CONFIG")
CMP=(); [ -n "${GATE_ALLOW:-}" ] && CMP+=(--allow "$GATE_ALLOW"); [ -n "${GATE_RESORTS:-}" ] && CMP+=(--resorts "$GATE_RESORTS")
mkdir -p "$REPORTS"

finish() {  # the step summary table, then exit with $1
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ] && ls "$REPORTS"/*.json >/dev/null 2>&1; then
    { echo "### Publish gate"; "$NODE" "$GATE_JS" summary --reports "$REPORTS" 2>/dev/null || echo "(summary failed)"; echo; } >> "$GITHUB_STEP_SUMMARY"
  fi
  exit "$1"
}

git fetch --quiet "$REMOTE" "$BRANCH" || { echo "::error::could not fetch $REF; nothing was committed"; finish 1; }

FLAGS_FILE="$REPORTS/flags.json"
git show "$REF:public/flags.json" > "$FLAGS_FILE" 2>/dev/null || echo '{}' > "$FLAGS_FILE"

PATHS=(); GATED=()   # GATED entries: name|path|mode|failMode
for item in "${ITEMS[@]}"; do
  case "$item" in *=*) name="${item%%=*}"; path="${item#*=}" ;; *) name=""; path="$item" ;; esac
  PATHS+=("$path")
  [ -z "$name" ] && continue
  plan="$(timeout 20 "$NODE" "$GATE_JS" plan --artifact "$name" --flags "$FLAGS_FILE" ${CFG[@]+"${CFG[@]}"} 2>/dev/null)" || plan=""
  mode="${plan%% *}"; failmode="${plan#* }"
  if [ -z "$plan" ] || [ "$mode" = "$plan" ]; then
    echo "::error::publish gate could not read its settings for '$name'; the gate is skipped and the file is published as before"
    continue
  fi
  [ "$mode" = "off" ] && continue
  GATED+=("$name|$path|$mode|$failmode")
done

hold_file() {  # put origin's copy back over $1 (or remove it if origin has none)
  if git cat-file -e "$REF:$1" 2>/dev/null; then git checkout --quiet "$REF" -- "$1"; else rm -f -- "$1"; fi
}

for g in ${GATED[@]+"${GATED[@]}"}; do
  IFS='|' read -r name path mode failmode <<< "$g"
  report="$REPORTS/$name.json"; rm -f "$report"
  besides=(); bes="$("$NODE" "$GATE_JS" beside ${FORECAST_FILE:+--forecast "$FORECAST_FILE"} ${BLEND_FILE:+--blend "$BLEND_FILE"} 2>/dev/null)" && [ -n "$bes" ] && besides=(--beside "$bes")
  timeout 100 "$NODE" "$GATE_JS" compare --artifact "$name" --candidate "$path" --live "git:$REF:$path" --mode "$mode" --report "$report" ${CFG[@]+"${CFG[@]}"} ${CMP[@]+"${CMP[@]}"} ${besides[@]+"${besides[@]}"}
  code=$?
  action="$("$NODE" "$GATE_JS" verdict --report "$report" --exit "$code" --fail-mode "$failmode" --mode "$mode")" || action=""
  if [ -z "$action" ]; then
    echo "::error::publish gate verdict step failed for '$name'"
    [ "$failmode" = "closed" ] && [ "$mode" = "enforce" ] && action=hold || action=publish
  fi
  if [ "$action" = "hold" ] && [ "$GATE_ONLY" = 0 ]; then
    echo "::error::publish gate HELD $name: the live $path stays as it is"
    hold_file "$path"
  fi
done

[ "$GATE_ONLY" = 1 ] && finish 0

for p in "${PATHS[@]}"; do
  if [ -e "$p" ] || git ls-files --error-unmatch -- "$p" >/dev/null 2>&1; then git add -- "$p"
  else echo "::warning::$p does not exist and is not tracked; skipped"; fi
done
if git diff --cached --quiet; then echo "::notice::nothing to commit (every file is as live, or was held)"; finish 0; fi
git config user.name >/dev/null 2>&1 || git config user.name "github-actions[bot]"
git config user.email >/dev/null 2>&1 || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git commit --quiet -m "$MSG" || { echo "::error::git commit failed"; finish 1; }

SLEEP="${GATE_PUSH_SLEEP:-3}"
for try in 1 2 3; do
  if ! git fetch --quiet "$REMOTE" "$BRANCH"; then echo "::warning::fetch failed (try $try of 3)"; sleep $((try * SLEEP)); continue; fi
  if ! git rebase --quiet -X theirs "$REF" >/dev/null 2>&1; then
    git rebase --abort >/dev/null 2>&1
    echo "::warning::rebase onto $REF failed (try $try of 3)"; sleep $((try * SLEEP)); continue
  fi
  # Freshness re-check. The rebase above lets OUR copy win a conflict. If origin's copy of a gated file is newer than ours
  # (another run pushed while we were building), taking ours would put an older file over a newer one.
  for g in ${GATED[@]+"${GATED[@]}"}; do
    IFS='|' read -r name path mode failmode <<< "$g"
    git cat-file -e "$REF:$path" 2>/dev/null || continue
    git cat-file -e "HEAD:$path" 2>/dev/null || continue
    ours="$(mktemp)"; git show "HEAD:$path" > "$ours"
    newer="$(timeout 30 "$NODE" "$GATE_JS" fresh --artifact "$name" --ours "$ours" --theirs "git:$REF:$path" ${CFG[@]+"${CFG[@]}"} 2>/dev/null)" || newer=unknown
    rm -f "$ours"
    if [ "$newer" = "theirs-newer" ] || { [ "$newer" = "unknown" ] && [ "$failmode" = "closed" ] && [ "$mode" = "enforce" ]; }; then
      if [ "$mode" = "enforce" ]; then
        echo "::warning::$path on $REF is newer than the build in this run; keeping the newer file and dropping ours ($newer)"
        git checkout --quiet "$REF" -- "$path"
      else
        echo "::warning::dry run: $path on $REF is newer than ours; the gate would have kept theirs. Pushing as before."
      fi
    elif [ "$newer" = "unknown" ]; then
      echo "::warning::could not compare freshness of $path with $REF; keeping ours"
    fi
  done
  if git diff --cached --quiet "$REF"; then   # after taking theirs nothing of ours is left (also covers an amend that would be empty)
    git reset --quiet --hard "$REF"
    echo "::notice::origin already has everything this run built or something newer; nothing to push"
    finish 0
  fi
  if ! git diff --cached --quiet; then git commit --quiet --amend --no-edit || { echo "::error::git commit --amend failed"; finish 1; }; fi
  if git push --quiet "$REMOTE" "HEAD:$BRANCH"; then echo "::notice::pushed (try $try)"; finish 0; fi
  echo "::warning::push rejected or failed (try $try of 3)"; sleep $((try * SLEEP))
done
echo "::error::push failed 3 times. The commit was NOT published; the build in this run is lost unless it is re-run."
finish 1
