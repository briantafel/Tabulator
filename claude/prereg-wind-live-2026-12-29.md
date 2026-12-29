# Wind gusts this winter: the rules (2026-12-29)

**Draft until the verifier passes it. Frozen for good the moment it is on main.** Exact rules: `scripts/wind/live-prereg.json` (hash pinned in `test/wind-live-prereg.test.js`). They build on the past-winter rules, `scripts/wind/prereg.json`. No reading and no forecast of a counted day has been looked at.

## The question
The HRRR forecast from the evening before (18z run, day 1), times the frozen 1.0348000285775523: does it call lift-hour gusts over 45 mph better than "same as today" and better than chance? It is asked twice, with two separate verdicts:

1. **Colorado four:** Wolf Creek, Copper, Berthoud (Mines Peak), Dakota Hill. Does the past result hold in a new winter?
2. **New summits:** eleven where it was never checked. Does it travel?

| Region | Stations |
|---|---|
| Wasatch | Hidden Peak (Snowbird), Straw Top (Snowbasin), James Peak and Powder Mountain |
| Tetons | Jackson Hole summit, Fred's Mountain (Grand Targhee) |
| Sierra | Siberia (Palisades), Ward and Scott (Alpine Meadows), Mammoth summit |
| Park Range | Storm Peak (Steamboat, in Colorado) |

**How they were picked:** at lift-top height, sending a gust at least hourly, ground within 15 m of the listed height, and higher than 80% of the ground within 500 m. The rule was committed first and run once (Actions run 52553050536). It used heights and report counts, no wind value. One rule came after: two stations within 500 m count as one, which removed a second Mammoth station. The height comes from the same Weather Service listing as the position, so this check is weaker than Colorado's, where the state published the height. **Failed:** Brighton, Empire (Deer Valley), Mount Ogden, and Slide Mountain (Mt Rose), whose listed position is 44 m too low. Siberia, Mammoth and Powder Mountain sit 24 to 63 m from the edge of their HRRR grid cell, so a small position error would read the next cell.

## Dates
- **First day counted:** 4 January 2027, or the second day after the rules reach main if that is later.
- **First look:** days to 30 April 2027, read between 10 May and 15 June 2027.
- **Second look:** a group with no clear answer (too few days included) goes on once, adding November 2027 to April 2028, read 10 May to 15 June 2028. That is final. No look in between. A look that misses its last date is still made, as soon as it can be, on the same days.
- If NOAA replaces HRRR v4, counting stops the day before. A patch inside v4.1 is not a replacement; v4.2 would be. In NOAA's [RRFS notes](https://www.weather.gov/media/wrn/calendar/RRFS_REF-Webinar%26RegistrationFormQANotes.pdf), HRRR stays for now and goes with a later upgrade, no date set.

## Verdict, each group alone
Needs 40 windy station-days, 8 storms, 6 windy weeks, stations with 70% good days, and windy days not all from one place.

- **PASS:** calls between 0.67 and 1.5 times the windy days; the whole 90% range above zero against "same as today" and against chance; ahead of "always windy"; still ahead of all three when calls match events.
- **FAIL:** the whole range below zero against "same as today" or chance. **UNRESOLVED:** anything else.

**"Always windy"** is new. It calls the windiest stations windy every day, choosing them with hindsight. HRRR must beat it outright, but not by a proven margin: requiring that cut a good forecast's chance at the first look from 61% to 53% (95% to 94% by 2028); lucky passes fell from about 2 to 1 in 100, too few to matter.

## The odds, on made-up weather
Windy rates and HRRR skill for Colorado come from winters 2023-24 to 2025-26. They assume 94 to 96% good days; in the five past winters 2 of 20 station-winters dropped out, 2 of the 12 judged ones. Rates for the new summits are unknown, so several are shown. 400 runs per line: `python3 scripts/wind/live_core.py odds`.

| | Windy days by May 2027 | PASS, first look | PASS by 2028 |
|---|---:|---:|---:|
| Colorado, winter and HRRR like the past | 98 | 61% | 95% |
| Colorado, two thirds as windy | 64 | 65% | 96% |
| Colorado, HRRR clearly weaker | 98 | 26% | 45% |
| New summits, 3% of days windy | 34 | 15% | 97% |
| New summits, 5% windy | 56 | 77% | 99% |
| New summits, 10% windy or more | 115 | 97% | 100% |
| New summits, HRRR calls half too few | 230 | 1% | 1% |
| **Colorado, HRRR no better than "same as today"** | 97 | 2% | 2% |
| **New summits, HRRR no better than "same as today"** | 115 | 7% | 11% |

The new-summit lines assume HRRR is as skilful there as in Colorado. **The real risk is the "too few calls" line:** HRRR's hills are lower than real summits, and it already called only 0.60 times the windy days at Berthoud. **Passing by luck:** quote up to 11 in 100 per group (the past test's checked figure was 7 to 10), so about 1 in 5 that at least one of the two does.

## No second arm, no NBM
- **A correction per station** cannot be used at a resort without a station, which is nearly all of them.
- **A correction per type of place** would rest on one or two stations per type.
- **A correction from the height HRRR gets wrong** would work anywhere, but four stations cannot fit it. This winter's fifteen may, for a later test. The score prints what is needed.
- A second arm would also roughly double the chance of a lucky pass, to as much as 20 in 100 per group.
- **NBM 5.0:** no verdict. Its own correction needs a winter to fit and another to judge: fit on this one, judge on 2027-28.

## What a PASS allows
- **Colorado four:** "it held in a second test at these stations". Nothing else.
- **New summits:** it works beyond Colorado, and may be the public day-1 gust source in later wind work.
- **Never:** a claim about a resort, day 2, Canada, the Cascades, the Northeast, a paid source or closed lifts.

**Nothing in the app or the forecast changes**, whatever the verdict. Neither group shows that 45 mph closes lifts.

## Meanwhile: work goes on every week
Finding something better does not wait for this test (`claude/plan-wind-development-2026-12-29.md`). That work uses past winters and stations outside this test. It never reads these 15 stations, or any within 2 km, from 1 November 2026 on.

**A better candidate can join this winter.** It gets its own frozen rules and counts from the second day after they reach main. It may use these same stations, because nobody has read them, and it is read at the same look. At most two may join before the first look, and all are reported. None can change this test's verdict.

## Truth and forecasts
- **Colorado:** the same airport reports as before, loaded from Iowa State after April. Nobody loads them earlier.
- **New summits:** the hourly collector already saves them. The source keeps only about 7 days, so a longer outage loses them. About half their reports carry no gust, likely whatever the wind (not proven), so a report without one counts as nothing, not as calm. The past test's rule that 10% of reports must carry a gust applies to the Colorado four only.
- **HRRR:** nothing to save daily. NOAA's archive gave all 906 past runs with no gap; pull it once after April.
- **Terms:** private testing only. No reading or station score is shown.

## Seen already
December 2026 maxima were printed for Wolf Creek, Copper and every new summit (runs 51420693987, 51416319277). The author saw the first two, before writing this; the rest were masked. Single latest readings were printed for Wolf Creek, Copper and Storm Peak (three runs, November and December) and Mammoth summit (run 51387387335). Smaller reads are listed in the rules file. None is a counted day.

## If something is wrong later
There are no amendments. A dated note may settle how a word is read, before any score. A rule that must change closes this test; a new one starts on later days. Anyone who sees a counted day's gust early writes it down here.
