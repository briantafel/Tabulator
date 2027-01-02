# What is used in the forecast, week of 2027-01-02

## COLLECTED BUT UNUSED (4)

- **ECMWF 9 km**: Nothing. Next: see Put it to use
- **GEM's three models**: Nothing. Next: see Put it to use
- **Upper-air profiles**: Nothing in the forecast. Next: see Put it to use
- **World wind stations**: Saved, nothing in the forecast reads them. Next: no suggestion yet

## Count by status

- in the live forecast: 17
- shown in the app, not a forecast input: 4
- behind a switch, off: 6
- running alongside, not shown: 9
- collected but unused: 4
- waiting for a test: 38
- not collected: 1
- failed: 8
- dropped: 1

## in the live forecast (17)

### No correction in Vermont and New York, days 4-7 (test)

- Proof: forecast.northeastFactorOne = on in public/flags.json
- Feeds: Models and weights
- Days since last use or test: in use
- Next: First look on the fixed date. (forecasting, Opus 5.6)
- Make it better: Add government snow sites in both states.
- Put it to use: no suggestion yet

### Can the Beta label come off the odds row? (test)

- Proof: run 52467726401 (2026-12-29), ECMWF held-out 2025-26: Sierra PASS, Rockies PASS, Cascades FAIL, Wasatch FAIL. A post hoc check (P1) cannot change a verdict
- Feeds: Looking ahead
- Days since last use or test: in use
- Next: Beta is off for the whole-Sierra row only (Brian, 2027-01-02). It stays on the Rockies, Wasatch and Cascades. (nobody for the Sierra; the other regions need new evidence)
- Make it better: no suggestion yet
- Put it to use: Sierra: label removed, only when all nine scored resorts are in the row. Other regions: Beta.

### NBM snow line in the sheet, days 1-3 (test)

- Proof: forecast.nbmSnowLine = on in public/flags.json
- Feeds: Rain or snow
- Days since last use or test: in use
- Next: Too early on 2027-01-02 (14 of 21 warm scored dates, 10 of 12 warm-storm dates). Run once more about 2027-01-15: keep or revert. (forecasting, Opus 5.6)
- Make it better: Read the review on time.
- Put it to use: no suggestion yet

### Blend or ensemble middle in big storms (test)

- Proof: claude/results-blend-vs-ensemble-2026-12-24.md (run 51531972662): BLEND BETTER
- Feeds: Big storms
- Days since last use or test: in use
- Next: Done. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### NBM snow line in more ranges (Test C) (test)

- Proof: forecast.snowLineWide = on in public/flags.json
- Feeds: Rain or snow
- Days since last use or test: in use
- Next: Done. The Wasatch decision is tracked separately. (forecasting, Opus 5.6)
- Make it better: The northern Rockies were short of rain days. Add a winter.
- Put it to use: no suggestion yet

### NBM snow line in more ranges (test)

- Proof: forecast.snowLineWide = on in public/flags.json
- Feeds: Rain or snow
- Days since last use or test: in use
- Next: Check the first forecast built with it. Then write a rule for when to turn it off. (Claude, then forecasting, Opus 5.6)
- Make it better: The Northern Rockies were 2 rain days short. Add a winter.
- Put it to use: Used at seven Wasatch resorts on days 1-3. One switch turns it off.

### Open-Meteo: ECMWF, GFS, GEM (source)

- Proof: "gfs_seamless" in scripts/blend/lib.js
- Feeds: The live blend
- Days since last use or test: in use
- Next: no suggestion yet (data-engineer)
- Make it better: Pull January to April 2024
- Put it to use: no suggestion yet

### ECMWF and GEFS ensembles (source)

- Proof: "open-meteo-ensemble" in scripts/projections/build.js
- Feeds: Days 7-10, ranges and odds
- Days since last use or test: in use
- Next: see Put it to use (data-engineer)
- Make it better: no suggestion yet
- Put it to use: Fourth model on days 1-3

### NBM (source)

- Proof: ""forecast.nbmSnowLine": "on"" in public/flags.json
- Feeds: Snow line and maps
- Days since last use or test: in use
- Next: see Put it to use (data-engineer)
- Make it better: Save its range fields too
- Put it to use: Big days, and 6-hour rain or snow

