# Tabulator Snow-Forecast relay (Cloudflare Worker) — trial

A tiny Worker that fetches ONE Snow-Forecast 6-day page per request, for the archive scrape, from Cloudflare's
network instead of GitHub's runner addresses. It exists to measure whether that network is refused less often
(it may not be). It is not an open proxy: secret header required, one exact URL shape allowed, GET only, no
redirects followed, size-capped, logs nothing.

- Code: `index.js`. Tests: `test/sf-relay-worker.test.js` (allowlist bypass attempts included).
- Deploy: Actions → "Deploy paid-source relay Worker" (dispatch only; dry run unless you untick it).
- Switch: `archive/switches.json` → `archive.paidSourceRoute` = `direct` (default) | `relay` | `trial`.
- Free plan budget: about 1,100 requests on a normal day; worst case 3,213 a day (357 pages, no client retries, 9 archive attempts), 3.2% of the 100,000 a day free; 1 subrequest per request. A relay or trial attempt makes at most 417 requests that can reach the paid site (relay + direct): 357 pages, at most 20 route extras (trial second leg, fallbacks to direct) and at most 40 direct retries (as today's scrape retries a failed page). The archive's client also gives up on a relay request after 20 s and refuses a relay body over 3 MB (the same cap as the Worker's).
- Turning it off: set the switch back to `direct`. Deleting the Worker in Cloudflare is optional.

Setup checklist and trial plan: `claude/plan-snowforecast-relay-trial-2026-12-21.md`.
