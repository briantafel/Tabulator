# State 2026-12-19: Snow-Forecast 403s, retries, stale flag

## What was broken
snow-forecast.com refuses some GitHub runners' addresses with HTTP 403, on and off. 12-08 to 12-19: the sheet scrape failed 5 times (forecast.json ~33 h old on 12-18), the archive's Snow-Forecast pass failed 8 times (paid snapshots lost, worst gap ~26 h), and the season build hit AWDB 403 twice.

## Old branch fix/fetch-403
Its one commit (classify failures, stop after 5 straight 403s, honour Retry-After, keep the other steps running) was already on main as 71ee2ae. The branch itself is stale; its only test run failed at the push step, not in the code. Nothing was merged from it. It had no retry and no archive or season handling.

## Changed today
- Archive (scripts/archive/snow-forecast.js): stops after 5 straight 403s instead of asking 357 pages; the manifest (runs/<id>.json in R2) now carries `sources["snow-forecast"].attempt` = status ok / partial / failed / refused, HTTP status counts, pages tried vs total. No archive rows added (schema untouched). Other sources still collected and uploaded.
- archive.yml: after a failed Snow-Forecast pass, starts a Snow-Forecast-only retry on a fresh runner after 15 min, then 25 min (2 retries). Every failing pass stays red.
- forecast.yml: after a failed scrape, starts a retry after 15 min, then 25 min (3 attempts in all). A retry skips itself if forecast.json was refreshed in the last 3 h. Failed attempts stay red and extend the alert issue.
- App: the stale banner now fires after 17 h (was 26 h; slots are at most 15 h apart) and shows the age in hours.
- season build: AWDB requests wait 30 s then 90 s on 403/429/5xx or a connect timeout, warn loudly, then fail as before; last good season.json is kept and the Shaping up card already prints its "as of" date.

## Not fixable from here
If the whole runner pool is refused for hours, retries on GitHub runners will not help. The real fix is a different network path (self-hosted runner on a home/office address) or a paid Snow-Forecast arrangement. Not done: no proxies, rotation or spoofing.

## Found, not changed
Archive watchdog (13 h threshold) starts an extra archive run at ~20:07 every day because the real gap is 15 h (06:45 to 21:45). That duplicate run is among the failed ones and adds Snow-Forecast requests. Raising it to 16 h would remove it. Owner's call: it also removes one extra Snow-Forecast snapshot a day.

## Next
Watch the next several scheduled slots before calling this reliable.
