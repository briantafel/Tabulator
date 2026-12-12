# Tahoe regional map: pass/fail gate (plan step 2, DESIGN ONLY), 2026-12-11

Written 2026-12-11 BEFORE any map number is computed (Opus 5.5). Scope: Tahoe only: scenes `tahoe-n` (palisades, homewood,
northstar, sugar-bowl, mt-rose) and `tahoe-s` (heavenly, kirkwood, sierra-at-tahoe), the 8 Tahoe resorts, the SNOTEL stations and
truth of the NBM all-strata score (`claude/results-2026-12-08-nbm-veto-allstrata.md`, `scripts/verify/sheet_warm_check.py`).
Nothing here changes main, flags, `public/regional/scenes.json` (Tahoe stays `snowLevel: "pending"`) or the app.

Read for this: the results doc above, `scripts/maps/regional_app.py`, `regional_anchor.py`, `anchor.py` (`height_profile`),
`src/lib/regionalDraw.js`, `public/regional/scenes.json`, `scripts/verify/sheet_warm_check.py`, `snow_level_check.py`,
`scripts/archive/nbm.py`, `scripts/archive/snotel.js`, `claude/state-2026-12-07-nbm-snow-line.md`.
**Not read:** `claude/plan-regional-maps-accuracy-2026-12-08.md` and `claude/state-2026-12-08-session-end.md` are project docs
that are not in the repo, and this session had no Projects tool. Where this gate defines something that plan may define
differently (the cap in section 4 especially), the definition here was mine; the cap was amended on 2026-12-12 to the plan's field cap (section 4), before any map number.

---

## 1. What is scored

**Unit:** a station-day-lead `(s, D, L)`: held-out station `s`, local calendar day `D` (America/Los_Angeles), lead `L` in {1, 2, 3}.
One day per map (window j = k = that day, `field_window(H, A, G, L, j, j, totals)`), because truth is daily. A multi-day window is
a sum of days and needs no separate test.

