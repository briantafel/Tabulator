# Build spec: rain vs. snow fix (for data-engineer, Sonnet; workflow lines for ops)

2026-12-22, forecasting. Design: Project doc `claude/plan-rain-snow-fix-2026-12-22.md`. Gates: `claude/prereg-snow-line-tests-2026-12-22.md`.
Base: main b12982f, branch `claude/rain-snow-fix`. Nothing here is switched on. Do not merge without the verifier.

## Changes from the design (forecasting's check against the code)

1. **Lead 0 already has the warm cap.** `warmGroup(0)` is "1-3". The design's table says "no cap". Part A's lead 0 needs the veto only.
2. **The "4-7" group in slr.json reaches every lead from 4 up**, including 7-9, which nothing has scored. Do not build Part B by flipping
   `promote["4-7"]`. Cap leads 4, 5, 6 only.
3. **The daily promote job could turn the cap on by itself** if `promote["4-7"]` ever became true. After this build only the switch can.
4. **`snowSrc` must not appear on resorts outside the veto.** `anchor.py` `height_profile_meta`, `regionalDraw.js`, `ours.js` and
   `nbm_line_check.py` all treat it as "this resort uses NBM's line"; adding it to the Wasatch would hide or change its regional map.
   So the record-only line goes in its own top-level key.
5. **One NBM read for all resorts would put the live veto at risk**: `nbm_snowline.py` writes no file on any failure. Use a second, separate read.
6. **The issued-score version hash changes when a forecast.* key is added, even "off".** Add the new keys to `OFF_IS_ABSENT`.
7. **File-only means no preview.** `preview` reads as off. Drop the design's per-device parts (Settings row, map hiding, "all new rules" number).
8. **The record-only line is a convenience.** NBM is archived at every resort and lead with its issue and fetch times, so the line can be
   rebuilt later. The record saves that work and pins what the blend saw. Keep it small.

## 1. Switches: `src/lib/flags.js`, `public/flags.json`

- Add three rows, kind `"file"`, legacy `null`, parent `"forecast.nbmSnowLine"` for the two veto switches (the master stop) and no parent for the cap:
  `forecast.snowLineFar`, `forecast.snowLineWide`, `forecast.warmCapFar`. Put them after `forecast.nbmSnowLine`. Describe each in the comment table.
- `public/flags.json`: add all three as `"off"`.
- `scripts/issued/export_git.py`: add all three to `OFF_IS_ABSENT`. When `forecast.snowLineWide` is on, `Params.hash_at` must also include `public/snow-line.json`.

## 2. Veto scope: `scripts/blend/nbm-line.js`

- Keep `NBM_LINE`, `nbmLineResorts()`, `dayLine`, `nbmDays` exactly as they are.
- Add `FAR_LEADS = [0, 4, 5, 6]` and
  `vetoScope({ far, wide, wideDoc }) -> { leads: Map(id -> Set of leads), problems: [] }`:
  the 17 resorts get {1, 2, 3}, plus `FAR_LEADS` when `far`; `wide` adds the resorts of each valid entry of `wideDoc`, at that entry's leads.
- `nbmDecision(info, midM, lead, { leads, leadSet = null })`: when `leadSet` is given, in scope = `leadSet.has(lead)`; otherwise today's range test.
- `public/snow-line.json`, edited by hand, shipped as `{"version": "snow-line-1", "ranges": []}`. An entry:
  `{"range": "the Northeast", "sub": null, "leads": [1], "test": "C stage 2", "run": "<Actions run id>", "verdict": "PASS", "date": "YYYY-MM-DD", "approved": "Brian, YYYY-MM-DD"}`.
  An entry is used only when range/sub exists in `RANGES`, `leads` is a non-empty list of whole numbers from 0 to 6, `run` is digits, `approved` is
  filled in, and `verdict` covers the listed leads (section 11, ruling 4). Otherwise the entry is ignored and reported in `problems` as a `::warning`.
  An entry overlapping the 17 is ignored the same way.
- `scripts/blend/nbm-ids.js veto|record <publicDir>`: prints comma-separated ids. `veto` = the keys of `vetoScope`; `record` = every other app
  resort. Prints nothing when `forecast.nbmSnowLine` is not on. With the new switches off, `veto` equals `nbmLineResorts()`.

## 3. Warm cap: `scripts/blend/lib.js`

- `snowFrom(water, t, slrLine, lead, shape, { capFar = false } = {})`. The cap applies when
  (lead <= 3 and `warm.promote["1-3"]`) or (`capFar` and lead is 4, 5 or 6). `promote["4-7"]` is no longer read here.
