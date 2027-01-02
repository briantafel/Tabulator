# Test plans

Every pre-registered or pending test. Made from `claude/test-plans.json` (edit that, then `node scripts/plans/watch.mjs render`).
A weekly check (`.github/workflows/plan-watch.yml`) raises the issue labelled `test-plans`.

Rule (Brian, 2026-12-29): a pre-registered or pending test gets its plan and frozen rules on main, and an entry here, when it is designed, not later.
A test that exists only on a side branch counts as not existing. Every entry stays open until it has a recorded result or Brian decides to drop it. Nothing is silently removed.
A plan missing from this list is only noticed by its file name (prereg, pre-reg, gate, scoring-decision). One named otherwise is not noticed.

## Open

### issued-score: Our issued 3-day snow vs the paid benchmark

- Status: bound. Owner: forecasting.
- Plan: `scripts/issued/prereg.json`
- Looks: 2027-02-02 (look 1); 2027-04-14 (look 2)
- Needs: Issued forecasts, benchmark scrapes, SNOTEL / BC pillow truth; valid days from 2026-12-01
- How much: 40 independent events, 6 event blocks, 3 regions, no region over half; 80% of windows matched
- From: public/blend-forecast.json history, R2 snow-forecast, snotel, bc-asws
- Results: private R2 issued/looks/look<N>/ (issued-look.yml); weekly counts: issued-score.yml

### blend-ens-midpoint-forward: Midpoint when the blend stands far above the ensemble

- Status: bound. Owner: forecasting.
- Plan: `claude/prereg-blend-vs-ensemble-forward-2026-12-24.md`, `scripts/issued/forward-prereg.json`
- Looks: 2027-04-14
- Needs: Issued forecasts, ECMWF + GEFS members, SNOTEL / BC truth; decision days 2026-12-25 on, valid to 2027-04-12
- How much: 30 triggered valid dates; 10 since the last material blend change; 80% of cases scorable
- From: git history, R2 dynamical-ens, snotel, bc-asws
- Results: private R2 issued/forward/; weekly presence check: forward-check.yml
- Note: forward-prereg.json also takes records (known_gaps, param_eras). Adding one means updating its hash here.

### wet-snow: Snow ratio on wet days (A) and the 25 mm limit at leads 1-3 (B)

- Status: bound. Owner: forecasting.
- Plan: `claude/prereg-wet-snow-2026-12-28.md`, `scripts/diag/wet_forward.py`, `scripts/diag/wet_forward_params.json`, `scripts/diag/test_wet_forward.py`
- Looks: 2027-05-01 (look 1 (30 days to run it)); 2028-05-01 (look 2 (30 days to run it))
- Needs: Archived Previous Runs, CoCoRaHS boards (A), SNOTEL / BC water (B), from valid day 2026-12-29
- How much: A: 30 board-days and 12 storms West, 10 and 5 in CA+NV. B: acted days on 30 dates, 12 storms, 20 dates per lead
- From: R2 open-meteo-previous-runs, cocorahs, snotel, bc-asws via the verify tables
- Results: scripts/diag/wet_forward_looks.json (commit it with the result)
- Note: No workflow runs it; count and look are run by hand.

### northeast-factors: Water factor 1.0 at leads 4-7 in Vermont and New York

- Status: bound. Owner: forecasting.
- Plan: `claude/prereg-northeast-factors-2026-12-23.md`
- Looks: 2027-05-01 (look 1); 2028-05-01 (look 2)
- Needs: Archived model runs and CoCoRaHS 24 h water; issues from 2026-12-24, valid from 2026-12-31, Nov-Apr
- How much: 30 dates with 10 mm or more on a primary board, 15 where the arms disagree
- From: R2 open-meteo-forecast, cocorahs; git history
- Results: not stated
- Note: No scorer is named in the plan.

### ewg-1-set-f: Elevation water: forward set F on live NBM

- Status: bound. Owner: forecasting.
- Plan: `claude/prereg-elevation-water-2026-12-28.md`, `scripts/elevwater/ewg-1.json`
- Looks: 2027-05-01; 2028-05-01 (next look if uninformative)
- Needs: Station pairs and low boards, November 2026 to April 2027, live NBM v5.0 grids
- How much: same rules and minimums as ewg-1
- From: SNOTEL, CoCoRaHS / COOP, NBM grids
- Results: not stated
- Note: The near test (ewg-1) failed. The plan does not say whether set F is still run. Both reserved looks (2027-05-01, 2028-05-01) stay live until ewg-2 binds, which cancels them. Open until a result or Brian drops it.

