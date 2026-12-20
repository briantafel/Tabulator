# State 2026-12-20: AWDB per-attempt cap, stray -q folder, CI rule

## What was broken
- The season build aborted every AWDB request after 45 s and retried after 30 s / 90 s pauses. A healthy but slow AWDB answer (12-08 chunks averaged 61 s or more, 12-06 stations call about 51 s) therefore failed after about 255 s and the day's season.json refresh was lost. AWDB gets slower as the water year grows.
- A folder literally named `-q/` was committed (11 Dec, changed 19 Dec). `scripts/maps/test_terrain_pilot.py` treated the first command-line word as its work folder, so `pytest -q` created `./-q` in the repo root.

## What changed
1. scripts/season/awdb-fetch.js: an attempt may use what the shared AWDB budget allows, up to 150 s (was a fixed 45 s). Once bytes flow, 45 s of silence aborts the attempt; before the first byte only the 150 s cap / remaining budget applies (AWDB may be computing). Every attempt writes one log line (attempt n/3, label, outcome, seconds, bytes); the step summary shows attempts, retries, slowest attempt and AWDB budget used (written on success and on failure). Unchanged: 375 s AWDB budget, 510 s shared deadline, 120 s reserve, 30 s / 90 s pauses, 429 no inner sleep, headers and pace.
2. Removed `-q/`; the test now ignores flags and uses a temp folder; `/-q/` in .gitignore.
3. .claude/agents/ops.md, forecasting.md, verifier.md: before every push run `npm ci`, lint and test twice (plain and with CI env set), plus the Python tests in a fresh venv.

## Worst-case arithmetic
- One attempt: at most 150 s, and never past the budget. One request uncapped would be 3 x 150 + 30 + 90 = 570 s; the shared budget always cuts it to 375 s.
- AWDB phase 375 s + later phases 120 s reserve + 15 s tail = 510 s = 8.5 min, under the 9 min Build step limit.
- Job: checkout 1 + setup 1 + build 8.5 + commit 2 + redeploy 1 + issue 1 = 14.5 min of 15. Hung build to its step limit: 1 + 1 + 9 + 1 = 12 min.
- Price: a fully hung AWDB now ends the build at 375 s (was 255 s for the stations call). It still fails loudly with the last good season.json kept.

## Proven (tests) / not proven
- Proven by test: 90 s stations call and 100 s chunks succeed first time, no pause; the same 90 s call fails under the old 45 s rule (255 s, 3 tries); the slowest real run (311.5 s) replays with only first attempts; a stalled request is cut to the budget (150 s, then what is left); real local servers: slow steady answer succeeds, mid-body silence aborts at the stall limit, no byte at all aborts at the cap; every attempt log line and summary text.
- Not proven: behaviour against the live AWDB (one season dispatch after the commit is the live check); that AWDB never goes quiet for over 45 s mid-body on a healthy answer (not seen in the logs).

## Next
Watch the "AWDB requests" step summary on the next runs: slowest attempt over about 120 s means the cap needs a look.
