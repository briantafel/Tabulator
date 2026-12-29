# Making wind better every week (2026-12-29)

Open development beside the locked test. Settings: `scripts/wind/dev-track.json`. The lock: `scripts/wind/dev_guard.py`. A plain script in a GitHub workflow, no LLM. It changes nothing in the app, the forecast or the locked candidate.

## How much faster
- **A first answer in days, not in May.** The archive already holds five past winters of gusts at 45 usable US stations; 41 of them were never compared with HRRR. The past test's whole forecast pull took 30 minutes.
- **A better candidate can be under a real test within weeks.** Frozen in January, it counts days from then on and is read at the same May look.
- **What cannot be hurried:** proof on days nobody has used. A February start leaves about 80 days, so its May answer is less certain than the main test's.

## What it runs on
| | Stations | Use |
|---|---|---|
| Past winters 2021-22 to 2025-26 | 45 already in the archive: road passes (Teton Pass, Mount Rose, Monte Cristo, Spooner), fire-weather stations, mountain airports, Mount Mansfield, and the Colorado four | Fit and check |
| This winter | 8 ski-area stations outside the test (Cardiff Peak, Brighton, two at Deer Valley and others), plus the past stations still reporting | Check only |
| Never, from 1 Nov 2026 | The 15 test stations and any within 2 km | Locked |

**The weak spot:** most of the 45 are slopes, valleys and road passes, not sharp summits. Twelve stand higher than 80% of the ground around them, the Colorado four among them. They teach how HRRR errs with height and exposure, less about the summits themselves. Free history for the ski-area summits does not exist: the source keeps 7 days. Which of the 45 have enough good days is not known until counted.

## What it tries
1. A correction for how much lower HRRR's ground is than the real spot, then one that adds how exposed it is.
2. The highest gust in the cells around.
3. HRRR's free wind at the summit's height. **My best guess for sharp summits.**
4. One multiplier per kind of place, told apart by terrain only: high, middle or low.
5. Later: GFS for days 2 and 3. NBM waits: it changed version every winter, so its past cannot teach today's NBM 5.0.

**Plain HRRR with a refitted multiplier** is in the comparison too. A correction must beat that, not only the locked number, or the gain is just a better multiplier.

All of them work at a resort without a station. Each is fitted with one region and one winter left out and scored only on what was left out.

## Two kinds of reading
Most fire-weather stations send the highest gust of the past hour; the others send recent gusts only. The same wind reads higher on the first kind. Leaving them out would lose 7 of the 8 high sites outside the Colorado four, so they stay, with their own multiplier. Results are shown for each kind and together, and the ordinary kind decides what a resort would use.

## When the source sends one minute twice
The first past-winter score (run 52605135840) stopped before any result: one road station had two different readings for one minute from one fetch. Nothing says which is right, so the scorer now takes neither: that report is missing, and it is counted and named by station. If only the direction differs, only the direction goes. A station-winter with over 2% of its lift-hour reports lost this way is left out. The run stops only when that hits over 10% of the station-winters, or when two forecast rows differ in over 1% of the station-runs. Set before any score was seen (`readings.two_that_differ`).

## How noisy the weeks will be
Made-up weather, 15 stations, windy 12% of days, a forecast as good as HRRR in Colorado (true score about 0.37). Nine times in ten the score lands between:

| Days so far | Windy station-days | CSI | Lead over "same as today" |
|---|---:|---:|---:|
| 1 week | 10 | 0.09 to 0.65 | -0.11 to +0.48 |
| 4 weeks | 44 | 0.23 to 0.49 | +0.04 to +0.33 |
| 8 weeks | 91 | 0.27 to 0.46 | +0.08 to +0.29 |
| 16 weeks | 180 | 0.31 to 0.43 | +0.12 to +0.26 |

**One week says almost nothing.** Read the season so far, and look for something broken rather than something better. The steady gains will come from the past winters and from new ideas. Scoring the same past winters again each week gives the same answer, so the job skips it until something changes.

**Each candidate is compared on its own days.** The cells around a locked station stay closed this winter, so "highest gust in the cells around" (D3) has no value at five stations: Homewood (HMDC1), the Brighton road station (UTBTN), White Pine (UTWLC), Cardiff Peak (IFF) and Brighton (PC056). With one common set of days, D3 would have removed those five for every candidate. So each candidate meets the refitted HRRR only on the days both have. D3 is judged on fewer stations, and its score must not be put beside another candidate's; the past winters answer that.

## When a candidate earns a real test
It beats HRRR with a refitted multiplier on the left-out past winters with its whole 90% range above zero, in at least 4 of 5 winters and most regions. On ordinary readings it also beats the locked number. It is no worse at 30 mph. Winters and regions are counted with both kinds of reading together.

