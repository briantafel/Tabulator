# Storm type (crest-level flow) — pre-registered test, 2026-11-30

**Question.** Does the 700 hPa flow regime predict snow events that the current models miss, especially at 10 mm liquid
(powder days)? Written and committed before anyone relates flow to forecast error. Nothing below may be changed after
outcome data is seen; a change needs a new dated spec and must be reported as such. Read-only, public data only.

## 1. Definitions (label version `st-1`)

**Source.** ERA5 (Earthmover Icechunk copy, s3://earthmover-icechunk-era5/icechunkV2, `pressure/temporal`, anonymous,
CC BY 4.0), nearest 0.25° cell to each resort's `latlon`, else `nws` point (same rule as era5_probe.py). Variables u, v, t
at 700 and 850 hPa. Winters 2020-21 to 2025-26, 1 Nov to 30 Apr.

**Which hours.** The four synoptic instants 00, 06, 12, 18 UTC that fall in the resort-local day [00:00, 24:00) in the
resort's `tz`. Any 24 h window holds exactly four. This is the `local_date` convention of pairs.parquet; SNOTEL/BC daily
gain is local midnight to midnight (build.py decides start/end alignment from data), so the label day and the truth day
are the same day. Four 6-hourly instants are used, not hourly ERA5, because the live forecast archive (upper_air.py) is
6-hourly: training and live labels are built the same way, by one function. A second variant `_12h` (00 and 12 UTC only)
is stored for live leads 6-7, where IFS HRES is 12-hourly after 156 h.

**Not precipitation-weighted.** A 24 h mean blurs a frontal wind shift, but precipitation weighting needs a precipitation
field that differs between ERA5 and each live model, adding a second source of label disagreement. Primary label = plain
mean. A precipitation-weighted variant (ERA5 `total_precipitation` over ±3 h of each instant) is stored and reported
descriptively only; it cannot rescue a failed gate.

**Per resort-day:** U, V = mean of the four u700, v700 (m/s); S = mean of the four instant speeds; steadiness
R = |(U, V)| / S; direction D = direction the mean wind blows FROM (0 = north).

| class | rule (applied in this order) |
|---|---|
| LIGHT | S < 7.5 m/s |
| SHIFT | R < 0.6 (wind turned through the day; usually a frontal passage) |
| SSW | 157.5 ≤ D < 247.5 |
| W | 247.5 ≤ D < 292.5 |
| NWN | D ≥ 292.5 or D < 22.5 |
| EAST | 22.5 ≤ D < 157.5 (upslope / easterly) |

Speed bin (stored, used as continuous S in stage 2): MOD 7.5 to 17.5, STRONG ≥ 17.5 m/s.
**Sectors are global, not per region.** Choosing a "favourable" sector per region would be tuning by eye on outcome
knowledge. Region-specific response (NW good for the Wasatch, poor for the Sierra) is learned by region × class terms
and, in stage 2, region × U and region × V (a learned upslope direction per region, a linear projection). Pure westerly
is its own class so the boundary does not sit on the most common direction.

**Warm / cold.** The brief asked for 850 hPa. 850 hPa (about 1.5 km) is below ground at almost every scored mid tier in
the interior West, where ERA5 values are extrapolated, so the split uses **T700** (mean of the four instants). Split
value per region = median T700 on SNOTEL wet days (obs ≥ 2.5 mm) in the `hist` winters 2020-21 to 2023-24, which are
never fit or judged in this test; a region with < 100 such days uses the all-region median. T850 is stored for later.
**Storm type** = class × thermal = 12 types. Missing instant (any of four absent) → label NaN, the row is dropped from
flow terms (never imputed as a class); > 1 % of resort-days missing fails the build.

**Minimum events and shrinkage.** A type keeps its own term only if it has ≥ 30 events at the threshold in the fit
winter (leads in the group, all regions); types below that are pooled into OTHER (deterministic, fit winter only). A
region × type term exists only with ≥ 15 events in that cell. Ridge penalties on raw 0/1 indicators: λ = 2 for type
terms, λ = 10 for region × type terms; the amount and region terms are unpenalised as in the baseline.

## 2. Stage 1 — does flow separate the misses at all?

Rows: exactly event_model.py's rows (strict mid-tier SNOTEL/BC liquid, Washington excluded, all three models present),
joined to `st-1` labels; folds A (fit 2024-25, judge 2025-26) and B (reverse). ERA5 covers 2025-26 in full; 2026-27 is
not used in stage 1. With two forecast winters, leave-one-winter-out is exactly folds A/B. Per threshold (2.5, 10 mm) ×
lead group (1-3, 4-7), all fitted on the fit winter only:

