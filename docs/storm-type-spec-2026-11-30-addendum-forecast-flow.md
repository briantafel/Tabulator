# Storm type — addendum F: judge on the flow that was forecast (stage 1F), 2026-12-01

**Status.** Pre-registered. Committed and pushed before any forecast-flow data is pulled, labelled or scored. Parent spec:
docs/storm-type-spec-2026-11-30.md (commit 6ba9f69), label version `st-1`. Everything in the parent spec stays as written
except the numbered changes C1-C5 below, each with its reason. A later change needs a new dated addendum, reported as such.

**Why.** Stage 1 (run 46502121724) labelled each day with ERA5, the flow that actually happened, and the residual test
separated at 10 mm (LS +0.016 fold A, +0.019 fold B, above all 14 placebos), not at 2.5 mm. Gains at leads 4-7 were larger
(+0.047 / +0.054). With an ERA5 label the label is the same at every lead, so a gain that grows with lead is what hindsight
looks like: the label knows where the trough really went, which is exactly what a long-lead amount forecast got wrong. The
open-data probe (runs 46552225655, 46552235311) found the flow ECMWF IFS HRES actually forecast, 00z and 12z, with no
gaps from 2024-11-01 to 2026-04-30. Stage 1F asks the only question that matters for the app: does the forecast flow,
known at issue time, still separate the 10 mm misses?

## 1. Which forecast labels judge each row (C1)

A pairs.parquet row is (resort, local day L, lead N = 1-7). Its amount comes from Open-Meteo Previous Runs
`previous_dayN`: hour V comes from the newest run issued at least 24N h before V, i.e. init = floor6(V − 24N h)
(scripts/verify/build.py; proven for GFS and GEM, assumed for ECMWF). So the day's amount is a mosaic of runs, the
oldest being floor6(day_start − 24N h), where day_start = local midnight of L in UTC.

**Rule.** The flow label for row (resort, L, N) comes from ONE HRES run: the newest 00z or 12z run with
init ≤ floor6(day_start − 24N h). It is never newer than any run in the amount's mosaic, so it uses no information the
amount forecast did not have. Instants: `storm_type.grid_instants()` unchanged (the four 00/06/12/18 UTC instants in the
24 h from local midnight; a DST day still has exactly four). Step = instant − init. Labelled with `storm_type.label_day()`
unchanged. Label version `st-1f` (same function, forecast source).

Consequences, worked out in advance: for every North American time zone (UTC−3 to −8, with or without DST) the rule picks
the **00z run of UTC date L − N**, which is also what parent spec fold L says, and the steps are 24N+6 … 24N+30, so
**steps 30-198 h**. 12z runs are picked only for European and Japanese resorts, which have no truth in event_model's rows.
The flow run is 6-30 h older than the amount runs it is compared with (mean run age at day start about 24N+7 h vs 24N−10 h
for the amounts). This handicaps flow; it is the right side to err on, and it is stated in the report.

**Fallbacks (flagged, counted, never newer).** (a) Chosen run missing → the next-older 00z/12z run (12 h older), flag
`run_fallback`. (b) One of the four instants missing → the `_12h` label from the 00 and 12 UTC instants of the same run,
flag `label_12h`. (c) Otherwise NaN and the row is dropped (never imputed as a class). HRES open data is 6-hourly to
360 h, so the parent spec's planned use of `_12h` for leads 6-7 no longer applies: all leads use four instants (C1 note).
More than 1 % of in-season rows unlabelled stops the run (as st-1); fallbacks above 2 % of rows print a loud warning.

## 2. What trains and what judges (C2, C3)

**C2. Both folds train and judge on `st-1f` labels at the row's own lead** (model-output statistics, not perfect prog).
Reason: a live model will see forecast flow; terms fit on ERA5 learn how analysed flow relates to misses and are then fed
noisier inputs. Training on forecast labels makes the fit match what it will be judged on and live-use on. Perfect-prog
(fit ERA5, judge forecast) is printed as one reported line, not deciding.

**C3. Thermal split: keep the ERA5 value already in st-1.parquet (`thermal_split_c`), unchanged.** It was computed on
SNOTEL wet days of 2020-21 to 2023-24, which are never fit or judged. Recomputing it on forecast T700 is impossible for
those winters (the HRES pull starts 2024-10) and would otherwise use the fit or judged winters. IFS T700 bias is a few
tenths of a degree, small beside the spread of wet-day T700; whatever bias exists is what live use will see. Reported:
mean forecast − ERA5 T700 by lead and the thermal agreement rate.

**C4. Counting and placebo with lead-varying labels.** In st-1 a resort-day had one label at all leads; now leads 1-3
may disagree. Minimum-events rules (30 per type, 15 per region × type) count a distinct resort-day once per type it
carries at any lead in the group, on the fit winter only. Placebo: each (resort, lead) label series is shifted by k weeks,
k ∈ ±2…±8, cyclic inside the season. Both reduce exactly to st-1 when labels do not vary by lead (tested, §6).

