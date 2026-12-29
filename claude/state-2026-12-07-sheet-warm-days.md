# State: does the sheet over-call snow on warm-storm days? 2026-12-07 (Opus 5.5)

Brian 2026-12-07: "let's check it" (follow-up of claude/state-2026-12-07-snow-level-canada.md, PR #24). Branch `sheet-warm-check`.
Report only: no app, bucket or site change. Script `scripts/verify/sheet_warm_check.py` (+ `test_sheet_warm_check.py`); it reuses
`snow_level_check.py` from PR #24 (copied over unchanged, so this PR also carries it). One Actions run: **47868582474** (log and
summary hold every number below; artifact `sheet-warm`, 30 days).

## 1. What the sheet's number is (traced in the code)
- The app shows `public/blend-forecast.json` days[].snow in place of Snow-Forecast's number: `forecast.snowfall` is "on",
  `src/lib/ours.js` applySnowfall.
- `scripts/blend/build.js` -> `lib.js` resortDays:
  - **water**: blend-v1. Lead-weighted ECMWF/GFS/GEM with region × lead factors (`public/blend.json`). The refit is off, and the trace floor isn't promoted.
  - **t**: the equal-weight mean of each model's precipitation-weighted hourly 2 m temperature over the local day.
    - Open-Meteo is asked for the point **at the resort's mid height** (`src/data/sf-elevations.json`, `om-forecast.js` `elevation=`), so t is a mid-height temperature.
    - The run log confirms the archive's forecast height equals mid for every resort scored.
  - **snow**: `snowFrom`.
- **Where the warm-day decision enters:** `lib.js` snowFrom line 89, `if (t > RAIN_ABOVE_C) return 0`, with RAIN_ABOVE_C = 2.
  - It is one decision per day, at mid, on the day's precipitation-weighted mean temperature.
  - At t ≤ 2 C every mm becomes snow at ratio min(SLR(t), R_warm(t)). The warm cap R_warm is promoted for leads 1-3 (`slr.json` warm: 7.1:1 at +0.5 C, 4.2:1 at +1.5 C, about 3.4:1 at +2 C).
  - SLR(t) is the "Sierra & Cascades" regional line where promoted (Cascades, Tahoe), else the pooled line (Coast = "Canada", Wasatch, Colorado).
  - The sub-daily split (`slr.json` hourly) is **not** promoted, so the daily 2 C rule is what ships.
- So the summary was right with one refinement: the cut is at 2 C, but between 0 and 2 C the warm cap already shrinks the ratio. There is no partial-rain fraction: the whole day's water counts as "snow at a lower ratio".

## 2. What was scored
- **Proxy for the sheet.** The same arithmetic in Python, tested equal to lib.js on 400 random cases (node parity test), with the shipped blend.json and slr.json.
  - Input: the archived Open-Meteo Previous Runs previous_day1/2/3 at mid, for the 2024-25, 2025-26 and 2026-27 seasons.
  - Differences from the live sheet: 6-hour blocks instead of hours (t is weighted by block precipitation, and the local day can shift by up to 2 h), and ≥ 2 models required.
- **The proxy matches the as-issued sheet.** It was compared with the as-issued sheet on 549 lead-1 resort-days (2026-11-17 to 12-06):
  - snow sums 4,066 (as issued) vs 4,284 cm (proxy);
  - median |difference| 0.3 cm, p90 4.4 cm;
  - the same ≥ 1 in call on 94 % of days, t within 0.01 C (median);
  - lead 2: 93 % same call, lead 3: 89 %.
- **The exact as-issued number** is in git (`public/blend-forecast.json` history, 338 files back to 11-17). It was scored too, but it covers only 18 warm dates.
- **Truth.** The project's snow truth (build.py): daily depth gain at SNOTEL / BC pillows, at **strict pairs** (≤ 25 km, within 300 m of mid), with the median over a resort's stations.
  - The PR #24 v2 phase rule decides when a wet day with no depth rise counts as 0. It does when the station day-mean is ≥ 1 C. Colder ones are "unconfirmed" and dropped (sensitivity: counted as 0).
  - ECCC manual snowfall is a separate truth for the Coast.
