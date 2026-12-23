# Per-mountain amounts from neighbour groups: pre-registered test, 2026-12-01

**Status.** Pre-registered. Committed and pushed before any resort-vs-neighbour number is computed. Nothing below may be
changed after outcome data is seen; a change needs a new dated addendum, reported as such. Read-only, public data only,
plain arithmetic. Group table version `ng-1`.

**Question (Brian's idea).** Should a mountain's amount correction be built from its position in the range and its own
record, borrowing from neighbours in the same position (Crested Butte from other edge peaks, not from Aspen), rather than
from physical features? **The claim tested is amounts per mountain.** Prior evidence (resort_signal.py, run 46332499715)
says hit rate will not move: a free shrunk per-resort multiplier cut median per-resort volume error 0.214 -> 0.159 and
0.142 -> 0.088, while CSI at 2.5 and 10 mm moved by at most +0.003 with ranges including 0. Those two winters have been
seen; this test is new only in (1) the neighbour prior versus a free per-resort factor and (2) whether a group predicts a
mountain it has never seen.

**Not reopened.** Groups are static geography fixed below. No flow direction, crest-level wind, ERA5 or storm-type label
enters anywhere (storm type is closed: addendum F, run 46645590396 = FAIL-F).

## 1. Neighbour groups (`ng-1`, fixed here, never tuned)

**Rule.** There is no physical range field in resorts.json; src/data/resort-meta.json has `range`/`subrange` (search
labels, too coarse: Colorado, Wyoming and Montana are all "Rockies"). Groups are therefore written out by hand from
coordinates and named ranges, by **position** relative to the main storm track: *edge* = first high barrier the storms
reach; *lee/interior* = behind a higher barrier; *isolated* = stands apart. No DEM is used for grouping. Groups nest
inside blend-v1 regions so the hierarchy is resort -> group -> region (blend-v1) -> pooled (blend-v1).

| group | position | members |
|---|---|---|
| CA-W | California, on or west of the Sierra crest (edge) | sugar-bowl, palisades, kirkwood, sierra-at-tahoe |
| CA-L | California, Tahoe basin / Carson Range (lee) | homewood, northstar, heavenly |
| CA-M | California, Mammoth gap (isolated) | mammoth |
| CO-E | Colorado, first barrier to W/SW/NW flow (edge) | crested-butte, telluride, wolf-creek, steamboat |
| CO-I | Colorado, behind the Elks/Gore, Divide (interior) | aspen-highlands, vail, breckenridge, arapahoe-basin |
| UT-F | Utah, west-facing high Wasatch (edge) | alta, snowbird, brighton, solitude, snowbasin |
| UT-B | Utah, east of the front crest (lee) | park-city, powder-mountain |
| WY-W | Wyoming, Teton west side (edge) | grand-targhee |
| WY-E | Wyoming, Teton east face (lee) | jackson-hole |
| CAN-C | Canada, Coast Mountains (maritime edge) | whistler, cypress |
| CAN-W | Canada, Columbia/Rockies wet edge | revelstoke, whitewater, red-mountain, fernie |
| CAN-P | Canada, Purcells, Trench side (lee) | kicking-horse, panorama, kimberley |
| CAN-O | Canada, Okanagan/Shuswap plateau (interior) | big-white, silverstar, sun-peaks |
| CAN-R | Canada, Rockies Divide (continental lee) | lake-louise, sunshine, norquay, marmot |
| CAN-E | Canada, east (no truth) | tremblant, mont-sainte-anne, le-massif, blue-mountain |
| VT-G | Vermont, Green Mountains (no truth) | jay-peak, stowe, killington, stratton, sugarbush, smugglers-notch, mount-snow, pico |

Single-resort regions (sun-valley, big-sky, mt-rose, taos, mt-bachelor, whiteface, gore, whitefish, ski-santa-fe, mt-hood-meadows, timberline, mt-hood-skibowl, june-mountain, bear-valley): no group. Their relative factor
against their own region is exactly 1 by construction (resort = region), so they carry no information and are excluded
from scoring and from every group estimate. Washington (mt-baker, crystal, stevens-pass) stays excluded as in all prior
work. That is all 65 non-archive resorts in resorts.json; the 51 archive-only resorts outside North America have no truth
and are out of scope.

**Station units (shared truth counted once).** The unit of estimation and scoring is the truth station (`station_id` in
pairs.parquet), never the resort. Resorts sharing a station (Alta and Snowbird; any others found) form one unit: per
(date, lead) the obs is taken once and the forecast is the mean of the member resorts' blend amounts; wet days are
counted once; leave-one-out removes the whole unit; medians count it once. More than one station_id per resort in the
snapshot stops the run.

**Active group.** A group is active in a fit if it has at least 2 scored units, each with at least 15 wet days (the
MIN_WET of resort_signal.py). An inactive group gives f_g = 1, so its members shrink straight to the region.

**Resorts without strict pairs** (roughly half of the 57, including all eastern ones) cannot be scored. They only
receive a correction: f_g of their group if the group is active, else 1. They receive it in the app only after PASS-PRIOR
(section 5). Note found while writing this: blend-v1's single "Canada" region applies a factor fitted on BC stations to
Quebec and Ontario resorts. That is outside this test; flagged for a separate fix.

## 2. Estimator (arm c)

Fit separately for lead groups 1-3 and 4-7 (leads pooled inside each). On fit rows, for unit u in region R, group g:
- wet days n_u = distinct local dates with obs >= 1.0 mm; n_g = sum of n_u over the group's units (station-days).
- rho_R = sum obs / sum blend over R's units; x_u = (sum obs_u / sum blend_u) / rho_R; x_g = (sum obs over g's units /
  sum blend over g's units) / rho_R (volume-weighted).
- Group toward region: log f_g = w_g log x_g, w_g = n_g / (n_g + 40). (40 = blend-v1's SHRINK_DAYS, the house value; a
  3-unit group with ~150 station wet days gets w_g = 0.79; shared storms make station-days worth less than they look,
  so this is not over-generous.)
- Resort toward group: log f_u = w_u log x_u + (1 - w_u) log f_g, w_u = n_u / (n_u + 20). At 30-70 wet days per winter
  w_u is 0.60-0.78 (one winter) and 0.75-0.88 (two). K = 20 sits between the prior arms' 10 and 40; the prior cross-winter
  Pearson +0.77 at ~50 wet days implies K about 15, so 20 is slightly conservative. Not tuned on results.
- Clamp f_u to [0.5, 2.0] (same clamp as every other arm, so arms differ only in the prior).
- Applied: amount = blend-v1 amount x f_u for every resort in unit u, rows of that lead group.

Shrinkage is in log space. With every group forced inactive, arm c equals arm b20 exactly (a test checks this).

## 3. Arms, all on identical rows

Rows: resort_signal.py's filter (open-meteo-previous-runs, liquid, strict, mid tier, leads 1-7, obs and amount present,
Washington excluded; blend over the models present with weights re-normalised, never a missing model as zero), collapsed
to station units, single-resort regions removed. Input: snapshot `storm-type/snapshots/pairs-bf3cfa139bf76afc.parquet`,
sha256 `bf3cfa139bf76afc78286b4a47581416b52e647bab6f1205fa1fa9cc44445c3a`, and public/blend.json at the run commit.