**C5. Stage 2, if ever reached, inherits C1-C3**: version F = HRES at the row's lead (Open-Meteo Previous Runs does not
serve 700 hPa, so the parent's three-model mean is not available); training also on HRES labels; version D is dropped
(real forecasts replace simulated ones); P stays an upper bound, never gated.

## 3. Decision rule

**Stage 1F** = parent stage 2 residual test, unchanged in every other way: same event_model rows, same method-2 p fit on
the fit winter, same terms, penalties, bootstrap (1000 weekly blocks, seed 20261130), same 14 placebos. Folds A and B,
thresholds 2.5 and 10 mm, lead groups 1-3 and 4-7 reported separately. **Row set**: rows with both an `st-1` and an
`st-1f` label; the same rows serve every comparison in §4.

**PASS-F** if at **10 mm, leads 1-3, in BOTH folds**: residual LS ≥ +0.010, its 90 % range wholly above 0, and LS above
all 14 placebo values. Otherwise **FAIL-F**.
**INSUFFICIENT** (not a fail; re-run unchanged when 2026-27 ends): at 10 mm leads 1-3 either winter has < 150 distinct
event resort-days or < 12 weekly blocks with an event, counted on the 1F row set. Pull failure is not a verdict: it is
NO DATA and the run is repeated after the fault is fixed.
**STOP.** FAIL-F ends storm type: state doc, no stage 2, no re-run with other sectors, hours, splits, weighting, runs
(06z/18z, ensembles), sources or label variants. Stage 1's ERA5 result is then recorded as "real in analysed flow, not
usable from a forecast".
**Reported, not deciding:** leads 4-7; 2.5 mm (stage 1 did not separate there; a 1F gain at 2.5 mm cannot open stage 2);
the v1 test; the perfect-prog line; fallback-only rows.

## 4. Agreement and hindsight decomposition (reported, never gated)

Run first, flow only (`agree`), on the same row set: per lead 1-7 and per region, HRES class vs ERA5 class for the same
resort-day: agreement rate, Cohen's κ, 6 × 6 confusion matrix, thermal agreement, RMSE of U and V, mean speed error, and
mean absolute direction error (circular, only where both S ≥ 7.5 m/s). On all rows, on rows the blend forecasts ≥ 2.5 mm,
and on rows observed ≥ 10 mm (the misses are where flow error matters most).
**Decomposition** (inside `stage1f`): same rows, same folds, same code, LS with `st-1` labels vs LS with `st-1f` labels,
per threshold × lead group; hindsight share = 1 − LS_F / LS_ERA5 when LS_ERA5 > 0. Regression check: the `st-1` path on
the full stage-1 rows must reproduce run 46502121724's numbers exactly, or the run stops.

## 5. Second source: GFS 0.25 (robustness only)

Only if ECMWF gives PASS-F. Same rule (00z of L − N, same steps; GFS 6-hourly runs are not used, to stay like for like),
s3://noaa-gfs-bdp-pds 700 mb u, v, t, hgt. Reported as consistent if GFS LS at 10 mm leads 1-3 is > 0 in both folds.
It cannot grant, revoke or rescue anything; an inconsistent GFS result is a written caveat carried into stage 2.
**If ECMWF is FAIL-F or INSUFFICIENT, GFS is not pulled.** The GFS steps are not built until PASS-F is posted.

## 6. Build plan (for a Sonnet builder)

Commit order: (1) this addendum; (2) a separate earlier commit adding `!` exclusions to verify.yml's push paths for any
new file under scripts/model/ (put new code in scripts/archive/ where possible; scripts/model/storm_type.py and
test_storm_type.py are already excluded); (3) code and tests; (4) workflow steps.
1. `scripts/archive/hres_flow.py <work> --winter 2024|2025 [--upload]`. Inits: 00z, 25 Oct w to 29 Apr w+1 (≈187 runs);
   steps 30, 36, … 198 h (29); 12z of the previous day fetched only for a missing 00z run. Source: Google Cloud mirror
   `https://storage.googleapis.com/ecmwf-open-data/{YYYYMMDD}/00z/ifs/0p25/oper/{YYYYMMDD}000000-{step}h-oper-fc.grib2`;
   read the `.index` (JSON lines), byte-range GET the four 700 hPa messages u, v, t, gh (gh unused here; pulled once so a
   later stage does not need a second pass). Do NOT use the AWS copy. 8 threads, 5 retries with exponential backoff and
   jitter. Check every message's keys (shortName, level 700, isobaricInhPa, dataDate/dataTime = init, step), grid 1440 ×
   721 from 90 N, cells identical to the ERA5 cells in era5/flow/instants, speed 0-120 m/s, T700 −50..30 °C, gh700
   2000-3600 m. Loud failure (exit non-zero, nothing uploaded) if > 0.5 % of expected (run, step, variable) messages are
   missing after fallback. Volume ≈ 0.63 MB × 29 × 4 × 187 ≈ 13.7 GB per winter (≈ 27 GB total). Budget: about 45 min
   per winter (requests ~15 min, eccodes decode on 4 processes ~20 min); job timeout 180 min; one job per winter.
   Writes `forecast-flow/ifs-hres/instants/winter=YYYY.parquet`: issue_date, cycle, init_utc, step_h, valid_utc,
   resort_id, u700, v700, t700 (°C), gh700 (m), cell_lat, cell_lon, source `ecmwf-ifs-oper-gcs`, parser_version.
