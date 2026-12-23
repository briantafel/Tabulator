# Wind veto: confirmed order and build spec (2026-12-22)

By forecasting (Opus 5.6), for data-engineer, product-ux and ops. No app code changed, no job run, no score computed. Background: `claude/wind-model-design-2026-12-22.md`, decision 4 and section 5.

**Status:** the verifier returned PASS WITH FIXES on the first version. This version applies them and has not been re-checked.

**Branch from the latest `origin/main`, not `b12982f`.** At 791f734 main was two data commits ahead; no code had changed, so the line numbers in section 12 still held.

**Fixed by Brian, 2026-12-22**
- The veto is summit (top tier) wind, 08-16 local, over 45 mph.
- If that is missing, use alternate data.
- Only when no source has wind: publish with dashes, green build, counted, logged, alerted, and never named the pick.
- No wind source on the sheet; it goes in the job log only.
- All of it is behind a switch that is off by default.

## 1. The order

| Step | Value used |
|---|---|
| **1. Summit** | Snow-Forecast **top** tier, the higher of AM and PM. If a mid-tier scrape is newer than the summit one, the higher of the two. |
| **2. Alternates** | The **highest** of every other source that covers the day (section 2), gust or steady |
| **3. None** | Dashes |

Step 2 is used only when step 1 has no usable value. None of this has been scored. It is a safety rule, not an accuracy claim.

**What changed from the proposal**

1. **Steady-wind models move up into step 2.** A gust is at least as strong as the steady wind, so a steady forecast over 45 mph also means a gust over 45. The proposed step 3 would almost never run, because ECMWF's gust covers every resort. Canada would then rest on a 25 km gust while a 2.5 km HRDPS value sat unused.
2. **Snow-Forecast's night period is left out.** Six-hour model blocks count if they touch lift hours at all, so they can still reach into early morning or evening.
3. **An ensemble gives its middle (median) member**, never its highest. The highest of 51 members would veto on noise.
4. **A newer mid-tier scrape can raise an older summit value**, never lower it. Mid-mountain over 45 mph is a warning for the summit too.

**Is "highest of" too jumpy?** It can only add vetoes, and I can't measure how many are false without station truth. I still confirm it, for two reasons:
- Every alternate is for mid-mountain or for smoothed model ground, so each should usually read low for a summit.
- A missed gale costs more than a false one.

The build logs how often step 2 disagrees with step 1 (section 7). If one source causes most of the disagreements, forecasting revisits it.

## 2. Sources and age limits

Everything is already in the R2 archive. **No new request to any site, paid or free.** The archive pass already fetches the top tier twice a day.

| Log code | Archive source / model | Variable | Usable while |
|---|---|---|---|
| `paid-top` (step 1) | `snow-forecast`, tier `top` | `wind_speed`, periods `am`, `pm` | fetched 26 h ago or less |
| `paid-mid` | `snow-forecast`, tier `mid`; also `public/forecast.json` | same | fetched 26 h ago or less |
| `nws-gust`, `nws-steady` | `nws` (US) | `wind_gust`, `wind_speed` | fetched 26 h ago or less |
| `ecmwf-gust` | `dynamical-ens` / `ecmwf_ifs_ens` | `gust_max`, median member | issued 42 h ago or less |
| `ecmwf-steady`, `gefs-steady`, `aifs-steady` | `dynamical-ens` / `ecmwf_ifs_ens`, `gefs`, `ecmwf_aifs_ens` | `wind_speed_max`, median member | issued 42 h ago or less |
| `ecmwf-om-steady` | `open-meteo-ensemble` / `ecmwf_ifs025` | `wind_speed_max`, median member | fetched 28 h ago or less |
| `nbm-steady` | `nbm` | `wind_speed_max` | issued 24 h ago or less |
| `hrrr-steady` | `noaa-hrrr` | `wind_speed_max` | issued 18 h ago or less |
| `hrdps-steady` | `msc-hrdps` | `wind_speed_max` | issued 18 h ago or less |

