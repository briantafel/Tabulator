# Wind model: updated design and test (2026-12-22)

Design only. No code changed, no job run, no R2 or weather-API data pulled, no wind score computed or seen. Repo read at main `b12982f`. Builds on the three wind docs of 2026-11-23; it replaces their lift hours, their Canadian line and their statement about which history is loaded.

**Status:** the verifier returned PASS WITH FIXES on 2026-12-22. The author applied all 14 fixes the same day, and the verifier re-checked them: PASS. The verifier could not open web pages, so no Synoptic claim or station ID carries its check.

## Decisions for Brian

| # | Decision | My recommendation | Work it starts: agent, model |
|---|---|---|---|
| 1 | Lift hours for the test | **08:00-16:00 local**, as you decided. The vetting doc gets corrected. | none beyond the doc fix |
| 2 | Finish the past-winter wind history? **It is mostly not loaded.** One of five sources ran, and it stopped at October 2024. | **Yes, first.** Free and public. Nothing can be fitted until it is done. | ops, Sonnet 5.6 |
| 3 | Start saving forecast **gusts** from HRRR, NBM and HRDPS? We save only their steady wind today. | **Yes, now.** HRDPS keeps about a day, so each day we wait is lost. | data-engineer, Sonnet 5.6; Opus 5.6 check |
| 4 | **The live veto does not follow your rule.** It uses Snow-Forecast's **mid** tier, nights included, and takes the windiest day of the trip. You decided top tier, lift hours. | **Decided by Brian 2026-12-22: the veto is summit wind in lift hours. If that number is missing, alternate wind data is used. Only when no source has any wind does the resort publish with snow and dashes for wind.** Built behind a switch like any feature. The order of alternates in section 5 is proposed, not yet set by forecasting or checked by the verifier. | product-ux, Sonnet 5.6; alternate order by forecasting, Opus 5.6; verifier, Opus 5.6 |
| 5 | Approve the pass/fail rules in section 4? One verdict this winter, on 2027-04-14. | **Yes**, before anyone sees a score. | forecasting, Opus 5.6; verifier, Opus 5.6 |
| 6 | "Not worse than Snow-Forecast" margin, for the switch only: at most 10 more misses per 100 windy days, and false alarms at most 10 points higher | Approve it for the switch, never as a claim. Until you do, the scorer refuses to use it. | none |
| 7 | Remove the paid veto at resorts with no station? | **No, not this winter.** Later, first veto when *either* source calls it. | none |
| 8 | Synoptic trial | **Don't start it yet.** As we read their pages (not confirmed): it gives 7 days of history, not winters, and you get one trial. Email the five questions in section 6 first. | You send; draft by forecasting, Opus 5.6 |
| 9 | Email NWAC (forecasters@nwac.us) for past winters at their ridge stations? | **Yes.** It could open the Cascades and Mt. Hood, about six app resorts. | You send; draft by forecasting, Opus 5.6 |

**The short version.** Three US ridge stations can start a real test this winter. BC cannot. Expect "unresolved" in April unless one source is clearly better. The best next step is not a model. It is loading the history and saving gusts.

## Two conflicts, settled

### A. Lift hours: 08-16

- Your decision (2026-11-23) says 08-16. The lift-hours low in our temperature model also uses 08-16 (`scripts/temps/lib.js`). The vetting doc says 09-16 and gives no reason.
- It may be a labelling slip: the eight hours of 08-16, named by the hour they *end*, are 09 to 16. I can't prove that.
- **Correct:** `claude/wind-station-vetting-2026-11-23.md`, Criteria section.
- **Does it change event counts?** 08-16 contains 09-16, so it can only add events. How many is unknown, because nobody has read the archive for it.
- **How to measure without peeking:** the reader writes both flags for each station-day. Count the days that are events under 08-16 but not 09-16. That reads observations only, never a forecast.
- **The rule stays 08-16 whatever the count says.**

A reading belongs to the lift day if its period ends after 08:00 and no later than 16:00, local clock time.

This edge is intended, and it differs from `temps/lib.js`, which keeps both the 08:00 and 16:00 readings. Those are temperatures at an instant. A wind maximum stamped 08:00 covers the time before lifts open, so it is left out.

### B. BC has no usable ridge station

**The vetting doc is right about the conclusion and wrong about the reason. The Fable review is right that BC wind is archived, and wrong if that is read as veto truth.**

The vetting doc said the higher partner stations report no wind. They do; the 11-25 probe proved it. But none passes the test for a top-tier station: within 300 m of the top, within 15 km, same ridge, exposed, reports a gust.

Heights are station minus tier, from the repo's tier heights and the 11-25 probe log.

| Resort (top / mid / base, m) | Best station | km | vs top | vs mid | vs base | Verdict |
|---|---|---:|---:|---:|---:|---|
| **BC** | | | | | | |
| Revelstoke (2225 / 1368 / 512) | Caribou Corner 1561 m | 2.9 | -664 | +193 | +1049 | **Mid-tier candidate.** Exposure unknown. Hourly max, averaging unstated |
| | Revelstoke airport 445 m | 4.8 | -1780 | -923 | -67 | Valley check |
| Whistler (2284 / 1480 / 675) | Nesters 662 m | 4.0 | -1622 | -818 | -13 | Valley check, mean wind only |
| | Callaghan 887 m | 12.8 | -1397 | -593 | +212 | Valley check |
| Kicking Horse (2505 / 1848 / 1190) | Upper Beaver 1636 m | 22.0 | -869 | -212 | +446 | Reject: too far |
| | Golden airport 788 m | 5.4 | -1717 | -1060 | -402 | Reject |
| Kimberley (1982 / 1606 / 1231) | Baker East/West Hub 2262 m | 37.2 | **+280** | +656 | +1031 | Reject: height passes, distance fails badly, no gust |
| Fernie (1925 / 1560 / 1195) | Elko 775 m | 19.7 | -1150 | -785 | -420 | Reject |
| | Sparwood CS 1138 m | 35.0 | -787 | -422 | -57 | Reject: too far |
| Red Mountain (2073 / 1628 / 1183) | Nancy Greene 1397 m | 21.3 | -676 | -231 | +214 | Reject: too far |
| Whitewater (2068 / 1836 / 1605) | Nelson CS 536 m | 12.6 | -1532 | -1300 | -1069 | Reject |
| Panorama (2400 / 1790 / 1181) | Redstreak 1009 m | 22.0 | -1391 | -781 | -172 | Reject: too far |
| SilverStar (1916 / 1536 / 1155) | Vernon 484 m | 16.3 | -1432 | -1052 | -671 | Reject |
| Cypress (1439 / 1132 / 826) | West Vancouver 171 m | 5.1 | -1268 | -961 | -655 | Reject |
| Big White, Sun Peaks | none within 40 km | | | | | Nothing |
| **Alberta** | | | | | | |
| Lake Louise (2636 / 2141 / 1646) | Lake Louise 1670 m | 4.3 | -966 | -471 | +24 | Valley check |
| | Yoho Park 1603 m (in BC, true gust) | 13.5 | -1033 | -538 | -43 | Valley check |
| Norquay (2042 / 1790 / 1539) | Banff CS 1398 m, true gust | 3.4 | -644 | -392 | -141 | Valley check |
| Sunshine (2729 / 2194 / 1658) | Bryant 1850 m | 25.6 | -879 | -344 | +192 | Reject: too far |
| Marmot (2612 / 2155 / 1698) | Dorothy 1515 m | 12.5 | -1097 | -640 | -183 | Valley check, exposure unknown |