### Paid benchmark (source)

- Proof: "forecast.json" in src/lib/forecast.js
- Feeds: The bar to beat. Our snow amounts do not use it unless ours are missing. Wind, the wind and temperature correction on days 7-10, the default "-3 days" and the fallback still do
- Days since last use or test: in use
- Next: see Put it to use (data-engineer)
- Make it better: no suggestion yet
- Put it to use: Phase out once our public-data model matches it

### forecast.projections (switch)

- Proof: forecast.projections = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.snowfall (switch)

- Proof: forecast.snowfall = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.bands (switch)

- Proof: forecast.bands = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.temps (switch)

- Proof: forecast.temps = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.longRange (switch)

- Proof: forecast.longRange = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.gfsFarFactor (switch)

- Proof: forecast.gfsFarFactor = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.bigDayFactorLimit (switch)

- Proof: forecast.bigDayFactorLimit = on in public/flags.json
- Feeds: forecast
- Days since last use or test: in use
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## shown in the app, not a forecast input (4)

### SNOTEL gauges (source)

- Proof: "NRCS SNOTEL" in src/components/ShapingUp.jsx
- Feeds: Truth for nearly every western test; snowpack in Shaping up
- Days since last use or test: in use
- Next: no suggestion yet (data-engineer)
- Make it better: Keep days over 150 mm when both instruments agree
- Put it to use: no suggestion yet

### BC snow pillows (source)

- Proof: "bcDepth" in src/lib/observed.js
- Feeds: Truth in western Canada; snow depth on devices opted into the observed-depth preview, off by default
- Days since last use or test: in use
- Next: no suggestion yet (data-engineer)
- Make it better: Add more near the interior resorts
- Put it to use: no suggestion yet

### NWS point forecast (source)

- Proof: "wxSource = "nws"" in src/components/Detail.jsx
- Feeds: Sky and temperature in the read-out, and checks
- Days since last use or test: in use
- Next: see Put it to use (data-engineer)
- Make it better: no suggestion yet
- Put it to use: A second public benchmark, after the looks

### Resort reports (OnTheSnow) (source)

- Proof: "resorts' own reports" in src/components/ShapingUp.jsx
- Feeds: Reported depths in the season page, not a forecast input
- Days since last use or test: in use
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## behind a switch, off (6)

### NBM snow line on days 0 and 4-6 (test)

- Proof: forecast.snowLineFar = off in public/flags.json
- Feeds: Rain or snow
- Days since last use or test: 0
- Next: Brian rules on how lead 0 is scored, then run it once with the review about 2027-01-15. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: The switch already exists and is off.

### Weekly refit of the blend weights (test)

- Proof: forecast.blendRefit = off in public/flags.json
- Feeds: Models and weights
- Days since last use or test: never run
- Next: Monthly review against its gate. (forecasting, Opus 5.6)
- Make it better: Resample whole storms, not single days.
- Put it to use: no suggestion yet

### Warm cap on days 4-6 (test)

- Proof: forecast.warmCapFar = off in public/flags.json
- Feeds: Rain or snow
- Days since last use or test: 10
- Next: Closed for last winter. Needs a new plan to retry. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.ensembleWarning (switch)

- Proof: forecast.ensembleWarning = preview in public/flags.json
- Feeds: forecast
- Days since last use or test: no test listed
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.blendRefitNear (switch)

- Proof: forecast.blendRefitNear = off in public/flags.json
- Feeds: forecast
- Days since last use or test: no test listed
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### forecast.blendRefitFar (switch)

