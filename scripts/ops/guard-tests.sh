#!/usr/bin/env bash
# The checks the guard runs on a commit: guard-tests.sh <dir> <ref-the-commands-come-from>. Exit 0 pass, 1 tests fail,
# 3 could not be tested (install failed: not the code's fault, so nothing may be reverted for it).
# The lint and test commands are read from package.json at <ref> (an already checked commit), so a push cannot make its
# own checks pass by rewriting them.
set -u
cd "$1" || exit 3
REF="$2"
# Everything run below is pushed code. It gets no token, and what it writes to the runner's output files goes nowhere.
unset GH_TOKEN GITHUB_TOKEN GUARD_BRANCH
sink="$(mktemp -d)" || exit 3
export GITHUB_OUTPUT="$sink/out" GITHUB_ENV="$sink/env" GITHUB_PATH="$sink/path" GITHUB_STATE="$sink/state" GITHUB_STEP_SUMMARY="$sink/sum"
touch "$sink/out" "$sink/env" "$sink/path" "$sink/state" "$sink/sum"
cmd() { git show "$REF:package.json" | node -e 'console.log(JSON.parse(require("fs").readFileSync(0,"utf8")).scripts[process.argv[1]])' "$1"; }
LINT="$(cmd lint)" && TEST="$(cmd test)" || exit 3
npm ci --silent || exit 3
python3 -m pip install -q -r scripts/requirements-python-tests.txt || exit 3
export PATH="$PWD/node_modules/.bin:$PATH"
bash -c "$LINT" || exit 1
bash -c "$TEST" || exit 1
python3 -m pytest -q scripts/archive/test_regional_status.py scripts/archive/test_regional_eps_order.py scripts/maps/test_pilot_workdir.py scripts/issued || exit 1
for t in scripts/maps/test_fetch_osm.py scripts/maps/test_refresh_workflow.py scripts/maps/test_refresh_plan.py scripts/maps/test_boundary.py; do
  python3 "$t" || exit 1
done
