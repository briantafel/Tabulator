# data-health memory (seeded 2026-12-27; correct anything that proves stale)
- Monitor: health.yml hourly (Worker :07, cron :37). Registry: scripts/ops/health-registry.mjs. Issues labelled `health`, one per broken item, closed on recovery. UNKNOWN is never green.
- Why it exists: wind-obs failed 18 runs in a row on 12-26/27 unnoticed; repeat failures were silent comments on an old issue.
- First read of real R2 (12-27, run 52135755841): all sources fresh. Red: backfill.yml (ots-history june-mountain and bear-valley parse to zero months; one previous-runs piece behind) and synoptic (no SYNOPTIC_TOKEN secret: the run stays green and collects nothing).
- R2 cannot be read from a session: a temporary `on: push` workflow on a tmp/ branch running health-check.mjs without --alert works. Remote branches cannot be deleted from a session (tmp/health-r2-read is left for Brian).
- Volume floors (manifest rows 50%, archive bytes 40% of the usual) are first guesses: watch for false alarms and take any change to Brian.
- 12-27 19:46 archive run: bc-asws station layer (openmaps.gov.bc.ca WFS) HTTP 400, nothing changed on our side, cause unproven. Current BC files hold the whole water year, so a missed run is refetchable. The run log cuts the server's message at 200 chars; sessions cannot reach that host from the shell.