- **v1 test.** M0: logit P(obs ≥ t) = region intercept + region × log1p(blend-v1) + lead one-hot. M1 = M0 + type +
  region × type terms. (Fold B: v1's factors were fit on 2024-25, so v1 is in-sample there; M0 refits around it.)
- **Residual test (decides).** M0r: logit P = a + b · logit(p), p = event_model.py method 2 fit on the fit winter
  (in-sample on the fit winter, out-of-sample on the judged one; no judged-winter outcome is used anywhere). M1r = M0r +
  the same flow terms.
- **Metric.** Log-loss skill LS = 1 − LL(M1)/LL(M0) on the judged winter, 90% weekly-block bootstrap (1000 draws,
  seed 20261130, compare()-style week indices).
- **Placebo.** Re-run with each resort's labels shifted by k weeks, k ∈ {±2 … ±8} (14 shifts), cyclic within the
  Nov-Apr season: keeps the label climatology and autocorrelation, breaks the day match.

**Separates** at threshold t if, at leads 1-3, in BOTH folds: residual-test LS ≥ +0.010, its 90% range wholly above 0,
and LS above all 14 placebo values. Reported but not deciding: the v1 test; POD / FAR / bias of v1 by type and by
region × type with event counts; the precipitation-weighted variant.

**INSUFFICIENT** (not a fail; wait for 2026-27 to finish and re-run this spec unchanged with three winters) if, at
10 mm leads 1-3, either winter has < 150 events or < 12 weekly blocks containing an event.

**STOP rule.** If the residual test does not separate at either threshold, stop: write a state doc, shelve storm type,
no stage 2, and no re-run with other sectors, hours, splits or the weighted variant. If it separates at 2.5 mm only,
stage 2 may run but the 10 mm answer is recorded now as "no evidence". If the v1 test separates and the residual test
does not, the event model already carries the flow information (temperature, neighbour days, region × amount); also STOP.

## 3. Stage 2 — flow features in the event model (only if stage 1 separates)

Added to event_model.features (nothing else changes; the no-flow run must reproduce event_model.py at commit 9d7d301 exactly on the same snapshot):
U, V, S, R, T700 minus region split; region × U, region × V; U × log_mean, V × log_mean (flow × amount); the stage-1
type one-hots after OTHER pooling; `exposure_upslope` = 0 placeholder (filled only by a later, separately registered
terrain spec). Missing flow → standardised value 0 plus a `miss_flow` flag. Standardised, λ = 1, same p* cuts and
shrinkage. **Comparator: method 2 without flow** on the same rows; blend-v1 is also reported.

**Forecast-time flow.** Training uses ERA5 (analysed flow). Judging must not: on the judged day ERA5 is the answer key.
- Step 0 probe (before stage 2): does Open-Meteo Previous Runs serve `wind_speed_700hPa_previous_dayN` /
  `wind_direction_700hPa_previous_dayN` / `temperature_700hPa_previous_dayN` for ecmwf_ifs025, gfs_seamless, gem_seamless
  back to 2024-11? (Unreachable from the design sandbox; probe from Actions.) If yes, folds A/B are judged on the
  three-model mean U, V, T at the row's lead: version **F**, gated.
- If not, version **D**: ERA5 judged labels degraded by the measured live error (U, V get Gaussian noise with the per
  lead-day, per-region RMSE from the agreement step; 20 draws, mean result). Gated, and reported as optimistic: forecast
  flow errors are largest exactly when a trough is misplaced, i.e. on the misses, and D cannot show that.
- Version **P** (perfect-prog ERA5) is printed as an upper bound, never gated.
- Fold L (fit 2024-26, judge 2026-27) uses real archived flow: upper-air `ifs-hres` 00z run of UTC date
  `local_date − lead` (`wspd/wdir/t_700hpa`), four instants (`_12h` at leads 6-7).

**Agreement step (Nov 2026).** Reference = ERA5 if the Icechunk copy has been extended past 2026-11-11 (check
`t_last`); else the HRES 00z/12z analysis-time and +6 h instants as an analysis proxy (ERA5 is IFS-based). Per lead 1-7:
class agreement, Cohen's κ, the 6 × 6 confusion matrix, thermal agreement, RMSE of U and V; on all resort-days and on
days the blend forecasts ≥ 2.5 mm. Flow-only: no snow outcome is used.

**Gate (pre-registered; event_model.py style).** At leads 1-3 in BOTH folds A and B, on version F (else D):
- CSI difference vs no-flow ≥ −0.005 at 2.5 and 10 mm; frequency bias of the new calls ≤ 1.5;
- Brier skill vs climatology: 90% range wholly above 0 at both thresholds; Brier skill vs the no-flow model: point
  ≥ 0 at both thresholds;
- leads 4-7: CSI difference ≥ −0.010 at both thresholds;
- fold L leads 1-3: 90% range not wholly below 0 at either threshold.
Then the label: **PASS-10** if at 10 mm (both folds) the CSI difference's 90% range is wholly above 0, the Brier skill
vs no-flow range is wholly above 0, and the matched-rate diff (no-flow model cut to the same call count) is > 0.
**PASS-2.5** if that holds at 2.5 mm only (state plainly: does not answer the powder question). Otherwise FAIL.
The 10 mm row is printed in full whatever the verdict. A PASS is a candidate for a switch, not a ship: verifier agent
and Brian decide.

## 4. Build plan (for a Sonnet builder)

1. `scripts/archive/era5_flow.py` — reads ERA5 as era5_probe.py does; writes
   `era5/flow/instants/winter=YYYY.parquet` (resort_id, valid_time UTC, u700, v700, t700, u850, v850, t850,
   cell_lat, cell_lon, source `era5-earthmover`, parser_version) and `era5/flow/daily/st-1.parquet` (resort_id,
   local_date, n_inst, U, V, S, R, D, cls, speed_bin, t700, t850, thermal_split_c, thermal, storm_type, the `_12h` and
   `_pw` variants, label_version). Prints label frequencies only. Fails loud on n_inst ≠ 4 above 1 %, a cell > 0.2° away,
   or speeds outside 0-120 m/s.
2. `scripts/model/storm_type.py` — `label_day()` (the single labelling function, used for ERA5 and live), subcommands
   `stage1`, `agree`, `probe-forecast-flow`, `stage2`; writes `storm-type-report.json` with provenance (sha256 of pairs,
   blend.json and st-1.parquet; `EXPECT_PAIRS_SHA`, `EXPECT_FLOW_SHA` refuse other inputs; this spec's commit hash).
   Stage 2 reuses event_model.py through an optional `extra_cols` argument (default None = current behaviour).
3. `scripts/model/test_storm_type.py` (synthetic, runs before any real data in the workflow): label unit tests (boundary
   directions 22.5/157.5/247.5/292.5, LIGHT before SHIFT, a DST day still has four instants, a missing instant gives
   NaN); **signal case** (Utah events doubled in NWN flow, forecasts blind to it) must separate in stage 1 and PASS-10
   in stage 2; **noise control** (labels independent of outcomes) must NOT separate and must FAIL stage 2;
   **already-known control** (forecasts include the flow effect) must fail the residual test; placebo shifts must
   not separate on the signal case; the no-flow stage-2 run must equal event_model.py's output.
4. `.github/workflows/storm-type.yml` — manual dispatch only, inputs `step` (flow | stage1 | agree | probe | stage2),
   `pairs_key`, `expect_sha`, `flow_expect_sha`. Snapshot copy exactly as event-model.yml
   (`storm-type/snapshots/…-<sha16>.parquet`), `aws configure set default.s3.multipart_threshold 4GB` before every R2
   upload, pipefail, report as artifact. New, manual and read-only; no change to any scheduled workflow (ops agent
   reviews).
5. Order: flow build → tests → stage 1 once on a kept snapshot → verdict posted → probe + agreement → stage 2 once.

## 5. Honest expectation

My prior: the v1 test separates at 2.5 mm (0.25° global models smooth the terrain, so orographic enhancement in
favoured flow is a real, known residual). The residual test is harder: the event model already has region × amount and
model temperature, and temperature is a fair proxy for warm SW versus cold NW storms. At 10 mm I expect INSUFFICIENT or
no separation more likely than not (roughly 60 %): two winters hold perhaps a few dozen independent storms per region,
and 12 types × ~10 regions spreads them thin. A PASS-10 I would put near 15 %.
- **STOP / FAIL:** storm type is not where the 10 mm misses come from at this resolution; better bets are finer
  models (HRRR, NBM, regional) and per-mountain terrain exposure.
- **Stage 1 passes, stage 2 FAILs on F/D but P passes:** the signal is real but forecast flow at lead is too wrong to
  use; revisit only with ensemble flow (probability of each type).
- **PASS-2.5:** better "will it snow" calls, not powder calls.
- **PASS-10:** first public-data gain at 10 mm; still needs fold L to grow before a switch.