2. Labels `forecast-flow/ifs-hres/daily/st-1f.parquet` (built by the same script after both winters): resort_id,
   local_date, lead, init_utc, run_fallback, label_12h, n_inst, U, V, S, R, D, cls, speed_bin, t700, thermal_split_c (from
   st-1), thermal, storm_type, the `_12h` columns, label_version `st-1f`. One function `flow_run_for(day_start_utc, lead)`
   picks the run, used by builder, tests and any future live labeller.
3. `storm_type.py`: `stage1 … --flow-source hres <st-1f.parquet>` (labels keyed by resort, day, lead; C2-C4; decomposition;
   writes storm-type-report-1f.json) and `agree <st-1.parquet> <st-1f.parquet> <pairs> <outDir>`. Default behaviour
   (no flag) unchanged.
4. Synthetic tests, run before any real data: run-picker unit tests (every resort tz, leads 1-7, DST days 2025-03-09 and
   2025-11-02, init ≤ floor6(day_start − 24N), steps in 30-198 for American tz); forecast labels = truth labels must give
   numbers identical to stage 1; signal case with forecast u, v = truth + Gaussian noise (sd 2 + 1.5·lead m/s) must keep LS
   > 0 but smaller than with truth labels and smaller at 4-7 than 1-3; **noise control must FAIL**; **hindsight trap**
   (ERA5 labels carry the outcome, forecast labels independent of it) must separate in stage 1 and FAIL stage 1F.
5. Provenance: sha256 of pairs (the stage-1 snapshot of run 46502121724), blend.json, st-1.parquet and st-1f.parquet in the
   report; EXPECT_PAIRS_SHA, EXPECT_FLOW_SHA and a new EXPECT_FLOWF_SHA refuse other inputs; snapshots kept as
   `storm-type/snapshots/st1f-<sha16>.parquet`; this addendum's commit hash in the report.
6. storm-type.yml (manual dispatch only): steps `hres-flow` (input winter), `agree-f`, `stage1f`; `pip install eccodes`;
   `aws configure set default.s3.multipart_threshold 4GB` before every R2 upload (single PUT); `shell: bash` (pipefail);
   reports as artifacts. No scheduled workflow touched; the ops agent reviews. Order: tests → hres-flow 2024 →
   hres-flow 2025 → agree-f → stage1f once → verdict posted → GFS only after PASS-F.

## 7. Licence

ECMWF open data is expected to be CC BY 4.0. Not a blocker for this internal test. Before anything derived from it ships
in the app, check: the licence named on ECMWF's open-data terms page for the IFS 0.25 oper stream; that the Google Cloud
mirror carries the same terms (no extra mirror terms); whether derived products need an "ECMWF is not responsible"
disclaimer; and the required attribution wording, expected to be close to: "Contains modified ECMWF open data, licensed
under CC BY 4.0. ECMWF does not accept any liability whatsoever for any error or omission in the data, their availability,
or for any loss or damage arising from their use." GFS (if used) is US public domain; NOAA credit is courtesy.

## 8. Honest expectations

The 10 mm margin over the bar is thin (+0.016 / +0.019 vs 0.010), the 4-7 pattern says part of stage 1 was hindsight,
the flow run is older than the amounts (C1), and HRES amounts and HRES flow share their errors.
- **PASS-F at 10 mm, leads 1-3: about 25 %.** Next: GFS robustness, then stage 2 on version F. First real powder-day
  signal from public data; still needs fold L to grow before a switch.
- **Gain only at leads 4-7 (1-3 below the bar): about 10 %.** FAIL-F under the rule. Recorded; no stage 2. Trip planning
  lives at 1-3, and a 4-7-only gain from a single model is the likeliest place for noise.
- **Nothing (both groups below the bar or under placebos): about 65 %.** STOP storm type. Next: per-mountain terrain
  exposure (claude/plan-terrain-features-2026-11-29.md) and finer models, which attack the same orographic residual
  without needing the flow forecast to be right.
A FAIL-F narrowly below the bar is weak evidence of absence: two winters cannot resolve an effect near 0.01. It still
stops this line; it does not stop the terrain work, which carries the same physics.
