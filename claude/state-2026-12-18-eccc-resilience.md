# State 2026-12-18 — ECCC fetch resilience (branch fix/eccc-resilience, not merged)

## What failed
- extra-models run 50229772538 (05:07Z): the HRDPS 00z existence probe timed out twice (90 s each) and the cycle was reported as a failure. The 06:07 run archived it (1248 rows). Nothing lost.
- wind-obs runs 50189406890 (00:07Z) and 50272835568 (10:07Z): all 20 api.weather.gc.ca queries "fetch failed" in one run; the next run was fine and its 6 h window covered the miss. Nothing lost.
- 1 of 30 extra-models runs and 2 of 30 wind-obs runs failed. Cause unproven (ECCC outage or runner network). A probe at 12:17Z found dd.weather.gc.ca, dd.meteo.gc.ca and dd.alpha.meteo.gc.ca all timing out from a runner while hpfx.collab.science.gc.ca answered in <1 s; at 12:29Z dd answered again.

## What changed
- scripts/archive/net_retry.py, fetch-retry.js: per-request timeout, exponential backoff with jitter, bounded total time, kinds network / 5xx / 429 / 404 / 4xx.
- extra_models.py: HRDPS uses it, with a circuit breaker. A cycle that cannot be collected is retried every hour and is a warning until 8 h before the source deletes it (keep_days*24 - 8: HRDPS 16 h), then a failure. HRDPS then archives what exists (gaps dropped, never zero) and fails once, listing the files. An incomplete cycle that never appears fails once and is recorded as a gap marker.
- wind-obs.js: per-resort "archived up to" state in R2 (wind-obs-state/eccc.json, written after the data). A failed resort within 3 h of its last coverage is a warning; longer, no state, 4xx or truncation fails the run. The next run re-takes the whole gap in 6 h chunks, up to 24 h. A response of 2000 items is halved until it fits.
- Workflows: issues de-duplicated by failure signature and now list the specifics; wind-obs has a dry_run input; extra-models dry runs never open issues.

## Open
- cypress and mont-sainte-anne returned exactly 2000 items per 6 h window in the dry run, so earlier wind-obs data for those two boxes may be truncated (unproven: depends on the order SWOB returns items). The split fix is unit-tested but not yet run live.
- hpfx.collab.science.gc.ca serves HRDPS but byte-identity with dd.weather.gc.ca is unverified (the probe's reference host timed out), so it is NOT used as a fallback.