- `resortDays` takes `capFar` and `nbm.leadSet` and passes them to the number and the band alike.
- `snow2c` keeps its meaning: the old rule, never the far cap.
- With `capFar` on, each day at leads 4-6 also gets `capFar: true` and `snowNoCap` (the shown rule, veto included, without the far cap).
- `build.js`: if `forecast.warmCapFar` is on but `slr.json` `warm` has fewer than two points, print a `::warning`, run with the cap off, and
  write `out.warmCapFar = { on: false, why }`. Otherwise `{ on: true, leads: [4, 5, 6], changed: <days> }`. Write nothing when the switch is off.
- `out.nbmSnowLine` keeps today's keys and values when the new switches are off. When on, add `far: true` and/or `wide: [ranges used]`; the
  log line must then name the real leads.

## 4. Map twin: `scripts/maps/anchor.py`

- `ratio(t, line, lead, cap_far=False)`: same condition as `snowFrom`. `height_profile` passes `day.get("capFar") is True`. It reads the day, never flags.json,
  so a map always matches the file it was built from.
- The veto needs no change: `day_line` already keys on `snowSrc == "nbm"` at any lead. Add tests at leads 0 and 5.

## 5. Record-only line: `scripts/blend/build.js`, `scripts/blend/nbm_snowline.py`

- `nbm_snowline.py`: add `--name <file>` (default `nbm-snowlevel.json`). No other change.
- `build.js` reads `<outDir>/nbm-snowlevel-record.json` when `forecast.nbmSnowLine` is on and writes one top-level key, after `nbmSnowLine`:
```
"nbmLineRecord": { "version": "nbm-line-record-1", "use": "record only; changes no number", "maxAgeH": 30,
  "cycles": ["2026-12-22T00:00:00Z", "2026-12-22T12:00:00Z"],
  "resorts": { "stowe": [["2026-12-23", 1234, 1], ["2026-12-24", null, "<reason>"]], "norquay": { "missing": "this resort is not in the NBM file" } } }
```
  Each row is date, line in metres, index into `cycles`; or date, null, reason. Dates are the days the blend issued. Same `nbmDays` rules as the
  veto. Resorts whose days already carry `nbmLine` are left out.
- If the record file is missing or unreadable, write `{ "version": ..., "missing": "<why>" }` and a `::warning`. It never stops the blend and never touches `days`.

## 6. What "off" means, stated honestly

- **Three new switches off, record file absent from the inputs and `nbmLineRecord` removed: byte-identical to b12982f.** That is the claim. Do not write
  "the file is unchanged": it gains one key (about 12 KB on 66 KB before compression; measure and report it).
- `forecast.nbmSnowLine` off: byte-identical with no exception. The record is not read and no key is written.
- Proof, once, for the verifier: build the same inputs with b12982f and with the branch, set `generatedAt` equal, delete `nbmLineRecord`, compare sha256.
  Do it with the current `public/` files and with `nbmSnowLine` on, off and missing-file. Report the hashes. This is not an npm test, because the bots change the inputs daily.

## 7. Tests (npm test must never assert a live flag value)

- Flags: the three switches are file-only, off when missing, off on "preview"; the two veto switches are off when the master is off.
- `test/nbm-line.test.js`: all existing tests pass unedited except where the new key must be named. New: off, missing and "preview" give deep-equal docs once
  `nbmLineRecord` is removed; Far on changes only leads 0, 4, 5, 6 at the 17 and only downward; leads 7-9 never change; a missing line at lead 5 is
  `2c-fallback` with today's number; Wide on with an empty, malformed or unapproved `snow-line.json` changes nothing and warns; Wide changes only the listed
  resorts and leads.
- `test/warm-ratio.test.js`: cap on at 4, 5, 6 and off at 7; `promote["4-7"]: true` alone changes nothing; never raises a number; band follows; missing `warm` is loud.
- Record: values equal `nbmDays`; a resort not in the file says so; no `snowSrc`, `nbmLine` or `snow2c` on any out-of-scope day; a broken record file leaves every
  other byte the same.
- `scripts/maps/test_anchor.py`: the profile at mid equals the sheet with the far cap on and with the far veto on.
- `scripts/issued/test_export_git.py`: adding the three keys as "off" leaves `params_hash` unchanged; "on" changes it.
- Before each push: `npm ci`, `npm run lint`, `npm test` plain and again with the CI variables, plus the Python tests above.

