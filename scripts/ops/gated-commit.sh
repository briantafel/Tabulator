#!/usr/bin/env bash
# Commit-and-push helper that runs the publish gate on each file first (design: publish gate, 2026-12-21; gate-2 fixes 2026-12-21).
# NOTHING calls this yet. A workflow opts in by replacing its own commit/push loop with one call, and even then the gate
# does nothing until public/flags.json "ops.publishGate" is "preview" (report only) or "on" (each artifact's own mode).
#
#   gated-commit.sh -m "<commit message>" [--gate-only] [--provenance <file>] <artifact>=<path> ... [<ungated path> ...]
#
# What it does:
#  1. fetch origin; read the global switch from origin's flags.json (exactly as the app reads it).
#  2. plan: settings per named artifact, in gate order (files others describe, like forecast and blend, BEFORE the editorials
#     that describe them, so a held forecast holds the editorial written for it).
#  3. gate each named file that this run changed against origin's copy (one report each in $GATE_REPORT_DIR). A held file gets
#     origin's copy put back in the working tree. A MISSING or unreadable candidate is a hold in every mode: a deletion of a
#     named file is never published.
#  4. push, up to 3 tries, WITHOUT rebasing the working tree: the commit is built on top of what origin has at that moment
#     (its tree, plus one WHOLE file per path this run changed). A data file is never line-merged: forecast.json is 17k lines,
#     and a hunk-wise mix of two builds is a file nobody built and nobody gated. If origin moved since step 3, each gated file
#     is checked again first: origin's copy newer by the gate's own stamp -> origin's copy stays and ours is dropped (every mode
#     but off: this cannot hold fresh data); otherwise it is gated again against origin's copy. An editorial whose forecast or
#     blend was dropped is dropped with it. These push-time events are written into the reports.
#  5. move this checkout to the pushed commit (git reset --keep), so later steps of the job see what is live.
#
# Failures are loud, and a failed step never falls through to a publish (no `set -e`: every step that matters is checked).
#  - The gate breaking (crash, timeout 100 s, no report) for a fail-open artifact: published, ::error, run RED (exit 2).
#    For a fail-closed artifact (model parameters, verify): held, ::error, run RED.
#  - Settings that cannot be read (broken publish-gate.json, missing node, a name not in the settings, a disabled artifact):
#    with the switch "on" the safest default is used: the model-parameter and verify files (FALLBACK_CLOSED below, kept equal
#    to the fail-closed entries of publish-gate.json by a test) are HELD and every other file is published without a gate;
#    the run is RED. With "preview" nothing is held (a dry run never holds) but the run is still RED. With "off": as before.
# Exit: 0 done (published, or nothing to publish; holds are ::error lines and issues, not a red run) | 1 nothing was published
# (fetch/push failed, usage) | 2 what was safe was published, but the gate could not do its job for at least one file.
#
# Environment (all optional): GATE_REMOTE (origin) GATE_BRANCH (main) GATE_REPORT_DIR GATE_CONFIG GATE_ALLOW GATE_RESORTS
#   GATE_NODE (node) GATE_PUSH_SLEEP (seconds per try, default 3; tests use 0).
# --gate-only: run the gate and write reports, change nothing (a dry_run dispatch).
# --provenance <file>: {event, conclusion} of the run that produced model parameters (requireProvenance artifacts need it).
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${GATE_NODE:-node}"
GATE_JS="$HERE/publish-gate.mjs"
REMOTE="${GATE_REMOTE:-origin}"; BRANCH="${GATE_BRANCH:-main}"; REF="$REMOTE/$BRANCH"
REPORTS="${GATE_REPORT_DIR:-${RUNNER_TEMP:-/tmp}/gate-reports}"
FALLBACK_CLOSED=("public/temp-model.json" "public/blend-refit.json" "public/longrange-calib.json")  # plus anything under verify/
MSG=""; GATE_ONLY=0; PROVENANCE=""
ITEMS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -m) MSG="${2:-}"; shift 2 ;;
    --gate-only) GATE_ONLY=1; shift ;;
    --provenance) PROVENANCE="${2:-}"; shift 2 ;;
    -*) echo "::error::gated-commit.sh: unknown option $1"; exit 1 ;;
    *) ITEMS+=("$1"); shift ;;
  esac