- **Coverage (strict pillow pairs).**
  - Cascades: Baker 3, Stevens 1, Crystal 3, **Bachelor 0**.
  - Coast: **Whistler 0**, Cypress 3. The Coast verdict is Cypress alone.
  - Tahoe: all 8 resorts (2-3 each).
  - Wasatch: 7/7. Colorado: 8/8.
- **Warm / cold (fixed before the run).** The split uses the *observed* temperature, not the observed phase.
  - The observed day-mean at the strict stations is moved to mid at 0.0065 C/m. Warm = ≥ −1 C.
  - Using the observed phase at the scored station would make every rain day a false alarm by construction. PR #24's phase-based warm dates are a sensitivity (W0).
- **Scores.**
  - Volume ratio Σsheet/Σobserved, and water ratio Σsheet water/Σgauge.
  - POD/FAR/CSI at 2.5/10/20 cm (1/4/8 in).
  - The 0/1 Brier: the sheet is one number, not a probability, so this is (false alarms + misses)/n.
  - 90 % ranges from 1000 resamples of 7-day date blocks, shared across strata and forecasts.
- Paid data was not read; the script refuses any paid source.

## 3. Gate (in the script docstring, committed in a124e58 before the run)
- **Population:** lead 1, strict pairs, warm stratum.
- **Enough data:** ≥ 25 resort-days observed ≥ 10 cm and ≥ 25 with the sheet ≥ 10 cm, on ≥ 10 dates.
- **PASS:** volume ratio 0.75-1.25 AND FAR at 4 in ≤ 0.15.
- **Warm-specific:** the 90 % range of warm ratio ÷ cold ratio is above 1.
- **Counterfactual "clearly better":** the 90 % range of CSI10(CF) − CSI10(sheet) is above 0.

## 4. Verdicts (lead day 1)

| range | verdict | warm resort-days (dates) | obs / sheet ≥ 4 in | warm volume ratio [90%] | warm water ratio | warm FAR 4 in [90%] | cold ratio [90%] | cold FAR 4 in | warm ÷ cold [90%] |
|---|---|---|---|---|---|---|---|---|---|
| Cascades | **FAIL: over-calls, warm-specific** | 545 (299) | 44 / 126 | 3.01 [2.68, 3.36] | 0.94 | 0.68 [0.60, 0.75] | 1.49 [1.35, 1.66] | 0.39 | 2.0 [1.76, 2.32] |
| Coast (Cypress only) | **NOT ENOUGH DATA** (warm-specific) | 270 (270) | 21 / 82 | 4.76 [3.92, 6.01] | 0.78 | 0.74 [0.66, 0.82] | 1.64 [1.45, 1.84] | 0.28 | 2.9 [2.28, 3.79] |
| Tahoe | **FAIL: over-calls, warm-specific (barely)** | 2,009 (300) | 84 / 179 | 2.81 [2.11, 3.69] | 1.02 | 0.57 [0.44, 0.67] | 2.12 [1.94, 2.35] | 0.28 | 1.3 [1.01, 1.72] |
| Wasatch (control) | FAIL, warm-specific | 1,334 (232) | 44 / 113 | 2.93 [2.43, 3.69] | 1.29 | 0.64 [0.51, 0.76] | 1.82 [1.68, 1.98] | 0.37 | 1.6 [1.34, 2.05] |
| Colorado (control) | NOT ENOUGH DATA | 934 (188) | 13 / 21 | 1.52 [1.30, 1.93] | 1.15 | 0.67 [0.50, 0.89] | 1.68 [1.60, 1.78] | 0.50 | 0.9 [0.76, 1.15] |

- Coast: 21 observed ≥ 4 in warm resort-days; about 52 more warm dates are needed at this rate (≈ 1-2 more winters, Cypress alone).
- Colorado: about 174 more.
- Leads 2-3 tell the same story; warm ratios rise slightly with lead (Cascades 3.0 → 3.2 → 3.3; Tahoe 2.8 → 3.1 → 3.3).
- Out of sample (2025-26 only; the blend factors and the warm cap were fitted on 2024-25):
  - Cascades 3.01;
  - Coast 5.40;
  - Tahoe 2.39.

  Each is close to its pooled figure, so the finding is not an in-sample artifact.

