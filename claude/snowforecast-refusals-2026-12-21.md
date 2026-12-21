# Snow-Forecast refusals, measured 2026-12-21 (read-only)

Scope: every run of archive.yml (including "Snow-Forecast retry N" runs) and forecast.yml that I could read, 2026-10-29 to 2026-12-21 (53 days). Only these two workflows fetch snow-forecast.com (archive.yml via scripts/archive/snow-forecast.js, forecast.yml via scripts/scrape.js; I checked the other workflows and they do not). No dispatches, no pushes, no secrets used. Anonymous REST for run lists and logs.

## Bottom line

- Refusals are real, growing, and all-or-nothing. 30 of 278 scrape attempts were refused (10.8%): 18 of 144 archive passes, 12 of 134 forecast scrapes. Every refusal was HTTP 403, the very first page and every page after it. I found no 401, no 429, no 5xx, and no partial run (a run is either 357/357 or 0/357). The refused runs never wrote zeros.
- Before 2026-11-23: 2 of 124 attempts refused (1.6%). From 2026-11-23: 28 of 154 (18.2%). Last 3 days (12-19 to 12-21 morning): 8 of 23 (35%).
- Weekly rate climbed steadily on an unchanged schedule (5 scrapes a day for the whole of 11-24 to 12-18), so the trend is not explained by how many scrapes we run.
- The 20:07 extra scrape is not special: it refused 5 of 26 times (19%), the same as the others. Removing it is not supported by this data as a fix for refusals. It would only save one paid scrape a day.
- A refusal does not stick. After a refusal the very next attempt (any workflow) succeeded in 22 of 30 cases and was refused again in 8; the longest run of consecutive refusals was 3 (12-17: 06:07, 06:45 and 20:07, then 21:07 worked). A retry 15-25 minutes later on a fresh runner has worked 3 of 4 times (see below).

## Table of refusal events (all 30)

"Pages ok before refusal" is 0 every time. Times are UTC, the first paid fetch of that run (retries wait 15 or 25 min before fetching). Since 12-18 the scraper stops after 5 consecutive 403s, so later events show 5 requests, not the full page count; before that every page was asked and refused (333 pages until 12-05, 357 from 12-06; forecast.yml 57 then 65 resorts).