- **Top-tier veto truth in BC: none.** In Canada, only Le Massif, QC (-84 m, 2.1 km), and 45 mph is rare there.
- **Mid tier in BC: one candidate**, Caribou Corner, after its exposure is checked.
- So a "BC scorecard" would mostly grade valley wind. The Fable review says wind can't be judged this winter *outside* BC. It is the reverse: the only stations that can start a veto test are in Nevada and Colorado.
- Not settled: BC Wildfire stations near SilverStar and Whistler carry gusts from 2024, but we lack their coordinates. The probe printed only the nearest six stations per resort, so anything inside 15 km would have shown.

## What I found that changes the plan

1. **History is mostly missing.** Public airport and pass stations (IEM) loaded October 2023 to October 2024, then hit the time limit with 25 months left (run 45191015482). RAWS, SNOTEL and both Environment Canada histories were only ever dry runs.
2. **Loaded history barely overlaps our past forecasts.** HRRR and NBM history covers the winters of 2024-25 and 2025-26. Station history covers 2023-24, so HRRR and NBM have **nothing to pair today**. Two sources may overlap it at KCPW and KCCU: GEFS steady wind for winter 2023-24, and ECMWF gust for April 2024 only (`NH_WINTERS` in `dynamical_ens.py` loads November to April). That overlap is possible, not checked. It is too coarse or too short to fit on.
3. **ECMWF gust history starts 2024-04-01, not 2021** (`dynamical_ens.py`). The 2021 date in the November plan is true of GEFS only, which carries no gust.
4. **We save a real forecast gust from two sources only:** NWS gridpoint (`wind_gust`) and the ECMWF ensemble (`gust_max`). HRRR, NBM and HRDPS save steady 10 m wind. NBM's comes from 3-hourly snapshots.
5. **Steady wind can't run a 45 mph gust veto as it stands.** On record, NBM's highest wind at any resort in January 2026 was 67.7 km/h. The veto line is 72.4. Raw NBM would have vetoed nothing that month.
6. **Snow-Forecast's wind may be an average, not a gust.** In six Swiss days in November it sat within 3-4 mph of stations' *mean* wind. Thin evidence. If true, the live veto rarely fires when gusts pass 45.
7. **Copper Mountain gusts may be missing live.** On 11-23 the NWS feed gave no gust for KCCU, while IEM history has one in 51% of its wind reports. Check before using it.
8. **Two stations are better placed than we guessed.** Colorado DOT says KCCU stands on the patrol building atop Copper Mountain, and KCPW on a microwave tower above Wolf Creek's top lift. Both structures can distort or raise readings.
9. **One new public candidate: Walton Peak (KC07).** 3,224 m, 4 m above Steamboat's top, 12.9 km away, on what looks like the same range. Not collected. Whether IEM holds it is to be confirmed.

## 1. The reader

**Job:** turn overlapping archive files into one clean row per station-hour and one per station lift-day. Observations only.

| Item | Design |
|---|---|
| Location | `scripts/wind/obs_reader.py`, tests in `scripts/wind/test_obs_reader.py`. Not under `scripts/verify/`: any push there starts a full Verify run, and Verify is short of memory. No shared tables. |
| Inputs | `archive/source=wind-obs/` (downloaded by the job), `src/data/wind-truth-map.csv`, `src/data/resorts.json` for time zones |
| Month trap | Hourly files are filed by the month they were **fetched**. Read the next month's folder too, then filter on `valid_end`. |
| Memory | One month at a time, named columns, mapped stations only |

**Duplicates**

- **Key:** `station_id, variable, valid_end, period_label`. The collector, `wind_dedupe.py` and the 12-18 state doc agree on it. `archive/dictionary.yaml` lines 12-14 give a different key (`valid_start`, no label). That is the general rule for the whole archive, so leave it alone. Add an exception under the `wind-obs` entry.
- **Which copy wins:** highest parser number within the same parser family, then newest `fetched_at`, then `run_id` so the result is repeatable.
- **Copies that disagree** by more than 0.5 km/h are counted and listed. Over 0.1% of keys: stop, red.
- `nws:KCPW` and `iem:KCPW` are one instrument under two names. An alias column says so. They are compared where they overlap and never stacked.

**Gust types stay apart.** Each has its own column. The map names the one type each station is judged on. The reader never fills one from another.

| Type | From | Note |
|---|---|---|
| `nws_gust` | NWS feed | Period not stated |
| `metar_gust` | IEM airport and pass stations | Sent only when gusty |
| `metar_peak` | "PK WND" remark | Live only, not in the history |
| `raws_peak_1h` | RAWS | Hourly peak, sensor at 6.1 m |
| `snotel_max_1h` | SNOTEL | Clearings; never veto truth |
| `eccc_max10` | ECCC 10-minute max | Sampling not confirmed |
| `eccc_gust10`, `eccc_peak1h` | ECCC true gust and hourly peak | Few stations |
| `partner_max1h` | Parks and partner stations | Averaging not stated |
| daily maximum | ECCC daily | Kept out of lift days: it covers 24 hours |

