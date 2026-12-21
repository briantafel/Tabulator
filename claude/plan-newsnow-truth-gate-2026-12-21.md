# Tahoe new-snow truth check: pass/fail gate (Phase 1.1, DESIGN ONLY), 2026-12-21

Written 2026-12-21 BEFORE any number is computed (Opus 5.5). No Actions run, no archive read, no score. Nothing here changes
main, `public/flags.json`, the app or the bucket. Builder: Sonnet 5.5 (section 7). Review of the build and reading of the run: Opus 5.5.

**Read for this:** `claude/results-2026-12-08-nbm-veto-allstrata.md`, `claude/state-2026-12-07-nbm-snow-line.md`,
`scripts/verify/sheet_warm_check.py` (docstring gates, `om_model_days`, `sheet_proxy`, `add_counterfactuals`, `station_amounts`,
`resort_truth`, `make_pairs`, `boot`), `scripts/verify/snow_level_check.py` (`snotel_days`, alignment test), `scripts/verify/build.py`
(rules), `scripts/verify/windows.py` (window-matched truth, CoCoRaHS / NOHRSC), `scripts/model/slr.py`, `scripts/blend/lib.js`
`snowFrom`, `scripts/archive/backfill-runner.js` (archive winters), `scripts/archive/snotel.js` + `common.js` (`coordsOf`),
`claude/plan-tahoe-map-gate-2026-12-11.md` (branch `tahoe-map-gate`, PR #31).
**Not read:** `claude/plan-regional-maps-accuracy-2026-12-08.md` (Phase 1.1 / 1.2 wording) and `claude/state-2026-12-08-session-end.md`.
They are project docs, not in the repo, and this session had no Projects tool. "Phase 1.2 = SLR / warm-cap work" below is taken
from the task brief, not from the plan; Brian or the reviewer should check section 4 against the plan's own wording.

---

## 0. Why this check, in one paragraph

All Tahoe truth so far is SNOTEL depth gain (`sheet_warm_check.station_amounts`, max(dH, 0)). Depth gain under-reads new snow:
new snow settles within the day, the old pack compacts under it, and warm days melt it. The sheet's Tahoe lead-1 volume ratio
against that truth is 2.13 on COLD days (2.94 warm, all-strata run 48199013693). A 2x cold-day "over-call" could be the sheet
(water too high, SLR too high), the truth (depth gain reading low), or both, and nothing measured so far can split them.
A snow board cleared twice a day measures new snow directly, with little settling. The Central Sierra Snow Laboratory (CSSL) on
Donner Summit has one, 3.4 km from Sugar Bowl. This gate decides what that board can and cannot settle.

## 1. What the CSSL data actually is (documentation only; nothing downloaded)

From the Dryad record (doi:10.6078/D1941T, version 13, 2025-10-01; landing page, API metadata and file list read 2026-12-21):
- Title: *Snowpack, precipitation, and temperature measurements at the Central Sierra Snow Laboratory for water years 1971 to 2025*
  (Schwartz, Osterhuber). Licence CC0-1.0. One CSV per water year, `WY1971.csv` ... `WY2025.csv`, **WY2020 missing**,
  plus `README.md` (1,991 B) and `README.txt` (1,709 B). Water year = Oct 1 - Sep 30. Same location for the whole record.
- Methods (API record): **new snowfall measured with a snow board and ruler at 08:00 and 16:00 PST on snowy days, and totalled per day.**
  Snow depth and SWE recorded daily at 09:00 PST (federal sampler and/or large snow stake).
- Usage notes: snowfall **< 0.5 cm is "T" (trace)**; **missing or unmeasured periods are "--"**. SWE: federal sampler WY1971-2019;
  **from WY2021 the SWE column comes from the co-located NRCS SNOTEL site** (CSS Lab, #428). Units are metric (trace defined in cm).
- **Not established from the documentation** (the README downloads returned an error to WebFetch; the landing page has empty
  Methods / Usage sections): the exact column names, whether the two board readings are given separately or only as the day
  total, **which date a 16:00 reading is filed under** (the observation window), whether a dry day is `0`, blank or `--`, and
  whether new-snow water equivalent is recorded. The builder reads the README FIRST (section 7, `fetch`) and stops if any of
  these contradicts this plan.
- Site: CSS Lab SNOTEL #428, 39.32565 N, 120.36807 W, 6,890 ft = **2,100 m** (NRCS metadata via the Internet of Water API).
  CSSL's own site says snowfall is measured at 8 a.m. PST and posted by 9 a.m. on snow days.
- **Current seasons.** Dryad v13 ends with WY2025 (Oct 2024 - Sep 2025). The last copy I could see (stored 2026-10-21) had no
  WY2026 version yet; the pattern (WY2024 added Aug 2025, WY2025 Oct 2025) suggests WY2026 may appear in late 2026, unconfirmed.
  **I did not find a machine-readable 2025-26 or 2026-27 board table.** The WRCC CSSL page I found (`wrcc.dri.edu/cgi-bin/csslLIST.pl`)
  is the met tower (radiation, temperature, wind, precipitation, snow depth), not the board. `cssl.berkeley.edu/data` shows
  plots only. The brief's "WRCC current page for 2025-26" is therefore **unverified**; section 6 treats it as missing until the builder finds it.

## 2. Truth definition

### 2.1 The board day and its window
- **Board day B(d)** = the dataset's daily new snow for date d, cm. "T" -> 0.0 cm with `trace = true` (below every threshold).
  "--" -> missing.
- **Window.** 16:00 PST = 00 UTC and 08:00 PST = 16 UTC, all year (the lab reports in PST; no DST shift).
  Expected convention: B(d) = reading 08:00 d + reading 16:00 d -> window **16:00 PST d-1 to 16:00 PST d = 00Z d to 00Z d+1 (the UTC
  calendar day d)**. Alternative: 16:00 d + 08:00 d+1 (window 08:00 PST d to 08:00 PST d+1 = 16Z d to 16Z d+1).
  The builder takes the convention from the README. If the README is silent, it decides **from the data**, the same way `build.py`
  and `snow_level_check.snotel_days` decide SNOTEL's day alignment: Pearson r of B(d) with SNOTEL #428's hourly gauge gain summed over each
  candidate window (00Z-00Z d, 16Z d-1 to 16Z d, 16Z d to 16Z d+1), board days >= 2.5 cm only. Pick the highest r. It must beat the
  next one by >= 0.10, else **ALIGNMENT UNRESOLVED** and the run stops (loud, no scores). It prints all three r values.
- Why it matters: the proxy sheet's local day is the four 6 h blocks whose start + 3 h falls in local day D (`om_model_days`),
  i.e. **06Z D to 06Z D+1 = 22:00 PST D-1 to 22:00 PST D** (PDT after mid-March: 23:00 to 23:00). The expected board window is offset
  by one 6 h block (00Z-00Z). Matching a calendar day to a board day misplaces up to a quarter of the window in every storm.

### 2.2 Matching the sheet to the board (three views, one gated)
1. **W (gated): the windowed proxy.** The sheet's own arithmetic (`blend_day`, `snow_from`, `public/blend.json`, `public/slr.json`,
   NBM veto) applied to the four Open-Meteo Previous Runs 6 h blocks that make up the board window exactly (00Z-aligned blocks;
   with the 00Z-00Z convention the window is whole blocks). t = precipitation-weighted block mean (`SL.day_t`), water = block sum,
   >= 2 models, all four blocks present, else no value (never zero). NBM day line = `nbm_day_line` over the NBM 6 h blocks of the
   same window, same cycle rule as the all-strata run (lead L >= 1: 12z cycle of the UTC date L days before the window's local date).
   **Lead L** = previous_dayL blocks; the window's local date (for lead and strata) = the PST date holding the window's last 16 h.
   Parity guard: when the window is set to the proxy's own local day, W must reproduce `sheet_proxy` + `cf_veto` exactly (test).
   Sanity guard (printed, not gated): storm totals of W vs the calendar-day proxy at the same resort; median ratio outside 0.9-1.1 = loud warning.
2. **S (report): the calendar-day sheet** (`sheet_proxy` / `cf_veto` local day D) vs the board day with the most hours in D.
   What a user sees; its categorical scores carry the window mismatch.
3. **Storm totals (volume, gated in 3.1):** storm = maximal run of consecutive dates with B >= 2.5 cm, containing >= 1 day B >= 10 cm.
   Forecast storm total = sum of W over the storm's windows at lead L (each window's lead-L value). Timing errors inside a storm cancel.
   A storm counts only if every date in it has a board value and a W value.

### 2.3 Snow-to-liquid
- **The gate compares depth with depth** (sheet cm vs board cm). No SLR is applied to the truth.
- Decomposition (report, not gated): sheet snow = water x ratio / 10. Observed water on the window = SNOTEL #428 hourly gauge gain
  summed over the window (archived `snotel` rows, period_label hourly; daily midnight gains if hourly is missing for that window,
  then flagged). Water ratio = sum(W water) / sum(gauge); observed ratio = 10 x B / gauge on days with gauge >= 2.5 mm and B >= 2.5 cm;
  sheet ratio = the ratio `snow_from` used. This says whether a cold-day over-call is water or ratio.
  Known bias: gauges under-catch snow in wind, so the observed ratio runs high (`slr.py` notes the same); stated beside the numbers.
- If the README shows new-snow water (board core) exists, use it instead of the gauge for the observed ratio and say so.

### 2.4 "Observed >= 4 in", thresholds, missing days
- Thresholds 2.5 / 10 / 20 cm (1 / 4 / 8 in), as every Tahoe score so far. **Observed >= 4 in = B(d) >= 10.0 cm** as recorded (the
  board is read to the cm or better, unlike SNOTEL's whole inches; no rounding to inches).
- **Missing is never zero.** Numeric 0 or "T" -> 0 (a real observation). "--" -> missing, dropped. Blank: 0 ONLY if the README says
  blank means "no snowfall" AND the day is confirmed dry by SNOTEL #428 (window gauge gain < 2.54 mm, i.e. under one 0.1 in tick,
  and depth not up by >= 2.5 cm); otherwise UNCONFIRMED, dropped. Sensitivity (reported): unconfirmed blanks counted as 0.
- Rain on the board is not snow: a rain day with B = 0 is a correct 0 for snow, kept.

### 2.5 Station-to-resort pairing
- Distances from the repo's own resort points (`coordsOf`: NWS mid-slope point) to CSSL; heights vs `sf-elevations.json` mid:

| resort | km | mid (m) | mid - 2,100 m | strict SNOTEL rule (<= 25 km, <= 300 m) | this gate |
|---|---|---|---|---|---|
| sugar-bowl | 3.4 | 2,326 | +226 | yes | **PRIMARY (gated)** |
| palisades | 17.8 | 2,308 | +208 | yes | sensitivity (report) |
| northstar | 21.7 | 2,282 | +182 | yes | sensitivity (report) |
| homewood | 32.2 | 2,150 | +50 | no | out |
| mt-rose | 41.3 | 2,682 | +582 | no | out |

  Boreal is not an app resort, so there is nothing to pair it with.
- **Rule for this gate: <= 10 km and within 300 m of mid.** That keeps the 300 m height limit of the all-strata score and tightens the
  distance. Reason: the strict 25 km rule was built for the MEDIAN of 2-3 pillows per resort, and a single board is one point.
  Palisades is a different drainage, and Northstar sits east of the Truckee basin on the lee side, where crest-to-lee snowfall gradients
  are large. Pairing them with a crest board would test the gradient, not the sheet. They are scored as a sensitivity, with
  "shared truth" printed on every line. The date-block bootstrap keeps them correlated.
- Height: the board is 226 m below Sugar Bowl's mid. On cold days that is small. On marginal days (snow line 2,100-2,330 m) the board
  can see rain while mid gets snow, so the board under-reads mid on WARM days. Sensitivity "sheet at board height" (report): same water,
  t moved to 2,100 m at 6.5 C/km (+1.47 C), snow recomputed with the same `snow_from` and veto line.
- Temperature stratum (unchanged definition): T_mid_obs = day-mean of SNOTEL #428 hourly temperature over the board window
  (>= 18 hourly readings) + 0.0065 x (2,100 - mid). WARM >= -1.0 C, COLD < -1.0 C, none = unknown (counted). The same strict
  stations' median (the `sheet_warm_check` rule) is printed beside it for comparison. Never the observed phase.

### 2.6 The depth-gain truth it is compared with
- D_res = Sugar Bowl's resort-day truth exactly as the all-strata run used it (`resort_truth`, strict pairs, `station_amounts.amt`,
  midnight days, alignment "end"), imported, not re-implemented.