### ewg-2: Elevation water from long-term station ratios (draft, not bound)

- Status: draft. Owner: forecasting.
- Plan: `claude/prereg-elevation-water-ewg-2-DRAFT.md` (branch data/ewg-2-station-count, not on main)
- Looks: 2027-05-05 (top and shape, possible); 2028-05-01 (top and shape last look; base)
- Needs: Ten training winters of long-term SNOTEL records, 2014-15 to 2023-24 (stage A); storms from 2026-11-01 and days after binding (stage B)
- How much: see the draft's Minimums section; not final
- From: NRCS historical records
- Results: not stated
- Note: Draft, not bound, being revised on its branch, so not copied and not fingerprinted. When it binds, ewg-1's reserved looks of 2027-05-01 and 2028-05-01 are cancelled (dated amendment, same commit); until then they stay live. The draft says binding is needed by about 10 to 12 January 2027 for its tier checks. Sixth rule version, 2026-12-29: winter 2023-24 is back in training and the 2024 replay is gone from it (sections 3 and 14).

### nbm-line-review: NBM snow line in the sheet: reversal review, leads 1-3

- Status: bound. Owner: forecasting.
- Plan: rule in `scripts/verify/nbm_line_check.py`
- Looks: 2027-01-02 (day 21) [earliest], recorded: TOO EARLY, run 53326545891 (2027-01-02): 14 warm scored dates of 21, 10 warm-storm dates of 12. Nothing flipped; 2027-01-15 (second try, once, with far-live; date is an estimate) [earliest]
- Needs: Live blend files with snowSrc nbm and their 2 C shadow, SNOTEL / BC truth, from 2026-12-12
- How much: 21 days live AND 12 warm-day storms, whichever is later
- From: git history, R2 snotel, bc-asws
- Results: not stated (nbm-line-check.yml mode=review)

### nbm-line-far-live: NBM snow-line veto at leads 0 and 4-6 (Part A live check)