**Hours with no gust reported.** Two rules, by station type.

*SLIDE, STORM and every other non-METAR station:* the hour is unknown, unless the mean alone passes 72.4 km/h, which is an event. We don't know when these networks leave a gust out, so silence proves nothing.

*METAR-type stations (KCPW, KCCU, KC07):*

- Mean wind present and under 53 km/h, no gust: not an event.
- Mean 53 km/h or more, no gust: **unknown**, not a non-event. A mean above 72.4 is an event on its own.
- Mean missing: the hour is missing.
- The rule works only while the gust channel is alive: at least one gust in the past 30 days. Otherwise hours without a gust are unknown. This guards against finding 7.

**Ice.** For ridge stations, these become missing, never calm:

- mean and gust both zero for 3 hours or more
- the same non-zero reading repeated for 3 hours or more
- direction frozen for 6 hours or more with speed under 5 km/h

Each is counted. The reader also reports how complete each station is on days when free-air wind was strong. It reports that only. A model must never decide which observations survive.

**Lift-day rule.** A day counts with at least 6 of 8 hours valid. An event seen on a thinner day is listed as "event on a thin day" and not scored. Counting only the windy thin days would inflate the event rate.

**Output**

- `station_hours`: station, hour end (UTC and local), mean, each gust type, status (measured / no gust under the rule / unknown / iced), number of readings, paid flag.
- `station_lift_days`: station, local date, valid hours, max gust, gust type, `event45`, `event30`, `event45_0916`, status and reason.
- `counts`: per station: days, scored days, events, wind episodes, iced hours, duplicates removed.

**It stops, red, when:** there are no files; a mapped station has no rows; a unit is not km/h or degrees; it meets a new variable, label or prefix; a station's height moves more than 30 m from the map; a month is short of files; duplicates disagree too often; a paid row appears without `--include-paid`.

**It must not:** read any forecast, compute a score, write zero for missing, average two stations, convert between gust types, pick stations itself, or write to the archive.

**Tests:** overlapping pulls give one row; tie-break order; a corrected parse wins; month-edge files; both daylight-saving days; 08:00 and 16:00 edges; each no-gust case, both station types; dead gust channel; ice against real calm; thin day with an event; types never merged; unknown label stops; missing never becomes zero; paid rows blocked.

**The one read-only query that gives real event counts** (not run):

```sql
SELECT station_id, model, variable, period_label,
       count(DISTINCT valid_end) AS readings,
       count(DISTINCT CAST(timezone(tz, valid_end) AS DATE)) FILTER (WHERE value > 72.42) AS windy_days
FROM (SELECT * FROM wind_obs WHERE kind = 'observation' AND unit = 'km/h' AND station_id IN (<mapped>)) JOIN station_tz USING (station_id)
WHERE timezone(tz, valid_end)::TIME > '08:00' AND timezone(tz, valid_end)::TIME <= '16:00'
GROUP BY ALL
```

It counts raw windy days, before the ice and thin-day rules. Owner: ops runs, Sonnet 5.6.

## 2. The first scorecard

**What counts as an event:** station max gust in lift hours over 45 mph (72.4 km/h), strictly over, as in the app. A 30 mph line is printed beside it as a diagnostic.

**Stations**

| Group | Stations | Use |
|---|---|---|
| Top tier, pooled | SLIDE (Mt. Rose), STORM (Steamboat), KCPW (Wolf Creek) | The verdict |
| Top tier, beside it | KCCU (Breckenridge) | Own row, plus the pool re-run with it added. Never in the verdict pool |
| Mid tier | HMDC1 (Homewood, +20 m from mid), Caribou Corner (Revelstoke, +193 m) | Separate table, no verdict. Grades the tier the app uses today |
| Le Massif | Charlevoix | Counts only |
| Valley checks | the November list | Bias only. Never pooled |

**One rule for both doubtful stations:** a station joins the pool only if it is within 300 m of the top, closer to the top than to mid, and on the resort's own ridge.

- HMDC1 fails: 232 m below the top, 20 m from mid. It moves to mid.
- KCCU fails too: 247 m from both top and mid, across the crest, on a building, and perhaps with no live gust. It leaves the pool. This costs about 21 expected events. Keeping it would break the rule we use to reject BC stations.
- KCCU still helps in section 3, where we test a model *at the station*, not a resort.

**Sources**

| Source | What we hold | Days ahead | History |
|---|---|---|---|
| Snow-Forecast top, AM + PM (paid) | period "wind", type unknown | 1-3 | from 2026-10-29 |
| Snow-Forecast as the app uses it: mid, all periods (paid) | same | 1-3 | same |
| **NWS gridpoint gust: the public entry for the verdict** | gust, by the hour | 1-3 | live only |
| ECMWF ensemble (dynamical.org) | gust, 6-hour max, 25 km grid | 1-3 | from 2024-04-01 |
| ECMWF and GFS ensembles (Open-Meteo) | steady wind | not scored | Same models as the two dynamical.org rows, no gust, once a day, being retired |
| NBM | steady wind, 3-hourly snapshots | 1-3 | 2024-26 winters |
| HRRR | steady wind, hourly | 1 only (48 h run) | 2024-26 winters |
| HRDPS | steady wind, hourly | 1 only (48 h run) | live only |
| GEFS, AIFS ensembles | steady wind | 1-3 | GEFS 2020-, AIFS 2025- |
| 700 and 850 hPa wind | free air, 6-hourly | context | never a veto call |
| Persistence: the lift day that has just ended | event or not | 1-3 | the floor to beat |

**How an ensemble calls a veto:** take each member's highest value over the lift-hours blocks. The ensemble says yes if the **median** member is over 45 mph. At least 80% of members must be present, or the forecast is missing. The median is used because it is the ensemble's middle answer and needs no tuning.

NWS is the entry because it is the only public gust with hourly steps and forecaster input. HRDPS has no top-tier station to face in Canada, so it can be saved but not graded.

**Pairing**