- D_428 = SNOTEL #428 alone, same rules (the co-located pillow/ultrasonic depth). Plus D_428w = #428's hourly depth gain over the board window (report).
- D_stake = CSSL's 09:00 PST stake depth gain from the Dryad CSV (report; a third depth-gain truth at the very same plot).
- The builder asserts #428 is in the archive's SNOTEL mapping (`snotel.js` keeps the 3 nearest stations within 30 km per resort; at 3.4 km it
  should be). If it is not, the run stops and names it. It does not quietly fall back to another station.

## 3. Questions and metrics

Common to all: per lead 1, 2, 3 and leads 1-3 pooled. POD, FAR, CSI, frequency bias at 2.5 / 10 / 20 cm. 0/1 Brier ((false alarms +
misses) / n, labelled as such; the sheet is one number). Volume ratio VR = sum(forecast) / sum(observed). **Intervals: 1000 resamples of
7-day blocks of local dates (all leads and resorts of a date move together), seed 20261221, one resample shared by every forecast and truth so
differences are paired. 90 % = 5th-95th percentile.** Storm-level statistics resample storms by their start date's block.

### (a) Is the sheet's cold-day over-call real against direct new snow?
Population: Sugar Bowl, windowed proxy W, shadow (2 C rule) AND veto (what ships), stratum COLD (decides), WARM and all (report).
- VR_b = sum(W) / sum(B), daily pairs, and VR_b,storm on storm totals.
- VR_d = sum(W) / sum(D_res) on the SAME days (re-scored here, so both truths see identical forecasts).
- **Artifact share A = ln(VR_d / VR_b) / ln(VR_d)** (the share of the log over-call explained by the truth; 1 = all truth, 0 = none).
- POD / FAR / CSI at 1, 4, 8 in and 0/1 Brier against B and against D_res, by lead; water ratio and ratio decomposition (2.3).
- Primary number = **lead 1, cold, VR_b,storm** (volume is what the over-call claim is about, and storm totals remove timing noise).