- **Why 26 h for the archive pass:** passes start at 06:45 and 21:45 UTC. After one refused pass, the older one must last 24 h plus the next pass's own run time, seen at up to about 70 minutes with retries. 26 h covers one refused pass, not two. A day-old summit forecast should beat a fresh one for mid-mountain. That is judgment, not a score.
- **Why 42 h for the ensembles:** ECMWF and GEFS are archived from the 00z run only, so one run must last until the next arrives.
- **Why 28 h for `ecmwf-om-steady`:** it is fetched once a day in a pass of up to 2.5 hours. It is the same model as `ecmwf-steady`, so it is a backup path, not a second opinion.
- Upper-air (700 and 850 hPa) wind is never used.
- A source that doesn't cover a resort or day is simply absent. It is never zero.

**Days covered**
- The chain fills local today through today + 6.
- Snow-Forecast's six days are the only days that are scored or vetoed today. That stays.
- Days 7-10 are unchanged: they keep the ECMWF steady wind from `projections.json`, which is shown and never vetoes.
- All 68 app resorts are in the US or Canada: 48 have an NWS point and 20 are Canadian. Resorts elsewhere are archive-only.

## 3. One value per resort and day

1. **Unit** is km/h. All these archive rows are already in km/h. Any other unit is an error, never a guess. Drop and count values outside 0-300.
2. **Lift window** is 08:00-16:00 in the resort's `tz`, daylight saving included. The local date is the lift day.
3. **Snow-Forecast.** Match rows by `period_label` and local date. Use the newest snapshot that has **both** AM and PM; the value is the higher. Never use night. On **today only**, if no snapshot in the limit has both, PM alone counts.
   - AM and PM are assumed to be 06-12 and 12-18, so up to two hours on each side fall outside lift hours. The source can't be split finer.
4. **Newer mid scrape.** Compare the summit snapshot's fetch time with the newest mid value, from the archive or `forecast.json`. If mid is newer, step 1 uses the higher of the two.
5. **Resorts with two pages** (Palisades, Park City): use the higher of the two from the same snapshot. If only one page is there, use it and log it.
6. **`forecast.json` as `paid-mid`:** used when its `generatedAt` is newer than the archive's mid snapshot. Take the higher of the AM and PM `periods`. For the two double resorts, `periods` holds the first page only, so take the higher of `periods` and `windMax`. That can include night.
7. **All other sources.** Count **every** block or NWS period that overlaps the window at all. The day is covered if the counted blocks overlap the window by 6 hours or more. On today only, the need drops to the hours left before 16:00, if that is under 6. Use the newest run that covers the day. Never mix two runs of one source.
   - In winter the two ECMWF blocks reach 04-16 Pacific, 05-17 Mountain and 07-19 Eastern. The extra hours can add false vetoes. This matches the wind test design.
8. **Ensembles.** Take each member's highest value over the counted blocks, then the median across members. At least 80% of members must be complete (51, or 31 for GEFS), or the source is missing that day.
9. **Threshold.** The veto compares the unrounded value with `45 * 1.60934` km/h, the app's own factor. Over means strictly over.
10. **What is stored.** The unrounded value, with one exception: if it is over 45 but under 46 mph, store `46 * 1.60934`. So 45.3 is vetoed and shows as 46, never as "45".
11. **Expiry.** Each value carries `until`: the moment its winning source passes its age limit.
12. **Today after 16:00 local** with no value: leave the day out. Lift hours are over, so it is not a gap.
13. **Gap.** Any other day with no value from any source is `null`.

**Trip window.** Wind is the windiest forecast day, as today. One addition for gaps:

| Forecast days in the window | Wind shown | Result |
|---|---|---|
| No gaps | windiest day | as today |
| A gap, and a known day over 45 mph | windiest known day | vetoed |
| A gap, and no known day over 45 mph | dashes | shown, **held**: can't be the pick |

## 4. What the sheet shows, and the paid data

**One number everywhere** (design C). The chain value replaces `windMax` on Snow-Forecast's six days. The table, day rows, chart, markers, wind score, words and veto all read it, so they can't contradict each other.