### Read it directly
- **Yes, the sheet over-calls snow on warm days in the Cascades and the Coast. In Tahoe it does too, but by much less.**
  - On warm days the sheet's water is about right (water ratio 0.78-1.02). The excess comes from the phase and ratio, not from precipitation.
  - Cascades: sheet ≈ 3.0× the observed depth gain on warm days vs 1.5× on cold days at the same resorts, so warm days run **≈ 2× worse**. 68 % of its ≥ 4 in calls on warm days were wrong, vs 39 % on cold days.
  - Coast (Cypress): ≈ 4.8× vs 1.6× (**≈ 2.9× worse**); FAR 0.74 vs 0.28. ECCC manual snowfall, which is measured new snow and needs no depth rule, agrees: warm 6.6× vs cold 1.8× (261 / 83 resort-days).
  - Tahoe: 2.8× vs 2.1×, **≈ 1.3× worse**, with the range touching 1.0.
- **The absolute gate is not discriminating, and I won't pretend otherwise.**
  - Even cold days, and the cold controls, sit at 1.5-2.1× the depth gain. Depth gain under-reads new snow (24 h of settling), so no range can meet a ±25 % volume bar against this truth.
  - The cold-control Wasatch "fails" too, and is warm-specific as well (1.6×). Part of that is warm-day water (water ratio 1.29 vs 1.03). Part is the truth: warm days settle and melt more.
  - Correcting for water (snow ratio ÷ water ratio, plain arithmetic on the point values above, no range), warm ÷ cold is:
    - Coast ≈ 6.1×;
    - Cascades ≈ 1.8×;
    - Tahoe ≈ 1.6×;
    - Wasatch ≈ 1.3×;
    - Colorado ≈ 0.8×.

    Wasatch's ≈ 1.3× is the best available estimate of the truth artifact plus a general warm-snow SLR excess. **The Cascades and the Coast are clearly beyond it. Tahoe is only modestly beyond it.**
- **As issued this season** (the real sheet, 11-17 to 12-06, all five ranges pooled, lead 1): warm 4.1× (163 resort-days, 18 dates) vs cold 1.8× (331). Same direction; too few for a verdict.

## 5. Counterfactual: NBM's snow level as the rain/snow line (NOT shipped)
Warm resort-days with an NBM line, lead 1, sheet vs CF on the same days.
- CF-veto: the sheet's snow, set to 0 where mid is below NBM's day line.
- CF-switch: the 2 C cut replaced by NBM's line.
- The two are almost identical: NBM practically never calls snow at mid where our t > 2 C. So the useful version is the **veto**.

| range | days | sheet ratio / FAR 4 in / CSI 4 in | CF-veto ratio [90%] / FAR / CSI | CSI change [90%] | FAR change [90%] | verdict |
|---|---|---|---|---|---|---|
| Cascades | 497 | 3.00 / 0.68 / 0.31 | 2.10 [1.87, 2.36] / 0.57 / 0.39 | +0.04 to +0.12 | −0.15 to −0.06 | clearly better; still FAIL |
| Coast | 258 | 4.74 / 0.74 / 0.26 | 2.42 [2.01, 2.85] / 0.59 / 0.36 | −0.00 to +0.22 | −0.25 to −0.05 | not enough data (lead 2-3: clearly better) |
| Tahoe | 1,906 | 2.94 / 0.60 / 0.39 | 2.30 [1.73, 2.98] / 0.51 / 0.45 | +0.02 to +0.10 | −0.12 to −0.05 | clearly better; still FAIL |
| Wasatch | 1,241 | 3.03 / 0.67 / 0.32 | 2.85 / 0.65 / 0.34 | +0.00 to +0.05 | −0.05 to −0.00 | marginal |
| Colorado | 860 | 1.65 / 0.69 / 0.25 | 1.65 / 0.69 / 0.25 | 0 | 0 | no effect |

- NBM's line removes about 30-50 % of the warm-day excess where the problem is. Point estimates: it cuts FAR at 4 in by 0.09-0.15 and raises CSI by 0.06-0.10.
- It is clearly better in the Cascades and Tahoe at all three leads, and in the Coast at leads 2-3.
- It is harmless in the interior (Wasatch tiny gain, Colorado no change).
- It does **not** bring any range near the gate. After the veto, warm days are still about 2.1-2.4× the depth gain. Some of that is the truth. Some is likely the warm cap's ratio on days NBM calls snow, and the day-level phase (one call per day).