## 8. Workflow lines (ops only)

In `blend.yml`, after the existing NBM step, which only swaps its `ids=` line for `ids=$(node scripts/blend/nbm-ids.js veto public)`:
a new step with the same env, `continue-on-error: true`, `timeout-minutes: 3`, that runs
`python3 scripts/blend/nbm_snowline.py out --resorts "$(node scripts/blend/nbm-ids.js record public)" --name nbm-snowlevel-record.json` and does nothing when the id list is
empty. It must run after the live read, so it cannot delay or break it.

## 9. Tests B and C: reuse, no second copy

- **Where they run:** `.github/workflows/nbm-line-check.yml` is already on main and has the setup, the secrets and the paid-source check. Ops adds modes to it on this
  branch: `warmcap-far`, `phase-count`, `phase-score` (with a `ranges` input). Dispatch with `--ref claude/rain-snow-fix`; no merge is needed. The Mode step must
  run only what its mode needs.
- **Test B:** new `scripts/verify/warmcap_far_check.py`. Import `sheet_warm_check` (`load`, `om_model_days`, `sheet_proxy`, `add_counterfactuals`, `nbm_days_leads`,
  `station_amounts`, `resort_truth`, `make_pairs`, `scores`) and the range rule from `scripts/issued/score.py`. Write only the capped arm, the distinct-day counts and the
  verdict. Load leads 4, 5, 6 of the forecasts, and NBM leads 1, 4, 5, 6 (the SNOTEL day alignment needs lead 1). Read slr.json and blend.json with
  `git show <pinned sha>:...`.
  Self-check first: on the 14 resorts, both winters, leads 4-6, old rule against veto must give CSI 0.36 -> 0.40 and FAR 0.60 -> 0.54 within 0.02
  (run 48199013693). On a mismatch, stop before printing any score of the capped arm.
- **Test C:** new `scripts/verify/phase_ranges_check.py`. Import `snow_level_check`. Pass only the new ranges' resorts to its loaders and set the range table from
  `RANGES`. Add the board reader (prereg, "Snow boards"), the Toronto entry of the standard-time table (locally, not by editing the shared one), and leads 1-3.
  `phase-count` must not call any function that compares a line with an observation. Stage 3 reuses `main_allstrata`'s parts with a resort list, no copy.
- **Both:** the docstring quotes the gate file path and its commit. Add synthetic-archive tests in the style of `test_sheet_warm_check.py`; each verdict branch is hit once,
  and boundaries sit exactly on the limit. A forecasting agent reads the code before the one run.
- **Part A live check (from 2027-01-02):** built by forecasting as `nbm_line_check.py far-live`; the gate text is in that file's docstring.
  Ops: add `far-live` to the `Score` step's `if:` and to the mode description in `nbm-line-check.yml`. Run it once, with the leads 1-3 review.
- Merging `scripts/verify/**` starts a full verify run. Merge once, when no verify is running.

## 10. Before any switch goes on (forecasting, not the builder)

- Dated amendment in `scripts/issued/prereg.json`, before the flip. Parts A and B do not touch the headline, which uses leads 1-3 only; they change the D+3 to D+5
  window and the daily leads beside it. Part C at leads 1-3 does touch the headline wherever a strict pair exists. Draft:
  "<date>, before any score was computed: <switch> turned on in commit <sha>. It changes our issued snow at leads <list> from that commit. No rule, threshold or look
  changes. Results are printed before and after it." If a score has been computed by then, say so instead.
- If Part B goes on, `scripts/verify/digest.py` and `sheet_warm_check.ratio_at` must apply the cap at leads 4-6 too, or our own scoring will describe a forecast we do not ship.

## 11. Rulings after the build (forecasting's pre-run code read, 2026-12-22, no result seen)

1. **Stage 3 needs a stage 2 PASS.** It now refuses a range that has no PASS with a run id in `scripts/verify/phase_stage2.json`, which forecasting fills in after
   reading each stage 2 run.
2. **Winters are 1 November to 30 April** in Test C too. That is what the archive holds and what Test B uses.
3. **Snow boards: at most the 5 nearest per resort within 30 km**, as the gate says, however many the monthly backfills mapped. Then each station counts once.
   UTC-5 for New York time is right.
4. **A verdict cannot be stretched.** `snow-line.json`: PASS covers lead 1 and is enough alone only for the Northeast; ACCEPT covers leads 1-3;
   "ACCEPT AT LEAD 1 ONLY" covers lead 1. Anything else is ignored with a warning.