### (b) Does the NBM veto still improve CSI / FAR against board truth?
Re-run of the ALL-STRATA GATE (`sheet_warm_check.py` docstring) with B as truth, W windows, Sugar Bowl, all strata. VETO = W with
the veto, SHADOW = W with the 2 C rule only, same days.
- The arithmetic that decides it: the veto only removes snow. At 4 in each removed call is either a removed false alarm (FA-) or a
  lost hit (H-). **CSI(veto) >= CSI(shadow) exactly when FA- x CSI(shadow) >= H-** (approximately; the test uses the real CSIs).
  Break-even: with CSI ~0.6 a lost hit must be paid for by ~1.7 removed false alarms.
- Reported: discordant days (where the veto changes the >= 1 / 4 / 8 in call) listed one by one with B, D_res, T_mid_obs and NBM line.
  This is a table a person can read; at one site it IS the evidence.
- Also: on discordant 4 in days, the share with B >= 10 cm vs the share with D_res >= 10 cm. If board truth shows real snow on vetoed
  days that depth gain hid, that is the warm-day truth bias the results doc warned about.

### (c) How does depth-gain truth differ from board truth at the paired site?
Forecast-free, so it uses every winter with both truths. WY2021-WY2025 from Dryad (5 winters; WY2020 is missing, and the archive's
SNOTEL history starts 2020-11-01). WY2026 is added if found.
- Bias_X = sum(D_X) / sum(B) for X in {res, 428, 428w, stake}, on storm totals (primary) and daily pairs.
- By temperature stratum: COLD / WARM (gate definition), plus bins < -6, -6 to -3, -3 to -1, >= -1 C (report). For winters without
  archived SNOTEL temperature (`snotel-temp` pieces exist only for 2024-25 and 2025-26), use the Dryad temperature columns moved to mid.
  Label it as a different temperature source.