It must also not be clearly worse this winter: the season so far, both kinds of reading, at least 20 windy station-days (about two weeks). Until then that condition is open, and open is not a pass. So a "yes" from the past winters alone is never the whole answer.

This bar was set before any score was seen. That earns a test, not a claim: with seven tries, the best one always looks better than it is.

## Changes to the scorer (data-engineer/wind-past-winter-pull, before the pull and before any score)
1. **Stations:** take the 45 of `dev-track.json`; rebuild `dev-stations.json`. `kind_of()`: high, middle or low from `lower_share` alone; drop `NAMED_PASSES`. `region_of()` stays.
2. **`open_reports()`:** keep `1h` gust rows. Set each station's kind of reading as `readings.kinds` says and store it with the fit. A new `hourly_reports()` applies `readings.hourly_peak` before `live.feed_reports()`.
3. **`day_truth()`:** the airport rules go by the `iem:` prefix, not by the feed, so this winter's airports use them too.
4. **`day_forecast()`:** station height is `ground_m`, not `elev_m`.
5. **`fit_one()`:** add `D0R`. An intercept per kind of reading in the log fit of D1, D2, D4 and D5, a shift per kind of reading, 20 windy days for each shift. Hold the D1 and D2 gap inside the fitted range.
6. **`CANDIDATES`:** D0, D0R, D1, D2, D3-3x3, D3-5x5, D4, D5. Take D6 and D7 out; do not pull NBM.
7. **`measure()`, `step_up()`, `week_line()`:** three tables, reference D0R, the checks in `step_up`, and the run without Berthoud. A winter or region whose gain is missing is not counted as better or worse.
8. **`READINGS`:** rewrite to match. **Tests:** an hourly report ending 08:50 is dropped and one ending 09:00 kept; a gust of 80 km/h in one hourly peak makes a windy day; mean 0 with no gust is calm, and ice after 3 hours; a made-up world where hourly peaks read 20% higher gives the same height number as without; no value is ever fitted across the two kinds.

## Changes to the scorer, second round (data-engineer, before the first score; `scripts/wind/dev_score.py`)
Words in `dev-track.json`: `weekly.station_days`, `lock.cells_not_stored`, `step_up.this_winter`, `step_up.past_line`. The pull and the past-winter tables do not change.
1. **`report_rows()`, `tables()`:** the weekly report compares pairs, each candidate with `against(cand)` on the station-days where both have a value; D0 on its own days. `run_past()` keeps the common set.
2. **Weekly printout:** per candidate the stations, station-days, windy station-days, both CSIs on those days, the gain and its range. Name the stations without D3 all season; warn about any not in `lock.cells_not_stored`.
3. **`week_line()`:** add the state of (e), open, holds or fails, only from the deciding table of the season so far. Not from the new days, nor from BRW, EMPUT and SLIDE. No range or under 20 windy station-days is open.
4. **`step_up()`, `table_lines()`:** `all` becomes `past_all`, with `"this winter (e)": "open"` beside it. The line reads "yes on past winters; (e), this winter, still open".
5. **`READINGS`:** rewrite the "same station-days" line and add (e).
6. **Tests:** a station without D3 stays in the tables of the others, with D3's gain from its own days; a candidate that joins later removes no earlier day; 19 windy days or no range is open, 20 with the high end below 0 fails; the deciding table is both kinds for D1 to D5 and ordinary for D0R; the past line is never a bare yes.

## Steps
| # | Step | Who | When |
|---|---|---|---|
| 1 | Pull HRRR (gust, 80 m wind, winds at three pressure levels, ground height) at the 45 stations, past winters. Skip what is held. Test on one run first, then pull | data-engineer, Sonnet | 30-31 Dec |
| 2 | Ground heights and exposure of the 45, by the committed method | data-engineer, Sonnet | with 1 |
| 3 | Scorer on `wind_core.py` and `live_core.py`, guard first; tests on made-up data. Built and verified (ed87ee6c); second round above still to do | data-engineer, Sonnet | 31 Dec - 2 Jan |
| 4 | **First result:** the locked HRRR, the refitted one and candidates 1 to 4 on five past winters | forecasting, Opus | target 3 Jan |
| 5 | Weekly job, Tuesdays, own workflow, writes only under `wind/dev/` | data-engineer builds, ops (Sonnet) schedules | first run 5 or 12 Jan |
| 6 | Check of the guard and the first result before anyone acts on it | verifier, Opus | with 4 |
| 7 | GFS for days 2 to 5 | data-engineer, Sonnet | after 4 |

**A useful first result** is one of two: a correction that lifts the hit rate at places HRRR draws too low without more false alarms, or proof that height does not explain it, which saves the winter for other ideas.
