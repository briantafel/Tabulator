# State, 2026-12-21: watchdog hardening (ops)

Code is on main (commits c72b60a4, 83ba6ed7, df752fdd). Nothing was dispatched; everything was proved with fake gh and recorded history.

## What changed
- A. A failed archive run that never reached its Collect step (died in checkout/setup) no longer counts as "archive on time". The watchdog reads the run's jobs and looks for a Collect step that started. 13 h threshold unchanged. Cap: at most 2 such runs per 13 h window, then it starts nothing, goes red and opens the watchdog-failing issue with the reason. It also does not start a replacement when the Worker starts its own archive run within 2 h (so no second paid Snow-Forecast scrape). Switch: `SETUP_RETRY: "0"` in watchdog.yml restores the old rule.
- B. New watchdog step "Check the scheduler is alive" (scripts/ops/scheduler-stall.js): one deduped issue, label `scheduler-stalled`, when an hourly Worker workflow (blend, wind-obs, extra-models, dynamical-history, watchdog; read from workers/scheduler SCHEDULE) was not started for 3 h, public/forecast.json is older than 30 h, or the previous watchdog run is older than 3 h. The previous watchdog run's age is always in the step summary.
- C. scripts/ops/cancelled-runs.js now watches all 23 scheduled workflows (was 2). A test fails if a scheduled workflow is added without being covered. Caps: 3 comments per workflow per pass, 6 per issue per rolling 24 h.

## Still open / not proven
- The Worker stall alert has never fired on real data (the Worker had no gap over 1 h in 15 days). Proved with replay of real history (only the 33 h forecast gap of 12-18/19 alerts) and synthetic stalls.
- If the Worker AND the watchdog's GitHub cron are both down, nothing can report it.
- Manual workflow_dispatch of an hourly workflow looks like a Worker start and can hide a stall for up to 3 h.
- Not mine, found on the way: archive.yml's `gate` job only steps aside for `schedule` events, but every archive run is `workflow_dispatch`, so the gate never stops anything. With the 13 h rule the watchdog starts an archive run every day at 20:07 (06:45 + 13 h), 1.6 h before the Worker's 21:45 run: two Snow-Forecast scrapes each evening. Decision for Brian / the archive owner.
- A cancelled run of blend, ensembles-om or refit-blend can now be reported twice (their own new cancel alert plus this one); displaced runs only by this one.