- Also by storm size (storm total < 30 cm, 30-60, > 60) because settling grows with load.

## 4. Gate (fixed now, not tuned after the run)

### 4.1 ENOUGH DATA
| id | for | requirement | why |
|---|---|---|---|
| E0 | all | Alignment resolved (2.1); #428 in the archive; README matches section 1 | otherwise the truth is undefined |
| E1 | (a) | lead 1, Sugar Bowl, COLD: >= 30 board days B >= 10 cm with a W value, in >= 10 distinct storms, of which >= 6 cold storms (storm cold = most of its board total fell on cold days) | at 30 events one hit is ~0.03 in POD; the VR rests on storms, and under ~10 storms one storm's timing or a wind event moves the ratio by more than the 0.25 band edge |
| E2 | (a) | the same E1 counts reached in >= 2 winters combined, with >= 10 cold B >= 10 cm days in each | one winter is one set of storm regimes; a decision that demotes work must not rest on one |
| E3 | (b) | leads 1-3 pooled: >= 40 board days >= 10 cm with a veto line AND >= 10 discordant 4 in resort-day-leads | under 10 discordant days the CSI difference is a handful of days; lead 1 alone is expected far below this (see 6) |
| E4 | (c) | >= 3 winters and >= 20 storms with both truths, >= 8 of them cold | to give a per-stratum bias with a 90 % range narrower than about +/-0.15 |