**Paid-data exposure, stated plainly.** On most days that number is Snow-Forecast's summit wind, which is paid.
- The repo and the Pages site are public. Once `public/wind.json` is published, anyone can read those values, even with every phone's toggle off.
- Git history keeps every version after the file is deleted.
- Snow-Forecast's mid-mountain values are already public in both places, in `public/forecast.json`.
- **Before the first preview, this feature publishes nothing paid.** The job writes no file, in off and in count mode. If the switch is later turned off again, the last `wind.json` stays in the repo and on the site.
- **Setting the switch to `"preview"` is the moment the summit values become public. It needs Brian's explicit confirmation first.**

**Brian, 2026-12-22, verbatim:** "the summit paid number will never be seen by anyone. This is a kincommercial app right now. We can note it, and work to remove them in the background, removing them at a later date."

The coordinating session reads this as: accept showing the value for now, in a noncommercial app, and track the removal. The first sentence could also mean the number must not be visible at all. This build is safe under either reading while the switch is off. The preview question in section 10 settles it.

**Known debt: remove paid values from the app and the repo**

| | |
|---|---|
| What | Summit values in `public/wind.json`, mid-mountain values in `public/forecast.json`, and daily snow in `public/history.json` |
| Owner | data-engineer (Sonnet 5.6). Forecasting (Opus 5.6) says when public wind is good enough. |
| First step for wind | `--paid=off` already publishes from public sources alone |
| Also decide | Whether to clean git history. Brian's call: deleting a file doesn't remove old versions. |
| Must be done before | Any commercial use, or the end of the paid subscription |

**Side effect.** The markers (18 and 31 mph) and the wind words were set against mid-mountain wind. Summit wind usually runs higher, so expect more red markers and more "howling". The thresholds do not change in this build. The count in section 7 shows how many.

## 5. The shared file: `public/wind.json`

```json
{
  "version": "wind-chain-1",
  "generatedAt": "2026-12-22T22:20:00.000Z",
  "forecastGeneratedAt": "2026-12-22T21:07:00.000Z",
  "units": { "wind": "km/h" },
  "rule": "strongest forecast wind, 08:00-16:00 local",
  "resorts": {
    "alta": { "days": [
      { "date": "2026-12-23", "windMax": 65, "until": "2026-12-23T23:45:00.000Z" },
      { "date": "2026-12-24", "windMax": null, "until": "2026-12-23T04:20:00.000Z" }
    ] }
  }
}
```

- `forecastGeneratedAt` is the stamp of the `forecast.json` the build read, written even with `--paid=off`. When the app's `forecast.json` is newer than it, or it is missing, the app takes the higher of the file's value and the mid-mountain wind.
- `null` is a gap. Its `until` is `generatedAt` + 6 h.
- The file carries no source, step or label.

**How the app reads one forecast day with the switch on, in this order**

1. Entry with a number and `until` still ahead: use it.
2. Gap entry with `until` still ahead: use the mid-mountain wind in `forecast.json` if it is there. That is the higher of the AM and PM `periods`; for Palisades and Park City, the higher of `periods` and `windMax`. Otherwise the day is a gap.
3. No entry, an expired entry, or no file: use the day's `windMax` from `forecast.json`, as today. **If that is null, the day is a gap.**

**Any gap on a forecast day holds the resort**, whichever rule produced it, unless a known day is already over 45. Days 7-10 never hold a resort.

A broken wind job therefore falls back to today's veto, and a resort with no wind at all can't be the pick.

## 6. Who builds what

**Switch:** `forecast.summitWind`, kind `row`, no parent, storage key `summitWind`. Missing means off. Site file starts at `"off"`. Settings label: "Wind", with choices "Mid-mountain" and "Summit, lift hours".

**data-engineer (Sonnet 5.6)**

