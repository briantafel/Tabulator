# ops memory (seeded 2026-12-21 from Project docs; correct anything that proves stale)
- One clock: the Cloudflare Worker (crons `7 * * * *` and `45 6,21 * * *`, rules in workers/scheduler/index.js). It fires all due workflows in the same instant, so :07 has 6-9 starts every hour. Whether that shared minute causes failures is unproven (claude/measure-flaky-sources-2026-12-21.md).
- Deliberate, do not "fix": concurrency groups archive+backfill (protect Open-Meteo's daily allowance) and temps+promote-temps; the watchdog's double start (Worker :07 plus GitHub :17).
- GitHub's own crons are late and unreliable (watchdog ran 41 of ~360 slots; backfill started 5-19 h late). Do not rely on them.
- GraphQL is blocked: use `gh api` REST. Start a workflow with `gh api -X POST repos/briantafel/tabulator/actions/workflows/<file>/dispatches -f ref=main`.
- Snow-Forecast refuses GitHub runner addresses intermittently (401/403). No proxies, rotation or spoofing; it is a paid benchmark source. See claude/snowforecast-refusals-2026-12-21.md.
- Worker deploys: as of 2026-11-12 Brian's Mac had no Node/npx, so he pasted index.js into the Cloudflare dashboard; deploy-scheduler.yml now deploys on push (CLOUDFLARE_API_TOKEN set 11-23). Check before assuming either.
- A CI-only test failure broke Pages deploys for ~5 min on 2026-12-19: always run tests twice, plain and with the CI env vars.
- Open decisions for Brian (2026-12-21): watchdog 20:07 scrape threshold (13 h vs 16 h), Worker redeploy items (422 handling, dispatch retry, token expiry reminder), paid Open-Meteo key.
- Verify scores two days behind (Monday's run ends at Saturday). Anything that needs data through Sunday must run Tuesday or later: refit-blend moved to Tuesday 2026-12-22.