- Status: bound. Owner: forecasting.
- Plan: rule in `scripts/verify/nbm_line_check.py`
- Looks: 2027-01-02 (read with the leads 1-3 review) [earliest], recorded: TOO EARLY, run 53326572485 (2027-01-02): 17 scored dates of 21, 9 warm-storm dates of 12, 73 observed 10 cm resort-days of 20. No score printed; 2027-01-15 (second try, once, with the review; date is an estimate; lead 0 needs Brian's ruling first) [earliest]
- Needs: Issued sheet at leads 0 and 4-6, SNOTEL / BC truth, from 2026-12-12
- How much: 21 scored dates, 12 warm-storm dates, 20 observed 10 cm resort-days at leads 4-6
- From: git history, R2 snotel, bc-asws
- Results: not stated (nbm-line-check.yml mode=far-live)

### refit-gate: Weekly blend refit: promotion and auto-revert gate

- Status: bound. Owner: forecasting.
- Plan: rule in `scripts/model/refit.py`
- Looks: 2027-01-08 (monthly review) [earliest]
- Needs: Forward days scored by the weekly refit
- How much: 14 official scored days (MIN_DAYS)
- From: refit-blend.yml
- Results: public/refit-report.json
- Note: The gate document is only in the Project (claude/gate-weekly-refit-review-2026-12-11.md).

### wind-live-season: Live-season 2026-27 wind gust test (HRRR, day 1)

- Status: bound. Owner: forecasting.
- Plan: `scripts/wind/live-prereg.json`, `claude/prereg-wind-live-2026-12-29.md`
- Looks: 2027-06-15 (look 1, from 2027-05-10); 2028-06-15 (look 2, from 2028-05-10, only for a group UNRESOLVED at look 1) (a group with PASS or FAIL at look 1 has no look 2)
- Needs: Verifier pass and merge before 2027-01-03 for a 2027-01-04 start. Then: hourly wind readings at eleven summits (saved), Iowa State reports for four Colorado stations and HRRR gusts at all fifteen (both pulled once after 2027-04-30)
- How much: Per group: 40 windy station-days, 8 storms, 6 windy weeks; 70% good days per station
- From: R2 wind-obs (nws), IEM, NOAA HRRR archive
- Results: private R2 wind/looks/live-2026-27/ (scorer not built yet)
- Note: HRRR enters with multiplier 1.0348000285775523 frozen (past-winter PASS, run 52545381813). December 2026 maxima at Wolf Creek, Copper and the new summits were printed on 2026-12-23; see disclosures. Verifier passed head 7557dcd5 on 2026-12-29. Before 2027-05-10 (data-engineer): a counts-only load path for KCPW, KCCU, K0CO, KC99, since the hold blocks their own truth load; do not just lift the hold. Also leave out the stations within 2 km of a locked one (UTPOW has Iowa State history).

### wind-live-d2: Corrected HRRR (D2) in the live wind test (draft, not bound)

- Status: draft. Owner: forecasting.
- Plan: `scripts/wind/live-d2-DRAFT.json`, `scripts/wind/newcomer_d2.py`
- Looks: 2027-06-15 (look 1, from 2027-05-10, the main test's look; only if locked); 2028-06-15 (look 2, from 2028-05-10, only for a group UNRESOLVED at look 1)
- Needs: A week run whose (e) line for D2 holds (20 windy station-days and a range; possible from the run of 2027-01-02 UTC), then live-d2.json, verifier pass, Brian's yes and merge. Counts from the second day after the merge, 2027-01-04 at the earliest
- How much: as wind-live-season, per group
- From: as wind-live-season
- Results: not stated
- Note: NOT IN FORCE. The draft may change until locked; update its hashes here (delete them, then node scripts/plans/watch.mjs pin).

### wind-dev: Weekly wind development

- Status: planned. Owner: forecasting.
- Plan: `claude/plan-wind-development-2026-12-29.md`, `scripts/wind/dev-track.json`
- Looks: 2027-01-05 (first result on past winters (target 2027-01-03)), recorded: run 52627380031 (2026-12-29): D1, D2 and D5 yes on past winters, (e) still open; D0R, D3, D4 no. Nothing joins the live test yet. claude/results-wind-dev-2026-12-29.md; 2027-01-02 (condition (e) on this winter's days: needs 20 windy station-days and a range. 14 after run 52682700397 (days to 2026-12-28). A run can show it from 2027-01-02 UTC, not before) [earliest] (runs weekly; one week's score is mostly noise)
- Needs: Weekly runs at the open stations (scheduled Tuesdays since 2026-12-30). HRRR for the past winters is held. NBM is parked
- How much: No minimum: open development, never a verdict. A candidate steps up only on five left-out past winters, plus a season so far that is not clearly worse (20 windy station-days or more)
- From: R2 wind-obs, NOAA HRRR archive
- Results: claude/results-wind-dev-2026-12-29.md; private R2 wind/dev/score/ and wind/dev/week/, and the run log of wind-dev.yml
- Note: Never reads the 15 stations of wind-live-season, or any within 2 km, from 2026-11-01 (scripts/wind/dev_guard.py). First score: run 52627380031, 7 candidates tried; the print-only rerun 52647854528 reproduced them. Decided 2026-12-29, before any day of this winter was scored: D2 joins the live test if its (e) holds on the latest weekly run, with at least 20 windy station-days, when its rules are written; D5 only if D2's fails and its own holds; the second place stays free for a new idea. The rules file needs D2's fitted numbers, printed in the log of run 52647854528. dev-track.json may change; update its hash here. Changed 2026-12-29 after the first weekly run (57 ordinary station-days seen, no fire-weather day): the fire-weather stations and UTMON are read from their past winters' source (claude/design-wind-hads-source-2026-12-29.md). No weekly run until that is built.

### ecmwf-9km: ECMWF 9 km in the blend or scores

- Status: planned. Owner: forecasting.
- Plan: no file in the repo
- Looks: not stated (no date stated)
- Needs: rules not written; model is archived only
- How much: not stated
- From: R2 open-meteo-ifs9
- Results: not stated

### verify-redesign-amendment: Pre-registration amendment draft (Verify redesign)

- Status: draft. Owner: forecasting.
- Plan: no file in the repo
- Looks: not stated (not stated)
- Needs: not read
- How much: not stated
- From: Project doc claude/prereg-amendment-draft-2026-12-22.md
- Results: not stated

### tahoe-map-gate: Tahoe regional map pass/fail gate

- Status: bound. Owner: forecasting.
- Plan: `claude/plan-tahoe-map-gate-2026-12-11.md`
- Looks: not stated (no date stated; census 48984471807 done, never scored)
- Needs: Hindcast maps (needs a one-time NBM grid backfill) and held-out SNOTEL
- How much: 8 stations, 60 station-dates of 4 in, 12 storms, 3 stations per scene (census met them)
- From: R2 archive, NOAA NBM
- Results: not stated

### tahoe-newsnow-gate: Tahoe new-snow truth check against the CSSL board

- Status: bound. Owner: forecasting.
- Plan: `claude/plan-newsnow-truth-gate-2026-12-21.md`
- Looks: not stated (no date stated)
- Needs: CSSL board data (Dryad), SNOTEL 428, archived forecasts
- How much: 30 cold board days of 10 cm in 10 storms (6 cold), over 2 winters
- From: Dryad doi:10.6078/D1941T
- Results: not stated

### cascades-map-gate: Cascades map scoring at stations outside the frame

- Status: bound. Owner: forecasting.
- Plan: `claude/plan-cascades-scoring-decision-2026-12-21.md`
- Looks: not stated (no date stated; census 50930689747 said NOT ENOUGH DATA, never scored)
- Needs: Map hindcast and held-out stations; Hood history is missing
- How much: 8 stations, 60 station-dates of 4 in, 30 storm blocks, 12 storms
- From: R2 archive, AWDB
- Results: not stated

### sheet-warm-rerun: Warm-day check: proposed re-run

- Status: planned. Owner: forecasting.
- Plan: `claude/state-2026-12-07-sheet-warm-days.md`
- Looks: 2027-03 (proposed in the 12-07 report)
- Needs: Archived Previous Runs and SNOTEL / BC, winter 2026-27
- How much: Coast was about 52 warm dates short
- From: R2 archive
- Results: not stated

### downscale-dsg-1: Terrain downscale vs SNOTEL (gates dsg-1)

- Status: bound. Owner: forecasting.
- Plan: `claude/downscale-gates-2026-12-01.md` (branch downscale-archive, not on main), `scripts/verify/downscale_gates.json` (branch downscale-archive, not on main)
- Looks: not stated (no date stated)
- Needs: Gridded NBM at stations and SNOTEL
- How much: 150 observed station-days, 20 event weeks, 8 stations, 30 discordant pairs
- From: NOAA NBM, AWDB
- Results: not stated
- Note: PR #12 is not to be merged, so the plan stays off main for now.

### buoy-live: Powder Buoy live test (Wasatch)

- Status: bound. Owner: forecasting.
- Plan: rule in `scripts/research/buoy-stats.js (LIVE_TEST)`
- Looks: not stated (not before 3 live winters; no date stated)
- Needs: NDBC buoy 51001 and Wasatch SNOTEL, winters from 2026-27
- How much: 3 live winters
- From: NOAA NDBC, SNOTEL
- Results: buoy-study.yml run

### event-model-rerun: Chance of any snow: rerun on this season, then verifier and Brian

- Status: planned. Owner: forecasting.
- Plan: rule in `scripts/model/event_model.py`
- Looks: not stated (no date: waits for the 2026-12-24, days 1-3 cut)
- Needs: Pairs table with this season, SNOTEL / BC truth
- How much: not stated
- From: R2 verify pairs
- Results: not stated
- Note: Do NOT start event-model.yml: it has no date cut and would print and upload this season's live scores. Wait for the 2026-12-24, days 1-3 cut.

## Closed

### ensemble-row-hindcast: Hindcast of the Looking ahead ensemble-odds row

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-ensemble-row-hindcast-2026-12-29.md`
- Results: run 52467726401 (2026-12-29), ECMWF held-out 2025-26: Sierra PASS, Rockies PASS, Cascades FAIL, Wasatch FAIL. A post hoc check (P1) cannot change a verdict
- Note: Correction C1 (2026-12-29, after the scores) changes no verdict.

### any-snow-2024: Chance of any snow: one check on February to April 2024

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-any-snow-2024-2026-12-29.md`, `scripts/trials/anysnow_2024.json`, `scripts/trials/anysnow_2024_model.json`, `scripts/trials/anysnow_2024_stations.json`, `scripts/trials/anysnow_2024.py`, `scripts/trials/anysnow_2024_gauges.json`, `scripts/trials/run_anysnow_2024.py`, `.github/workflows/anysnow-2024.yml`
- Results: run 52578987937 (2026-12-29): NO ANSWER. Gain in hit score at equal calls +0.028 (blend 0.611, model 0.640), 2.5 mm, days 1-3, 2024-02-06 to 04-30. 95% ranges: whole storms +0.003 to +0.056, weeks +0.006 to +0.054, leave-one-storm-out -0.010 to +0.067. The widest decides, and it includes 0. 8 storms, 13 weeks, 6,630 rows, 92.9% usable. 26 resorts, not 28: Kirkwood (Lost Lakes gauge, began September 2024) and Telluride (Alta Lakes gauge, began September 2025) had no gauge that winter (run 52580379694, dates only). Verifier confirmed. Scored once; no rerun, other window or other threshold
- Note: Frozen 2026-12-29 (cd36005a) before winter 2023-24's gauge records were released to the elevation work. Scored once. Nothing by height. Freeze run 52567931017 (old winters only). Same day, before any score: gauge files copied and fingerprinted (run 52574410324), the job written, and a dated note added to the plan, so the plan's fingerprint was updated. No rule changed. Result recorded 2026-12-29. The plan and frozen files say 28 resorts; 26 had readings.

### replay-2024: Replay our blend on January to April 2024

- Status: dropped. Owner: forecasting.
- Plan: `claude/ideas-elevation-faster-2026-12-29.md` (branch data/ewg-2-station-count, not on main)
- Results: not stated
- Dropped 2026-12-29 (Brian): Yes to freezing the any-snow check on its own and releasing winter 2023-24 to the elevation test. The height half is dropped for good; the any-snow half is now the test any-snow-2024.
- Note: Dropped 2026-12-29 before any pull or score. Designed, not registered or run. It may stop or support the height fix, never pass it. Probe of 2026-12-29 (run 52547657979, dates only, 10 western points, Open-Meteo Previous Runs): PARTLY there. ECMWF starts 2024-02-04, GFS and GEM 2024-01-20 (day 1; each later day of lead starts one day later, so day 3 is 02-06, 01-22, 01-22; day 7 is 02-10, 01-26, 01-26). No holes after the start, through 04-30. All three together: 87, 86, 85 of 121 days at days 1, 2, 3; 81 at day 7.

### wind-past-winter: Past-winter wind gust test

- Status: done. Owner: forecasting.
- Plan: `scripts/wind/prereg.json`, `claude/wind-past-winter-test-2026-12-24.md`
- Results: run 52545381813 (2026-12-29): HRRR PASS (day 1, winters 2023-24 to 2025-26), NBM UNRESOLVED (days 1-3, winter 2025-26). Verifier confirmed. claude/results-wind-past-winter-2026-12-29.md
- Note: Rules frozen 2026-12-29 (layout 52524203829); pull 52524421024, counts 52542696847, judge 52545381813, one run each. HRRR's three judging winters and NBM's one are used up. The plan doc's notes of 2026-12-29 list what the rules file's disclosures missed.

### blend-vs-ensemble: Big storms: published blend or ensemble median

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-blend-vs-ensemble-2026-12-24.md`
- Results: claude/results-blend-vs-ensemble-2026-12-24.md (run 51531972662): BLEND BETTER

### ewg-1: Elevation water, near leads

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-elevation-water-2026-12-28.md`, `scripts/elevwater/ewg-1.json`
- Results: run 52448870389 (2026-12-29): FAIL

### bigday-near: 25 mm limit at leads 1-3, first test

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-bigday-near-2026-12-27.md`
- Results: run 52130394408: FAIL

### snow-line-test-b: Warm cap at leads 4-6 (Test B)

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-snow-line-tests-2026-12-22.md`
- Results: run 51245322641: NOT ENOUGH DATA, closed for 2025-26

### snow-line-test-c: NBM snow line in more ranges (Test C)

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-snow-line-tests-2026-12-22.md`
- Results: run 51247353098 stage 2 (2026-12-23): Wasatch PASS, Northeast FAIL, BC Interior FAIL, northern Rockies NOT ENOUGH DATA; run 51249998041 stage 3: Wasatch ACCEPT. The Wasatch was turned on 2026-12-29 (entry snow-line-wasatch-decision)

### sheet-warm: Does the sheet over-call snow on warm days (2026-12-07)

- Status: done. Owner: forecasting.
- Plan: `claude/state-2026-12-07-sheet-warm-days.md`
- Results: run 47868582474 (claude/state-2026-12-07-sheet-warm-days.md): warm-day over-calling FAIL in the Cascades and, barely, in Tahoe; Cypress NOT ENOUGH DATA for the warm-specific verdict; Colorado control NOT ENOUGH DATA, Wasatch control FAIL too

### neighbour-shrinkage: Per-mountain amounts from neighbour groups

- Status: done. Owner: forecasting.
- Plan: `docs/neighbour-shrinkage-spec-2026-12-01.md`
- Results: run 46726877990 (2026-12-01): PASS-AMOUNT FAIL, PASS-PRIOR FAIL

### storm-type: Storm type by crest-level flow, stages 1 and 1F

- Status: done. Owner: forecasting.
- Plan: `docs/storm-type-spec-2026-11-30.md`, `docs/storm-type-spec-2026-11-30-addendum-forecast-flow.md`
- Results: runs 46643829349 and 46645590396 (2026-12-01): FAIL-F at 10 mm, leads 1-3 (the direction from observed wind did not carry over to forecast wind)

### event-model: Event model vs blend-v1

- Status: done. Owner: forecasting.
- Plan: rule in `scripts/model/event_model.py`
- Results: run 46489374122 (2026-11-30): method 2 PASS, method 1a FAIL (the last gate block in the log is the real one). Its next step, a rerun on this season, is the open entry event-model-rerun

### blend-nbm: NBM as a blend member

- Status: done. Owner: forecasting.
- Plan: rule in `scripts/model/blend_nbm.py`
- Results: run 45450719859 (2026-11-24): NBM as a fourth member, leads 1-3, FAIL; NBM alone beats blend-v1, FAIL

### om-day1-tilt: Open-Meteo day-1 timing and tilt

- Status: done. Owner: forecasting.
- Plan: rule in `scripts/diag/om_day1_tilt.py`
- Results: run 45475246392 (2026-11-24): NBM latest, NBM earliest and HRRR latest UNKNOWABLE; HRRR first REAL (the day-1 lead of the blend holds); Test B (archive equals API) FAIL

### canada-interior-wet: Canada interior wet-bias check

- Status: done. Owner: forecasting.
- Plan: rule in `scripts/diag/canada_interior_wet.py`
- Results: run 45537283332 (2026-11-25): MIXED / NOT TOO WET (2024-25 MIXED; 2025-26 NOT TOO WET)

### snow-line-wasatch-decision: NBM snow line in the Wasatch: Brian's decision on forecast.snowLineWide

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-snow-line-tests-2026-12-22.md`
- Results: Test C stage 3 ACCEPT (run 51249998041); approved by Brian 2026-12-29; forecast.snowLineWide turned on for the Wasatch, leads 1-3 (commit 017b9a36)

### hrrr-member: HRRR as a blend member, days 1-2

- Status: done. Owner: forecasting.
- Plan: rule in `scripts/model/blend_hrrr.py`
- Results: run 45066700832 (2026-11-22): FAIL (lead 1 at 10 mm, v2 minus v1 5th percentile -0.004, needed above 0; at 2.5 mm -0.001, needed above -0.02)

### canada-water-eccc: Canada water factors refit on Environment Canada gauges

- Status: done. Owner: forecasting.
- Plan: `claude/canada-water-refit-test.md`
- Results: runs 45234880808 (2026-11-23) and 52717953143 (2026-12-30): NOT SHOWN, refit not better at any lead group; v1 factors stay

### whistler-roundhouse: Whistler forecasts against the Roundhouse gauge

- Status: done. Owner: forecasting.
- Plan: `claude/prereg-whistler-roundhouse-2026-12-30.md`, `scripts/diag/whistler_roundhouse.py`
- Results: run 52816328209 (2026-12-30, code 671955de): against blend Canada, BLEND x1.0 LOWER; against NBM, NO DIFFERENCE SHOWN. Leads 1-3, both winters: 918 rows, 306 station-days (142 / 78 / 32 at 2.5 / 10 / 20 mm), 29 storms (11 and 18). CSI 10 mm: x1.0 0.53, Canada 0.58, NBM 0.50. x1.0 minus Canada -0.047 (95% -0.085 to -0.012; 2024-25 -0.043, -0.089 to +0.011; 2025-26 -0.050, -0.122 to -0.001); 2.5 mm +0.002 (-0.015 to 0.018); 20 mm +0.008 (-0.038 to 0.049). x1.0 minus NBM: 10 mm +0.029 (-0.014 to 0.075), 2.5 mm +0.020 (-0.027 to 0.069), 20 mm +0.076 (-0.027 to 0.196). Volume over gauge: x1.0 1.06 (0.92 to 1.22), Canada 1.25 (1.08 to 1.44), NBM 0.85 (0.72 to 0.99); no verdict on volume. Reading: with equal numbers of calls x1.0, Canada and NBM all score 0.55, so Canada's lead comes from calling 10 mm more often (1.14 against 1.02 times the gauge's days), not from telling days apart better. The sign holds with days after a gap kept and with the gauge at x1.25, x1.5 and x2; with the gauge day one earlier it goes to +0.007, but that day matches ECMWF worse (0.50 against 0.79). By the plan this is a reason for a proper test, not for putting the Canada factors back. HRDPS not scored: no past winters at Whistler. Verifier check pending
- Note: Report only. The gauge is 355 m above the forecast point, outside the 350 m strict rule. Counts run 52814267130; frozen 2026-12-30 before any past-winter gauge amount was read.

## Data held, reserved or set aside

Holding deletes nothing. Every hold has a release condition. PROPOSED means not in force until Brian approves.

### winter-2023-24-training: released

- What: Winter 2023-24: mountain gauge records and anything learned from them. In use again: it trains the ewg-2 height ratios (ten winters, 2014-15 to 2023-24).
- Where: Daily snow-water, depth and precipitation readings: R2 archive/source=snotel/month=2023-11 to 2024-04 (the same place and shape as every other winter, so any model or agent reads it the usual way; stations near resorts). ewg-1's pair totals: R2 elevwater/ewg-1/ (path from scripts/elevwater/held.py). Long gauge records for the wider station pool: NRCS history, to be saved in R2 elevwater/ewg-2/. What is learned from it: the ewg-2 draft (branch data/ewg-2-station-count), then the slopes file it binds; this entry is the index. The bucket was not listed for this entry.
- Held by: ewg-2. Why: Brian said yes on 2026-12-29 (about 11:26 New York) to freezing the any-snow check and then releasing winter 2023-24 to the elevation test. Cost, for good: once the height ratios have learned from it, no later test of height, or of height together with the any-snow model, may be judged on January to April 2024. History: held earlier the same day for a replay, on terms that did not cover a partly complete winter; the probe (run 52547657979) found ECMWF only from 2024-02-04.
- May still use it: Any training, fit, by-height reading, fact line or trial. Not allowed: judging a height rule on it, changing the frozen any-snow check because of it, or setting any forecast against it before that check is scored. Nothing is deleted or moved.
- Released when: Released 2026-12-29, into ewg-2, sixth rule version
- Rules: `branch data/ewg-2-station-count: claude/prereg-elevation-water-ewg-2-DRAFT.md (section 3)`, `claude/ideas-ledger.json`

### jan-apr-2024-replay: released

- What: Past model runs, January to April 2024 (ECMWF, GFS, GEM), reserved for the one any-snow score
- Where: R2 trials/any-snow-2024/pull/ (ECMWF, GFS, GEM at 28 resorts, 2024-02-03 to 05-01); the result and pinned gauge copies are beside it
- Held by: any-snow-2024. Why: Brian said yes on 2026-12-29 (about 11:26 New York) to freezing the any-snow check and then releasing winter 2023-24 to the elevation test. The runs can be scored honestly only once. Dates (run 52547657979): all three models from 2024-02-04, 02-05 and 02-06 at days 1, 2 and 3, no holes to 04-30. The gauges of that winter are no longer held.
- May still use it: Open again for training, fitting and trials. Not allowed: scoring the any-snow model on it again, or judging any height rule on January to April 2024, ever. Results on these dates are no longer independent for the any-snow model.
- Released when: Released 2026-12-29
- Rules: `claude/prereg-any-snow-2024-2026-12-29.md`, `scripts/trials/anysnow_2024.json`

### ewg-2-sealed-stations: PROPOSED, not in force

- What: Stations and low boards the ewg-2 draft seals for comparisons by height (lists are in the draft; not repeated here)
- Where: branch data/ewg-2-station-count: claude/prereg-elevation-water-ewg-2-DRAFT.md
- Held by: ewg-2. Why: The verdict needs places nobody has compared by height
- May still use it: Pooled and mid-station scores stay open. No comparison by height at a sealed place once it binds.
- Released when: The last look that uses them

### ewg-2-stage-a-winters: PROPOSED, not in force

- What: Winters 2004-05 to 2013-14, to be scored by height once
- Where: scripts/season/normals.json.gz (daily readings, committed); the rest not pulled
- Held by: ewg-2. Why: Never scored by height, as far as the draft knows
- May still use it: The app keeps using its long-term medians. No scoring by height.
- Released when: Stage A has been run, or ewg-2 is dropped

### issued-score-sample: held

- What: Our issued forecasts set against the paid benchmark, valid days from 2026-12-01
- Where: git history of public/ and R2 issued/ (sealed reports under issued/looks/)
- Held by: issued-score. Why: Two fixed looks; reading early spoils them
- May still use it: Collection and counts. No score, verdict or forecast value is printed. Exception, 2027-01-02, approved by Brian: the daily public scorecard (scripts/scorecard/build.py) may score and publish our own side of these days, 3-day snow at 15 and 30 cm included, and our water beside the public models. Nothing from the benchmark, and no difference from it, may stand beside it or be published anywhere in public until both looks are recorded.
- Released when: Both looks are recorded or the test is closed
- Rules: `scripts/issued/prereg.json`

### midpoint-forward-sample: held

- What: Forward days for the midpoint test
- Where: R2 issued/forward/ and the archive
- Held by: blend-ens-midpoint-forward. Why: One look on a fixed date
- May still use it: Counts only, by the weekly forward check. Exception, 2027-01-02, approved by Brian: the daily public scorecard (scripts/scorecard/build.py) may score and publish our issued forecast at leads 4-7 over all days, the public models beside it, and how often snow landed inside the public ensemble range with leads 6-9 pooled (leads 6-7 included). Never a score of the ensemble median at leads 4-7, the midpoint, the triggered days, or a split by the size of our call at those leads. The full list is in the amendment in forward-prereg.json.
- Released when: The look is recorded or the test is closed
- Rules: `scripts/issued/forward-prereg.json`

### wet-snow-forward: held

- What: Boards and stations frozen by id for the wet-snow test, new days
- Where: R2 archive (CoCoRaHS, SNOTEL, previous model runs)
- Held by: wet-snow. Why: Two looks, enforced in code
- May still use it: Collection and counts. No scoring outside the two looks. Exception, 2027-01-02, approved by Brian: the daily public scorecard (scripts/scorecard/build.py) may score and publish our issued water and the public models at the strict stations, leads 1-3 included: hit scores at 10 mm, the ratio of what we said to what fell over all days, and the newest day per resort. Never arm L, a comparison of the arms, a higher threshold, or a board.
- Released when: Both looks are recorded or the test is closed
- Rules: `claude/prereg-wet-snow-2026-12-28.md`

### northeast-forward: held

- What: Vermont and New York days 4-7 from 2026-12-31
- Where: R2 archive and git history of public/
- Held by: northeast-factors. Why: Two looks only
- May still use it: Collection and counts.
- Released when: Both looks are recorded or the test is closed
- Rules: `claude/prereg-northeast-factors-2026-12-23.md`

### ewg-1-set-f: held

- What: Winter 2026-27 on live NBM, the forward set of ewg-1
- Where: R2 archive; NBM grids have no live collector
- Held by: ewg-1-set-f. Why: Reserved look on 2027-05-01
- May still use it: Collection. ewg-2 binding cancels this hold by a dated amendment. Exception, 2027-01-02, approved by Brian: the daily public scorecard (scripts/scorecard/build.py) may score and publish NBM's water at mid-mountain stations, pooled by lead. Never by height, and never a low station against a high one.
- Released when: The look is recorded, or the test is dropped or cancelled
- Rules: `scripts/elevwater/ewg-1.json`, `claude/prereg-elevation-water-2026-12-28.md`

### wind-held-out-stations: held

- What: Ridge wind stations set aside because their positions fail the height check (ids are in the rule file)
- Where: not pulled
- Held by: wind-live-season. Why: Monarch Pass's position is still unconfirmed, and the rest failed or were left out by the past-winter rules. Marked released on 2026-12-29 when the past-winter test closed; held again the same day for the live-season test
- May still use it: Nothing: they are not pulled, loaded or counted
- Released when: When wind-live-season has its final verdicts
- Rules: `scripts/wind/prereg.json`, `scripts/wind/live-prereg.json`

### wind-live-2026-27-days: held

- What: Gust readings and station-point gust forecasts of 2026-11-01 or later at the 15 stations of the live wind test, and at any station within 2 km of one
- Where: R2 wind-obs; IEM and NOAA HRRR archive for what is not pulled yet
- Held by: wind-live-season. Why: Reading or counting them before the look would spoil the test
- May still use it: Collecting and saving them; checks that rows arrive (counts of rows, no values)
- Released when: The test has its final verdicts
- Rules: `scripts/wind/live-prereg.json`

## For forecasting to rule on (test or not; not watched)

- `scripts/diag/nbm_interior_zero.py`
- `scripts/diag/interior_models_coverage.py`
- `scripts/verify/snow_level_check.py`
- `scripts/model/ensmean.py`
