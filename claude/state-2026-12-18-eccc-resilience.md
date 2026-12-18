# State 2026-12-18 — ECCC fetch resilience (branch fix/eccc-resilience, not merged)

## What failed
- extra-models run 50229772538 (05:07Z): the HRDPS 00z existence probe timed out twice (90 s each) and the cycle was reported as a failure. The 06:07 run archived it (1248 rows). Nothing lost.
- wind-obs runs 50189406890 (00:07Z) and 50272835568 (10:07Z): all 20 api.weather.gc.ca queries "fetch failed" in one run; the next run was fine and its 6 h window covered the miss. Nothing lost.
- 1 of 30 extra-models runs and 2 of 30 wind-obs runs failed. Cause unproven (ECCC outage or runner network). A probe at 12:17Z found dd.weather.gc.ca, dd.meteo.gc.ca and dd.alpha.meteo.gc.ca all timing out from a runner while hpfx.collab.science.gc.ca answered in <1 s; at 12:29Z dd answered again.

## What changed
- scripts/archive/net_retry.py, fetch-retry.js: per-request timeout, exponential backoff with jitter, bounded total time, kinds network / 5xx / 429 / 404 / 4xx.
- extra_models.py: HRDPS uses it, with a circuit breaker. A cycle that cannot be collected (any reason: unreachable, incomplete, run time limit, error) is retried every hour:
  - a warning until 8 h before the source deletes it (HRDPS: 16 h old);
  - a failure every hour from then (the issue de-duplicates), HRDPS archiving what exists with the missing files listed (never zero);
  - at 1 h before deletion, or on any later run (candidates now reach one day past retention), a failure plus a gap marker in R2, so every cycle is archived or recorded as lost exactly once and never drops out silently. Oldest cycles are processed first.
  - What is NOT re-fetched: a cycle with a done marker. An incomplete cycle is now probed with 1-byte requests (about 100) and downloaded only when all files exist, or at salvage age; before that it was downloaded whole every hour.
- wind-obs.js: per-resort "archived up to" state in R2 (wind-obs-state/eccc.json, written after the data). A failed resort within 3 h of its last coverage is a warning; longer, no state, 4xx or truncation fails the run. The next run re-takes the whole gap in 6 h chunks, up to 24 h. A response of 2000 items is halved until it fits.
- Workflows: issues list the specifics and are de-duplicated on scope + severity (scripts/archive/issue-sig.cjs) against every earlier post on the issue, so a repeat is silent and an escalation (recoverable -> lost) is always posted; wind-obs has a dry_run input; extra-models dry runs never open issues.

## Open
- cypress and mont-sainte-anne returned exactly 2000 items per 6 h window in the dry run, so earlier wind-obs data for those two boxes may be truncated (unproven: depends on the order SWOB returns items). The split fix is unit-tested but not yet run live.
- hpfx.collab.science.gc.ca serves HRDPS but byte-identity with dd.weather.gc.ca is unverified (the probe's reference host timed out), so it is NOT used as a fallback.

## Wind history caveats and follow-ups (please read)
- Wind rows for cypress and mont-sainte-anne since about 2026-11-23 may be truncated: those 0.9 degree boxes returned exactly 2000 items per 6 h window, and the old collector did not notice. Unproven how many nearby-station rows are missing.
- Catch-up reaches only 24 h back. ECCC's SWOB retention is about 28 days, so the oldest affected data is gone around 2026-12-21. Proposed bounded backfill (dispatch-only, NOT built or run): a `backfill_hours` input on wind-obs.yml (max 600) that, for the two resorts (or any list), fetches 2 h windows from now back to 2026-11-23, with the same window-splitting and dedupe, uploading as run_id wind-backfill-ecc-*. Roughly 2 resorts x 280 windows = 560 requests.
- Duplicates: each hourly run re-takes 5 h of overlap and a catch-up re-takes more. Rows are deduplicated only within one run (station_id + variable + valid_end + period_label). No reader of live ECCC wind-obs exists yet (digest.py uses SLF only), so there is no downstream dedup; a future reader must keep the latest fetched_at per that key.
- Timeout: a healthy run takes about 1.5 min. Worst case is bounded: breakers stop ECCC after 3 failed resorts and NWS after 5 stations, the collector has a 24 min budget, and the job timeout is 30 min.
