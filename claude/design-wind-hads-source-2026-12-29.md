# Fire-weather stations in the weekly wind check: read them from Iowa State

Design, 2026-12-29, for data-engineer to build. Rules: `scripts/wind/dev-track.json`, `readings.source_this_winter`. Development days of this winter only; the locked live test is not touched.

**Decision:** read the 21 fire-weather (HADS) stations and Monte Cristo (UTMON) from the Iowa State archive, the source their past winters came from. Do not loosen the feed rule.

## Why no fire-weather station was counted
| Link | State | What we know |
|---|---|---|
| Station sends, Weather Service relays the speed | Measured | 120 or more speeds in 168 hours at 19 of 20 (run 52652834627). MMNV1 stops on Dec 24 |
| Our hourly job saves it | Measured | 6,885 of the 7,350 rows were already in the archive (94%) |
| Relay carries the gust | Measured, all hours | On 39 to 75% of the reports with a speed, median 47% |
| Same, in lift hours | Not measured | Branch `fix/wind-hads-counted` prints it |
| Rule drops a report with no gust, unless the mean is over 45 mph | In the code | `live_core.feed_reports` |
| 6 lift hours needed; a station reporting off the hour has 7 at most | In the code | `hourly_reports`, `MIN_VALID_HOURS` |
| So a day fails | Likely | If gusts drop out at random, 47% gives a usable day about 1 time in 20. A station needs 3 of 4 |
| UTMON | Measured | The relay has no wind from it at all. Another cause |
| Gust in the Iowa archive | Measured to Nov 30 | In 94 to 100% of the hours with a speed at 20 of 21 (MMNV1 79%), UTMON 99% (run 51516589462) |
| Iowa archive in December | Partly | On Dec 23 it held speeds under 72 hours old at HVSC1 and KNXN2, matching the relay's (run 51441509692). December gusts, and the other stations: not measured |
| Why the relay drops gusts | Not measured | Only when weak, or at random: unknown |

Low share of gusts is the likely main cause. How much of the loss it explains is not measured per station.

## Why not change the feed rule
- **Read "no gust" as calm:** that is missing scored as zero. If the relay drops strong gusts too, it hides windy days.
- **Accept fewer than 6 hours:** if weak gusts are the ones dropped, the days that survive lean windy.
- **Count windy days only:** then false warnings cannot be measured.
- **Any of them:** the multiplier for these stations was fitted on Iowa's hourly peaks. Whether the relay's gust is that same peak is not known.

## May the reading rules change now that 4 days have been seen?
**Yes, this once.**
- The reason is missing readings, not a score. No fire-weather day has been scored or printed.
- The rule was already that these stations count. This restores it.
- Fits, candidates, the step-up bar and every counted day stay as they are.
- What was seen is written in `changes`, with the effect on condition (e): its 20 windy station-days may come about a week sooner (a guess).
- It is the last change that reaches back to Dec 24. After the first fire-weather day is scored, a new rule counts only for later days.

**One trap.** The weekly job records known days of uncounted stations too. The first run recorded 69 days and showed 61, so 8 are hidden, and some may be fire-weather days read through the relay. They would block the Iowa reading for good. They are set aside, by station and source, without looking at their values.

## Build
Together in one merge with the rule change. **No weekly run before that.**
1. **Fetch** (new `scripts/archive/wind-dev-obs.js`, called by mode `week` before the score): the listed stations, using `parseHadsRaw`, `hadsRows`, `parseIemRwis`, the unit check, the position check and the dead-sensor rule of `wind-backfill.js`. No second parser. First run from 2026-12-01, later runs from the newest held day minus 3 days; skip and say so when current. Writes only under `wind/dev/obs/`. Do not use the archive loader: it takes whole months only, so December would arrive on Jan 6 and January on Feb 5.
2. **Guard:** `dev_guard.allowed()` before a row is stored, counted or printed. Never a held or locked station.
3. **`open_stations()`:** also the listed stations, so AFRC1 comes in; its HRRR is pulled for the runs already held.
4. **`run_week()`:** source and id per station from `source_this_winter`, read from the archive and `wind/dev/obs/`. No filling from the relay. Save `source` with each recorded day; set aside listed stations' days without it and print how many.
5. **`hourly_reports()`:** the calm rule only for Iowa rows. Rewrite `READINGS`.
6. **Merge `fix/wind-hads-counted` first:** it turns the run red when a whole kind has no counted day.
7. **Tests:** relay rows of a listed station are ignored even when Iowa is silent; an old record without a source does not block the day; mean 0 without a gust is calm from Iowa and missing from the relay; a locked station in the list stops the run; ordinary days stay identical.

A new step in `wind-dev.yml` is ops' to add.

## What the first real run must measure
Counts only, no readings, on main with Brian's yes. This session cannot reach either source and nothing here goes around that.
1. Per station: reports, reports with a gust, days with 6 or more lift hours, newest report's age, column used.
2. Same station and time in both sources: how often the relay lacks a gust that Iowa has, split at 30 and 45 mph, and how often the two gusts agree within 1 mph. This says whether the relay drops weak gusts only.
3. Whether MMNV1, UTMON and AFRC1 have December readings.

**Good enough:** at least 14 of the 21 fire-weather stations pass the 70% rule. If fewer do, stop and come back; do not loosen a rule.

**No Iowa day is recorded or scored before that (ruled 2026-12-29, after the build).** Scoring one uses up the last change that may reach back to Dec 24. So the weekly run checks the 14 first. Under 14 it records only the other stations, prints the counts and ends red; the held-back days stay free for the next run. UTMON waits with them. Once such days are on record, a later shortfall is only a warning. No separate counts-only run is needed.

**Two choices of the build, accepted:** a failed unit check drops all fire-weather stations for that run (a wrong unit would be worse, and the days wait); a station already fetched today (UTC) with readings is skipped.

Point 2 also matters for the live test, whose new summits use the same relay. Its rules are frozen, so the answer can only be a note beside its result.