| # | run id | start (first fetch) | workflow | kind | pages ok / asked | next attempt (any workflow) | next success |
|---|---|---|---|---|---|---|---|
| 1 | 44561952596 | 11-19 16:05 | archive.yml | GitHub cron (pre-Worker) | 0 of 333 (all 403) | ok +302m (F, scheduled 21:07) | +302m (F, scheduled 21:07) |
| 2 | 44949885255 | 11-21 21:07 | forecast.yml | scheduled 21:07 | 0 of 57 (all 403) | ok +247m (F, GitHub cron (pre-Worker)) | +247m (F, GitHub cron (pre-Worker)) |
| 3 | 45707328524 | 11-25 21:46 | archive.yml | scheduled 21:45 | 0 of 333 (all 403) | ok +501m (F, scheduled 06:07) | +501m (F, scheduled 06:07) |
| 4 | 46072398350 | 11-27 21:46 | archive.yml | scheduled 21:45 | 0 of 333 (all 403) | ok +501m (F, scheduled 06:07) | +501m (F, scheduled 06:07) |
| 5 | 46189947203 | 11-28 21:07 | forecast.yml | scheduled 21:07 | 0 of 57 (all 403) | REFUSED +38m (A, scheduled 21:45) | +539m (F, scheduled 06:07) |
| 6 | 46193245585 | 11-28 21:46 | archive.yml | scheduled 21:45 | 0 of 333 (all 403) | ok +501m (F, scheduled 06:07) | +501m (F, scheduled 06:07) |
| 7 | 46752479391 | 12-01 21:46 | archive.yml | scheduled 21:45 | 0 of 333 (all 403) | ok +501m (F, scheduled 06:07) | +501m (F, scheduled 06:07) |
| 8 | 47563544915 | 12-05 20:08 | archive.yml | watchdog extra 20:07 | 0 of 333 (all 403) | REFUSED +59m (F, scheduled 21:07) | +97m (A, scheduled 21:45) |
| 9 | 47569358013 | 12-05 21:07 | forecast.yml | scheduled 21:07 | 0 of 57 (all 403) | ok +38m (A, scheduled 21:45) | +38m (A, scheduled 21:45) |
| 10 | 47919260701 | 12-07 21:07 | forecast.yml | scheduled 21:07 | 0 of 65 (all 403) | ok +38m (A, scheduled 21:45) | +38m (A, scheduled 21:45) |
| 11 | 48393989439 | 12-09 20:08 | archive.yml | watchdog extra 20:07 | 0 of 357 (all 403) | REFUSED +59m (F, scheduled 21:07) | +97m (A, scheduled 21:45) |
| 12 | 48405489249 | 12-09 21:07 | forecast.yml | scheduled 21:07 | 0 of 65 (all 403) | ok +38m (A, scheduled 21:45) | +38m (A, scheduled 21:45) |
| 13 | 48490013678 | 12-10 06:46 | archive.yml | scheduled 06:45 | 0 of 357 (all 403) | ok +801m (A, watchdog extra 20:07) | +801m (A, watchdog extra 20:07) |
| 14 | 48655018054 | 12-10 21:47 | archive.yml | scheduled 21:45 | 0 of 357 (all 403) | ok +500m (F, scheduled 06:07) | +500m (F, scheduled 06:07) |
| 15 | 49020314698 | 12-12 20:08 | archive.yml | watchdog extra 20:07 | 0 of 357 (all 403) | ok +59m (F, scheduled 21:07) | +59m (F, scheduled 21:07) |
| 16 | 49635622502 | 12-15 20:08 | archive.yml | watchdog extra 20:07 | 0 of 357 (all 403) | ok +59m (F, scheduled 21:07) | +59m (F, scheduled 21:07) |
| 17 | 49737716018 | 12-16 06:46 | archive.yml | scheduled 06:45 | 0 of 357 (all 403) | ok +800m (A, watchdog extra 20:07) | +800m (A, watchdog extra 20:07) |
| 18 | 49989250236 | 12-17 06:07 | forecast.yml | scheduled 06:07 | 0 of 65 (all 403) | REFUSED +39m (A, scheduled 06:45) | +900m (F, scheduled 21:07) |
| 19 | 49994779111 | 12-17 06:47 | archive.yml | scheduled 06:45 | 0 of 357 (all 403) | REFUSED +801m (A, watchdog extra 20:07) | +860m (F, scheduled 21:07) |
| 20 | 50146229404 | 12-17 20:08 | archive.yml | watchdog extra 20:07 | 0 of 357 (all 403) | ok +59m (F, scheduled 21:07) | +59m (F, scheduled 21:07) |
| 21 | 50237445612 | 12-18 06:08 | forecast.yml | scheduled 06:07 | 0 of 65 (all 403) | ok +37m (A, scheduled 06:45) | +37m (A, scheduled 06:45) |
| 22 | 50388592237 | 12-18 21:08 | forecast.yml | scheduled 21:07 | 0 of 65 (stopped after 5) | ok +37m (A, scheduled 21:45) | +37m (A, scheduled 21:45) |
| 23 | 50494707335 | 12-19 13:45 | archive.yml | manual dispatch | 0 of 5 (stopped after 5) | REFUSED +0m (F, manual dispatch) | +21m (F, manual dispatch) |
| 24 | 50494705224 | 12-19 13:45 | forecast.yml | manual dispatch | 0 of 65 (stopped after 5) | ok +21m (F, manual dispatch) | +21m (F, manual dispatch) |
| 25 | 50539838818 | 12-19 21:08 | forecast.yml | scheduled 21:07 | 0 of 65 (stopped after 5) | ok +21m (F, retry 2) | +21m (F, retry 2) |
| 26 | 50592833511 | 12-20 06:47 | archive.yml | scheduled 06:45 | 0 of 5 (stopped after 5) | REFUSED +23m (A, retry 1) | +24m (A, retry 2) |
| 27 | 50593581415 | 12-20 07:10 | archive.yml | retry 1 | 0 of 5 (stopped after 5) | ok +0m (A, retry 2) | +0m (A, retry 2) |
| 28 | 50680074377 | 12-20 21:08 | forecast.yml | scheduled 21:07 | 0 of 65 (stopped after 5) | REFUSED +35m (F, retry 2) | +37m (A, scheduled 21:45) |
| 29 | 50682148244 | 12-20 21:43 | forecast.yml | retry 2 | 0 of 65 (stopped after 5) | ok +2m (A, scheduled 21:45) | +2m (A, scheduled 21:45) |
| 30 | 50745572860 | 12-21 06:48 | archive.yml | scheduled 06:45 | 0 of 5 (stopped after 5) | ok +7m (A, retry 1) | +7m (A, retry 1) |

