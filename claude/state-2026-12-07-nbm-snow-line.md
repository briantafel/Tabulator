# State: NBM's snow level as the sheet's rain/snow line, 2026-12-07 (Sonnet 5.5 build; Opus 5.5 to review)

Brian 2026-12-07: use NBM's own snow level instead of the 2 C day cut for the Cascades, the Coast Mountains and Tahoe, no per-device
toggle, "just make sure this is reversible". Branch `nbm-snow-line`. Evidence: `claude/state-2026-12-07-sheet-warm-days.md` (branch
`sheet-warm-check`) and `claude/state-2026-12-07-snow-level-canada.md` (branch `regional-checks`).

## What changed
- Reader is pandas-free (`fetchall`, plain-Python grouping), because blend.yml installs only duckdb; `test_nbm_line_check.py` runs it with pandas and numpy blocked. (The earlier version needed pandas and would have fallen back to 2 C on every blend in production; the timing runs had pandas installed.)
- `scripts/blend/nbm-line.js` (new): the rule. `lib.js resortDays` takes an optional `nbm`; `build.js` wires it; `nbm_snowline.py` (new) reads NBM
  from the archive; `blend.yml` has one new non-fatal step. `src/lib/flags.js` + `public/flags.json`: file-only switch **`forecast.nbmSnowLine`**,
  set to `"on"`. Missing or anything but `"on"` is off. No Settings row, no per-device override (Brian's call).
- **Exactly what is implemented = the counterfactual's "CF-veto"** (`sheet_warm_check.py`, `add_counterfactuals`): on lead days 1-3, a resort-day's
  snow is **0 where the resort's mid height < NBM's day snow line**, else the number the 2 C rule gives today. It only removes snow. The 2 C cut in
  `snowFrom` stays as a second guard (the scored "CF-switch" replaces it; the two differed by at most 0.01 in ratio, because NBM almost never says
  snow at mid where our t is above 2 C). So literally this is "veto", not "instead of": a day with t > 2 C at mid is still rain even if NBM's line
  is below mid.
- NBM day line = precipitation-weighted mean of the day's four 6 h blocks of (snow_level_min + snow_level_max) / 2, weights = NBM's block precip
  (plain mean when the day has <= 0.5 mm); needs all four blocks with precip and >= 2 with a snow level. A block's local day = start + 3 h
  (same as `snow_level_check.nbm_days`). The band goes through the same veto, so band and line agree.
- Scope: resort ids from `RANGES` (`src/lib/outlook.js`): "the Cascades" (mt-baker, crystal, stevens-pass, mt-bachelor), "the Coast Mountains"
  (whistler, cypress), sub "Tahoe" (palisades, heavenly, kirkwood, sugar-bowl, northstar, mt-rose, sierra-at-tahoe, homewood). 14 resorts.
  Mammoth ("Eastern Sierra"), Wasatch, Colorado, BC Interior etc. are untouched; a test pins "byte for byte".
- Leads: the veto applies to leads 1-3 only (the leads scored). Leads 0 and 4+ keep the 2 C rule but still record `nbmLine`, so they can be scored
  before anyone extends it. The sheet will therefore change rule between day 3 and day 4 for these 14 resorts. Brian: extend after scoring?
- **Shadow (as issued).** For the 14 resorts, every day in `public/blend-forecast.json` now also carries `snow2c` (today's number), `nbmLine` (m),
  `nbmCycle`, `snowSrc` ("nbm" | "2c-fallback" | "2c") and, on a fallback, `nbmWhy`. The file's git history is the as-issued archive (the same place
  `sheet_warm_check.py` reads). Top-level `nbmSnowLine` meta: version, cycles used / too old, applied, vetoed, fallback count, reasons, up to 60 fallback days.
  With the flag off none of these keys exist and the output is today's (tested: whole-file equality for all 65 resorts).

## Where NBM comes from, and what it costs the blend
- Chosen route: **the blend job reads the archive** (`scripts/blend/nbm_snowline.py`, DuckDB on R2, the job already has the secrets and DuckDB). The
  NBM collector (`nbm.yml`, every 3 h) already archives each cycle at the resort points as one small parquet. No GRIB, no second workflow, and the
  blend never waits for NBM. The step runs after the paced Open-Meteo pass (so the newest archived cycle is used) and before `build.js`.
- **Measured on the real archive** (the timing step of Actions runs 48187606943, 48189851745 and 48192682374): 14/14 resorts, newest cycle 2026-12-08 12z, 112 resort-cycles,
  **2.4-2.7 s in the script, 3.6-5.0 s for the step** (includes installing DuckDB httpfs). The blend run is ~10-12 min (56 calls paced 10 s). Added: about
  4 s, under 1 %. `build.js` work is milliseconds. Freshness of days 1-3 is unchanged: nothing waits for NBM.
- Cycles: 00z and 12z only (what was scored), newest first, per local day. **Stated limit: a cycle older than 30 h at build time is refused**
  (`NBM_LINE.maxAgeH`; it tolerates one missed cycle). The 12z cycle usually reaches the archive 3-6 h after issue, so a 07-16z blend uses 00z, and
  one after ~17z the 12z. NBM does not trigger a blend by itself (only a new Open-Meteo run does), so the line can ride 1-2 blends behind a new NBM cycle.
- **Fallback (loud, never zero, never "no rain").** Per resort-day, if the file is missing or unreadable, the resort is not in it, no cycle within
  30 h covers the day, a day lacks a block's precip, or fewer than 2 blocks have a level: that day uses today's 2 C number, `snowSrc: "2c-fallback"`
  and the reason. Shown in four places: (1) `console.error` "NBM SNOW LINE FALLBACK: n of N resort-days ..." and a `::warning` annotation in the blend log;
  (2) `meta.nbmSnowLine` in blend-forecast.json (counts, reasons, days); (3) the job summary (`### NBM snow line (sheet)`, with the cycles used);
  (4) the NBM step itself warns on failure. It never fails the blend (today's behaviour is the fallback). Tested: file missing -> 42/42 fall back with
  today's numbers; one resort absent plus one stale -> only those fall back.

## Reproduction of the counterfactual
Run 48187606943 re-scored the archive with `sheet_warm_check.py` (same script as run 47868582474). Warm stratum, with an NBM line, lead 1,
sheet -> CF-veto (volume ratio / FAR 4 in / CSI 4 in): Cascades (499 days) 3.01/0.68/0.31 -> 2.10/0.57/0.39; Coast (259) 4.76/0.74/0.26 -> 2.42/0.59/0.36;
Tahoe (1906) 2.94/0.60/0.39 -> 2.30/0.51/0.45; Wasatch 3.03 -> 2.85 (control, not in scope); matches the earlier run to rounding (Cascades 3.00 -> 3.01 on
two more days). **The live JS replayed on the real archive did NOT complete.** Three Actions runs (48187606943, 48189851745, 48192682374) were killed by the runner
("received a shutdown signal", exit 143) inside `nbm_line_check.py replay` after the scoring had finished (the third scored in a separate process, so memory
from the scorer is not the cause; the cause is unknown, stdout was buffered so the log shows nothing). I stopped at three runs (cost). What IS shown instead:
(1) the JS `dayLine` equals `snow_level_check.nbm_day_line` on 500 random block sets (`test_nbm_line_check.py`); (2) the whole replay (JS day line from raw blocks for
every resort-day-lead, JS veto vs `cf_veto`, `decide()`), run locally on `test_sheet_warm_check.py`'s synthetic archive, matches exactly (92 day lines, 91 vetoes, 0 differences);
(3) the scoring above on the real archive is `sheet_warm_check.py` itself. So "the live code reproduces the CF-veto" is established by parity and a synthetic archive, not on the 2024-26 archive.
Next step if wanted: run `nbm_line_check.py replay` locally with an R2 read key, or find what kills it (Sonnet 5.5). The live path's cycle choice also differs from the scored one (see unverified).

## Reversal rule (written before go-live)
After **21 days live AND 12 warm-day storms** in the three ranges (pooled; a storm = a date with a warm lead-1 resort-day where new, shadow or observed
snow >= 10 cm), whichever is later, score new vs shadow on the same days with the sheet_warm_check method (strict pairs, warm = observed mid temp >= -1 C,
90 % ranges from 7-day date blocks). **Revert** (flip `forecast.nbmSnowLine` to `"off"` in public/flags.json, or revert the commit) if on the pooled
lead-1 warm sample the new FAR at 4 in is NOT lower than the shadow's, or the new volume ratio is worse (|ln ratio| larger). Else keep. One command:
`python3 scripts/verify/nbm_line_check.py review r2 <bucket> <account_id> out`, or dispatch `.github/workflows/nbm-line-check.yml` with mode=review
(needs the workflow on main; until then dispatch it under a registered filename on a throwaway ref, as this PR's run did). Before the threshold it prints TOO EARLY.
Earliest sensible date: 2026-12-29 (21 days after the first live blend), and only if 12 storm dates have happened; December has been warm-storm rich
(18-20 warm dates in the first 3 weeks scored), so the date rule will likely bind.

**Added after the Opus 5.5 review: two more REVERT guards** (lead 1, same days): the ALL-days CSI at 4 in (warm + cold + unknown) lower than the shadow's, or the cold-stratum POD at 4 in dropped. The evidence so far covers observed-warm days ONLY. **Merge condition still open: the all-days score (warm plus cold, leads 1-3, then leads 0 and 4-6) has not been run.** It needs the counterfactual scored on all strata (sheet_warm_check.py already prints cold rows for the sheet; the CF columns are warm-only), which is a change to the scorer and one Actions run (Sonnet 5.5 build, Opus 5.5 read).

## Merge condition: the all-strata score (gate written 2026-12-08 BEFORE the run; Opus 5.5)
Review finding checked in the code first: `add_counterfactuals` computes `cf_veto` on EVERY proxy row with an NBM line (warm, cold and
unknown), so resort_days.csv already carries it on all strata; only the SCORING (`range_lead`, `wc = w[w.nbm_line.notna()]`, w = warm) was
warm-only. The scorer change is therefore a new scoring pass (`sheet_warm_check.py allstrata`), not a change to the counterfactual.
The full gate text is in the `sheet_warm_check.py` docstring ("ALL-STRATA GATE"). In short, at 4 in, on every resort-day with truth
and an NBM line (warm + cold + unknown), veto vs shadow (2 C rule) on the same days, per range and pooled:
- (iv) enough data: >= 40 observed >= 4 in resort-days at lead 1, else NOT ENOUGH DATA;
- (i) all-days CSI(veto) >= CSI(shadow) and the 90 % 7-day-block bootstrap lower bound of the difference >= -0.01;
- (ii) observed-cold POD drops by <= 0.03 absolute (the veto can only remove snow, so any drop is real; 0.03 allows for marginal days
  near -1 C in a lapse-rate-adjusted stratum);
- (iii) all-days FAR(veto) <= FAR(shadow).
- ACCEPT if lead 1 passes and leads 2-3 pooled pass (i)-(iii); "ACCEPT AT LEAD 1 ONLY" if only lead 1 does; REJECT if lead 1 fails.
  Leads 0 (00z same UTC date) and 4-6 (12z, L days before): same tests, report only ("extension supported?").
Results: below, after the run.

## The maps (changed after the Opus review)
- **Per-resort terrain maps ARE affected** (terrain.live is on, and `ANCHOR_RESORTS` in terrain-refresh.yml includes all 14 resorts): they anchor to the sheet's number
  through `scripts/maps/anchor.py height_profile`. Without a change a vetoed day (sheet 0 at mid, t <= 2 C) would have drawn 0 at EVERY height. Fixed in this PR: on a day with
  `snowSrc == "nbm"` and mid below `nbmLine`, the profile is 0 below the line and water x ratio(height) at and above it (0 at mid, the sheet's number). Days without NBM fields
  (flag off) and fallback days are unchanged; `test_anchor.py` covers all of it. Not verified: how the app's terrain renderer draws a map whose only snow is above the line (no visual check was made).
- The **regional map** (separate) still has no scene in these three ranges (only Wasatch), so nothing disagrees there today. When one is built, `anchor.height_profile`
computes `snow * ratio(h) / ratio(mid)`: a vetoed day has snow = 0 at mid with ratio(mid) > 0 (t <= 2), so it would draw 0 at EVERY height, even above
NBM's line. It needs an optional `snow_line_m` (from `meta`-style `nbmLine` in blend-forecast.json, which is now there per day): ratio(h) = ratio(T(h)) for
h >= line, 0 below; at mid the result must still equal the sheet (a vetoed day: 0 at mid and snow above the line, computed from water x ratio(h)). The map
must also read `snowSrc` and treat "2c-fallback" days exactly like today. Plus the existing "mid-conflict" rule in the snow-level-canada state doc. Until
then, keep the map off for these ranges.

## Unverified / limits (be direct)
- The live JS replayed on real archived days (see above); the cold-day effect of the veto; NBM v5.0 vs the v4.x history; leads 0 and 4-6; the all-days score (merge condition).
- Flag off vs main: whole-file output identical for all 65 resorts (checked again after the review fixes, main's build.js vs this branch on one fixture).
- **The score is a counterfactual on proxy sheet days with 12z-the-day-before NBM**, not on live days. Live uses the newest 00z/12z cycle available,
  which is sometimes 12-30 h older relative to the target day than the scored 12z (T-1). Whether that costs accuracy is untested; the shadow + review will show it.
- NBM history is v4.2/4.3; live is v5.0 (the 80-250 m low bias of our line was measured on the old versions).
- Not an accuracy pass: after the veto warm days are still ~2.1-2.4x the depth gain (Cascades FAR 0.57 vs the 0.15 bar). Coast verdict is Cypress alone and
  "not enough data" at lead 1 (clearly better at leads 2-3). The Cascades still fail even the map's looser phase bar with NBM's line.
- Leads 4-7 and day 0 are not scored. The first live blends need a look: `meta.nbmSnowLine.fallback` should be 0; the first real-archive read is only the timing probe above.
- The `archive` has the 00z cycle's parquet only from when the collector ran it; the reader printed 14/14 resorts and the 12z cycle in the probe, the 00z path is the same code.
- `snowSrc` rows with the veto but where `snow2c` was 0 are counted in applied, not vetoed.

## Next (best model)
| # | step | model |
|---|---|---|
| 1 | Review this PR (rule, fallback wording, scope) | Opus 5.5 |
| 2 | After merge: watch the first 2-3 blends' `meta.nbmSnowLine` (fallback 0?) | Haiku 4.5 |
| 3 | Day 21 / 12 storms: run the review, act on KEEP/REVERT | Sonnet 5.5 run, Opus 5.5 read |
| 4 | Extend to leads 0 and 4-6 only if scored (shadow carries nbmLine) | Opus 5.5 |
| 5 | Map: snow_line_m in anchor.height_profile when a scene exists for these ranges | Sonnet 5.5 build, Opus 5.5 review |

Throwaway branch from the Actions runs: `nbm-line-run` (holds the workflow under the registered `regional-checks.yml`); delete it. `sheet-warm-run` from the earlier agent still exists too.
Open-issues doc: not updated from this session; add Your call: leads 4-6 extension, delete `nbm-line-run`; Claude: next 1-5.