- One decision per resort and day, at 18:00 local, for each of the next three days. The same clock as the snow test.
- Public sources use their newest issue **no later than Snow-Forecast's own fetch**. Past-winter runs use issue time plus a fixed publishing delay per model, written down first.
- **With paid inputs off:** each public source uses its newest issue available at 18:00 local. This table is always printed. It needs no Snow-Forecast row, so a refused scrape can't shrink it. It gives no verdict against Snow-Forecast.
- Snow-Forecast may be up to 24 hours old, not 12 as in the snow test. Its top tier comes only from the twice-daily archive pass, which is often refused.
- Six-hour sources use both blocks that touch lift hours, 12-18Z and 18-24Z. That is 04-16 Pacific, 05-17 Mountain and 07-19 Eastern in winter. The extra hours can add false alarms. A version with the 18-24Z block alone is printed beside it.
- A forecast missing part of the day is missing. Missing is dropped for both sides and counted.

**Different kinds of wind, compared fairly.** Two tables, always together:

1. **As issued:** does the source's own number pass 45? This is what a veto would do today. Steady-wind sources will miss a lot here. For a veto, that is a real miss.
2. **Same number of calls:** each source's windiest days are called until it has made as many calls as there were events. Ties are shared. The matching is done **separately for each lead, with the stations pooled**; hits are then added over leads 1-3. Per lead, because a source's numbers shrink or grow with lead. Pooled over stations, because matching each station would quietly correct each one, which we can't do at a resort with no station. A per-station version is printed beside it and decides nothing. This removes the difference between gust and average, and asks whether the source knows *which* days are windy.

No conversion factor is fitted in this scorecard.

**A height gap that favours Snow-Forecast.** Its top tier is forecast for the top. Every public source is archived at the resort's mid-slope map point, on its model's own smoothed ground. As issued, public sources will probably read low. The second table and the past-winter fit are there to show how much of that is fixable.

**Every row prints:** events; events caught; **miss rate** (1 - POD); **false alarms** (calls that were wrong, FAR); CSI; calls divided by events; days; wind episodes; stations. Misses and false alarms sit in separate columns and are never folded into one number. Brier is printed for the ECMWF ensemble only.

**The verdict uses leads 1, 2 and 3 pooled,** because a trip is chosen over those days. Whole dates are resampled, so the three forecasts for one day stay together. Each lead is printed beside it and decides nothing.

**Splits:** by lead and by station. Storm type is not split; the sample is too small.

**Too few events:** under 30 events or 8 separate wind episodes, the cell shows counts and "too few". No rates.

**Ranges:** resample whole date blocks with all stations together. Take the wider of 7-day widened blocks and plain 3-day blocks, as in the snow test. Single-day resampling gave ranges that were too narrow.

**Paid data:** the report is sealed. The public log shows counts only. No Snow-Forecast wind value is printed anywhere.

**What this winter can and cannot show**

- Expected: about **72 events** over 138 days at three stations, using the vetting doc's *assumed* rates (0.25, 0.15 and 0.125 per day). Ice and gaps will cut that. The true count is unknown.
- Synthetic check (made-up seasons, not data): with 72 events the 90% range is about ±0.09 on CSI and ±11 points on misses. Over two winters, about 144 events, it is ±0.06 and ±8.
- A true CSI lead of 0.10 clears the CSI range about half the time in one winter and 8 times in 10 over two. A lead of 0.05 clears it about 2 in 10, then 4 in 10. **That is the CSI range alone.** AHEAD has more checks, so a full pass is less likely than this.
- It **can** show event rates, sensor health, whether any source is badly wrong, and which sources rank windy days well.
- It **cannot** show anything about one resort, Breckenridge, BC, Utah, the Cascades, Wyoming, Montana or the East, or a small difference.

**Rehearse in Switzerland first.** We hold Snow-Forecast's top tier and ridge stations at Swiss resorts since 11-11. Use them to debug the scorer and to learn whether Snow-Forecast's wind behaves like a mean or a gust. It is not evidence for North America. Owner: forecasting, Opus 5.6.

## 3. What past winters can teach us

This is the state **after** decision 2. Today HRRR and NBM have nothing to pair at any station. GEFS steady wind (winter 2023-24) and ECMWF gust (April 2024) may overlap KCPW and KCCU; not checked.

| Resort | Station | Station history | Forecast history that overlaps | Verdict |
|---|---|---|---|---|
| Wolf Creek | KCPW | IEM, decades; gust when reported | HRRR, NBM, ECMWF gust: 2024-25, 2025-26 | **Can fit and test** |
| Breckenridge | KCCU | same | same | **Can fit and test the model at the station.** Not evidence for Breckenridge |
| Steamboat | KC07 Walton Peak | IEM, to confirm | same | **Can fit and test if confirmed** |
| Steamboat | STORM | not in IEM; ask the lab | same if obtained | **Can only test**, this winter |
| Mt. Rose | SLIDE | not in IEM; WRCC may hold it (page not reachable) | same if obtained | **Can only test**, this winter |
| Homewood (mid) | HMDC1 | not in IEM | | **Can only test**, mid tier, this winter |
| Northstar (mid) | KNXN2, TADC1 | IEM RAWS, hourly peak | HRRR, NBM, ECMWF | Mid-tier bias only |
| Le Massif | Charlevoix | hourly mean; daily gust only | HRRR, ECMWF | Nothing useful: no lift-hours gust |
| Revelstoke (mid) | Caribou Corner | none (28 days at the source) | HRDPS has no history | Test only, once vetted |
| Every other app resort | none at the top | | | **Nothing** |
| Snow-Forecast, anywhere | | | no wind *forecasts* before 2026-10-29 | **No past-winter head-to-head.** Its hindcast is not a forecast |

**What to fit: one number per source.** Multiply the source's wind so it calls as many windy days as occurred. Fit on 2024-25, pooled over stations, by matching counts rather than chasing CSI. Judge on 2025-26, untouched. No per-station factors: two or three stations can't support them, and they would teach us nothing about resorts without a station.

**Forecasts are read at the station's own location** for this test, not at the resort's map point. That needs item 8 in the order of work.

**wind-v1** is then the plain average of the scaled sources that are present. A missing source is dropped and the rest re-averaged. No paid input.

**The way past the station shortage.** Our forecast history is stored at resorts. HRRR, NBM and ECMWF gust can be re-read from public storage at *station* locations. Ridge stations that serve no app resort, such as Monarch Pass (3,667 m) and Berthoud Pass (3,808 m), could then join the fit and test. That tests the model, not Snow-Forecast. Owner: data-engineer, Sonnet 5.6; station list by forecasting, Opus 5.6.

## 4. Rules fixed before anyone sees a score