Kinds: scheduled = Cloudflare Worker dispatch at 06:45 / 21:45 (archive) or 06:07 / 21:07 (forecast); watchdog extra = the 20:07 archive run; retry = started by a failed run; manual = owner dispatch (12-19 13:45 pair).

## Rates

Refusals per 100 scrape attempts (a scrape attempt is one run that actually asked Snow-Forecast; runs skipped by the gate, cancelled, or killed before fetching are excluded):

| Week starting (Mon) | archive attempts | archive refused | forecast attempts | forecast refused | per 100 attempts (both) |
|---|---|---|---|---|---|
| 10-26 | 10 | 0 | 15 | 0 | 0.0 |
| 11-02 | 15 | 0 | 14 | 0 | 0.0 |
| 11-09 | 15 | 0 | 14 | 0 | 0.0 |
| 11-16 | 14 | 1 | 27 | 1 | 4.9 |
| 11-23 | 22 | 3 | 15 | 1 | 10.8 |
| 11-30 | 21 | 2 | 14 | 1 | 8.6 |
| 12-07 | 21 | 4 | 14 | 2 | 17.1 |
| 12-14 | 24 | 7 | 20 | 7 | 31.8 |
| 12-21 (to 06:50 only) | 2 | 1 | 1 | 0 | 33.3 |

Totals: archive 18/144 (12.5%), forecast 12/134 (9.0%), both 30/278 (10.8%). By slot since 11-23 (archive): 06:45 5/29 (17%), 20:07 5/26 (19%), 21:45 5/28 (18%). Forecast: 06:07 2/32 (6%), 21:07 8/32 (25%, includes 11-19 to 11-22). Time of day is not a clear pattern; the evening forecast slot is the highest but the sample is small (8 events).

## Do more scrapes per day mean more refusals?

- Scrapes per day were flat at 5 (3 archive + 2 forecast) on every day from 11-24 to 12-18, so there is no contrast inside that window. About 360 to 380 paid pages are asked per scrape, and 1,113 to 1,201 paid page requests a day in that window.
- Before 11-23 (4 scrapes a day, 2 archive + 2 forecast): 2/124 refused. After the 20:07 extra began (5 a day): 28/154. That looks like a link, but it is confounded with time: the weekly rate kept rising from 11-30 to 12-14 with the schedule unchanged, and the three days with the most scrapes before 12-19 (10-29: 13 scrapes, 11-18: 8, 11-23: 7) had zero refusals.
- Attempts with no other scrape in the prior 2 hours: 10/59 refused (17%). With another scrape in the prior 2 hours that succeeded: 11/67 (16%). With one that was refused: 7/28 (25%, small sample). Average scrapes in the prior 24 h: 5.7 for refused attempts vs 5.2 for successful ones. These differences are small and not conclusive.
- 12-19 and 12-20 had 11 and 9 scrapes (manual and retry re-runs). Refusal rate on those days was 8/20 (40%), but they sit inside the rising trend, so they do not isolate the effect of volume.
- Read: the data does not show the 20:07 scrape causing refusals, and does not rule out a small volume effect. The dominant signal is a rise over calendar time (consistent with the site tightening its blocking of GitHub-hosted runner addresses, or those address ranges being flagged more over time; I cannot tell which from logs).