A part that fails its E row says **NOT ENOUGH DATA**, claims nothing, and prints what is short and how many more storms or winters are needed at the observed rate.
If E1 holds but E2 fails, (a) is reported as **ONE WINTER**: verdict printed, but no work is demoted on it.

### 4.2 (a) Over-call verdict (lead 1, COLD, primary number VR_b,storm with its 90 % range [lo, hi]; shadow and veto both printed, the SHADOW decides because the veto barely touches cold days)
- **REAL OVER-CALL**: lo > 1.25. The sheet over-calls new snow on cold days. The decomposition (2.3) says whether water or ratio.
- **MOSTLY TRUTH ARTIFACT**: hi <= 1.25 AND lo >= 0.75 AND A >= 0.5 (point). The cold-day "2x" was depth gain under-reading.
- **UNDER-CALL**: hi < 0.75. Unexpected. Alignment and pairing are re-checked before anyone believes it.
- **INCONCLUSIVE**: anything else (the range straddles 0.75 or 1.25). The run prints the number of cold storms that would bring the range
  inside one band at the observed spread (width ~ 1/sqrt(storms)).
- The band 0.75-1.25 is the same volume PASS band the warm-day gate used (`sheet_warm_check` GATE), so the two read on one scale.
- Reported beside it (not gated): daily VR_b, FAR / CSI at 4 in against B vs against D_res, the warm stratum and the warm / cold contrast, leads 2-3.

### 4.3 (b) Veto on board truth (leads 1-3 pooled decide; lead 1 reported)
- **ACCEPT** (keep the veto): CSI4(veto) >= CSI4(shadow), the 5th percentile of the paired difference >= -0.03, FAR4(veto) <= FAR4(shadow),
  and observed-cold POD4 drop <= 0.03 (absolute).
  -0.03, not the all-strata gate's -0.01: at one site with ~40-60 events one hit is ~0.02 CSI, so -0.01 is finer than the data can resolve.
  The cold POD bar is unchanged (any cold loss is a real loss).
- **REJECT** (recommend revert): the 95th percentile of CSI4(veto) - CSI4(shadow) < 0 (the veto is clearly worse on board truth), OR the
  cold POD4 drop > 0.03.
- **HOLD**: neither, e.g. point estimate lower but the range includes 0. Keep the veto and put the board result into the day-21 review.
- Why ACCEPT and REJECT are not symmetric: the veto already passed a pre-written gate on 8 resorts (2,985 lead-1 resort-days). One
  board site can overturn that only by showing clear harm, but the bar is the same size (90 %), only the side differs.