**Held-out stations (primary set):** the SNOTEL stations in the strict pairs of the 8 Tahoe resorts (`make_pairs`, <= 25 km
and within 300 m of the resort's mid; the 21 resort-station pairs of the all-strata run), de-duplicated to stations, that are
- inside a Tahoe scene frame (`bbox_lonlat`); a station inside both frames is scored in the scene whose nearest chip is closer;
- <= 25 km from the nearest chip of that scene (`CAP_NEAR_M`: beyond it the map is NBM unanchored, a different product);
- |H(x_s) - z_s| <= 150 m, H = the scene's terrain grid bilinear at the station, z_s = station elevation (else the cell height
  is not the station's height; such stations are listed and left out).

Secondary set (reported, not gated): every archived Tahoe SNOTEL station inside a frame (loose: any mapping, no 300 m rule).

**Leave-one-station-out, made structural.** No station observation may enter what is scored:
1. Two stages. Stage A (`hindcast`) builds every map value at every point and writes them to disk; it is given NO truth table
   (not loaded, not passed; a test patches the truth loader to raise). Stage B (`score`) joins truth afterwards.
2. The only choice made from scores (the cap, section 4) is selected leave-one-station-out: for station `s`, the option is
   chosen on all OTHER stations; `s` is scored with that choice. The gate's "map" is this LOSO-selected map.
3. Known leak, stated: `public/blend.json` and `public/slr.json` were fitted on 2024-25 strict SNOTEL/BC pairs, which
   include these stations. It reaches the map, the flat baseline and the sheet alike through the chip totals, so it largely cancels in
   the paired differences the gate uses; it flatters absolute scores, and it favours the SHEET comparator at strict stations
   (the sheet was fit to them). Refitting the blend per station is out of scope. Sensitivity: everything re-scored on winter
   2025-26 and later only (out of sample for blend factors and warm cap, as `sheet_warm_check` already labels it).

**The forecasts compared (all from the same proxy sheet, same days, same resamples):**

| name | what | gated? |
|---|---|---|
| `map` | `regional_app.field_window` on the hindcast inputs, the NBM-line profile of section 3, the LOSO-selected cap, value bilinear at the station | yes |
| `flat` | the same chip totals spread with no terrain or pattern: `F(x) = sum_j w_j(x) t_j`, Shepard power 3, EPS 1 m (same weights as the map) | yes (baseline) |
| `sheet` | the sheet's number of the station's strict-paired resort (nearest by km if several) | yes (baseline) |
| `height_only` | the map with rho = 1 (anchored blend height profiles, no NBM pattern): does NBM's pattern add anything over height alone? | report |
| `nbm_raw` | `N` at the station (NBM terrain-downscaled, unanchored) | report |
| `map_c15`, `map_c2`, `map_none` | the three cap options, full sample | report (+ LOSO choice) |

**The chip totals** = the proxy sheet with the NBM veto (what ships now): `cf_veto` from `sheet_warm_check.add_counterfactuals`,
lead L, built from Open-Meteo Previous Runs at mid with `public/blend.json` / `slr.json` (same proxy as the all-strata score).
NBM pattern for day D at lead L = the 6 h ASNOW blocks of the 12z cycle of UTC date D - L whose middle falls in local day D
(`anchor.nbm_leads` / `terrain_pilot.per_day_snow`), the same cycle as the NBM line at that lead.

**Truth** (identical to the NBM all-days score; import, never re-implement): `snow_level_check.snotel_days` (SNOTEL day
alignment "end") -> `sheet_warm_check.station_amounts` primary `amt`: daily depth gain max(dH, 0) cm; wet day (P >= 5 mm) with no
rise = 0 only if the station's day-mean T >= 1 C, else UNCONFIRMED and dropped; faults dropped; missing is missing. Scored
per STATION (no resort median: the map's claim is per point). Strata by the station's own observed day-mean temperature
(warm >= -1 C) as in `sheet_warm_check` (temperature, never observed phase).

**Day inclusion (paired):** a scene-day-lead is scored only if every chip of the scene has a proxy sheet value AND an NBM
line that day/lead, the NBM grid blocks exist, and no variant is hidden. A day hidden by any variant is dropped for all and counted.

## 2. Metrics

At 1, 4, 8 in (2.5, 10, 20 cm; SNOTEL reads whole inches): POD, FAR, CSI, frequency bias, 0/1 Brier ((false alarms + misses) / n;
the map is one number, not a probability). Volume ratio sum(forecast) / sum(observed).
**Rank correlation per storm:** storm = maximal run of consecutive local dates on which >= 1 held-out station in the scene observed
>= 2.5 cm, containing >= 1 station-day >= 10 cm. Station storm total = sum of `amt` over the storm (station kept only if every
date of the storm has truth); forecast storm total = sum of that forecast's lead-1 values on those dates. Spearman rho over the
stations, storms with >= 5 such stations only. Summary = median over storms.
**Intervals:** 1000 resamples (seed 20261211) of 7-day blocks of local dates (all stations and leads of a date move together),
one resample shared by every forecast so differences are paired; storm statistics resample storms (block = the storm's start date's
7-day block). 90 % = 5th-95th percentile.
Breakdowns (report): per scene, per lead, warm / cold / unknown, distance to nearest chip (< 3 km / >= 3 km), per station,
2025-26-only, and where each cap binds (station-days and share of scene pixels).

## 3. Snow line rule (must hold before any scoring; this is step 1)

**The map's rain/snow line is NBM's, with the same veto as the sheet.** For a resort-day with an NBM line `nl`
(`snowSrc == "nbm"`): snow at height H = 0 for every H < nl, at every height, not only when mid < nl; above it, today's rule
(sheet number x ratio(T(H)) / ratio(t) where mid has snow, else water x ratio(T(H)) / 10), with the 2 C cut at T(H) kept as the
second guard, as the sheet keeps it. Today `anchor.height_profile` applies `nl` only when mid < nl; when mid >= nl, heights below
`nl` still get snow wherever the 2 C lapse rule says so: a second, different line on the same map. A window in which any chip-day
is not `snowSrc == "nbm"` (2 C fallback) is HIDDEN, not drawn on the 2 C line: the map is optional, the sheet is not.
The scorer runs only with this rule in place (Stage A asserts it: at every chip-day, profile = 0 at every node below `nl`).

## 4. The cap (scored option, not a guess)

**AMENDED 2026-12-12 (before any map number), at Brian's instruction.** The first version of this section (2026-12-11) defined the
cap as a limit on the blend's height profile, `min(F, c * P)`. Plan `claude/plan-regional-maps-accuracy-2026-12-08.md` 3.4 defines it
as a cap on the map FIELD at 1.5x the sheet's chip total (field max was 2-3x the chip: Whistler 120 vs 52, Baker 98 vs 42, Cypress
94 vs 17), default 1.5x until scored. That is what is scored now. (I could not read that plan here; the wording is Brian's.)

Defined: after the exact solve, `F_c(x) = min(F(x), c * T)`, `T` = the largest chip total of the scene in that window (the sheet's own
numbers, inches). For a one-chip scene this is exactly "field max <= c x the chip total". Tahoe scenes have 5 and 3 chips; taking the
largest chip total as the ceiling is MY generalisation of the plan's single-anchor wording (a per-pixel ceiling c x the Shepard-mixed
chip totals is the alternative); Brian to confirm. Options: **c = 1.5, c = 2, none** (none: today's effective limit, a in 0.5-2 x
rho_max 1.5 = 3). Because c >= 1.5 > 1, the cap can never bind at a chip pixel (a chip's field value equals its own total <= T), so
the old "hide the window if the cap binds at a chip" rule is gone. The cap can only lower crest and between-chip values.
Choice: LOSO (section 1), criterion CSI at 4 in, ties (within 0.005) -> the tighter cap. **If no option's paired 90 % difference
from another excludes 0, or the chosen cap binds on fewer than 10 scored station-days: "cap UNTESTED by stations"**, and the
default is 1.5 (stated judgment, not a score: it bounds crest values nothing can check). Weakness, plainly: SNOTEL sites sit
in clearings at ~2,000-2,700 m; crest pixels above the chips, where caps bind most, have no station.

## 5. Gate

Population: primary held-out stations, leads 1-3 pooled, all strata, paired days. Map = LOSO-selected cap.

**ENOUGH DATA (all, else NOT ENOUGH DATA: nothing claimed, the report says what is short and by how much):**
- E1 >= 8 held-out stations, each with >= 1 observed >= 4 in day; >= 3 of them >= 3 km from every chip.
  (Under 8, one station's siting decides the result; stations within 3 km of a chip test little but the height profile, since the map equals the sheet at the chip.)
- E2 >= 60 distinct station-dates observed >= 4 in (each station-date once, whatever the leads). At CSI ~0.6, one hit is ~0.01 CSI at 60-100 events; the tolerances below are about 2 hits.
- E3 >= 12 storms with >= 5 stations (for T4). Per-storm Spearman on 5-8 stations has a standard error near 0.35; a median over 12 storms gets to ~0.1.
- E4 per scene: >= 3 held-out stations, else that scene alone is NOT ENOUGH DATA.

**PASS = all of:**
- T1 CSI 4 in, map - flat: point >= 0 AND 5th percentile >= -0.02. The pattern must not cost hits against a map that knows nothing.
  -0.02, not -0.01 as in the veto gate: the map moves amounts at every station every day (the veto only removed snow on a minority of days), so the paired difference is noisier; 0.02 = ~2 hits at the minimum sample.
- T2 CSI 4 in, map - sheet: same bars. If the map at a station is worse than just reading the sheet's number there, the map hurts.
  (Biased toward the sheet by the fit leak above, so a pass here is conservative.)
- T3 Volume: |ln VR(map)| <= |ln VR(flat)| + 0.10 AND <= |ln VR(sheet)| + 0.10. Relative, not absolute: depth gain under-reads new snow (settling),
  so every forecast's ratio sits near 2 in Tahoe (sheet all-days 2.17 at lead 1), and that is mostly the truth. 0.10 (~10 %) ~ one SNOTEL inch on a 6-10 in day.
- T4 Rank: lower 90 % bound of median Spearman(map) > 0 (orders stations better than chance) AND lower bound of median(rho_map - rho_flat) >= -0.05.
- T5 8 in (powder days): if >= 25 observed >= 8 in station-dates: CSI 8 in, map - flat, 5th percentile >= -0.03. Fewer: reported, not gated. This is where crest stretching would show.
- T6 Observed-cold days: POD 4 in (map) >= POD 4 in (flat) - 0.03 (absolute). The NBM line and height profile must not lose cold powder days; 0.03 as in the veto gate (marginal days near -1 C).
- T7 Hidden: the map is hidden on <= 5 % of candidate scene-day-leads. A map that refuses often is not a product, and hidden days are excluded from T1-T6, which would flatter it.

**Verdicts:** NOT ENOUGH DATA (E fails) | FAIL (any T fails; name it; Tahoe stays pending) | PASS (caption suggestion: "pattern checked
at N stations: no worse than a flat map") | PASS WITH SKILL (PASS and the 5th percentile of T1's or T4's difference > 0;
caption may say the pattern adds accuracy). Per scene: a scene that FAILS stays off; a scene NOT ENOUGH DATA beside a passing one is
Brian's call. **UNSTABLE** if the 2025-26-only verdict differs from the full one (report both; no switch flipped). Thresholds are judgment,
fixed now, not tuned after the run.

**Weaknesses, plainly.** (a) Small, clustered sample: the archive keeps only the 3 nearest SNOTEL per resort within 30 km
(`snotel.js` PER_RESORT = 3), so the held-out stations are mostly near resorts; the map's value is between and above resorts,
where there are few or no stations. (b) Truth flatters warm days: a wet no-rise day at T >= 1 C is a confirmed 0, the
easiest call for any map with an NBM line, while wet new snow on warm days settles and under-reads, so warm-day amounts look
over-forecast. Warm and cold are reported apart; T6 guards cold days. (c) 8 resorts, 2 scenes, about 2 winters (2024-25,
2025-26 plus Nov-Dec 2026), one of them in-sample for the blend. (d) The map equals the sheet at chips by construction; it
cannot fix a wrong sheet, only redistribute it. (e) The hindcast uses the proxy sheet (Open-Meteo Previous Runs, 6 h
blocks), not the as-issued sheet: the as-issued `blend-forecast.json` with `nbmLine` exists only since 2026-12-08.

## 6. Data check (read-only, 2026-12-11)

**Answer: the gate cannot be answered now.** No map number can be computed for any past day yet:
1. **NBM grids are not archived.** `scripts/archive/nbm.py` stores NBM at resort points (mid), not the 2.5 km ASNOW grid
   the pattern needs. NOAA's bucket has it back to 2020, so a one-time backfill is needed: 12z cycles covering the ~375 scored
   dates, ~14 6 h blocks per cycle (~5,000 GRIB messages, each a CONUS field fetched by byte range; estimate 5-25 GB
   transferred, under 100 MB stored after cropping to the Tahoe boxes). That's an Actions job of an hour or more: not run here.
2. **No as-issued Tahoe maps exist.** Tahoe is gated `pending`, so `regional_app.py build` has never built its scenes.
3. Truth and proxy sheet: in the archive and sufficient at the resort level (all-strata run 48199013693, Tahoe, with an NBM
   line): lead 1 2,985 resort-days on 375 dates, 295 observed >= 4 in, 123 >= 8 in, 525 >= 1 in; leads 2-3 590 >= 4 in.
   Strict pillow pairs: palisades 3, homewood 3, heavenly 3, kirkwood 3, sierra-at-tahoe 3, northstar 2, sugar-bowl 2, mt-rose 2 = 21 pairs.
4. **Not measured here:** distinct held-out stations, frame membership, cell-height mismatch, station-dates >= 4 in, storms.
   This sandbox can't read R2 (no account id) and NRCS / NOAA hosts are blocked. Distinct stations are fewer than 21
   (`public/season.json`: 784 Palisades Tahoe is the nearest station to palisades, sugar-bowl and northstar). Several are well away from chips
   (nearest-station distances in season.json: Rubicon #2 9.6 km from Homewood, Horse Meadow 10.4 km from Heavenly,
   Lost Lakes 11.3 km from Kirkwood, Carson Pass 13.6 km from Sierra-at-Tahoe), so E1's "3 km" clause is probably met.
   Rough estimate, NOT a measurement: 10-15 distinct stations, several hundred station-dates >= 4 in, 20-35 storms over the
   two winters. E3 is plausible in tahoe-n; E4/E3 are at risk in tahoe-s (3 resorts, few stations).

**What's needed, in order:** (i) `census` (read-only, minutes) gives the exact E1-E4 counts; (ii) if E1 or E4 is short, widen the SNOTEL archive to every
SNOTEL site inside the two frames (public AWDB history, cheap, no waiting for new storms) before anything else; (iii) the NBM grid
backfill; (iv) hindcast, then score. If the census meets E1-E4, **no further season is needed**: the existing ~2 winters answer it.
If E2 fails, at the observed rate this winter's storms close it; the report must say how many more station-dates are needed.

## 6a. Census result (2026-12-12; read-only; Actions run 48984471807, job 150664656790; `tahoe_map_gate.py census`)

Counts from the existing archive and SNOTEL truth only. No map value, no skill, no score was computed; nothing was written to R2 or the archive.
Held-out = strict-paired SNOTEL station, in a scene frame, <= 25 km from the nearest chip, |H - z| <= 150 m (cached 3DEP grid). Paired sample =
a day on which every chip of the scene has a proxy sheet value and an NBM line (379 / 377 / 375 dates at leads 1 / 2 / 3, 2024-11 to 2026-12).
4 in = 10 cm as in the all-strata run.

| | tahoe-n | tahoe-s |
|---|---|---|
| held-out stations (each has >= 1 day >= 4 in) | 7 | 6 |
| station-dates >= 4 in, paired, lead 1 (any lead 1-3 is the same set) | 233 | 226 |
| same, truth only (no pairing; 2020-26 truth history) | 795 | 642 |
| station-dates >= 1 in / >= 8 in, lead 1 | 421 / 122 | 386 / 91 |
| storms (any / all dates paired / and >= 5 usable stations) | 106 / 32 / 26 | 112 / 32 / 25 |

| test | value | need | |
|---|---|---|---|
| E1 | 13 stations, 10 of them >= 3 km from every chip | >= 8, >= 3 far | met |
| E2 | 459 station-dates | >= 60 | met |
| E3 | 51 scene-storms with >= 5 usable stations | >= 12 | met |
| E4 | 7 and 6 stations | >= 3 per scene | met |

**Verdict: ENOUGH DATA, both scenes, with room.** Stations left out: Truckee #2 and Little Valley (no strict pair), Horse Meadow (36.6 km from a chip).
Read it plainly: (a) station-dates are not independent, one storm hits 6-7 stations, so the effective sample is the ~32 paired storms per scene, not
459; (b) the 51 counts one weather event once per scene it hit, so it can double count; halved it still clears 12; (c) the 3-nearest-per-resort
SNOTEL archive keeps stations near resorts (largest distance to a chip 15.7 km, the median under 7 km), so crest and between-resort pixels stay
unverifiable, as section 5 says; (d) Css Lab (428) is the CSSL site itself, so the CSSL Donner Summit series adds a second measurement at an existing
station (a board-measured new-snow check on the depth-gain truth), not a new place.
CSSL Dryad doi:10.6078/D1941T: reachable from the Actions runner (record and file list HTTP 200; per-water-year CSVs of ~19 kB, WY1971 on; 20 files in the
first listing page); blocked from the agent sandbox. Not downloaded; whether it has a daily new-snow column is unchecked (README unread).

**NBM grid backfill estimate (measured from 72 `.idx` files of 6 sample cycles; nothing fetched or run).** 381 12z cycles (2024-11-01 to 2026-12-08)
x 12 ASNOW blocks (block ends f024..f090 = local days cycle+1..+3, PST) = 4,572 messages. NOAA's messages are whole-CONUS and windowing cannot
shrink the transfer: 0.65 MB each (0.56-0.81), 2.6-3.7 GB total, about 7.7 MB per cycle, far below the 5-25 GB guessed in section 6. Windowing
shrinks only what is stored: box -120.74..-119.50, 38.33..39.86 = 42 x 66 cells, about 51 MB float32 uncompressed for all cycles (less as npz).
Would write (when approved): R2 `nbm-grid/v1/region=tahoe/cycle=YYYYMMDDHH.npz` x 381 plus `nbm-grid/done/tahoe-<cycle>.json` x 381. Not run: it
needs a separate OK. Note the section 7 box (+-0.16 / 0.12 deg plus downscale margins) is what is sized here. Run time: 4,572 range GETs, 8-way
parallel, likely 15-40 minutes of Actions (a guess, not measured).

## 7. Builder interface (for a Sonnet 5.5 build; exact)

### Step 1: the map uses NBM's line (`scripts/maps/anchor.py`, `regional_app.py`, `src/lib/regionalField.js`)
- `anchor.day_line(day: dict) -> tuple[float | None, str]`: `(nbmLine, "nbm")` if `day["snowSrc"] == "nbm"` and `nbmLine` is a number;
  `(None, day.get("snowSrc") or "2c")` otherwise.
- `anchor.height_profile(...)`: unchanged signature and output (`{date: [cm per height]}`). Change: when `day_line` gives a line,
  set every height `h < nl` to 0.0 regardless of mid (section 3). At mid it must still equal the blend's `snow` (the existing
  0.02 cm check in `build_scene` stays and must pass).
- `anchor.height_profile_meta(blend, rid, dates, slr, mid_m) -> {date: {"snow_line_m": float | None, "line_src": "nbm" | "2c-fallback" | "2c",
  "t2c_line_m": float}}` (`t2c_line_m` = mid + (t - 2.0) / 0.0065, the 2 C height, for the report).
- Scene json, per resort chip: `prof.snow_line_m: {date: m | null}`, `prof.line_src: {date: str}`. `field_window` (Python) and
  `regionalField.js` return `{hidden: "NBM snow line missing for <id> on <date>"}` when any chip-day in the window has `line_src != "nbm"`
  AND the chip is in the NBM-line scope (the 14 resorts of `src/lib/outlook.js` RANGES). Other regions (Wasatch) unchanged byte for byte.
- `field_window(H, A, G, L, j, k, totals_in, cap=None)`: new optional `cap` (float or None) per section 4 (amended 2026-12-12): after the solve,
  `F = min(F, cap * max(totals_in))`; it cannot bind at a chip pixel, so no hide rule. Default None = today's behaviour; JS twin mirrors it; `L["cap"]` absent = None.
- Tests: `test_anchor.py` (zero below `nl` at every height when mid >= nl; equality at mid; fallback path), `test_regional_app.py` + `test/regional-app.test.js`
  (twin parity with the line and with each cap at 1e-6). No flag, no scenes.json change.

### NBM grid backfill: `scripts/maps/nbm_grid_backfill.py` (new)
- `python3 scripts/maps/nbm_grid_backfill.py <workDir> --region tahoe --range YYYYMMDD-YYYYMMDD[,...] [--dry-run]`; 12z cycles; leads = every 6 h block
  whose middle lies in local days cycle+1 .. cycle+3 (`anchor.nbm_leads` on those windows).
- Box: union of both Tahoe scenes' `wide` boxes as in `build_scene` (bbox +- 0.16 lon, +- 0.12 lat) plus `sketch.downscale_parts` margins (0.15 lat, 0.2 lon).
- Writes R2 `nbm-grid/v1/region=tahoe/cycle=YYYYMMDDHH.npz`: `lat`, `lon` (2-D, cropped), `leads` (int h), `asnow_m` [n_leads, ny, nx] float32,
  `meta` json (source "nbm", paid false, parser "nbm-grid-1", idx byte ranges, issued_at). Done marker `nbm-grid/done/tahoe-<cycle>.json`.
  A block NOAA lacks = recorded gap, never zero; a cycle with any gap is marked incomplete and the hindcast hides its days.

### Scorer: `scripts/verify/tahoe_map_gate.py` (new), modes `census | hindcast | score`, each `r2 <bucket> <account_id> <outDir>` or `local <archiveDir> <outDir>`
Reuses unchanged: `SL.connect`, `sheet_warm_check.load / om_model_days / sheet_proxy / nbm_days_leads / add_counterfactuals / station_amounts / make_pairs / block_groups`,
`regional_app.field_window / terrain_on_grid / grid_dims`, `terrain_pilot.per_day_snow`, `anchor.height_profile / profile_heights`. Refuses to read or name a paid source.
- `census` -> `census.json`, `census.md`: per station (id, name, lat, lon, z_m, scenes, H at station, |H - z|, km to nearest chip, strict-paired resorts,
  days with truth, station-dates >= 1/4/8 in by winter), storms per scene, the E1-E4 values with PASS/SHORT, NBM grid cycles present vs needed.
- `hindcast` (Stage A; NO truth) -> `hindcast_points.parquet`, one row per (scene, date, lead, point): `scene, local_date, lead, nbm_cycle, point_id, kind`
  ("station" | "chip"), `x_cell, y_cell, H_m, z_m, nearest_chip_km, dom_chip` (largest Shepard weight), and in inches `map_c15, map_c2, map_none, height_only, flat,
  sheet` (paired resort's cf_veto), `nbm_raw`, `cap_binds_c15, cap_binds_c2` (bool); `hindcast_hidden.csv`: scene, local_date, lead, variant, reason.
  Point value = bilinear of F at row = (N - lat)/(N - S) * gh - 0.5, col = (lon - W)/(E - W) * gw - 0.5 (`build_scene`'s linear frame). Self-checks, loud:
  at chip points map == sheet within 0.02 in and flat == sheet within 1e-6; profile zero below `nl`.
- `score` (Stage B) -> `station_days.csv` (hindcast rows joined with `amt`, `T`, stratum, winter), `storms.csv`, `loso_cap.csv` (station, chosen cap, scores of each option
  on the others), `tahoe_map_gate.md`, `tahoe_map_gate.json` = `{"verdict": "PASS" | "PASS WITH SKILL" | "FAIL" | "NOT ENOUGH DATA" | "UNSTABLE",
  "scenes": {...}, "enough": {"E1".."E4": {value, need, ok}}, "tests": {"T1".."T7": {point, p05, p95, bar, ok}}, "cap": {choice, untested: bool, binds_n}, "sens_2025_26": {...}}`.
- Workflow `.github/workflows/tahoe-map-gate.yml` (dispatch input `mode`): census, backfill, hindcast, score; artifacts = the out dir. Dispatch rules as for `nbm-line-check.yml`.
- `scripts/verify/test_tahoe_map_gate.py` on a synthetic archive: Stage A runs with the truth loader patched to raise; chip equality; LOSO never uses the
  scored station (a planted station that would flip the choice); NOT ENOUGH DATA path; seeded bootstrap reproducible; paid-name refusal.

### Models
- Step 1 + backfill + scorer build: **Sonnet 5.5** (spec is exact; parity tests decide).
- `census` run and reading it: **Sonnet 5.5**. The backfill run (long, Actions minutes) needs Brian's OK first.
- Verdict review and any change to this gate after census (before any score): **Opus 5.5**.