## Retries and recovery

- archive.yml retries since the retry feature (12-19): retry 1 on 12-20 refused (+23 min after the original), retry 2 succeeded (+49 min after the original); on 12-21 retry 1 succeeded (+22 min). The 12-19 13:55 retry was cancelled (by a manual re-run) before fetching. So 2 of 3 completed archive retries succeeded, and in both incidents the paid data was recovered within 50 minutes.
- forecast.yml retries: 12-19 retry 2 succeeded (+21 min), 12-20 retry 2 refused (+35 min), retry 3 succeeded (+76 min after the original).
- Before the retry feature, a refused archive pass was simply lost until the next slot: 14 archive events from 11-19 to 12-17. Gaps to the next successful paid scrape were 20 min to 14 h (most within 2 h because forecast.yml or another archive slot ran in between); I did not check whether the app's own forecast.json went stale on those days beyond the forecast.yml refusals listed.

## What I could not read / unknown

- Logs readable: 282 of 294 runs fetched (archive 148/149, forecast 134/145 on main). Not readable: 10 forecast.yml runs from 2026-08-21 to 08-25 (HTTP 410, logs expired; all showed success), and 2 push-triggered runs on 12-19 13:43 (HTTP 404; the ref guard skips these before scraping, so they did not fetch). The run list holds nothing between 2026-08-25 and 2026-10-29 for forecast.yml (not deleted by me; I do not know why), so forecast scrape history before 10-29 is unknown. archive.yml began 10-29, so its history is complete.
- 2 archive runs (11-11 14:43, 11-16 16:27) were gate-skipped and 2 more cancelled; none fetched and they are excluded from attempts.
- Runner IP address is not in the logs, so I cannot say whether refusals cluster on one address range or on the runner pool as a whole. The 21:07-then-21:45 and 20:07-then-21:07 pairs (8 of 30 refusals were followed by another refusal, 27%, vs about 18% overall) are a weak hint of clustering, not proof.
- Whether refusals are tied to the site's own rate limiting, a bot-detection score, or the shared GitHub runner ranges: not knowable from the logs.
- I did not read the Cloudflare Worker's own logs; "scheduled / watchdog" labels come from start time (06:45, 20:07, 21:45) as the owner described.

## Recommendation

A different network route is justified, but as a measured, switchable option, not an emergency replacement.

1. The refusal rate is now about one in three (week of 12-14: 14/44 attempts, 32%) and rising, up from nothing a month ago. Paid snapshots cannot be refilled, so each refused pass is a risk of a permanent gap. The current mitigations (retry after 15 to 25 min, 5-strike abort, loud alert) do recover most cases but have failed on retry too (12-20).
2. Do not treat the 20:07 scrape as the cause. It is no worse than the other slots; dropping it would save a paid scrape but would not be expected to reduce the refusal rate, and it is a freshness/backup slot that has bridged 5 refused runs. Keep it until a route fix is proven.
3. Try the route change on the archive pass only first, behind a switch, with the existing direct route still used as fallback (route fails, direct tries, both logged loudly). Compare refusal rate over at least 2 weeks (about 70 archive attempts) against the current 30%+; with this base rate, even 10 days would show a clear difference.
4. Because rate climbs with time and not with our volume, expect any new route to need monitoring too; log the HTTP status per attempt in the manifest so the refusal rate can be tracked automatically from now on.

Data files used: run lists and logs fetched into /tmp/sf (not committed).