### 4.4 (c) Truth bias (a measurement, not pass/fail; it decides how every other Tahoe score is read)
- **DEPTH GAIN UNDER-READS (cold)**: the 90 % range of Bias_res in the COLD stratum (storm totals) is entirely below 0.85.
- **WARM-SPECIFIC UNDER-READ**: the 90 % range of Bias_res,warm / Bias_res,cold is entirely below 1 (depth gain loses more on warm days).
- **NO MATERIAL BIAS**: the cold range includes 1 and stays above 0.85.
- 0.85 = a 15 % loss. That is about the size of differences I would not trust between two boards a few metres apart (judgment, not measured here; see 5).
  Under it, the difference is inside board noise.

### 4.5 What each outcome changes
| outcome | changes |
|---|---|
| (a) REAL OVER-CALL (with E2) | Phase 1.2 (SLR / warm-cap) stays first. The decomposition picks the target: water ratio > 1.15 -> blend water factors first; observed ratio below the sheet's ratio -> cold-side SLR line first. |
| (a) MOSTLY TRUTH ARTIFACT (with E2) | **Phase 1.2's SLR / warm-cap work is demoted for cold days** (it would chase a truth error). Depth-gain volume ratios in Tahoe are no longer read as over-call; every Tahoe report prints the (c) cold bias beside VR. Warm-day phase work is unaffected (that is (b)). |
| (a) INCONCLUSIVE / ONE WINTER / NOT ENOUGH DATA | Nothing changes. Re-run when WY2026 board data exists. Phase 1.2 is not demoted on this evidence. |
| (a) UNDER-CALL | Stop. Check the alignment and the 226 m height offset before any change. |
| (b) ACCEPT | The veto stays. The depth-gain warm-day bias did not flip the decision. |
| (b) REJECT | **Revert criterion met for Tahoe**: recommend `forecast.nbmSnowLine` -> "off" (one switch for all 3 ranges) or a scope PR that removes the 8 Tahoe resorts. Brian's call which, since the evidence is one site. The day-21 review still runs for the Cascades and the Coast. |
| (b) HOLD / NOT ENOUGH DATA | Status quo. The day-21 / 12-storm review (`nbm_line_check.py review`) stays the deciding check. |
| (c) cold under-read | Recorded as the Tahoe truth-bias table (state doc + report). It is NOT applied as a correction to any score (no tuning to it). The map gate's T3 already uses relative volume and is unaffected. |
| (c) warm-specific under-read | The veto's warm-day FAR / CSI gains on depth truth are labelled "partly truth artifact" wherever they are quoted. |

## 5. Weaknesses, plainly
- **One site.** Every verdict is Sugar Bowl's, at one point 226 m below its mid. Nothing here generalises to the other 7 Tahoe resorts,
  let alone the Cascades or the Coast. The sensitivity pairs (Palisades, Northstar) share the same truth and add no new observations.
- **Board-to-board variability.** One board, so its sampling error cannot be measured here. Drifting and the observer's spot choice
  matter. I treat differences under ~15 % as inside board noise (judgment, not a measured value).
- **Clearing times.** Two readings a day (8:00 and 16:00) catch less settling than one 24 h board, so the board's day total reads
  HIGHER than a once-daily board. That is the right direction for "new snow", but it is not the same quantity as CoCoRaHS (one
  reading) or a resort's 24 h report. Days with only one reading (weekends or holidays, if any) cannot be told apart unless the CSV
  carries both readings. The builder checks this and reports it.
- **Wind.** Donner Summit is windy. Wind can strip the board (low) or load it (high), and it under-catches the gauge used for the SLR
  decomposition. The README's site description is to be quoted in the report. No wind correction is applied.
- **Overlap with the forecast archive is short** (section 6). The live-archive overlap is 2025-26 at best, and only if a 2025-26
  board table is found. Today the documentation confirms only WY2025.
- **NBM history vs live.** All overlap days use the NBM v4.2/4.3 history. The live sheet runs v5.0 since 2026-12-08, and no board data
  exists for those days. So (b) speaks about the veto as scored, not as live. The live check remains the day-21 review (depth truth).