**File:** `scripts/wind/prereg.json`, same style as `scripts/issued/prereg.json`. Every output records its sha256. The scorer refuses to run without it.

```json
{
  "id": "wind-veto-prereg-1",
  "claim_scope": "Winter 2026-27, top tier, the pooled stations only (Mt. Rose, Steamboat, Wolf Creek). No other resort or region.",
  "event": {"truth": "station max gust, lift hours", "lift_hours_local": "period end after 08:00, no later than 16:00", "threshold_mph": 45, "threshold_kmh": 72.42, "strict": ">", "diagnostic_mph": 30, "min_valid_hours": 6, "no_gust_rule": "METAR-type: mean under 53 km/h is no event, 53 or more is unknown. Others: unknown. A mean over 72.42 is always an event."},
  "stations": {"pooled": ["nws:SLIDE", "nws:STORM", "nws:KCPW"], "beside": ["nws:KCCU"], "frozen": "When this file is committed, before the counts-only step. After that a station leaves only by min_truth_share_per_station."},
  "episode": {"rule": "Event days in one region with no gap over one day", "regions": {"Sierra": ["nws:SLIDE"], "Colorado": ["nws:STORM", "nws:KCPW"]}},
  "sources": {
    "public_entry": "nws wind_gust",
    "benchmark": {"source": "snow-forecast", "tier": "top", "periods": ["am", "pm"], "paid": true},
    "reported_only": ["snow-forecast mid all periods", "ecmwf_ifs_ens gust_max", "nbm", "noaa-hrrr", "msc-hrdps", "gefs", "ecmwf_aifs_ens", "persistence", "wind-v1"],
    "ensemble_call": "Yes if the median of the members' lift-hours maxima is over 45 mph. Under 80% of members present: missing."
  },
  "issue_choice": {
    "decision_local": "18:00",
    "verdict_leads": [1, 2, 3],
    "verdict_lead_rule": "Leads pooled, whole dates resampled. Each lead printed beside it, deciding nothing.",
    "matched": "public issue no later than the benchmark's fetch",
    "max_benchmark_age_h": 24,
    "paid_off": "Each public source's newest issue available at 18:00 local. Always printed, needs no benchmark row, gives no verdict."
  },
  "same_number_of_calls": "For each lead, stations pooled: call the source's E windiest station-days, E = events in that lead's scored days, ties shared as fractions. Add hits over leads. CSI = H / (2E - H). E and cuts redone in every draw.",
  "sample": {"first_valid_day": "2026-11-25", "last_valid_day": "2027-04-11"},
  "sample_rules": {"min_events": 50, "min_episodes": 12, "min_event_blocks": 6, "min_stations_with_10_events": 2, "max_station_share": 0.6, "min_forecast_share_each": 0.8, "min_forecast_share_event_days": 0.8, "min_truth_share_per_station": 0.7},
  "report_floor": {"events": 30, "episodes": 8},
  "headline": ["miss_rate", "false_alarm_ratio", "csi", "csi_same_number_of_calls"],
  "range": {"method": "wider of 7-day widened and 3-day plain date blocks", "draws": 10000, "seed": 20261222, "confidence": 0.9},
  "looks": [{"date": "2027-02-02", "shows": "counts, completeness, event rates; no score"}, {"date": "2027-04-14", "shows": "verdict"}],
  "verdicts": {
    "order": ["AHEAD", "BEHIND", "NOT WORSE", "UNRESOLVED"],
    "AHEAD": ["sample_rules met", "CSI difference range low end above 0, as issued", "same, with the same number of calls", "miss rate no higher (point)", "CSI still ahead (point) with KCCU added", "CSI still ahead (point) with each pooled station dropped in turn", "CSI still ahead (point) without the one 7-day block that helps most", "CSI still ahead (point) with the truth line at 65 km/h, and at 80 km/h"],
    "BEHIND": ["sample_rules met", "CSI difference range high end below 0, as issued", "same, with the same number of calls"],
    "NOT WORSE": ["not_worse.status is approved", "sample_rules met", "miss-rate difference range high end at most 10 points", "false-alarm ratio at most 10 points higher (point)", "miss rate at most 10 points higher (point) with KCCU added, and with each pooled station dropped in turn"],
    "UNRESOLVED": "Anything else. Not a pass, a fail or a tie."
  },
  "not_worse": {"status": "pending Brian", "margin_miss_rate": null, "margin_far": null, "proposed": {"margin_miss_rate": 0.1, "margin_far": 0.1}},
  "past_winters": {
    "fit": "2024-25",
    "judge": "2025-26",
    "months": "November to April",
    "looks": 1,
    "candidate": "wind-v1, public only, forecasts read at the station",
    "verdict_leads": [1, 2, 3],
    "stations": ["iem:KCPW", "iem:KCCU", "iem:KC07 only if confirmed before this file is committed"],
    "sample_rules": {"min_stations": 2, "min_events": 40, "max_station_share": 0.7, "min_stations_with_10_events": 2, "min_episodes": 8, "min_event_blocks": 6, "min_forecast_share_each": 0.8, "min_forecast_share_event_days": 0.8, "min_truth_share_per_station": 0.7},
    "floors": ["persistence: the event status of the lift day that ended before the decision", "random: expected CSI of a forecast calling equally often at random"],
    "PASS": ["sample_rules met", "calls between 0.67 and 1.5 times events", "CSI difference range low end above 0 against each floor"],
    "FAIL": ["sample_rules met", "CSI difference range high end below 0 against either floor"],
    "UNRESOLVED": "Anything else. No second look at 2025-26 after any verdict."
  },
  "amendments": []
}
```

Notes on the rules:

- An **event** is one station-day, counted once however many leads forecast it.
- The 80% forecast share is also required among event days, because gaps may cluster in storms.
- **The sample starts 11-25.** For the three pooled stations, 11-24 is already a full lift day. 11-25 is when the last collector change landed (04:42 UTC, before lift hours), so every table starts together. No wind score exists for these days; only row counts have been seen.

**Why these numbers.** All were chosen before any event count was read.

