# Making wind better every week (2026-12-29)

Open development beside the locked test. Settings: `scripts/wind/dev-track.json`. The lock: `scripts/wind/dev_guard.py`. A plain script in a GitHub workflow, no LLM. It changes nothing in the app, the forecast or the locked candidate.

## How much faster
- **A first answer in days, not in May.** The archive already holds five past winters of gusts at 49 US stations; 45 of them were never compared with HRRR. The past test's whole forecast pull took 30 minutes.
- **A better candidate can be under a real test within weeks.** Frozen in January, it counts days from then on and is read at the same May look.
- **What cannot be hurried:** proof on days nobody has used. A February start leaves about 80 days, so its May answer is less certain than the main test's.

## What it runs on
| | Stations | Use |
|---|---|---|
| Past winters 2021-22 to 2025-26 | 49 already in the archive: passes (Teton Pass, Mount Rose, Monte Cristo, Spooner), high fire-weather stations, mountain airports, Mount Mansfield, and the Colorado four | Fit and check |
| This winter | 8 ski-area stations outside the test (Cardiff Peak, Brighton, two at Deer Valley and others), plus the past stations still reporting | Check only |
| Never, from 1 Nov 2026 | The 15 test stations and any within 2 km | Locked |

**The weak spot:** most of the 45 are passes and slopes, not sharp summits. They teach how HRRR errs with height and exposure, less about the summits themselves. Free history for the ski-area summits does not exist: the source keeps 7 days. Which of the 49 have enough good days is not known until counted.

## What it tries
1. A correction for how much lower HRRR's ground is than the real spot, then one that adds how exposed it is.
2. The highest gust in the cells around.
3. HRRR's free wind at the summit's height. **My best guess for sharp summits.**
4. One multiplier per kind of place.
5. HRRR and NBM averaged for day 1; NBM, then GFS, for days 2 and 3.

All of them work at a resort without a station. Each is fitted with one region and one winter left out and scored only on what was left out.

## How noisy the weeks will be
Made-up weather, 15 stations, windy 12% of days, a forecast as good as HRRR in Colorado (true score about 0.37). Nine times in ten the score lands between:

| Days so far | Windy station-days | CSI | Lead over "same as today" |
|---|---:|---:|---:|
| 1 week | 10 | 0.09 to 0.65 | -0.11 to +0.48 |
| 4 weeks | 44 | 0.23 to 0.49 | +0.04 to +0.33 |
| 8 weeks | 91 | 0.27 to 0.46 | +0.08 to +0.29 |
| 16 weeks | 180 | 0.31 to 0.43 | +0.12 to +0.26 |

**One week says almost nothing.** Read the season so far, and look for something broken rather than something better. The steady gains will come from the past winters and from new ideas. Scoring the same past winters again each week gives the same answer, so the job skips it until something changes.

## When a candidate earns a real test
It beats the locked HRRR on the left-out past winters with its whole 90% range above zero, in at least 4 of 5 winters and most regions, is no worse at 30 mph, and is not clearly worse this winter. That earns a test, not a claim: with seven tries, the best one always looks better than it is.

## Steps
| # | Step | Who | When |
|---|---|---|---|
| 1 | Pull HRRR (gust, 80 m wind, winds at three pressure levels, ground height) and NBM at the 49 stations, past winters. Skip what is held. Test on one run first, then pull | data-engineer, Sonnet | 30-31 Dec |
| 2 | Ground heights and exposure of the 49, by the committed method | data-engineer, Sonnet | with 1 |
| 3 | Scorer on `wind_core.py` and `live_core.py`, guard first; tests on made-up data | data-engineer, Sonnet | 31 Dec - 2 Jan |
| 4 | **First result:** the locked HRRR and candidates 1 to 4 on five past winters | forecasting, Opus | target 3 Jan |
| 5 | Weekly job, Tuesdays, own workflow, writes only under `wind/dev/` | data-engineer builds, ops (Sonnet) schedules | first run 5 or 12 Jan |
| 6 | Check of the guard and the first result before anyone acts on it | verifier, Opus | with 4 |
| 7 | GFS for days 2 to 5 | data-engineer, Sonnet | after 4 |

**A useful first result** is one of two: a correction that lifts the hit rate at places HRRR draws too low without more false alarms, or proof that height does not explain it, which saves the winter for other ideas.
