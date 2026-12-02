# Terrain downscale vs SNOTEL: design check, pre-registered gates, feasibility (2026-12-01)

Forecasting agent. Branch `downscale-scoring` (not main). Machine-readable gates: `scripts/verify/downscale_gates.json`
(version dsg-1). The gates were committed BEFORE any score was computed; none has been computed yet (see section 3).

Limits of this session: no Projects tool, so `claude/plan-downscale-scoring-2026-12-01.md`, RESUME-ARCHIVE, accuracy-plan and
the state docs could NOT be read (the repo has no claude/ folder). Everything below comes from the code. Section 9's points
are taken from the task message, not from the doc itself.

## 1. Design check (step 0b): what the maps actually draw

- Live maps (terrain-live, 57 resorts incl. the Wasatch ones) use the anchored HEIGHT-PROFILE form, not k x downscale:
  `F = S(H) x clamp((N + 0.5) / (n(H) + 0.5), 0, 1.5)` (anchor.py, live_grid.field_prof, src/lib/terrainField.js profileField).
  The legacy k form survives in the app only as a fallback (OLD_K_RANGE) for pre-2026-11-23 files.
- N = NBM ASNOW (NBM's own snow ratio), per local day, downscaled by sketch.downscale_parts: nearest 2.5 km cell, cell
  height = mean DEM over its footprint, Gaussian-weighted LS slope over 10 km (sigma 5 km), slope >= 0, cells < 0.5 in
  excluded, >= 8 neighbours; then A + G x H on the 10 m DEM; Gaussian blur. Matches the plan as summarised in the task.
- **Contradiction to flag: in the anchored form the NBM elevation gradient G cancels.** n(H) = A_ref + G_ref x H is NBM's own
  line at the blend point evaluated at the cell's height, so rho = (A_x + G_x H + c)/(A_ref + G_ref H + c). Where G is smooth
  over the map (it is fit over 10 km), rho carries only the horizontal pattern; the map's change with height comes entirely
  from S(H) = blend water x SLR(T(H)) (lapse 6.5 C/km, rain above 2 C). S(H) holds LIQUID constant with height: there is no
  orographic liquid increase above the blend point except through rho, capped at 1.5. So "Q2: does G improve liquid across
  elevation" tests the downscale and the legacy maps, NOT the elevation structure the anchored maps show. The anchored maps'
  elevation structure is a snow-ratio/rain-line model and needs its own test (G4).
- What the NBM archive holds: point rows only (scripts/archive/nbm.py: nearest grid point to each resort, mid tier, within
  MAX_KM). Section 9 is right: a downscale test needs gridded extraction. Confirmed in code.
- No as-issued archive of the maps exists: `terrain-live` is a single orphan commit overwritten each refresh. The blend as
  issued is in main's git history from 2026-11-17 (hourly), slr.json from 2026-11-15.

## 2. Gate decisions for the section 9 items

- 00z and 12z: scored separately; 12z primary, 00z replication; a verdict needs the same sign in both. Never summed.
- Unique station-days: one score per (station, valid day, cycle, lead bin).
- Storm-total Q1: storms defined from truth (>= 50% of stations dSWE >= 2.5 mm, 1-day gaps merged); forecast = sum at one
  lead bin. Reported, not gated (too few storms per season for a second gated test).
- NBM row coverage gaps: a missing cycle is a gap, never zero; G0 needs >= 90% cycle presence per stratum.
- Versions v4.2 / v4.3 / v5.0 never pooled for a verdict. The downscale has no fitted parameters, so there is no train/test
  overfitting risk; the split exists because NBM's field itself changed. A verdict needs the same sign in every version
  that passes G1.
- Brier: the forecasts are deterministic, so Brier = error rate. Reported, labelled as such, not gated.
- Truth is dSWE (liquid), because SNOTEL measures no snowfall; the snow downscale is converted to liquid with the cell's
  own ratio. Depth change (SNWD) is too settlement-noisy to be the primary truth.
- Gates G0-G4 with numbers: see the JSON. Summary: G0 integrity (else no scores); G1 >= 150 obs-yes station-days at
  7.6 mm/day, >= 20 event weeks, >= 8 stations, >= 30 discordant pairs; G2 dCSI block-bootstrap CI > 0 AND LOSO >= 70%
  AND McNemar p < 0.05 AND same sign across cycles and versions; G3 >= 15 qualifying storms, elevation-slope error
  improves with CI > 0 and in >= 60% of storms; G4 the anchored map, prospective only.

## 3. Feasibility and cost

Nothing could be scored in this session: NOAA's NBM bucket and NRCS AWDB are blocked from this sandbox (proxy 403),
R2 needs credentials (Actions only), and no existing workflow runs a branch script against NOAA + AWDB. A new workflow
is plumbing, which belongs to ops.

Scorable retrospectively (needs gridded NBM from AWS, free open data, no R2 egress): the downscale vs nearest cell (Q1, Q2)
for any season. NOT scorable retrospectively: the anchored map (G4); only ~9 days since 2026-11-23, far below G1.

Wasatch sample (box W-112.15 S40.45 E-111.35 N41.45, sketch.py's default) estimated from network knowledge, NOT
verified against AWDB here: ~12-15 SNOTEL stations, ~150 scored days per season -> ~1,800-2,200 station-days per lead per
cycle per version, after QC maybe 1,500; obs-yes at 7.6 mm/day ~10-15% -> ~150-230. That BARELY meets G1. The binding
constraint is not station-days: one storm hits all stations at once, so the effective sample is ~20 event weeks per
season. The downscale moves a station value by G x (H_stn - H_cell), typically under 1 in of snow per day, so few
threshold calls flip; expect ~20-50 discordant pairs per season. Expected outcome of one season: likely G1 marginal and G2
"no detectable difference" unless the effect is large. Two seasons (v4.2 + v4.3) are needed to have a fair chance, and
then each version separately must agree. Adding the Colorado/Tahoe/Tetons boxes (~60-80 stations) multiplies the event
weeks only modestly (storms are regional) but helps LOSO and G3 a lot.

Cost of gridded extraction (estimate, not measured): GRIB messages cannot be spatially subset, so each CONUS ASNOW or APCP
6 h message (~0.5-2 MB) is fetched whole. One cycle, days 1-3 (12 blocks x 2 vars = 24 msgs) ~25-50 MB/cycle. One season,
one cycle: ~150 cycles, ~4-7 GB, ~3,600 decodes -> ~30-60 Actions minutes; both cycles and two seasons ~2-4 h. That is
over the ~30 min line, so it was NOT run. NOAA egress is free; R2 egress zero; Actions minutes are free on a public repo,
but the 30-minute discipline applies.

Cheaper path (recommended order):
1. Prospective, nearly free: have the terrain refresh (which already downloads these NBM fields every cycle) also write
   per-SNOTEL-station point values (cell, ds, S(H), anchored map, plus inputs) to the archive as issued. A few KB per run.
   This is the only way to score the anchored map (G4) and needs ops to wire it.
2. Retrospective cheap subset (~10-15 Actions min): v4.3 2025-26, 12z only, lead 24-48 h only, Dec-Mar, Wasatch stations
   + AWDB daily. Enough to check G0 and see whether G1 is even reachable; not enough for a verdict alone.
3. Only if 2 shows discordants accumulating: extend to v4.2 and 00z (~1-2 h total, in chunks).

## 4. Caption

The maps now read "not yet scored against SNOTEL". Keep it, verbatim. Nothing has been scored, and the anchored map
cannot be scored retrospectively at all.

## 5. Status of code on this branch

`scripts/verify/downscale_score.py`: the scoring core (contingency scores, 7-day block bootstrap, LOSO, McNemar,
storm totals, G1/G2/G3 evaluation, loud failures). It reads a station-day table (schema in its docstring) that the
extractor must produce. Unit-tested on synthetic data (6 tests: finds a planted improvement, CI [0.06, 0.19]; a null is not called better; small samples say so; missing rows dropped not zeroed; paid rows and duplicates refused).

Note found while testing, gates unchanged: a Dec-Mar window is ~17 seven-day blocks, so G1's 20 event weeks can only be met by a full Nov-Apr season. And if the downscale rarely flips a threshold call, G1 fails on discordant pairs; that itself means the downscale barely matters at station thresholds. The extractor (gridded NBM -> station values) is NOT written:
it must reuse sketch.downscale_parts exactly and pass the G0 parity check, and it needs a workflow (ops).
