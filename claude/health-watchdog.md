# Freshness watchdog (runbook)

Added 2026-12-18. Status: BUILT, NOT YET RUN ANYWHERE. Nothing here has been seen working end to end.

## Why
The scoring run (verify.yml) was dead 2026-12-01..12-11 and again from 12-14 and nobody was told. Failure alerts were
comments on old open issues (notify no one) and GitHub's failure emails do not reach Brian. This watchdog checks the
AGE of what users and the model depend on, and pushes to Brian's phone.

## How it works
- Runs inside the scheduler Worker (workers/scheduler), at :07 every hour, AFTER the scheduler has started its workflows.
  It does not depend on GitHub Actions working. An exception in it is caught and logged, and alerted once as
  "WATCHDOG BROKEN"; it never stops a workflow start.
- Reads `workers/scheduler/health-config.json`: one row per product. Plain arithmetic: age = now minus last good time.
  Age over the limit = stale. Could not measure (HTTP error, missing or garbled timestamp, future timestamp) = alert
  "CANNOT MEASURE", never treated as fresh and never as zero. A 5xx or network error is retried once before that.
- Per product: ONE push when it turns stale (priority high), a reminder every 12 h while stale (default), ONE recovery
  (low). A push that fails to send (retried once) is logged, the alert is NOT marked as sent so it is retried next hour,
  and the next push that gets through starts with "alert delivery failed".
- Daily heartbeat from 07:00 New York ("Tabulator health: all N products fresh", or the stale list with age vs limit).
  The footer says: if it does not arrive, the watchdog itself is down. It also says if state memory (KV) or GitHub issue
  creation is not configured. If a heartbeat push fails it is retried each hour that day.
- Optional: one NEW GitHub issue per incident ("STALE: <product>", label `freshness-watchdog`), closed with a comment on
  recovery. Never comments on old issues. Needs the `GITHUB_ISSUES_TOKEN` secret; without it, issues are skipped and the
  heartbeat says so.
- Without the KV store the watchdog cannot remember what it already told you, so hourly alerts are switched OFF (they
  would repeat every hour); only the daily heartbeat goes, and it says so. Set up KV (step 3) to get real alerts.

## What is measured (all ages as of the hourly check)
| Product | Measured as | Limit | Why this limit |
|---|---|---|---|
| Scoreboard | last SUCCESSFUL verify.yml run | 36 h | daily 09:07 UTC; tolerates one late run, not a missed day |
| Our blend forecast | `generatedAt` in blend-forecast.json on the LIVE site | 6 h | rebuilt whenever a model has a new run (HRRR hourly); near-term freshness is critical |
| Archive | last successful archive.yml run | 13 h | twice daily (06:45, 21:45 UTC); same as watchdog.yml |
| Snow-Forecast scrape (paid/benchmark) | `generatedAt` in forecast.json on the live site | 24 h | twice daily; expected flaky (HTTP 403). The run result is not used: forecast.yml can end green with a failed scrape |
| Terrain maps | newest `run` among maps in terrain/index.json on the live site | 24 h | the app hides a map older than 30 h; this warns 6 h before |
| Regional ensembles | last successful regional-eps.yml run | 9 h | every 3 h; three misses in a row |
| Extra models | last successful extra-models.yml run | 6 h | hourly; HRDPS is kept about a day |
| Wind observations | last successful wind-obs.yml run | 5 h | hourly; each run re-takes only the last 6 h, so beyond 6 h data is lost |
| Pages deploy | last successful pages.yml run | 24 h | runs on every push to main; the blend dispatches it after each build |

Known weak spots (decide if they matter): a workflow can "succeed" while doing little (archive's scheduled run steps aside
if another started); the terrain limit of 24 h is close to its normal 8-23 h age, so a late refresh may alarm; a one-hour
blip of the live site gives one "CANNOT MEASURE" then "RECOVERED" pair.

## One-time setup (Brian does these himself; never paste a secret or the topic into chat)
1. Install the free **ntfy** app on your phone (iOS or Android).
2. Choose a topic name: a LONG RANDOM string (30+ characters, e.g. from a password manager). It acts as the password:
   anyone who knows it can read or send to it. Subscribe to that topic in the app (server ntfy.sh).
3. Create the memory store, once: `npx wrangler kv namespace create WATCHDOG_STATE` (in workers/scheduler). It prints an
   id. Uncomment the `[[kv_namespaces]]` block in `workers/scheduler/wrangler.toml` and paste the id (binding name must
   stay `WATCHDOG_KV`). Commit that on a branch for review. (Wrangler may offer to create it for you on deploy; unverified.)
4. Set the secret `NTFY_TOPIC` on the Worker `tabulator-scheduler`: Cloudflare dashboard (Workers & Pages > the Worker >
   Settings > Variables and Secrets > add Secret) or `npx wrangler secret put NTFY_TOPIC`.
5. Optional: `NTFY_TOKEN` (secret, only for a protected or self-hosted topic; sent as a Bearer header) and `NTFY_SERVER`
   (variable, default https://ntfy.sh). Optional: `GITHUB_READ_TOKEN` (read-only, repo is public; used for the workflow-run
   lookups, otherwise the scheduler's existing `GITHUB_TOKEN` is used; set it if GitHub rate-limits the existing one) and
   `GITHUB_ISSUES_TOKEN` (fine-grained, **Issues: Read and write** only) to get one issue per incident.
6. Deploy: after the branch is merged, `.github/workflows/deploy-scheduler.yml` deploys the Worker (it now also runs
   test/watchdog.test.js first). Secrets set in step 4-5 are kept across deploys. A manual deploy also works:
   `npx wrangler deploy`.
7. Test: (a) open `https://tabulator-scheduler.<your-subdomain>.workers.dev/watchdog`. This is a DRY RUN: it measures every
   product and prints what it would send; sends nothing, writes nothing. (b) send one real test push from your own
   terminal: `curl -X POST -H "Authorization: Bearer $TOPIC" https://tabulator-scheduler.<sub>.workers.dev/watchdog/test-push`
   (put the topic in a shell variable first; it is the same string as NTFY_TOPIC). The push should appear on your phone.
8. The first real heartbeat arrives the next morning at about 07:00 New York. No heartbeat = watchdog down.

## Switches
- `WATCHDOG_ENABLED = "1"` in wrangler.toml turns it on; `"0"` turns the watchdog off, the scheduler is unaffected.
- `WATCHDOG_DRY_RUN = "1"` makes the hourly run measure and log only (no push, no state, no issue).

## Change a threshold or add a product
Edit `maxAgeHours` (or add a row) in `workers/scheduler/health-config.json`, run `npm test`, merge; the deploy workflow
redeploys the Worker. Kinds: `run` (needs `workflow`) and `json` (needs `url` relative to the site and `timestampField`,
or `extract: newestEntryRun`). The Worker's dry-run URL shows the new row at once after deploy.

## Not proven (be honest about it)
- It has not run anywhere except unit tests with a faked network. Real GitHub and live-site responses, KV, the cron
  path, and the JSON import in the Worker bundle (wrangler's dry-run bundle succeeds) are checked only by the dry-run URL
  and the first real hour.
- ntfy delivery to the phone is untested. iOS push through ntfy depends on ntfy's iOS relay (ntfy.sh forwards to Apple's
  push service); if pushes are slow or absent on iPhone, check the ntfy app's notification settings and ntfy's docs.
- ntfy.sh is a free public service: if it is down, pushes fail. That is logged, retried hourly, and reported in the next
  push that gets through; there is no second channel yet.
- The Cloudflare cron can itself be missed; the daily heartbeat is how you notice.