| File | Work |
|---|---|
| `scripts/wind/chain_read.py` (new) | Reads the section 2 rows from R2 with DuckDB, in the style of `scripts/blend/nbm_snowline.py`. Pick files by date in the name; look back 3 days, across a month edge. Cast times to epoch in SQL. Writes `out/wind-sources.json`. One unreadable source is a warning and counts as missing. |
| `scripts/wind/chain.js` (new) | Pure functions for section 3. Sources, limits, codes and paid/public in one table. No network. |
| `scripts/wind/build.js` (new) | Runs the chain, prints the log and count, writes `public/wind.json`. `--count`: log only, writes nothing. `--paid=off`: drops both paid codes, `forecast.json` included; may publish. |
| `scripts/wind/alert.js` (new) | Opens, comments on and closes the "Wind missing" issue (section 7) |
| `archive/dictionary.yaml` | One entry for the derived file, saying it can hold paid values |

**product-ux (Sonnet 5.6)**

| File | Work |
|---|---|
| `src/lib/wind.js` (new) | `applyWind(feed, wind, now)` for section 5, skipping projected days; a gap day gets `windMax: null, windGap: true`. `windowWind(days)` returns `{ wind, windHeld }` for the section 3 table. |
| `src/lib/flags.js`, `public/flags.json` | The switch, off |
| `src/lib/forecast.js` | Fetch `wind.json` only when the mode is not off |
| `src/App.jsx` | Apply in **both** the `base` and `feed` memos, last. Run it when the switch is on **even if the file is missing**, so rule 3 still holds null days. Settings row, shown when the mode allows it. |
| `src/lib/scoring.js`, `verdict.js` (`extremes`), `voice.js` (`read`) | Take window wind from `windowWind`. `score()` also returns `windHeld`. All three compute wind separately today and would disagree on a gap. |
| `src/lib/rank.js` (`bestOf`) | First, resorts neither vetoed nor held; else vetoed ones that are **not held**; else `null`. The table and `tripVerdict` must accept `null` (no coral row, no sentence). |
| `src/lib/outlook.js`, `src/components/Radar.jsx` | See below |

`windTxt(null)` already prints a dash, and the "unknown wind" copy exists.

**Radar "best bet" (product-ux).** With the switch on, the paragraph skips resorts that are vetoed for any deal breaker (wind, cold or warm) or held.
- Pass `outlook()` a set of ids to skip, worked out with `score()` over the radar's own window, today to the last forecast day.
- Skipped resorts are left out when choosing the best-bet range, the state or resort it names, and the amount beside that name.
- The "storm is moving through" part still counts every resort. It describes weather, not a recommendation.
- If every resort is skipped, or the best one left has under `QUIET_IN` (1 inch), make no recommendation: leave out the best-bet sentence **and** the "strongest move" sentence that follows it. In the older wording, drop everything from "The best bet" onward. Test each case.
- Switch off: no set is passed and the text is identical to today's.

**ops (Sonnet 5.6), not the two builders:** new `wind.yml`, dispatch only.
- Start every 3 hours (offset 0), and at the end of `archive.yml` with `force=true`.
- A red run raises an issue: add an "Open an issue on failure" step like the one in `blend.yml`, titled "Wind build failed".
- Put `count` in the `run-name` of count runs, as `archive.yml` does for retries, so the watchdog can ignore them.
- Main only; own concurrency group; `issues: write`; publish with `scripts/ops/publish-whole-file.js`; then redeploy.
- Run `scripts/wind/alert.js` after a publish. Add `scripts/wind/test_chain_read.py` to `python-tests.yml`.
- **Watchdog entry:** when the switch is not off and the last successful `wind.yml` run on main is over 7 h old (two missed starts), raise one deduped issue, "Wind build stopped". Same open, remind and recover rules as the other watchdog checks. `count` runs don't reset it.
- Never upload `out/` as an artifact. It holds paid rows and the repo is public.
- Follow `claude/safe-change-checklist.md`.

**How the inputs combine**

| Input | Switch off | Switch preview or on |
|---|---|---|
| none | does nothing, says so | builds, unless the live file is under 2.5 h old; then skips and says so |
| `force=true` | does nothing, says so | builds whatever the file's age |
| `count=true` | reads and logs, writes nothing | same |
| `count=true` and `force=true` | same as `count` | same as `count` |

