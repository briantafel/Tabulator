# State: wind veto built behind a switch (2026-12-22)

Branch `claude/wind-veto`, local commits only. Not pushed, not merged. Spec: `claude/wind-veto-spec-2026-12-22.md`.

## What changed
- Veto, score and sheet can use summit wind 08-16 local, then the strongest alternate, then dashes (never the pick). Switch `forecast.summitWind`, off.
- New: `scripts/wind/`, `.github/workflows/wind.yml` (every 3 h and after each archive run), watchdog check, `src/lib/wind.js`.
- With the switch on, the radar "best bet" skips resorts with any deal breaker or no wind.
- Checks: 1,234 JS tests pass plain and CI, lint clean. Switch off matched main in 39,198 comparisons (verifier, at 0285cff).

## What's open
- Verifier passed the final code (691e1e3). `--paid=off` alone does not make the app's wind free of paid data: a newer mid scrape can still raise it. Removal work must cover this.
- actionlint not run on the four changed workflows. Required before merge.
- Nothing has run on the real archive. First `count=true` run after merge (forecasting, Opus 5.6, reads it).
- Before "preview": Brian's explicit yes. It puts Snow-Forecast summit wind in the public repo and site, permanently in git history.
- Before "on": the written radar read-out must follow the switch.
- Known debt: remove paid values from app and repo (data-engineer).
- After merge: check the scheduler deploy run is green (ops, Sonnet 5.5).