- **a** blend-v1, region only (baseline, f = 1).
- **b10, b40** free shrunk per-resort factor exactly as resort_signal.py (toward 1, linear, leads 1-7 pooled): the prior
  result, reported for continuity. Must reproduce resort_signal.py on the same snapshot or the run stops.
- **b20** free per-resort, log space, K = 20, per lead group: arm c with f_g = 1. **The matched comparator that decides.**
- **c** neighbour shrinkage (section 2).
- **d** physical-features fallback prior for units with fewer than N = 15 wet days in the fit data: f_g replaced by
  exp(ridge fit, lambda = 1, of log x_u on the DEM features of the scored units). **Not run:** no DEM feature table exists
  in the repo or archive (claude/plan-terrain-features-2026-11-29.md is a plan). Runs only under a later addendum that
  names the table, its sha256 and its columns.
- **Storm-size or temperature conditioning: OUT of scope for this run.** A tercile split leaves about 10-25 wet days per
  unit per cell, below what one factor needs, and the main question is not answered yet. If PASS-AMOUNT, a later addendum
  may register f by forecast blend-amount tercile (cut points from the fit winter, pooled over units).

## 4. Validation

- **Folds A** (fit 2024-25, judge 2025-26) and **B** (reverse). In fold B, blend-v1 is in-sample (fit on 2024-25), which
  flatters arm a: the bar is harder, not easier.
- **Leave-one-resort-out (LORO)**, inside folds A and B: for each unit in an active group with at least 3 scored units,
  refit rho_R, x_g, n_g without it and give it f_g(-u) (no own record). Comparators: a (f = 1) and a **wrong-group
  placebo** (the shrunk factor of the other active group(s) in the same region, volume-weighted). This is the direct test
  of "Crested Butte should borrow from edge peaks, not from Aspen".
- **Fold L** (fit both winters, judge 2026-27 so far): reported, never deciding (a few weeks). The spec is re-run
  unchanged after 30 April 2027 as the confirmation on data nobody has seen.

## 5. Metrics and gate

Bootstrap: paired weekly blocks of the judged winter, 1000 draws, seed 20261201, as resort_signal.py; for LORO also a
paired bootstrap over held-out units (the binding sample). Per lead group 1-3 and 4-7:
- **P1 (primary)** volume error = median over units (judged obs sum > 20 mm) of |log(sum amount / sum obs)|.
- **P2** share of units with judged ratio within [1/1.2, 1.2]; **calibration slope** of log(obs/blend-v1) on log f across
  units (1 = calibrated, 0 = no signal).
- **Hit rate** CSI, POD, FAR, frequency bias at 2.5 and 10 mm on unit-day-lead rows, against a.