| Rule | Winter 2026-27 | Past winter | Reason |
|---|---|---|---|
| Events | 50 | 40 | About 30% and 20% under what we expect (72 and 50), leaving room for ice and gaps. Fewer gives ranges too wide to use. |
| Largest station share | 60% | 70% | Mt. Rose alone is expected to hold 48%, so 50% could fail by luck. Two stations can't meet 50% without an exact tie. |
| Stations with 10 events | 2 | 2 | So no verdict rests on one mountain. |
| Wind episodes | 12 | 8 | Several windy days in one storm are one piece of evidence, not several. 8 is the November floor; a claim needs more. |

**Verdict on 2027-04-14: NWS gust against Snow-Forecast top**

| Verdict | Needs | What it triggers |
|---|---|---|
| **AHEAD** | Sample rules met. CSI range above 0, as issued **and** with the same number of calls. Miss rate no higher. Still ahead with KCCU added, with each station dropped in turn, without the one block that helps most, and with the truth line at 65 and at 80 km/h. | Claim allowed, in the stated scope only. The public veto may replace the paid one at those three resorts, behind a switch. |
| **BEHIND** | Sample rules met. CSI range below 0, both ways. | Paid veto stays. The public one stays off. |
| **NOT WORSE** | Only if you approve decision 6. The range shows at most 10 points more misses, and the false-alarm ratio is at most 10 points higher (point estimate). Misses stay within 10 points with KCCU added and with each station dropped in turn. | A reversible switch at those three resorts. Never worded as "as accurate as". |
| **UNRESOLVED** | Anything else, including too few events. | Nothing changes. Neither a pass, a fail nor a tie. |

The table repeats the file's `verdicts` block in plain words. If they ever differ, the file rules. They are checked in the order AHEAD, BEHIND, NOT WORSE.

A true tie passes the two main NOT WORSE conditions about 4 times in 10 this winter and 7 in 10 with two winters pooled. A source that truly misses 10 more per 100 passes about 1 time in 20. These come from the same synthetic run as the ±11 and ±8 points in section 2. The extra station checks are not simulated and can only lower these odds.

**Past-winter verdict for wind-v1 (public data, one look, 2025-26)**

- **PASS:** its own sample rules met; calls between 0.67 and 1.5 times events; CSI range above both persistence and a random forecast that calls equally often. Triggers: wind-v1 is frozen and enters the live table, reported only.
- **FAIL:** sample met and the range is below either floor. Triggers: no wind-v1 this winter.
- **UNRESOLVED:** otherwise. In every case there is no second try on the same winter.

**Changing a rule:** only by a dated amendment before the look it affects, saying what and why. Any early read is itself logged as an amendment. Next winter is a new file with its own sample.

**Promoting a whole region** still needs about 100 events and the "ahead" range, as in the November plan.

## 5. Dropping the paid veto where there is no station

**Today it can't be defended, and Snow-Forecast's veto there can't either.** We have never checked it at a North American ridge. That is not a reason to remove it.

**What happens to safety if we just remove it.** `vetoOf` in `src/lib/rank.js` vetoes only when it has a wind number. No number, no veto. The wind part of the ranking is also dropped and the rest re-weighted, so the resort loses its wind penalty too. **A resort in a windstorm could become the top pick with nothing on screen to warn anyone.** So: never remove the paid number without a public one in its place. Brian's rule (2026-12-22): every alternate is tried before a resort goes without wind; dashes appear only when no source has any.

**Does a result at Mt. Rose or Wolf Creek carry to Alta or Stowe?** Not on three stations in two regions. Ridge gusts depend on local shape, and models miss that differently on each mountain.

**Evidence that would make it defensible**

| Test | Bar I would set now |
|---|---|
| Leave one station out | Fit without a station, score on it, repeat. At least 10 ridge stations in 4 regions, each with 20 or more events. |
| It carries | At 8 of 10 held-out stations, calls are 0.67 to 1.5 times events and it beats persistence |
| Region counts | At least 2 held-out stations in that resort's region. No Northeast station means no claim in the Northeast. |
| Against paid | Same stations, same days: at most 10 points more misses, pooled |
| Resort is like the stations | Its top is inside the tested range for exposure, height, and gap between real and model terrain |
| Second truth | Lift wind holds agree in direction |

**Lift holds as a second truth.** This is what skiers actually feel. Save each resort's lift status with its stated reason, starting now, because it can't be refilled. It is noisy: lifts close for ice, staffing and avalanche work. A hold supports a call. No hold proves little. Check each site's terms first. Owner: data-engineer, Sonnet 5.6.

**A product switch, separate from any claim**

1. **Shadow.** Compute the public veto everywhere, show nothing, count disagreements.
2. **Either.** Veto if the paid *or* the public number passes 45. Misses can only fall. False vetoes rise, and we count them. Open this only after the public source passes the past-winter or April rules, so noise can't veto good resorts.
3. **Public only, at the stationed resorts**, after AHEAD or NOT WORSE.
4. **Public only elsewhere**, after the table above, labelled "estimated, not checked at this mountain".

**No veto is ever lost, silently or otherwise (Brian, 2026-12-22).** This holds for steps 3 and 4 and for decision 4. The veto reads summit wind in lift hours. If that is missing, it uses alternate wind data; it goes without a number only when no source has one.