- **Proxy, not the as-issued sheet.** W is the proxy arithmetic on a shifted window. The as-issued `blend-forecast.json` (in git since
  2026-11-17, NBM fields since 2026-12-08) has no board overlap at all.
- **In-sample fit.** `blend.json` and the warm cap were fitted on 2024-25 depth-gain truth, which includes Sugar Bowl's pillows. 2024-25
  is the only winter with confirmed board data, so the sheet is scored on its own fitting winter. That pushes VR_d toward 1 and so lowers
  the artifact share A in (a). (c) does not depend on it.
- **Window choice is a decision from data** when the README is silent. A wrong window degrades POD and FAR, not the storm-total VR, which
  is why VR_b,storm is the primary number.

## 6. Data sufficiency (read-only; no counts from R2)

**I could not count rows in R2.** This sandbox has no R2 account id or key (only the runner has them). The counts below come from the
repo and the documented runs, not from the bucket.
- Forecast archive (Open-Meteo Previous Runs + NBM): winters **2024-11-01 to 2025-04-30** and **2025-11-01 to 2026-04-30**
  (`backfill-runner.js` WINTERS), plus live from about 2026-11-01. The all-strata run had 396 proxy days per resort (5,544 / 14) and an NBM line
  on 94-95 % of them at leads 1-3.
- Board data per the documentation: WY2025 (Oct 2024 - Sep 2025) yes. WY2026 not in Dryad v13 and no WRCC table found. 2026-27 not found.
- **Overlapping days, calendar arithmetic: 181 (2024-11-01 to 2025-04-30) confirmed by documentation.** +181 if WY2026 appears
  (Dryad update or a found table), +~51 (2026-11-01 to 12-21) only if a current-season table exists. As-issued sheet overlap: 0.
  Missing "--" days inside these and NBM gaps (~5 %) will reduce the counts. The census mode (section 7) counts them exactly in one cheap run.
- Expected event counts (estimates from published aggregates, NOT computed): the all-strata run found 219 cold lead-1 depth-gain days
  >= 4 in over 8 Tahoe resorts and ~375 dates (two winters plus early December), i.e. ~27 per resort, ~14 per winter. A crest board reads
  more than depth gain, so Sugar Bowl probably has ~15-25 cold board days >= 10 cm in 2024-25 alone: under E1's 30. **Expect (a) = NOT ENOUGH DATA or ONE WINTER on WY2025 alone; with WY2026
  it is plausibly enough.**
- (b): over all 8 Tahoe resorts the veto removed 38 lead-1 calls >= 4 in (171 -> 133) and lost 4 hits. That is ~5 removed calls per resort over
  the whole archive. **At Sugar Bowl alone, E3 (>= 10 discordant days, leads 1-3 pooled) is unlikely to be met even with two winters.** Expect
  (b) = NOT ENOUGH DATA. The discordant-day table is still worth printing. One site cannot decide the veto, and this design does not pretend otherwise.
- (c) has the best chance: 5 winters (WY2021-2025) of board and SNOTEL #428 depth, no forecast needed.
- Alternatives with more sites (not this gate; ranked by value for the effort): (1) NOHRSC 24 h snowfall, already archived at each resort
  cell (`windows.py`, partly built from observer reports, so not independent). It is cheap to report beside B at Sugar Bowl as a
  cross-check. (2) CoCoRaHS boards near Tahoe, already in the archive (`windows.py`). Mostly valley/base stations, so only the 1 in
  threshold applies (`LOW_THRESHOLDS`). (3) Asking CSSL for the WY2026 and current-season board table. Brian's call, outward-facing.

## 7. Builder interface (Sonnet 5.5)

**Script:** `scripts/verify/newsnow_check.py` (report only; public sources only; refuses `PAID` like `sheet_warm_check`; writes nothing
to the bucket, the site or flags). **Tests:** `scripts/verify/test_newsnow_check.py`. Workflow: dispatch under an already registered
workflow filename on a throwaway ref, as the all-strata run did. Do not touch main.