- Proof: forecast.blendRefitFar = off in public/flags.json
- Feeds: forecast
- Days since last use or test: no test listed
- Next: No test in the list names this switch (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## running alongside, not shown (9)

### CoCoRaHS boards (source)

- Proof: "cocorahs" in scripts/elevwater/extract.py
- Feeds: Truth for snow depth, mostly in valleys
- Days since last use or test: 10
- Next: no suggestion yet (data-engineer)
- Make it better: Few boards sit near resort height
- Put it to use: no suggestion yet

### HRRR (source)

- Proof: "noaa-hrrr" in scripts/verify/build.py
- Feeds: Tests and profiles
- Days since last use or test: 4
- Next: see Put it to use (data-engineer)
- Make it better: Compare runs of equal age
- Put it to use: Join the blend on big days

### HRDPS (Canada) (source)

- Proof: "msc-hrdps" in scripts/verify/build.py
- Feeds: Inside GEM, some checks
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: No public history
- Put it to use: Canada's big-day trial next winter

### US AI ensemble (source)

- Proof: "noaa-aigefs" in scripts/verify/build.py
- Feeds: Scoring only
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: no suggestion yet
- Put it to use: Wait until the ECMWF one shows something

### NOHRSC and SNODAS (source)

- Proof: "nohrsc" in scripts/verify/windows.py
- Feeds: Second-tier truth
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: They lean on the same gauges
- Put it to use: no suggestion yet

### Canada weather-station daily snow (ECCC) (source)

- Proof: "eccc" in scripts/verify/eccc.py
- Feeds: Truth in Canada
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Swiss and Japanese stations (source)

- Proof: "amedas" in scripts/verify/windows.py
- Feeds: Scored in Verify on their own windows
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### German and Swiss regional ensembles (source)

- Proof: "dwd-icon-eps" in scripts/verify/build.py
- Feeds: Scored in Verify
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### ECMWF open data (source)

- Proof: "ecmwf-opendata" in scripts/verify/digest.py
- Feeds: Read by a Verify digest
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## collected but unused (4)

### ECMWF 9 km (source)

- Proof: "ifs9" in scripts/archive/om-ifs9.js
- Feeds: Nothing
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: Fetch its history to October 2025
- Put it to use: Replace the 25 km version

### GEM's three models (source)

- Proof: "gem" in .github/workflows/om-gem-parts.yml
- Feeds: Nothing
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: no suggestion yet
- Put it to use: Score them apart from mid-February

### Upper-air profiles (source)

- Proof: "noaa-gefs" in scripts/archive/upper_air.py
- Feeds: Nothing in the forecast
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: Too short a record until next winter
- Put it to use: Snow ratio from temperatures aloft, 2027-28

### World wind stations (source)

- Proof: "wind" in scripts/archive/wind-world.js
- Feeds: Saved, nothing in the forecast reads them
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## waiting for a test (38)

### Our 3-day snow against the paid benchmark (test)

- Proof: scripts/issued/prereg.json
- Feeds: Are we better?
- Days since last use or test: never run
- Next: First look on the fixed date. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: Agree now what the result means for the paid subscription.

### Midpoint when the blend stands far above (test)

- Proof: scripts/issued/forward-prereg.json
- Feeds: Big storms
- Days since last use or test: never run
- Next: One look on the fixed date. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: If it passes: a "models disagree" note first, the number second.

### Wet-day snow ratio, and the 25 mm limit again (test)

- Proof: prereg-wet-snow-2026-12-28.md
- Feeds: Big storms
- Days since last use or test: never run
- Next: First look on the fixed date. Report counts weekly so a shortfall shows early. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Height fix, second look this winter (test)

- Proof: scripts/elevwater/ewg-1.json
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Cancel it when the long-record version is locked in. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Height fix from long gauge records (test)

- Proof: Branch data/ewg-2-station-count
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Final check, then your yes to lock it in and run the old-winters stage. (verifier, Opus 5.6)
- Make it better: Pull the training records early, before it is locked in.
- Put it to use: Opt-in estimate above mid-mountain, plus the gauge fact line.

### Any snow, checked on early 2024 (test)

- Proof: run 52578987937 (2026-12-29): NO ANSWER
- Feeds: Models and weights
- Days since last use or test: 4
- Next: Done. It is never run again. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Wind gusts on past winters (test)

- Proof: run 52545381813 (2026-12-29): HRRR PASS (day 1, winters 2023-24 to 2025-26), NBM UNRESOLVED (days 1-3, winter 2025-26). Verifier confirmed. claude/results-wind-past-winter-2026-12-29.md
- Feeds: Wind
- Days since last use or test: 4
- Next: Done. HRRR may enter the live-season wind test. (forecasting, Opus 5.6)
- Make it better: More ridge stations.
- Put it to use: A public source to replace paid wind.

### Wind gusts this winter (test)

- Proof: claude/prereg-wind-live-2026-12-29.md
- Feeds: Wind
- Days since last use or test: never run
- Next: Counting starts 2027-01-04; first look from 2027-05-10. (data-engineer, Sonnet 5.6)
- Make it better: The weekly development track can bring up to two better candidates into the same May look.
- Put it to use: A PASS at the new summits makes HRRR the public day-1 gust source for later wind work.

### Corrected wind gusts at summits (test)

- Proof: scripts/wind/live-d2-DRAFT.json
- Feeds: Wind
- Days since last use or test: never run
- Next: Your call whether D2 takes one of the two places. If yes, one week run by hand from 2027-01-02, then lock. (forecasting, Opus 5.6, then verifier, Opus 5.6)
- Make it better: Give the place to an idea that changes from day to day, such as a later HRRR run.
- Put it to use: Would show the correction does no harm at summits.

### Making wind better every week (test)

- Proof: run 52627380031 (2026-12-29), past winters only; checked by the verifier. claude/results-wind-dev-2026-12-29.md
- Feeds: Wind
- Days since last use or test: 4
- Next: Build the Iowa source for the fire-weather stations, then weekly runs on this winter's days. At 20 windy station-days, freeze D2's own rules so it joins the live test. (data-engineer, Sonnet 5.6, to build; ops, Sonnet 5.6, for the weekly runs; then forecasting, Opus 5.6)
- Make it better: Exposure measured over a wider area, and a later HRRR run. Sharp summits are what it lacks: their free history goes back only 7 days.
- Put it to use: Finds the candidate that replaces plain HRRR.

### ECMWF 9 km instead of 25 km (trial)

- Proof: design-trial-track-2026-12-29.md
- Feeds: Models and weights
- Days since last use or test: never run
- Next: Pull its history back to October 2025. (data-engineer, Sonnet 5.6)
- Make it better: no suggestion yet
- Put it to use: Fetching the history starts it.

### Scoring rules for the new Verify (test)

- Proof: prereg-amendment-draft-2026-12-22.md
- Feeds: Are we better?
- Days since last use or test: never run
- Next: Finish the draft. (forecasting, Opus 5.6)
- Make it better: Include the trials from the start.
- Put it to use: no suggestion yet

### Tahoe regional map (test)

- Proof: plan-tahoe-map-gate-2026-12-11.md
- Feeds: Maps
- Days since last use or test: never run
- Next: Pull the old NBM grids. (data-engineer, Sonnet 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Tahoe new snow against the Snow Lab board (test)

- Proof: plan-newsnow-truth-gate-2026-12-21.md
- Feeds: Maps
- Days since last use or test: never run
- Next: Import the Snow Lab file. (data-engineer, Sonnet 5.6)
- Make it better: no suggestion yet
- Put it to use: PR #78 may hold the import.

### Cascades map at outside stations (test)

- Proof: Census 50930689747
- Feeds: Maps
- Days since last use or test: 11
- Next: Find the Hood history. (data-engineer, Sonnet 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Do we call snow on warm days? (test)

- Proof: Run 47868582474
- Feeds: Rain or snow
- Days since last use or test: 26
- Next: Stays its own open test until it has a result. It may be run inside the 6-hour trial. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Fine terrain detail against gauges (test)

- Proof: PR #12
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Save the map values now, so they can be scored later. (ops, Sonnet 5.6)
- Make it better: Add more ranges than the Wasatch.
- Put it to use: Turn on saving of map values. The branch needs updating first.

### Powder Buoy (test)

- Proof: scripts/research/buoy-stats.js
- Feeds: Looking ahead
- Days since last use or test: never run
- Next: Needs three live winters. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Does the sheet over-call snow on warm days (2026-12-07) (test)

- Proof: run 47868582474 (claude/state-2026-12-07-sheet-warm-days.md): warm-day over-calling FAIL in the Cascades and, barely, in Tahoe; Cypress NOT ENOUGH DATA for the warm-specific verdict; Colorado control NOT ENOUGH DATA, Wasatch control FAIL too
- Feeds: Rain or snow
- Days since last use or test: 26
- Next: Done. Its rerun is tracked separately. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Event model vs blend-v1 (test)

- Proof: run 46489374122 (2026-11-30): method 2 PASS, method 1a FAIL (the last gate block in the log is the real one). Its next step, a rerun on this season, is the open entry event-model-rerun
- Feeds: Models and weights
- Days since last use or test: 33
- Next: Done. The rerun is tracked separately. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Is the BC interior too wet? (test)

- Proof: run 45537283332 (2026-11-25): MIXED / NOT TOO WET (2024-25 MIXED; 2025-26 NOT TOO WET)
- Feeds: Models and weights
- Days since last use or test: 38
- Next: Add more pillows. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Chance of any snow (trial)

- Proof: Run 46489374122
- Feeds: Models and weights
- Days since last use or test: 33
- Next: Do NOT start event-model.yml: it has no date cut and would print and upload this season's live scores. Wait for the 2026-12-24, days 1-3 cut. (forecasting, Opus 5.6)
- Make it better: Not ready as a printed percent: its level moved between winters.
- Put it to use: Trial 1. Helps "will it snow", not powder days.

### Whistler against its own mountain gauge (test)

- Proof: run 52816328209 (2026-12-30, code 671955de): x1.0 LOWER than the Canada factors at 10 mm, leads 1-3; NO DIFFERENCE SHOWN against NBM
- Feeds: Models and weights
- Days since last use or test: 3
- Next: Brian decides whether to design a proper test of the Whistler factor. Nothing changes until then. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Middle of three when one model stands alone (trial)

- Proof: trials.json, run 52553885962
- Feeds: Big storms
- Days since last use or test: 4
- Next: Nothing to build. Retest only for a changed idea written down first. (forecasting, Opus 5.6)
- Make it better: Watch that it doesn't cut real 40 mm days.
- Put it to use: no suggestion yet

### Add NBM and HRRR on big days only (trial)

- Proof: trials.json, run 52553885962
- Feeds: Big storms
- Days since last use or test: 4
- Next: No live comparison of these two as members. The open question is run age: how much a fresher run of our own three models gains. (forecasting, Opus 5.6)
- Make it better: Compare model runs of the same age. Much of the old gain was just a newer run.
- Put it to use: no suggestion yet

### Canada's three models, scored apart (trial)

- Proof: design-trial-track-2026-12-29.md
- Feeds: Big storms
- Days since last use or test: never run
- Next: Wait for about 30 storm dates. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Rain or snow by 6-hour block (trial)

- Proof: design-trial-track-2026-12-29.md
- Feeds: Rain or snow
- Days since last use or test: never run
- Next: Join the station temperatures already saved, then run old winters. (data-engineer, Sonnet 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Average our last three forecasts (trial)

- Proof: design-trial-track-2026-12-29.md
- Feeds: Models and weights
- Days since last use or test: never run
- Next: Run on the two old winters. (forecasting, Opus 5.6)
- Make it better: Watch for big days being smoothed away.
- Put it to use: no suggestion yet

### US ensemble average as a fourth model (trial)

- Proof: design-trial-track-2026-12-29.md
- Feeds: Models and weights
- Days since last use or test: never run
- Next: Wait behind the first three trials. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Gauge fact line in the resort sheet (idea)

- Proof: ideas-elevation-faster-2026-12-29.md
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Run the fixed checks on each resort's gauge record. (data-engineer, Sonnet 5.6)
- Make it better: Print both heights, so nobody reads it as the summit. Winter 2023-24 may be used again.
- Put it to use: Quickest thing skiers would see.

### Height fix on older winters with a stand-in (idea)

- Proof: ideas-elevation-faster-2026-12-29.md
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Parked. The 2024 replay it backed up was dropped on 2026-12-29. Consider only if ewg-2's old-winters stage passes and more support is wanted; its ratios would have to be trained on winters before 2020-21. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### NASA lidar snow maps (idea)

- Proof: ideas-elevation-faster-2026-12-29.md
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Pick usable flights after the old-winters stage. (forecasting, Opus 5.6)
- Make it better: Use only flights near peak snow, above the melting part.
- Put it to use: no suggestion yet

### On-mountain stations (Synoptic trial) (source)

- Proof: scripts/archive/synoptic.js
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Start the trial and add the token to GitHub Secrets. Ask about history first: a second trial usually isn't given. (You)
- Make it better: Ask for 2024 to 2026 history at about 25 stations.
- Put it to use: no suggestion yet

### ECMWF AI ensemble (source)

- Proof: "ecmwf_aifs_ens" in scripts/archive/dynamical_ens.py
- Feeds: Tests only
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: Only one past winter
- Put it to use: Days 4-7 member, after April 14, 2027

### Synoptic stations (source)

- Proof: "SYNOPTIC_TOKEN" in scripts/archive/synoptic.js
- Feeds: Nothing: no token yet
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: Ask for history before starting
- Put it to use: On-mountain heights and ridge wind

### US cooperative observer boards (source)

- Proof: "nws-coop" in scripts/elevwater/extract.py
- Feeds: Truth for the height test
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Gust fields (NBM, HRRR) (source)

- Proof: "nbmgust" in scripts/archive/nbm.py
- Feeds: Saved for the wind test
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Resort wind observations (source)

- Proof: "wind-obs" in scripts/archive/wind-backfill.js
- Feeds: Saved, nothing in the forecast reads them
- Days since last use or test: never tested
- Next: no suggestion yet (data-engineer)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## not collected (1)

### NASA ASO lidar (source)

- Proof: nothing to prove: not collected
- Feeds: Not collected
- Days since last use or test: never tested
- Next: see Put it to use (data-engineer)
- Make it better: Peak-snow flights only
- Put it to use: Check base-to-top ratios

## failed (8)

### Height fix from the national blend (test)

- Proof: run 52448870389 (2026-12-29): FAIL
- Feeds: Snow by height
- Days since last use or test: 4
- Next: None. Its lessons went into the long-record version. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### 25 mm limit on days 1-3, first try (test)

- Proof: run 52130394408: FAIL
- Feeds: Big storms
- Days since last use or test: 6
- Next: Done. A second version is inside the wet-snow test. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Per-mountain amounts from neighbors (test)

- Proof: run 46726877990 (2026-12-01): PASS-AMOUNT FAIL, PASS-PRIOR FAIL
- Feeds: Models and weights
- Days since last use or test: 32
- Next: Retry only with stations within 5 km, once pairing is fixed. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Correct by storm direction (test)

- Proof: runs 46643829349 and 46645590396 (2026-12-01): FAIL-F at 10 mm, leads 1-3 (the direction from observed wind did not carry over to forecast wind)
- Feeds: Models and weights
- Days since last use or test: 32
- Next: Done. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### NBM as an everyday fourth model (test)

- Proof: run 45450719859 (2026-11-24): NBM as a fourth member, leads 1-3, FAIL; NBM alone beats blend-v1, FAIL
- Feeds: Models and weights
- Days since last use or test: 39
- Next: Done. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Timing of day-1 model runs (test)

- Proof: run 45475246392 (2026-11-24): NBM latest, NBM earliest and HRRR latest UNKNOWABLE; HRRR first REAL (the day-1 lead of the blend holds); Test B (archive equals API) FAIL
- Feeds: Models and weights
- Days since last use or test: 39
- Next: Match run ages in every comparison. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### HRRR as an everyday fourth model (test)

- Proof: run 45066700832 (2026-11-22): FAIL (lead 1 at 10 mm, v2 minus v1 5th percentile -0.004, needed above 0; at 2.5 mm -0.001, needed above -0.02)
- Feeds: Models and weights
- Days since last use or test: 41
- Next: Done. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

### Do refit Canada water factors do better? (test)

- Proof: runs 45234880808 (2026-11-23) and 52717953143 (2026-12-30): NOT SHOWN, refit not better at any lead group; v1 factors stay
- Feeds: Models and weights
- Days since last use or test: 3
- Next: Nothing. A new test needs its own entry. (forecasting)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## dropped (1)

### Replay our blend on January to April 2024 (test)

- Proof: claude/ideas-elevation-faster-2026-12-29.md (branch data/ewg-2-station-count)
- Feeds: Snow by height
- Days since last use or test: never run
- Next: Dropped. The any-snow half is its own test now. (forecasting, Opus 5.6)
- Make it better: no suggestion yet
- Put it to use: no suggestion yet

## Data held, reserved or set aside

- winter-2023-24-training: released. Held by ewg-2. Released when: Released 2026-12-29.
- jan-apr-2024-replay: released. Held by any-snow-2024. Released when: Released 2026-12-29.
- ewg-2-sealed-stations: PROPOSED, not in force. Held by ewg-2. Released when: The last look that uses them.
- ewg-2-stage-a-winters: PROPOSED, not in force. Held by ewg-2. Released when: Stage A has been run, or ewg-2 is dropped.
- issued-score-sample: held. Held by issued-score. Released when: Both looks are recorded or the test is closed.
- midpoint-forward-sample: held. Held by blend-ens-midpoint-forward. Released when: The look is recorded or the test is closed.
- wet-snow-forward: held. Held by wet-snow. Released when: Both looks are recorded or the test is closed.
- northeast-forward: held. Held by northeast-factors. Released when: Both looks are recorded or the test is closed.
- ewg-1-set-f: held. Held by ewg-1-set-f. Released when: The look is recorded, or the test is dropped or cancelled.
- wind-held-out-stations: held. Held by wind-live-season. Released when: When wind-live-season has its final verdicts.
- wind-live-2026-27-days: held. Held by wind-live-season. Released when: The test has its final verdicts.

## Ideas

<!-- ideas:begin -->
From `claude/ideas-ledger.json`. The weekly Claude step adds entries there (on a branch) and runs this script again.

### New this week

- replay-2024 (replay-2024, new): Rebuilds the forecast we ship on a part-winter we never pulled, then scores it once. Status: dropped. Outcome: Dropped before it ran. The height half is gone for good: the height ratios now learn from that winter. The any-snow half is the test any-snow-2024. That test was scored once on 2026-12-29: no answer (run 52578987937).. Expected gain: unknown. Effort: medium. Risk: One part-winter, six top stations, one of which may be lost. Owner: data-engineer, Sonnet 5.6. Next: None..
- fact-line (fact-line, use): Shows how much more water a high gauge catches than a lower one nearby. It changes no forecast. Status: open. Expected gain: unknown. Effort: small. Risk: Readers may take it as a forecast, or "the top" as the summit. Owner: data-engineer, Sonnet 5.6. Next: Run the fixed checks on each resort's gauge record..
- gefs-old (gefs-old, new): Tests the height ratio on 2020-21 to 2022-23 using the US ensemble instead of our blend. Status: parked. Expected gain: unknown. Effort: medium. Risk: A coarse model's errors are not our blend's errors. Owner: forecasting, Opus 5.6. Next: Parked. The 2024 replay it backed up was dropped on 2026-12-29. Consider only if ewg-2's old-winters stage passes and more support is wanted; its ratios would have to be trained on winters before 2020-21..
- lidar (lidar, new): Compares our base-to-top ratio with 50 m snow maps measured from aircraft, 2013 to 2019. Status: parked. Expected gain: unknown. Effort: medium. Risk: Melt at the base makes the ratio look too steep. Owner: forecasting, Opus 5.6. Next: Pick usable flights after the old-winters stage..
- synoptic (synoptic, use): Stations on the ski hill at several heights, such as Jackson, Alta and Crystal. Status: open. Expected gain: unknown. Effort: small. Risk: A few storms look like a pattern. Owner: You. Next: Start the trial and add the token to GitHub Secrets. Ask about history first: a second trial usually isn't given..

### What happened to last week's ideas

- none

### Open ideas and their age

- fact-line: 4 days old
- synoptic: 4 days old

### Rejected or dropped (do not propose again without a new fact)

- replay-2024 (replay-2024, new): Rebuilds the forecast we ship on a part-winter we never pulled, then scores it once. Status: dropped. Outcome: Dropped before it ran. The height half is gone for good: the height ratios now learn from that winter. The any-snow half is the test any-snow-2024. That test was scored once on 2026-12-29: no answer (run 52578987937).. Expected gain: unknown. Effort: medium. Risk: One part-winter, six top stations, one of which may be lost. Owner: data-engineer, Sonnet 5.6. Next: None..

<!-- ideas:end -->

## Waiting on Brian

- Accept weekly trial reports that show only the change from our live forecast?
- Ensemble-odds row: Sierra and Rockies passed, Cascades and Wasatch failed. What happens to the Beta label?