Proposed order of alternates (added by the coordinating session after the verifier's check; forecasting to confirm; none of these is scored yet):

1. Snow-Forecast top tier, lift-hours periods (paid).
2. If missing: the **highest** of the alternates available for lift hours: Snow-Forecast mid tier (paid), NWS gridpoint gust (US), ECMWF ensemble gust (everywhere).
3. If those are all missing: the highest steady-wind model value (NBM, HRRR, HRDPS, GEFS).
4. If there is truly no wind data from any source (Brian, 2026-12-22): the resort is still published with its snow, and wind shows as dashes. The build stays green, but the gap is loud: it is counted, logged by resort and day, and raises an alert. A resort with dashes for wind stays on the list but cannot be named the pick (Brian, 2026-12-22), since it cannot be wind-vetoed.

Taking the highest alternate is the cautious choice: a missed veto costs more than a false one. Every alternate reads low for a summit (mid tier, mid-slope model points, steady wind), so a fallback day under-vetoes. The sheet shows no source label for wind (Brian, 2026-12-22); the source is kept in the job log only. Every fallback is counted by resort and day, and the count is printed in the job log.

Each step has its own switch and can be reversed in one change. Step 4 is not realistic before a second winter, unless NWAC or purchased history arrives. Canada comes last: we save no HRDPS gust yet and have no western ridge station.

## 6. The 14-day Synoptic trial

### Do the terms allow it?

**As we read their pages (not confirmed):** read 2026-12-22 through a page summariser, so read the clauses yourself before signing. The coordinating session, not the verifier agent, read the terms and trial-access pages separately and agrees on the points marked ✓. The verifier could not open web pages and has not checked any Synoptic claim.

- The trial lasts 14 days ✓. A second trial is generally not given ✓ (trial-access page).
- The Weather API trial covers **US networks only** and **7 days of history**. Older data and other countries go through sales. **Only the pricing/free-trial page says this**; the trial-access page does not. One product trial per user is from the same page.
- Public data is limited to internal use unless they agree in writing (2.2(d)) ✓. Commercial use without written consent can end access.
- Restricted data may not be passed on. Their quality-controlled values count as restricted (2.3) ✓.
- Data may not be used to compete with Synoptic (2.4) ✓. A further limit on competing products runs two years past the end (2.8) ✓.
- When the agreement ends, the licences end (9.5(b)) ✓. The page does **not** say whether downloaded data must be deleted ✓.
- The free Open Access plan is for US .edu users on non-commercial work. We don't qualify.

**My reading, not theirs:** private development during the trial is probably fine. Two things are unclear: whether an app meant to earn money counts as commercial while it is being built, and whether anything may be kept afterwards. **Plan as if nothing may be kept** until they say so in writing.

**Ask sales@synopticdata.com before starting:**

1. May we use the data privately to test a forecast for an app that may later charge?
2. May we keep the raw data, or at least our scores, after the trial?
3. Can the trial include November 2024 to April 2026 for about 25 stations? If not, what does that history cost alone?
4. Which of these stations are restricted by their owners?
5. Does an app that forecasts snow and wind count as competing?

### What the trial can and can't do

Seven days back plus 14 live is 21 days. At the assumed rates that is 3 to 5 windy days per station, from a few storms shared by all of them. **It cannot score anything.** Its value is sensor height, gust period, siting and which stations really report. With history it becomes the most useful wind data we could get.

**Free check first.** SLIDE, STORM and one Yellowstone Club station already reach us through the public NWS feed. Ask that feed for each ID below by name. Any that answer need no trial. Owner: data-engineer, Sonnet 5.6, one small read-only job.

### Stations, in order

IDs were read from University of Utah MesoWest status pages and NWS Reno. "vs top" is station minus top tier. **TC = to confirm from Synoptic metadata.** Distance and exposure are TC for all. NWAC heights are my reading of the digits in the ID (CMT69 = 6,900 ft).

**First: metadata only, for stations we already use.** SLIDE, STORM, KCPW, KCCU, HMDC1, KC07.

**A. One ridge station per major resort**

| # | Resort | Station | vs top, m | Why |
|---:|---|---|---:|---|
| 1 | Alta, Snowbird | AMB Alta Mt. Baldy | +1, +22 | Two resorts, no Utah truth today |
| 2 | Jackson Hole | JHS Summit; JHRV Rendezvous Bowl | TC; -248 | No Wyoming truth |
| 3 | Palisades | SIBSV Siberia; SUMAM Ward | -91; -109 | Two ridges, joins SLIDE in Tahoe |
| 4 | Mammoth | MTH11 Gondola 2; MTH23 Top of 3 | -172; -184 | Windy, powder resort |
| 5 | Crystal | CMT69 Summit | -34 | Cascades. Skip if NWAC says yes |
| 6 | Mt. Baker | MTB50 Pan Dome | -27 | same |
| 7 | Stevens Pass | STS54 Tye Mill | -135 | same |
| 8 | Mt. Hood Meadows | MHM73 Cascade Express | 0 | same |
| 9 | Kirkwood | KWSIX Chair 6 Ridge | -187 | Ridge by name |
| 10 | Snowbasin | OGP Mount Ogden | +79 | Northern Utah |
| 11 | Grand Targhee | GTFM Fred's Mountain Summit | TC | Second Wyoming station |
| 12 | Arapahoe Basin | CAABT Summit | TC | No truth today |
| 13 | Breckenridge | CABP6 Peak 6 | TC | Checks KCCU from the right side of the crest |
| 14 | Telluride | CAGDH Gold Hill | TC | San Juans, with KCPW |
| 15 | Aspen Highlands | CAHPK Highlands Peak | TC | |
| 16 | Vail | CAVPQ patrol headquarters | TC | |

**B. If the limits allow**

- Park City PKC Jupiter (+1); Brighton BRW Great Western; Solitude SOLSM Summit; Powder Mountain UTPW3 James Peak
- Mt. Hood Skibowl GVT50 Summit (-20)
- Crested Butte CASCP Irwin Ridge Top (distance TC); Wolf Creek CAWCP

**C. Wanted, no confirmed ID (TC):** Snowbird Hidden Peak, Taos, Whiteface summit, Mt. Mansfield (Stowe, Smugglers' Notch), Mt. Bachelor summit, Big Sky's Lone Mountain (LMTMT is listed inactive), Whitefish. The East matters most here: it has no truth at all.

**Not worth pulling**

- Heavenly (HVR stations: none reported 12-13 to 12-22). Sun Valley SVB and Cardiff Peak IFF (no reports in the October list).
- Timberline TIM70 (-469 m).
- Anything in Canada: outside the trial.

**What to pull:** mean wind, gust, peak wind, direction, their times, temperature (for ice). Metadata: height, coordinates, sensor height, sensor and siting history, period of record, network, restricted flag. Raw values, with their quality control off. Synoptic says gust rules differ by network, so keep gust and peak apart.

**How to hold it:** its own archive source, `synoptic-obs`, tagged paid, with a delete-by date, so it can be removed in one step. You enter the token as `SYNOPTIC_TOKEN`; it never goes in chat. Start only when the reader exists and sales has answered, in a stormy spell. Owner: data-engineer, Sonnet 5.6; Opus 5.6 check.

## Order of work, by accuracy gained per effort

| # | Work | Agent, model | Waits for |
|---:|---|---|---|
| 1 | Save gusts from HRRR, NBM, HRDPS (confirm the HRDPS field name first) | data-engineer, Sonnet 5.6 | Decision 3 |
| 2 | Finish the station history: IEM, about two more runs like the first; then RAWS, then SNOTEL. ECCC last (valley sites). | ops, Sonnet 5.6 | Decision 2 |
| 3 | Emails to NWAC and Synoptic | you; drafts Opus 5.6 | Decisions 8, 9 |
| 4 | Free station check by ID; is KC07 in IEM; do KCCU gusts arrive live | data-engineer, Sonnet 5.6 | your go |
| 5 | Commit the rules file and station map, which freezes the stations; correct the vetting doc; add the wind-obs exception to the dictionary | forecasting, Opus 5.6; verifier, Opus 5.6 | Decisions 1, 5, 6 |
| 6 | Reader and tests | data-engineer, Sonnet 5.6, to this design; verifier, Opus 5.6 | 5 |
| 7 | Counts only, no score | ops runs, Sonnet 5.6; forecasting reads, Opus 5.6 | 6 |
| 8 | HRRR, NBM and ECMWF gust history at resorts and at the ridge stations' own locations | data-engineer, Sonnet 5.6 | 1, 2 |
| 9 | Scorer, rehearsed on Swiss data | forecasting, Opus 5.6; verifier, Opus 5.6 | 6 |
| 10 | Past-winter fit and its one look | forecasting, Opus 5.6; verifier, Opus 5.6 | 7, 8, 9 |
| 11 | Your veto definition (summit wind, lift hours) behind a switch, with the alternate-wind chain, no source label on the sheet, a fallback count in the log, and dashes plus an alert when no wind exists at all, plus the change count | product-ux, Sonnet 5.6; data-engineer, Sonnet 5.6 for the public gust feed; forecasting, Opus 5.6 | Decision 4 (made); alternate order confirmed |
| 12 | Save lift status | data-engineer, Sonnet 5.6 | terms check |

For item 11: the live file holds only Snow-Forecast's mid tier. Using the top tier means more paid page requests, or reading it from the archive pass. The count needs only the archive.

## What this does not show

- No score. Nothing here says any source is good, or that public beats paid.
- Event rates are the vetting doc's assumptions. No count has been read.
- **The synthetic check was not saved.** It was a throwaway script. What it did, so it can be rebuilt (seed 20261222, 800 made-up seasons per case):
  - Stations at daily event rates 0.25, 0.15 and 0.125; 138 days, or 276 for two winters.
  - Storms: a daily index with day-to-day correlation 0.6, half shared by all stations.
  - Two sources, each catching 50-75% of events with 40% of calls false. Their errors correlate at 0.6. One lead only.
  - Ranges: 600 resamples, the wider of widened 7-day blocks and plain 3-day blocks.
  - With two equal sources it called a false winner about 8% of the time, against a 10% target.
  - Real ranges could be wider or narrower. Three pooled leads, ice and the extra AHEAD checks were not simulated.
- Exposure is confirmed only for KCCU and KCPW, from Colorado DOT. Sensor height is unknown at all three pooled stations and at KCCU.
- Whether HRDPS publishes a gust we can read, and whether IEM holds KC07, are not confirmed.
- Whether Snow-Forecast's wind is a mean or a gust is not settled.
- The other two MesoWest lists (avalanche centres and Colorado's CAIC) were stored copies from 2026-10-28.
- Pages I couldn't open: Synoptic's trial sign-up page, MesoWest's Snowbird and Mammoth lists, and WRCC's Slide Mountain page.

## Sources

**Repo at `b12982f`:** `scripts/archive/` (`wind-obs.js`, `wind-obs-run.js`, `wind_dedupe.py`, `wind-backfill.js`, `wind-probe.js`, `extra_models.py`, `nbm.py`, `dynamical_ens.py`, `upper_air.py`, `nws.js`, `snow-forecast.js`, `sf-hindcast.js`); `scripts/parse.js`; `scripts/verify/` (`digest.py`, `build.py`, `windows.py`); `scripts/issued/prereg.json`; `scripts/temps/lib.js`; `src/lib/` (`rank.js`, `scoring.js`, `constants.js`); `src/data/wind-stations.json`, `src/data/resorts.json`; `public/forecast.json` (tier heights only); `archive/dictionary.yaml`. No `ops/` registry folder exists.

**Existing run logs reused, none started:** 45191015482 (history load), 45189542540, 45190304028, 45190677099, 45190770832 (dry runs), 45230058614 (archive check, 11-23), 45547628527 (station probe, 11-25), 50733021942 and 50735120933 (ECCC recovery).

**Project docs:** wind-model-plan, wind-station-vetting and wind-history-sources (2026-11-23); state-2026-11-25-wind-w0-rerun; state-2026-11-25-wind-collector-fix; fable-review-2026-12-22; state-2026-11-15-first-digest; state-2026-11-24-nbm-backfill; preread-A-data-weights-scoring-2026-12-21; accuracy-plan-2026-11-22; RESUME-ARCHIVE.

**Web:**
- Synoptic terms: https://synopticdata.com/tcs
- Trial: https://synopticdata.com/pricing/free-trial/ and https://docs.synopticdata.com/account/trial-access
- Open Access: https://synopticdata.com/pricing/open-access-pricing/
- Data disclaimer: https://synopticdata.com/data-disclaimer/
- Gust and peak wind: https://docs.synopticdata.com/services/wind-gusts-and-peak-winds
- Station metadata: https://docs.synopticdata.com/services/metadata
- MesoWest station lists: https://mesowest.utah.edu/cgi-bin/droman/station_status_monitor.cgi?mnet=37 (NWAC), and the same page with mnet=6 (avalanche centres), 8 (Snowbasin), 46 (CAIC), 48 (Bridger-Teton), 111 (Park City), 212 (Palisades), 270 (Heavenly)
- Older Utah list with heights (AMB, OGP, PKC): https://home.chpc.utah.edu/~u0035056/old_content/html/wx/mountain_0411.html
- NWS Reno mountain stations: https://weather.gov/rev/remotedata
- Jackson Hole station heights: https://opensnow.com/location/jacksonhole-summit/weather-stations
- Colorado DOT: https://www.codot.gov/programs/aeronautics/Mountain%20AWOS%20Sites, https://codot.gov/programs/aeronautics/mtnawos/CCU, https://codot.gov/programs/aeronautics/mtnawos/CPW, https://codot.gov/programs/aeronautics/mtnawos/C07