done
if [ -z "$MSG" ] && [ "$GATE_ONLY" = 0 ]; then echo "::error::gated-commit.sh needs -m <message>"; exit 1; fi
if [ "${#ITEMS[@]}" = 0 ]; then echo "::error::gated-commit.sh needs at least one file"; exit 1; fi

CFG=(); [ -n "${GATE_CONFIG:-}" ] && CFG=(--config "$GATE_CONFIG")
CMP=(); [ -n "${GATE_ALLOW:-}" ] && CMP+=(--allow "$GATE_ALLOW"); [ -n "${GATE_RESORTS:-}" ] && CMP+=(--resorts "$GATE_RESORTS")
mkdir -p "$REPORTS" || { echo "::error::cannot create $REPORTS"; exit 1; }
TMPD="$(mktemp -d)" || { echo "::error::mktemp failed"; exit 1; }
ERR="$TMPD/err"; : > "$ERR"
trap 'rm -rf "$TMPD"' EXIT
RED=0
CALL_REPORTS=()   # this call's reports only, so two calls in one job do not repeat each other's rows in the summary
NODE_OK=1; command -v "$NODE" >/dev/null 2>&1 || NODE_OK=0
errtail() { tr '\n' ' ' < "$ERR" | tail -c 400; }

finish() {  # the step summary table, then exit with $1 (0 becomes 2 when the gate failed for something)
  local code="$1"
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ] && [ "${#CALL_REPORTS[@]}" -gt 0 ] && [ "$NODE_OK" = 1 ]; then
    local files; files="$(IFS=,; echo "${CALL_REPORTS[*]}")"
    { echo "### Publish gate"; "$NODE" "$GATE_JS" summary --files "$files" 2>/dev/null || echo "(summary failed)"; echo; } >> "$GITHUB_STEP_SUMMARY"
  fi
  if [ "$code" = 0 ] && [ "$RED" = 1 ]; then
    echo "::error::the publish gate could not do its job for at least one file (see the ::error lines above). What was safe to publish was published; this run is red."
    code=2
  fi
  exit "$code"
}
die() { echo "::error::$*"; finish 1; }
red() { RED=1; echo "::error::$*"; }
is_fallback_closed() { local p; case "$1" in verify/*) return 0 ;; esac; for p in "${FALLBACK_CLOSED[@]}"; do [ "$1" = "$p" ] && return 0; done; return 1; }
blob_at() { git rev-parse --verify --quiet "$1:$2" 2>/dev/null || echo none; }

git fetch --quiet "$REMOTE" "$BRANCH" 2>"$ERR" || die "could not fetch $REF ($(errtail)); nothing was committed"
BASE="$(git rev-parse --verify --quiet "$REF^{commit}")" || die "$REF is not a commit after fetch; nothing was committed"
HEAD0="$(git rev-parse --verify --quiet 'HEAD^{commit}')" || HEAD0=""   # the checkout this run built from
FLAGS_FILE="$TMPD/flags.json"
git show "$BASE:public/flags.json" > "$FLAGS_FILE" 2>/dev/null || echo '{}' > "$FLAGS_FILE"

# ---------------------------------------------------------------- plan
PATHS=(); NAMED=()
declare -A MODE=() FAILM=() DEPS=() STATE=() PATH_OF=()
for item in "${ITEMS[@]}"; do
  case "$item" in
    *=*) name="${item%%=*}"; path="${item#*=}"
         [ -n "$name" ] && [ -n "$path" ] || die "bad item '$item' (want <artifact>=<path>)"
         [ -z "${PATH_OF[$name]:-}" ] || die "artifact '$name' is named twice"
         NAMED+=("$item"); PATH_OF["$name"]="$path" ;;
    *) path="$item" ;;
  esac
  PATHS+=("$path")
done

ORDER=()          # gated artifacts (mode dry|enforce, settings ok), in gate order
fallback() {      # $1 name, $2 mode the switch implies, $3 failMode if known ("?" if not); the safest default for a file the gate cannot judge
  local n="$1" m="$2" f="$3" p="${PATH_OF[$1]}"
  [ "$m" = off ] && return 0
  if [ "$f" = "?" ]; then if is_fallback_closed "$p"; then f=closed; else f=open; fi; fi
  if [ "$f" = closed ] && [ "$m" = enforce ]; then
    red "publish gate cannot judge '$n' ($p) and it fails closed: HELD, the live file stays"
    STATE["$p"]=hold
  else
    red "publish gate cannot judge '$n' ($p): published WITHOUT a gate ($([ "$m" = dry ] && echo "the switch is preview, which never holds" || echo "it fails open"))"
  fi
}
if [ "${#NAMED[@]}" -gt 0 ]; then
  csv="$(IFS=,; echo "${NAMED[*]}")"
  plan_out=""; plan_rc=1
  if [ "$NODE_OK" = 1 ]; then plan_out="$(timeout 20 "$NODE" "$GATE_JS" plan --flags "$FLAGS_FILE" --items "$csv" ${CFG[@]+"${CFG[@]}"} 2>"$ERR")"; plan_rc=$?; fi
  if [ "$plan_rc" != 0 ] || [ -z "$plan_out" ]; then
    why="$( [ "$NODE_OK" = 0 ] && echo "'$NODE' not found" || errtail)"
    sw=""; [ "$NODE_OK" = 1 ] && sw="$(timeout 20 "$NODE" "$GATE_JS" flag --flags "$FLAGS_FILE" 2>/dev/null)"
    if [ "$sw" = off ]; then
      echo "::warning::publish gate settings could not be read ($why), but the switch is off: publishing as before"
    else
      red "publish gate settings could not be read ($why); switch: ${sw:-unreadable}. Safest default: model-parameter and verify files are held, every other file is published without a gate"
      m=enforce; [ "$sw" = preview ] && m=dry
      for item in "${NAMED[@]}"; do fallback "${item%%=*}" "$m" "?"; done
    fi
  else
    while IFS=$'\t' read -r n p m f s d; do
      [ -n "$n" ] || continue
      case "$s" in
        ok) MODE["$n"]="$m"; FAILM["$n"]="$f"; DEPS["$n"]="$d"; [ "$m" != off ] && ORDER+=("$n") ;;
        disabled) fallback "$n" "$m" "$f" ;;
        *) fallback "$n" "$m" "$f" ;;
      esac
    done <<< "$plan_out"
  fi
fi

hold_file() {  # put the live copy (at BASE) back over $1 in the working tree, or remove the file if origin has none
  if git cat-file -e "$BASE:$1" 2>/dev/null; then
    mkdir -p "$(dirname "$1")" && git show "$BASE:$1" > "$1.gate-tmp" && mv -f "$1.gate-tmp" "$1"
  else rm -f -- "$1"; fi
}
changed_by_run() {  # 0 if the working file differs from the checkout this run built from (or is new)
  [ -f "$1" ] || return 0
  [ -n "$HEAD0" ] || return 0
  local h; h="$(git rev-parse --verify --quiet "$HEAD0:$1" 2>/dev/null)" || return 0
  [ "$(git hash-object -- "$1" 2>/dev/null)" != "$h" ]
}
ours_items() {  # name=path of the gated artifacts whose working file is what will be published (for the editorial checks)
  local n out=()
  for n in "${ORDER[@]}"; do [ "${STATE[${PATH_OF[$n]}]:-}" = ours ] && out+=("$n=${PATH_OF[$n]}"); done
  (IFS=,; echo "${out[*]}")
}
gate_one() {  # $1 name, $2 candidate file, $3 ref to compare with, $4 report file -> sets ACTION (publish|hold); RED on gate failure
  local n="$1" cand="$2" ref="$3" rep="$4" path="${PATH_OF[$1]}" bes="" live_at code v
  if [ -n "${DEPS[$n]:-}" ] && [ "${DEPS[$n]}" != "-" ]; then
    bes="$(timeout 30 "$NODE" "$GATE_JS" beside --ref "$ref" --items "$(ours_items)" ${CFG[@]+"${CFG[@]}"} 2>"$ERR")" || { bes=""; red "could not work out which forecast/blend '$n' must describe ($(errtail))"; }
  fi
  live_at="$(git log -1 --format=%cI "$ref" -- "$path" 2>/dev/null)" || live_at=""
  rm -f "$rep"
  timeout 100 "$NODE" "$GATE_JS" compare --artifact "$n" --candidate "$cand" --live "git:$ref:$path" --mode "${MODE[$n]}" --report "$rep" \
    ${live_at:+--live-committed-at "$live_at"} ${bes:+--beside "$bes"} ${PROVENANCE:+--provenance "$PROVENANCE"} ${CFG[@]+"${CFG[@]}"} ${CMP[@]+"${CMP[@]}"}
  code=$?
  v="$(timeout 20 "$NODE" "$GATE_JS" verdict --artifact "$n" --report "$rep" --exit "$code" --fail-mode "${FAILM[$n]}" --mode "${MODE[$n]}")" || v=""
  if [ -z "$v" ]; then
    red "publish gate verdict step failed for '$n'"
    if [ "${FAILM[$n]}" = closed ] && [ "${MODE[$n]}" = enforce ]; then ACTION=hold; else ACTION=publish; fi
    return 0
  fi
  ACTION="${v%% *}"; [ "${v#* }" = red ] && RED=1
  return 0
}

# ---------------------------------------------------------------- gate
for n in ${ORDER[@]+"${ORDER[@]}"}; do
  path="${PATH_OF[$n]}"; report="$REPORTS/$n.json"
  if ! changed_by_run "$path"; then echo "::notice::$path is unchanged by this run: not gated, not published"; STATE["$path"]=skip; continue; fi
  CALL_REPORTS+=("$report")
  gate_one "$n" "$path" "$BASE" "$report"
  if [ ! -f "$path" ] || [ ! -r "$path" ]; then
    ACTION=hold; echo "::error::publish gate HELD $n: $path is missing or unreadable; the live file stays (a deletion is never published)"
  fi
  if [ "$ACTION" = hold ]; then
    STATE["$path"]=hold
    if [ "$GATE_ONLY" = 0 ]; then
      echo "::error::publish gate HELD $n: the live $path stays as it is"
      hold_file "$path" || die "could not put the live $path back in the working tree; NOTHING was committed (the held file must not publish)"
    fi
  else
    STATE["$path"]=ours
  fi
done
for item in ${NAMED[@]+"${NAMED[@]}"}; do  # every named file, gated or not (switch off, fallback): a deletion never publishes
  p="${item#*=}"
  if [ ! -e "$p" ] && [ "${STATE[$p]:-}" != hold ]; then echo "::error::$p (${item%%=*}) is missing; it is NOT deleted on $BRANCH (the live file stays)"; STATE["$p"]=hold; fi
done

[ "$GATE_ONLY" = 1 ] && finish 0

# ---------------------------------------------------------------- what this run publishes: one whole file per changed path
declare -A OURS=()
for p in "${PATHS[@]}"; do
  st="${STATE[$p]:-}"
  case "$st" in hold|skip) continue ;; esac
  [ -n "${OURS[$p]:-}" ] && continue
  if [ -f "$p" ]; then
    changed_by_run "$p" || { echo "::notice::$p is unchanged by this run: not published"; continue; }
    b="$(git hash-object -w -- "$p")" || die "could not store $p in git; nothing was committed"
    OURS["$p"]="$b"
  elif [ -n "$HEAD0" ] && git cat-file -e "$HEAD0:$p" 2>/dev/null; then
    echo "::warning::$p was deleted by this run and is not a named artifact: the deletion is published"
    OURS["$p"]=DELETE
  else
    echo "::warning::$p does not exist and is not tracked; skipped"
  fi
done
if [ "${#OURS[@]}" = 0 ]; then echo "::notice::nothing to commit (every file is as live, unchanged, or was held)"; finish 0; fi
git config user.name >/dev/null 2>&1 || git config user.name "github-actions[bot]"
git config user.email >/dev/null 2>&1 || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"

declare -A AGAINST=() AGAINST_REF=() FRESHED=()   # the origin blob / commit each gated file was last judged against; blob last freshness-checked
for n in ${ORDER[@]+"${ORDER[@]}"}; do AGAINST["${PATH_OF[$n]}"]="$(blob_at "$BASE" "${PATH_OF[$n]}")"; AGAINST_REF["$n"]="$BASE"; done

note() {  # $1 name, $2 kind, $3 detail [, $4 re-gate report]: a push-time event in the artifact's report
  "$NODE" "$GATE_JS" annotate --report "$REPORTS/$1.json" --artifact "$1" --kind "$2" --detail "$3" ${4:+--replace-with "$4"} 2>/dev/null || echo "::warning::could not record '$2' in the $1 report"
}
recheck() {  # before every push, origin at $1: judge each gated file again, dependencies first. Runs in every gated mode
  local r="$1" n p rb d fr dep_gone ours_f
  for n in ${ORDER[@]+"${ORDER[@]}"}; do
    p="${PATH_OF[$n]}"; [ "${STATE[$p]:-}" = ours ] && [ -n "${OURS[$p]:-}" ] || continue
    rb="$(blob_at "$r" "$p")"
    dep_gone=""
    for d in ${DEPS[$n]//,/ }; do [ "$d" = "-" ] || [ -z "${PATH_OF[$d]:-}" ] && continue; [ "${STATE[${PATH_OF[$d]}]:-}" = theirs ] && dep_gone="$d"; done
    if [ -n "$dep_gone" ]; then
      STATE["$p"]=theirs
      echo "::warning::$p describes this run's $dep_gone, which was dropped for origin's newer copy; keeping origin's $p too"
      note "$n" dependency-kept-newer "$dep_gone on origin is newer than this run's, so origin's $p stays"; continue
    fi
    ours_f="$TMPD/$n.ours"
    git cat-file blob "${OURS[$p]}" > "$ours_f" || die "could not read back this run's $p from git; nothing was published"
    # Keep-newer: never put an older file over a newer one. Every gated mode (dry too): it cannot hold fresh data.
    if [ "$rb" != none ] && [ "$rb" != "${FRESHED[$p]:-}" ]; then
      fr="$(timeout 30 "$NODE" "$GATE_JS" fresh --artifact "$n" --ours "$ours_f" --theirs "git:$r:$p" ${CFG[@]+"${CFG[@]}"} 2>/dev/null)" || fr=unknown
      FRESHED["$p"]="$rb"
      if [ "$fr" = theirs-newer ]; then
        STATE["$p"]=theirs
        echo "::warning::$p on $REF (${r:0:8}) is newer than the build in this run; keeping the newer file and dropping ours"
        note "$n" keep-newer "origin at ${r:0:8} has a newer $p; this run's copy was dropped"; continue
      fi
    fi
    # Re-gate when origin's copy changed since we judged it, or (editorials) when origin moved at all.
    if [ "$rb" != "${AGAINST[$p]}" ] || { [ "${DEPS[$n]:-"-"}" != "-" ] && [ "$r" != "${AGAINST_REF[$n]}" ]; }; then
      gate_one "$n" "$ours_f" "$r" "$TMPD/$n.regate.json"
      note "$n" regate "origin moved to ${r:0:8}; re-gated against its copy: $ACTION" "$TMPD/$n.regate.json"
      AGAINST["$p"]="$rb"; AGAINST_REF["$n"]="$r"
      if [ "$ACTION" = hold ]; then STATE["$p"]=theirs; echo "::error::publish gate HELD $n on re-check against ${r:0:8}: origin's $p stays"; fi
    fi
  done
}
sync_local() {  # move this checkout to $1 so later steps see what is live; never fatal (the push is done)
  local t="$1" p
  [ -n "$HEAD0" ] || return 0
  for p in "${PATHS[@]}"; do
    if git cat-file -e "$HEAD0:$p" 2>/dev/null; then git checkout -q "$HEAD0" -- "$p" 2>/dev/null
    else git rm -q --cached --ignore-unmatch -- "$p" >/dev/null 2>&1; rm -f -- "$p"; fi
  done
  if ! git reset -q --keep "$t" 2>"$ERR"; then
    echo "::warning::pushed, but this checkout could not be moved to the pushed commit ($(errtail)); its published files are restored from it"
    for p in "${PATHS[@]}"; do git cat-file -e "$t:$p" 2>/dev/null && git checkout -q "$t" -- "$p" 2>/dev/null; done
  fi
  return 0
}

SLEEP="${GATE_PUSH_SLEEP:-3}"; last_err=""
for try in 1 2 3; do
  if ! git fetch --quiet "$REMOTE" "$BRANCH" 2>"$ERR"; then last_err="fetch: $(errtail)"; echo "::warning::fetch failed (try $try of 3): $last_err"; sleep $((try * SLEEP)); continue; fi
  R="$(git rev-parse --verify --quiet "$REF^{commit}")" || { last_err="no $REF"; sleep $((try * SLEEP)); continue; }
  recheck "$R"
  IDX="$TMPD/index"; rm -f "$IDX"
  if ! GIT_INDEX_FILE="$IDX" git read-tree "$R" 2>"$ERR"; then last_err="read-tree: $(errtail)"; echo "::warning::$last_err (try $try of 3)"; continue; fi
  ok=1
  for p in "${!OURS[@]}"; do
    [ "${STATE[$p]:-}" = theirs ] && continue
    if [ "${OURS[$p]}" = DELETE ]; then GIT_INDEX_FILE="$IDX" git update-index --force-remove -- "$p" 2>"$ERR" || ok=0
    else
      fm="$(git ls-tree "$R" -- "$p" 2>/dev/null | awk '{print $1}')"; [ -n "$fm" ] || fm=100644
      GIT_INDEX_FILE="$IDX" git update-index --add --cacheinfo "$fm,${OURS[$p]},$p" 2>"$ERR" || ok=0
    fi
  done
  tree=""; [ "$ok" = 1 ] && tree="$(GIT_INDEX_FILE="$IDX" git write-tree 2>"$ERR")"
  [ -n "$tree" ] || die "could not build the commit ($(errtail)); nothing was published"
  if [ "$tree" = "$(git rev-parse "$R^{tree}")" ]; then
    echo "::notice::origin already has everything this run built, or something newer; nothing to push"
    sync_local "$R"; finish 0
  fi
  commit="$(git commit-tree "$tree" -p "$R" -m "$MSG" 2>"$ERR")" || die "git commit-tree failed ($(errtail)); nothing was published"
  if git push --quiet "$REMOTE" "$commit:refs/heads/$BRANCH" 2>"$ERR"; then
    echo "::notice::pushed (try $try) ${commit:0:8}"
    sync_local "$commit"; finish 0
  fi
  last_err="$(errtail)"
  echo "::warning::push rejected or failed (try $try of 3): $last_err"; sleep $((try * SLEEP))
done
die "push failed 3 times (last error: $last_err). The commit was NOT published; the build in this run is lost unless it is re-run."