## 6. Weak points
- **Truth.** Depth gain under-reads new snow, more on warm days.
  - It inflates every ratio, and part of the warm/cold contrast.
  - Only the Coast has an independent new-snow truth (ECCC manual), and it agrees.
  - The unconfirmed-as-0 sensitivity moves ratios by +0.1-0.4 (Cascades 3.39, Tahoe 2.95), and loose pairs by +0.1-1.2. The direction never changes.
- **Heights.** Strict pairs are within 300 m of mid, but Bachelor and Whistler have none, the Coast verdict is Cypress alone, and Stevens has one station.
- **The warm stratum includes dry warm days.** Forecast snow on them counts as over-call (it is one).
- **The proxy is not the as-issued number.**
  - It agrees closely where both exist (94 % same call).
  - Blend factors and the warm cap were fitted on 2024-25. 2025-26 alone gives the same answer.
- **NBM history is v4.2/v4.3, while live is v5.0.** The NBM line is a daily mean of 6-hour block mid-levels from the 12z cycle `lead` days before.
- **The FAR bar (0.15 at 4 in) is strict for daily amounts.** Cold days score 0.28-0.50, so on its own it says little about warm days.

## 7. What Brian must decide
1. **NBM snow-level veto in the sheet for the Cascades, Coast and Tahoe**, behind a switch (per-device toggle plus `flags.json` `forecast.nbmPhase`, per region).
   - It is measured clearly better on warm days (FAR −0.09 to −0.15, CSI +0.06 to +0.10 at lead 1, point estimates) and does no harm in the interior.
   - It doesn't make the sheet pass. It needs NBM's live SNOWLVL in the blend run, and NBM's timing then gates the blend's freshness (your freshness rule: asking).
   - Approve the build?
2. **The volume bar against depth-gain truth.** Every range, cold days included, is 1.5-2.1× the SNOTEL depth gain.
   - Either the sheet is generally high, or depth gain is the wrong truth for "new snow".
   - Choose: keep depth gain and set the bar relative to cold days, or score volume against new-snow boards (CoCoRaHS/SLF/AMeDAS, the truth the SLR was fitted on) first (next step 2).
3. **Coast.** Wait for more data (≈ 52 more warm dates at Cypress; Whistler has no strict pair), or accept the ECCC manual truth plus PR #24's phase result as enough to act?
4. **Meanwhile:** a warm-day note on the sheet when the blend's t at mid is above 0 C ("may fall as rain")? The W2 sensitivity shows the forecast-warm days are the worst: Cascades 4.4×, Coast 6.7×.

## 8. Next

| # | step | model |
|---|---|---|
| 1 | If 7.1 is approved: NBM SNOWLVL into the live blend (same 12z/00z cycle reads as nbm.py), `snowFrom` veto by mid ≥ line, per-region switch, tests; re-score with this script (CF-veto becomes the live path) | Sonnet 5.5 build, Opus 5.5 review |
| 2 | Volume truth check: on cold days, SNOTEL depth gain vs co-located new-snow boards. How much of the 1.5-2.1× is the truth? Then restate the bar | Opus 5.5 |
| 3 | After the veto: the remaining warm excess. Is the warm cap R(T) too high for maritime snow? Does the sub-daily split help once NBM sets the line? | Opus 5.5 |
| 4 | Re-run this check in March 2027 (Coast data; one dispatch, ~25 min) | Haiku 4.5 (run and read the log) |

### Operational notes
- **How the run was started.** GitHub registers a workflow only after it has run once from a branch or exists on main, so the dispatch-only `.github/workflows/sheet-warm-check.yml` on this branch couldn't be dispatched (404). The one run therefore used the registered `regional-checks.yml` workflow id against a throwaway ref `sheet-warm-run`, whose copy of that file holds this check (dispatch only, no push trigger).
- **The throwaway branch is still there.** The proxy refuses branch deletes, so **`sheet-warm-run` still exists: please delete it.**
- **Once this PR is merged,** `sheet-warm-check.yml` is dispatchable directly.

### Broken or open
Nothing broken. The claude.ai open-issues doc was not updated from this session. Add:
- Your call: 7.1-7.4.
- Claude: next 1-4.
- You: delete branch `sheet-warm-run`.
