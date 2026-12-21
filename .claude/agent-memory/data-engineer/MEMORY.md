# data-engineer memory (seeded 2026-12-21 from Project docs; correct anything that proves stale)
- Retention at origin: DWD opendata about 24 h; ECCC about 28 days (7/20/28 days back return data, 35 and 60 none). A missed collection is usually unrecoverable.
- DWD ICON-EU/D2 EPS profiles: 2026-12-03 to 12-18 are lost. Profiles now come from the v1 path (claude/state-2026-12-19-dwd-profiles-recovered.md). A profile pass costs ~14 min per D2 run and ~8 min per EU run, started only before minute 38; runs older than 23 h are skipped. Plan: deadline-first order in regional_eps.py.
- Snow-Forecast: runner addresses are refused intermittently (401/403). No proxies or rotation; no extra requests. A fully refused retry never uploads its manifest (to_parquet exits 1 on 0 rows).
- Flaky sources in the 12-21 measurement: SNOTEL (AWDB) across archive, season and backfill (~11 red runs); Open-Meteo rate limits; ECCC and HRDPS timeouts (UND_ERR_CONNECT_TIMEOUT). Proposed backoff: 30/60/120/240 s, cap 8 min per pass (claude/measure-flaky-sources-2026-12-21.md).
- Nothing reads regional/status/gaps.json yet; the gap ledger has no reader (risk R4 in the master plan). Seed 12-03..12-18 gaps from R2 evidence.
- Archive lesson: upload as you go and make jobs resumable; GitHub-hosted jobs stop hard at their timeout and the disk is discarded.
- Backfills must produce the same rows as the live collectors (claude/verify-truth-contract.md): unit mismatches fail the build; missing is no row, never 0.
- Workflows with a dry_run input (checked 2026-12-20): era5-history, upper-air, wind-backfill, extra-models, nbm, nohrsc, regional-eps; regional-map uses `dry`. temps, promote-temps, verify, season, pages have none.