**PASS-AMOUNT** (scored mountains) needs all of, in both folds A and B:
1. c minus a, P1: leads 1-3 90% range wholly below 0; leads 4-7 point below 0.
2. c minus b20, P1, both lead groups: point <= +0.005 and 90% range not wholly above 0.
3. Guards: P2 of c >= P2 of a at leads 1-3; calibration slope point > 0; frequency bias of c <= 1.5 at leads 1-3, both
   thresholds; jackknife leaving out each region keeps c minus a (P1, leads 1-3) below 0 every time.

**PASS-PRIOR** (unscored mountains may receive f_g) needs, in folds A and B, LORO c minus a on P1 with the unit-bootstrap
range wholly below 0, at least 60 % of held-out units improved, and c better than the wrong-group placebo (point).
**INSUFFICIENT** (not FAIL) if fewer than 4 active groups or fewer than 10 LORO-eligible units in either fold. If fewer
than 3 active groups exist at all, arm c is nearly b20 and the run stops after the census.

**Hit-rate verdict (separate, does not affect PASS-AMOUNT).** NON-INFERIOR if in folds A and B, c minus a CSI >= -0.005 at
leads 1-3 (>= -0.010 at 4-7) at both thresholds, and no 90% range wholly below 0. Any gain is descriptive only.

Always reported: the number of resorts whose f_u moved more than 10 % from their group (|log(f_u / f_g)| > log 1.1) and
from their region; every unit's f with n_u; block, row and event counts behind each range; Crested Butte, Aspen
Highlands, Alta/Snowbird printed by name. A PASS is a candidate for a switch, not a ship: verifier agent and Brian decide.

## 6. Build plan (Sonnet builder; Opus verifier)

1. **First, separate commit (ops agent, or builder with ops sign-off):** add to verify.yml's push `paths`
   `!scripts/model/neighbour_shrink.py`, `!scripts/model/test_neighbour_shrink.py`, `!scripts/model/neighbour_groups.json`.
2. `scripts/model/neighbour_groups.json`: the table above (`version: ng-1`) plus the single-resort and Washington lists.
3. `scripts/model/neighbour_shrink.py <pairs> <blend.json> <groups.json> <outDir>`, subcommands `census` and `run`.
   `census` prints only resort -> station -> unit -> group, wet-day counts and which groups are active (no obs or amount
   sums, no scores). `run` writes neighbour-report.json with provenance (sha256 of pairs, blend.json, groups json; this
   spec's commit). `EXPECT_PAIRS_SHA` refuses other input. Fails loud on: a pairs resort missing from the groups file, a
   groups member missing from resorts.json, more than one station per resort, b10/b40 not reproducing resort_signal.py.
4. `scripts/model/test_neighbour_shrink.py` (synthetic, runs first in the workflow): **planted group effect** (group
   factors 0.7 / 1.0 / 1.4, resort scatter sd 0.05) must PASS-AMOUNT and PASS-PRIOR; **pure noise** must fail both;
   **wrong groups** (resort factors unrelated to groups) must fail PASS-PRIOR; **shared-station trap** (one station
   copied as three resorts) must give exactly the unit count and P1 of the undeduplicated world; **nesting** (all groups
   inactive) c == b20 exactly; **missing data** (a resort with dropped days) drops rows, never zeros; groups json equals
   this spec's table (parsed from this file).
5. `.github/workflows/neighbour-shrink.yml`: workflow_dispatch only; inputs `step` (census | run), `pairs_key` (default
   the snapshot above), `expect_sha` (default its sha256); snapshot keep step, `multipart_threshold 4GB`, pipefail and
   artifact upload exactly as event-model.yml. No scheduled workflow touched.
6. Order: exclusions commit -> code + tests -> census (posted) -> run once -> verdict in a state doc -> verifier.

## 7. Honest expectations

- **PASS-AMOUNT: about 65 %.** Mostly because per-resort factors already worked; c should land within about 0.005 of b20
  in folds A/B, since at 50 wet days the resort's own record dominates. c beating b20 by more than 0.01: about 20 %.
- **PASS-PRIOR: about 30 %; INSUFFICIENT about 35 %.** Few groups will have 3 or more scored units after shared stations
  and missing BC pairs are counted; the census decides whether this part can run at all.
- **Hit rate: NON-INFERIOR about 85 %; any CSI range wholly above 0 about 10 %.** A multiplier of +/-20 % only flips
  days near a threshold.

What it means for the app:
- PASS-AMOUNT and PASS-PRIOR: per-mountain amounts behind a switch (Settings toggle plus a flags.json entry); scored
  mountains get f_u, unscored mountains in active groups get f_g.
- PASS-AMOUNT only, c not better than b20: ship the simpler b20 behind the switch for scored mountains only; the group
  table is not worth maintaining. Unscored mountains stay at region.
- FAIL: no per-mountain amounts; region only. Physical-terrain features then lose their main use for amounts.