| mode | command | does | output |
|---|---|---|---|
| `fetch` | `newsnow_check.py fetch <outDir> [--wy 2021-2026]` | Dryad API (`/api/v2/datasets/doi%3A10.6078%2FD1941T` -> newest version -> files): README.md/.txt first, prints them in full, then the WY CSVs asked for; **checks README against section 1** (columns, units cm, "T", "--", PST times, window wording) and stops loudly on any mismatch; also tries a newer version for WY2026 and says if absent | `cssl_raw/` (files + sha256 + Dryad version), `cssl_daily.parquet`: date, new_snow_cm, trace, missing, blank, am_cm / pm_cm if given, depth_0900_cm, swe_mm, tmax_c, tmin_c, precip_mm, source="cssl-dryad", version |
| `align` | `newsnow_check.py align r2 <bucket> <account_id> <outDir>` (or `local <archiveDir>`) | section 2.1 test vs SNOTEL #428 hourly gauge; asserts #428 is mapped | chosen window or ALIGNMENT UNRESOLVED (exit 3); r per candidate |
| `census` | `newsnow_check.py census r2 ... <outDir>` | counts only, no forecast scores: overlap days per winter, missing / blank / unconfirmed, board days >= 2.5/10/20 cm by stratum, storms (cold / warm), W days with an NBM line, discordant-day COUNT (needs W, not truth metrics) | `census.md`, the E1-E4 table with PASS / SHORT and "need N more" |
| `score` | `newsnow_check.py score r2 ... <outDir>` | (a), (b), (c) exactly as sections 2-4; the gate verdicts; sensitivities (Palisades / Northstar, board height, unconfirmed = 0, view S, NOHRSC beside B) | `report.md` (gate first), `pairs.csv` (resort, date, lead, W shadow / veto, B, D_res, D_428, D_stake, T_mid_obs, stratum, nbm_line), `discordant.csv`, `bias.csv`, `log.txt` |

Reuse, never re-implement: `sheet_warm_check.blend_day / snow_from / slr_line_for / ratio_at / r1 / station_amounts / resort_truth /
make_pairs / cont / scores / block_groups` and `snow_level_check` loaders, `snotel_days`, `day_t`, `nbm_day_line`. New code is limited to: the
CSSL parser, the window builder (blocks -> window), the alignment test, storms, the verdict logic.

**Tests (all offline, synthetic):**
1. Parser: "T" -> 0 + trace; "--" -> missing; blank -> missing unless dry-confirmed; a column in inches or an unknown header -> raises.
2. Window: 16:00 PST = 00Z all winter (a March PDT date included); the sheet's local day changes at DST, the board window does not.
3. Parity: with the window set to the proxy's local day, W == `sheet_proxy.sheet` and == `cf_veto` on `test_sheet_warm_check`'s fixture (0 differences).
4. Missing never zero: a window lacking one block, one model, or the NBM line gives no value, and a missing board day is never scored.
5. Alignment: a fixture with a known 00Z window is recovered; two near-equal candidates -> ALIGNMENT UNRESOLVED.
6. Veto identity: on a hand-built table, CSI(veto) >= CSI(shadow) iff FA- x CSI(shadow) >= H- (within rounding).
7. Verdict logic: each of REAL / ARTIFACT / UNDER / INCONCLUSIVE / ONE WINTER / NOT ENOUGH DATA, ACCEPT / REJECT / HOLD from fixed inputs.
8. Bootstrap: same seed -> same ranges; paired (one resample for every forecast and truth).
9. Paid refusal: a `snow-forecast*` source in the input raises.
10. #428 missing from the mapping -> raises, names it.

**Run order and models:**
| # | step | model |
|---|---|---|
| 1 | Build script + tests (this plan) | Sonnet 5.5 |
| 2 | Review the build against sections 2-4 | Opus 5.5 |
| 3 | `fetch` + `align` + `census` (one Actions run, a few minutes); stop if E0 fails | Sonnet 5.5 run, Haiku 4.5 can read a census |
| 4 | `score` only if the census says at least (c) or (a) has enough data | Sonnet 5.5 run, Opus 5.5 reads the verdicts |
| 5 | Find WY2026 board data (Dryad update, CSSL table) or ask CSSL | Brian (outward-facing); Sonnet 5.5 to search |

Thresholds above are judgment, written before any board number was seen, and are not to be tuned after the run.