- `paid=off` works with any row. It changes the inputs, never whether the job publishes.
- `paid=off` lasts one run. The next scheduled run uses paid again. Making it last is a one-word default change in `wind.yml`.
- The skip check runs before anything is read. **data-engineer owns it:** `node scripts/wind/build.js --plan`, with the same inputs, prints `go` or `skip` and the reason, and reads only the flags and the live file. ops' `wind.yml` runs it first and runs `chain_read.py` and the build only on `go`.

## 7. Log, alert, change count

**Never print a paid value.** Logs hold codes, counts, resorts and dates only, in every mode. Public annotations and issues don't name the paid source.

Every run prints:
- resort-days on step 1, step 2 and gap, by days ahead;
- how often a newer mid scrape raised step 1;
- step 2 wins by code;
- one line per step 2 or gap day: resort, date, code;
- each source's newest time and age, and what was dropped as too old.

**Denominator for every share:** app resorts x 7 days, less the "today after 16:00" days that were left out. Print it beside each percentage.

| Case | Build | Alert |
|---|---|---|
| Any gap, however many | green, published with dashes | `::warning::` with the count and share, and the "Wind missing" issue |
| Over 25% of resort-days on step 2 | green, published | `::warning::` |
| The read itself fails: nothing readable from the archive, or a wrong unit | **red, not published** | failure issue. The app keeps the last file, then falls to section 5 rule 3. |

**The "Wind missing at some resorts" issue** (`scripts/wind/alert.js`, label `wind-missing`):
- Opened on the first published run with a gap. Lists resort and date.
- One comment a day at most while gaps last.
- Closed by the script, with a comment, on the first published run with no gaps.
- `count` runs never touch it. If the script fails, the run goes red, but the file stays published.

**Change count, printed every run (counts only)**
1. Resort-days over 45 mph: today's rule, new rule, both, only today's, only new. By days ahead, and for 4-day windows. Denominator: resort-days on Snow-Forecast's six days where both rules have a value.
2. The same at 31 mph (red markers).
3. Where step 1 exists: how often step 2 would have agreed, over-called or under-called. In total and by code. Denominator: resort-days with both.
4. Vetoes with paid sources off, against vetoes with them on.

Item 3 compares forecasts with each other. It says nothing about which is right.

**What I could compute offline.** Snow-Forecast's mid tier in 51 past copies of `forecast.json` (2026-11-25 to 12-22), skipping the two double resorts. The issues overlap, so these are not independent days.

| Mid tier only | Today (all periods) | AM and PM only |
|---|---:|---:|
| Resort-days over 45 mph, of 18,324 | 69 | 35 |
| Resort-days at 31 mph or more | 1,198 | 788 |
| 4-day windows over 45 mph, of 3,054 | 43 | 17 |

So dropping night removes about half of today's wind vetoes, before summit wind adds any.

**The full count can't be done offline.** The top tier is only in private R2, which this session can't read. The first `count=true` run gives it.

## 8. Tests

**`test/wind-chain.test.js`**
- step 1 wins even when an alternate is higher;
- a newer mid scrape raises step 1, a lower one doesn't, an older one is ignored;
- night is ignored;
- a snapshot at 26 h 01 min is dropped;
- an older snapshot with both periods beats a newer one with PM only;
- today with PM only; today after 16:00 gives no entry;
- a block with one hour in lift hours counts; one that ends at 08:00 doesn't; 5 h of coverage is missing;
- Pacific, Mountain and Eastern zones, and both clock-change days;
- median, not highest, member; 79% of members is missing;
- steady 50 beats gust 40;
- 45.0 mph is not over; 45.3 is over and is stored as 46;
- two-page resorts, including `periods` against `windMax`;
- wrong unit throws; nothing at all gives `null`, never 0.

**`test/wind-build.test.js`**
- all gaps still publishes and exits 0; nothing readable, or a wrong unit, writes nothing and exits 1;
- every cell of the inputs table in section 6; off and count write no file;
- `--paid=off` publishes, and no paid row affects the result;
- with paid summit at 137 and mid at 139, neither value nor its mph form appears in the log, summary or annotations, in any mode;
- no source code appears in the file.

