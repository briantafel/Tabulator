# Tabulator Snow-Forecast relay (Cloudflare Worker) — trial

A tiny Worker that fetches ONE Snow-Forecast 6-day page per request, for the archive scrape, from Cloudflare's
network instead of GitHub's runner addresses. It exists to measure whether that network is refused less often
(it may not be). It is not an open proxy: secret header required, one exact URL shape allowed, GET only, no
redirects followed, size-capped, logs nothing.

- Code: `index.js`. Tests: `test/sf-relay-worker.test.js` (allowlist bypass attempts included).
- Deploy: Actions → "Deploy paid-source relay Worker" (dispatch only; dry run unless you untick it).
- Switch: `archive/switches.json` → `archive.paidSourceRoute` = `direct` (default) | `relay` | `trial`.
- Free plan budget: about 1,100 requests on a normal day; worst case about 9,600 a day (every page retried twice by the client, 9 archive attempts), under 10% of the 100,000 a day free; 1 subrequest per request.
- Turning it off: set the switch back to `direct`. Deleting the Worker in Cloudflare is optional.

Setup checklist and trial plan: `claude/plan-snowforecast-relay-trial-2026-12-21.md`.