**`test/wind-alert.test.js`**: open, one comment a day, close, and no action on `count`.

**`test/wind-app.test.js`**
- switch off gives output identical to today's for feed, score, verdict, voice and radar text;
- expired, absent and missing-file days match today's wind;
- a null `windMax` under rule 3 holds the resort, with and without a file;
- each row of the section 3 window table;
- shown wind, veto, marker and words agree;
- days 7-10 unchanged, and a null there holds nothing.

**Existing files to extend**
- `test/rank.test.js`: a held resort is never the pick, including with the most snow, and when every other resort is vetoed. All held gives `null` with no crash.
- `test/outlook.test.js`: skipped resorts are never named as best bet; all skipped drops the sentence; the storm part is unchanged.
- `test/flags.test.js`: it pins 25 switches and the storage map. Update both. Never assert the live value.

**`scripts/wind/test_chain_read.py`**: a small synthetic archive, including a month edge and a missing source.

Run the full suite both ways before each push.

## 9. Order of release

1. Verifier re-checks this spec.
2. Build, with the switch off. Verifier checks the code.
3. One `count=true` run. It publishes nothing. Forecasting reads the counts.
4. **Brian sees the count and confirms the summit values may become public.** Only then is the switch set to `"preview"`.
5. `"on"` for everyone is his separate decision.

## 10. For Brian

| Question | When | Default |
|---|---|---|
| `"preview"` puts Snow-Forecast's summit wind in the public repo and site, and git history keeps it. OK? | before `"preview"` | Stay off until you say yes |
| With the switch on, the radar "best bet" skips resorts with any deal breaker in the next six days, or with no wind data. In a big storm that may skip the snowiest places. Switch off changes nothing. | before `"preview"` | Yes |
| The written read-out under that paragraph is made once for everyone, so it can't follow a phone's switch. It may still lead with a range the paragraph now skips. | before `"on"` | Accept in preview; fix before `"on"` |
| Leave days 7-10 as they are: shown, never vetoed? | any time | Yes |

## 11. Left for later

- Remove paid values (section 4, known debt).
- A veto when *either* the paid or the public number passes 45.
- HRRR, NBM and HRDPS gusts, once we save them.
- Refitting the days 7-10 wind to summit level. It is scaled to the mid tier now, so wind may drop between day 6 and day 7.
- Any correction for height. That needs scored data.
- The written radar read-out (`scripts/write-readout.js`), before the switch goes to `"on"`.

## 12. Checked in code

| Statement | Where |
|---|---|
| App scrape reads mid tier only | `scripts/scrape.js:146`, `src/data/resorts.json:21` |
| Day wind is the highest of all periods, night included | `scripts/parse.js:173` |
| Double resorts merge `windMax` only, not `periods` | `scripts/scrape.js:107` and the `combine` function around it |
| Archive already fetches top, mid and bottom, twice a day | `scripts/archive/snow-forecast.js:21,199`; `workers/scheduler/index.js:58-59` |
| AM and PM hours are assumed | `scripts/archive/snow-forecast.js:26` |
| NWS steady wind and gust are archived in km/h | `scripts/archive/nws.js:26-27` |
| ECMWF gust: 00z, 51 members, to 360 h, 6 h blocks | `scripts/archive/dynamical_ens.py:13,58,171` |
| Open-Meteo ensemble carries `wind_speed_max` | `scripts/archive/ensembles.js:88` |
| Trip wind is the windiest day; projected days are excluded | `src/lib/scoring.js:47,77` |
| No wind number means no veto and no wind penalty | `src/lib/rank.js:42,97` |
| If all are vetoed, the pick is still one of them | `src/lib/rank.js:140-141` |
| Wind is recomputed in two more places | `src/lib/verdict.js:219`, `src/lib/voice.js:500` |
| Two feeds are built, and both need the change | `src/App.jsx:253,264` |
| The radar paragraph ranks on snow alone | `src/lib/outlook.js`, `unitsOf` and `outlook` |

**Not checked:** the R2 contents themselves, how often the top tier is missing, and whether Snow-Forecast's wind is a gust or a steady wind.
