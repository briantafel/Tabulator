# Snow-Forecast relay trial (2026-12-21)

Brian's call (2026-12-21): keep the 20:07 scrape and test whether a different network route helps. Free routes only ($0). Start with a Cloudflare Worker relay, on the archive pass only, with the direct fetch kept as the fallback.

Branch: `ops/snowforecast-relay-trial` (round 1, merged with the switch at `direct`); rounds 2 and 3 on `ops/snowforecast-relay-trial-2`. Nothing on it runs until it is merged and you take the steps below. The switch is set to `direct` on the branch, so merging changes no request the archive makes (a test proves this).

## Why
Snow-Forecast refused 30 of 278 scrapes from 10-29 to 12-21. That was 2% before 11-23, 18% after it, and 35% in the last 3 days. Every refusal was HTTP 403 on the first page and on every page after it. The rate rose with the calendar, not with how often we scrape. The most likely cause is GitHub's shared runner addresses being blocked (measured in `claude/snowforecast-refusals-2026-12-21.md`). The relay asks for the same page from Cloudflare's network instead.

**Main risk, stated plainly:** Cloudflare's addresses may be refused as much as GitHub's, or more. Many sites treat Worker traffic as bot traffic, and Cloudflare adds a `CF-Worker` header naming our workers.dev subdomain. The trial is built to find this out cheaply in about two weeks.

## What was built
| Piece | File | Notes |
|---|---|---|
| Relay Worker | `workers/sf-relay/index.js`, `wrangler.toml` | Separate from the scheduler. It fetches one page per request and never acts as an open proxy. A secret header is required and checked in constant time. GET on `/fetch` only. The target must match the whole of `https://www.snow-forecast.com/resorts/<slug>/6day/<top|mid|bot>`, and the outgoing URL is rebuilt from constants. Redirects are not followed. Pages over 3 MB are an error. It logs nothing. With no token configured it refuses everything. |
| Switch | `archive/switches.json` → `archive.paidSourceRoute` | `direct` (default), `relay` or `trial`. It is not in `public/flags.json`, because flags-check rejects unknown keys and any value other than off/preview/on, and the site serves that file publicly. |
| Route logic | `scripts/archive/sf-route.js`, `snow-forecast.js` (`collectRouted`) | `direct` runs the old loop unchanged. |
| Run record | manifest `paidSourceRoute` + `sources["snow-forecast"].attempt.route` | Records the mode, the status of the first page on each route, every refusal (route, status, page), per-route counts, the Cloudflare colo and who answered. |
| Step summary | `routeSummary()` in `sf-route-report.js` | Never names the paid source and never prints a secret. |
| Report | `node scripts/archive/sf-route-report.js <runs folder> --since YYYY-MM-DD` | Gives the refusal rate per route, a paired table and an exact McNemar test. |
| Probe | `.github/workflows/sf-relay-probe.yml` → `scripts/archive/sf-relay-probe.js` | Run by hand only. Asks for one page direct and one through the relay, and checks that the relay refuses a request with no token and a request for another host. |
| Deploy | `.github/workflows/deploy-sf-relay.yml` | Run by hand only, as a dry run by default, with wrangler pinned to 4.176.1. It deploys first and then sets the Worker secret from stdin. |

### How the routes behave
- **direct**: today's scrape, request for request. A missing key means direct. A missing switch file also means direct, but the run prints a `::warning`, so a deleted file is never a silent change. A key the code does not know (a typo, such as a trailing space) also gives a `::warning`. A malformed file is an error (see Loud failures).
- **relay** (rules revised in round 2, and again in round 3 after the third review): every page goes through the relay. Neither route's client retries a request by itself. A page counts as served only when the answer is HTTP 200 **and** it parses into forecast rows.
  - **Any page the relay does not serve is asked direct at once.** That covers a refusal (401/403, also after the relay has served other pages: round 3), the relay itself failing (bad token, Worker down, a Cloudflare error, no answer within 20 s, a body over 3 MB), the site answering the relay with a 3xx, 5xx or 429, and a 200 that does not parse (a challenge page). So a relay problem never loses a page while direct works.
  - **A 404 through the relay is decided by direct.** If direct also gets 404, the page is missing on the site (a renamed slug), not a relay fault, and that slug's other tiers are asked direct only. If direct serves the page, the relay's 404 counts as a relay fault.
  - **Setting the relay aside** (the rest of the attempt goes direct). Any one of these does it:
    - a fault or a 401/403 before it has served a single page;
    - 3 refusals (401/403) in the attempt after it has served (round 3: a relay refused on only some pages);
    - 3 faults in a row;
    - 5 faults and refusals together in the attempt;
    - one config error (bad token, not configured);
    - too slow (round 3): the median of its last 10 requests is over 8 s, or at that speed the remaining pages would run past the source time cap.
  - **Loud when it is the relay's fault.** A relay set aside for its *own* fault (its own error, a timeout, slowness) is `::error`, a line in the step summary and the issue, and a red run. The paid snapshot, taken direct, is kept, and the workflow retry does not re-scrape. A relay set aside because of the site's answers (403, challenge page, 5xx) is the trial's measurement: a `::warning`, not red.
  - **Direct keeps today's robustness** (round 3). 5 refusals in a row stop the source as `refused`, as today. A transient direct failure (5xx, 429, network) is asked again at the end of the queue, up to 2 times per page (today's scrape retries a page twice), for at most 40 requests per attempt. After any 429 the next request waits 60 s, today's backoff.
  - **Hard budget.** A relay or trial attempt makes at most **357 + 20 + 40 = 417** requests that can reach the paid site, relay or direct. The first ask of a page is never refused. Extra requests come from two pools: **20 route extras** (the trial's second leg, a fallback to direct, a re-ask after the relay is set aside) and **40 direct retries**. An extra request is made only while its pool has room and the budget can still cover one ask for every page left. If the budget is reached, the source stops: `::error`, a red run, no invented data. Round 3 raised the cap from 377: a run with 30 direct pages answering 503 once needs 388 requests to keep every page, which today's scrape would keep. Today's scrape has no cap at all (up to 3 requests per page).
  - **Pacing.** Every request after the first waits 2 s (60 s after a 429), whichever route, so the paid site never sees more than today's rate.
- **trial** (the measurement mode): the same as relay, except that the first page is also asked direct, with the same 2-second pause between the two. The order alternates with the run number. Every attempt therefore measures both routes on the same page in the same minute, which makes it a paired comparison. When both answers parse, the **direct body is kept** (a good direct page is never thrown away). A relay 200 that does not parse is recorded as `200-unparsed`, and the report counts it as refused. If both routes are refused on the first page, the relay is set aside and direct keeps today's 5-refusal rule over 5 distinct pages (page 1 is never asked a third time). Only trial runs make pairs. In `relay` mode the direct leg is asked only after the relay failed, so the report leaves it out of the rates.
  - **How the report reads a first page** (round 3): **served** only as a 200 that parsed; **refused** as 401/403 or a 200 that did not parse. Anything else (a 3xx, 404, 429 or 5xx through the relay, a relay error) is a **relay fault**, counted on its own line and kept out of the refusal rate and the McNemar pairs. A direct first page that is neither served nor refused is "not a measurement". The report also prints how many trial runs were dropped from pairing because a leg was missing or not a measurement.
- **Retries:** each attempt already tries the other route within seconds. A workflow retry is only reached when the paid source failed, and **a retry never goes relay-first** if, in any earlier attempt of the pass, the relay refused or faulted on **any** page (round 3: not only when it was set aside), or the attempt did not finish (Collect killed while the paid source ran, no attempt record, or an unreadable manifest). archive.yml passes `prev_relay_failed=1` to the retry, which then scrapes direct (today's loop) and prints a `::notice`. The rule is in `sf-route.js` (`prevRelayFailed`), run by the workflow through `scripts/archive/sf-route-cli.js`; any error there also gives 1.
- **Loud failures:** these all count as a problem: a broken switch file, an unknown value, or `relay`/`trial` chosen while `SF_RELAY_URL` or `SF_RELAY_TOKEN` is missing or malformed. In that case the run scrapes **direct**, because a paid snapshot cannot be refilled. It also prints `::error`, records the problem in the manifest, adds a line to the issue text and **ends the run red**. It is never a silent fallback. Choosing the relay without the wiring for it raises an exception, not a quiet direct scrape.
- **Missing data is not zero:** a refused page writes no rows. The relay passes bytes through unchanged, and a test shows the rows match a direct scrape of the same page exactly. Rows keep `source = snow-forecast`, so paid data stays tagged and internal.

## Free-plan budget (Workers Free: 100,000 requests a day per account, 50 subrequests per request, 10 ms CPU per request)
- One relay request = 1 page = 1 subrequest, so we use 2% of the 50-per-request limit.
- Pages per archive attempt: 119 slugs × 3 tiers = 357. The relay is asked each page at most once and never retries, so it gets at most 357 Worker requests per attempt. Paid-site requests per attempt, relay plus direct, are capped at 417 (357 + 20 route extras + 40 direct retries).
- Archive attempts a day: 3 scheduled (06:45, 20:07, 21:45). Each can have at most 2 retries, so the worst case is 9 attempts.
- **Normal day: 3 × 357 = 1,071 Worker requests (1.1% of the free limit). Worst case: 9 attempts × 357 = 3,213 (3.2%).** Retries after a relay failure go direct, so the real worst case is lower. The probe adds 3 requests. The scheduler Worker on the same account uses about 50 a day. forecast.yml does not use the relay.
- CPU: each request does two SHA-256 hashes of short strings, one regex and a copy of up to ~1 MB. Waiting on the network does not count toward CPU time. This should be a few ms, but it has **not been measured**. If a request ever goes over, Cloudflare returns an error with no `X-Relay-Upstream-Status`. That counts as a relay fault: the page goes direct at once, and the relay is set aside after 3 in a row or 5 in the attempt (faults and refusals together). It shows up in the summary. Workers & Pages → tabulator-sf-relay → Metrics shows CPU time.
- Time: the relay adds a network hop, about 0.2–0.5 s per page by estimate (not measured), which comes to 1–3 minutes on a ~15-minute pass. The paid source's cap is what is left of the 50-minute Collect deadline (its slowest healthy run was 36 minutes). Round 3 adds a guard: each relay request gives up after 20 s, and a relay whose median time over its last 10 requests is over 8 s, or whose pace would run past the source time cap, is set aside as its own fault (red), with the remaining pages taken direct.
- Cost: $0. No paid plan, no proxy service.

## Checklist for Brian (enter values only in GitHub or Cloudflare, never in chat)
Prerequisite: Claude merges this branch to main after the independent review. Merging deploys nothing and runs nothing, and the switch stays `direct`.
1. **Make the relay secret.** On your Mac, open Terminal and run `openssl rand -hex 32`. Copy the 64-character result. You can also use a password manager to generate 40 or more letters and digits. Do not paste it into chat.
2. **Save it in GitHub.** Go to github.com/briantafel/Tabulator → Settings → Secrets and variables → Actions → New repository secret. Name: `SF_RELAY_TOKEN`. Value: the secret from step 1.
3. **Nothing to do for Cloudflare access.** `CLOUDFLARE_API_TOKEN` and `R2_ACCOUNT_ID` are already set for the scheduler deploy, and the same token can deploy this Worker.
4. **Dry run.** Go to Actions → "Deploy paid-source relay Worker" → Run workflow, leave "Dry run" ticked, and run it. A green result means it builds and its tests pass. Nothing has been sent to Cloudflare yet.
5. **Deploy.** Run the same workflow again with "Dry run" unticked. A green result means the Worker is live with its secret set. In the "Deploy" step log, copy the address that looks like `https://tabulator-sf-relay.<your-subdomain>.workers.dev`. You can also find it in Cloudflare → Workers & Pages → tabulator-sf-relay.
6. **Save the address.** Add a new repository secret named `SF_RELAY_URL` with the address only: no path and no trailing text. The address is **not** secret: the deploy step prints it in the Actions log, which anyone can read because the repo is public. That is harmless, because the token protects the Worker (without it every request is refused). It is kept as a secret only so that it is not repeated in later logs.
7. **Probe once.** Go to Actions → "Relay probe (paid source, one page)" → Run workflow. The probe is green only if **both** legs say "forecast table present" and both "lock check" lines say "refused as it should be". If the relay line says "no forecast table" (a refusal or a challenge page), do not start the trial. If only the direct line fails, run the probe again later, because direct is refused about a third of the time. Tell Claude the result, without the address.
8. **Start the trial.** In GitHub, open `archive/switches.json`, change `"direct"` to `"trial"`, and commit to main. You can also ask Claude to do this. The next archive run uses it.
9. **Check the first trial run.** Open that archive run → the Collect step's summary → "Paid source: network route". The "first page" line must show `relay 200` (a number, and 200), which means the relay page parsed. If it shows `relay-error:…`, `relay 200-unparsed`, another number, or the run is red with "archive relay" or "archive paid budget", the relay is not serving: set the switch back to `"direct"` and tell Claude.
10. **Stop at any time.** Set it back to `"direct"`. That is the whole off switch. Deleting the Worker in Cloudflare is optional.

Which model to use: Brian's steps 1–10 need no model. For the Claude-side merge review (already planned), use **Opus**. For the weekly trial readout (pull the manifests and run the report), use **Sonnet**: it is mechanical and cheap.

## Trial plan
- **Measure:** the refusal rate on the first page of every archive attempt, per route, from the manifests. Refusals are all-or-nothing, so the first page decides the outcome. In `trial` mode both routes are asked each time, so the main figure is the paired table: both ok / only relay refused / only direct refused / both refused, tested with exact McNemar on the two discordant cells. Two baselines run alongside: the direct leg of every trial attempt, and forecast.yml, which stays direct.
- **How to compute it:** sync `runs/` from R2 for the trial dates and run `node scripts/archive/sf-route-report.js runs --since <trial start>`. Manifests written before the trial count as "direct (inferred)" from `attempt.status`.
- **Sample:** at least 14 days and at least 40 paired archive attempts. Note that 3 archive slots a day gives about 42–50 in two weeks, not the 70 in the refusal study, which also counted forecast.yml. If direct stays near 30% and the relay is near 5%, about 40 pairs is enough to see the difference (expected discordant cells about 12 vs 2, p ≈ 0.01). If the two routes are close, two weeks cannot tell them apart, so extend to 4 weeks.
- **Success (make `relay` the setting, keep direct as fallback):** the relay's refusal rate is under half of direct's, McNemar p < 0.05, the relay itself fails in under 5% of attempts, and no paid pass is lost because of the relay.
- **Stop early (set back to `direct`):**
  - after 15 or more pairs, "only relay refused" exceeds "only direct refused" by 3 or more;
  - the relay itself fails on 3 attempts in a row;
  - the Cloudflare free limits are hit;
  - a refusal page from Snow-Forecast says automated access is not allowed (then we stop and ask them; see below).
- **If it fails, the next free options:**
  1. Ask Snow-Forecast, as a paying subscriber, for a data feed or an allowlist for our scraper. This costs nothing and is the cleanest fix.
  2. A self-hosted GitHub runner on a home machine. This needs Brian's machine and setup, and gives a residential address.
  3. Keep today's direct scrape with retries.
  A paid proxy is out of scope at $0.
- **Etiquette and terms:** we are a paying subscriber collecting data from our own subscription for internal model development. The relay does not raise the request rate: there is at least a 2-second pause between **any** two requests to the site, relay or direct, which is today's pacing. No client retries a request on its own. A direct page that fails with a 5xx, a 429 or a network error is asked again at the end of the queue, at most twice, as today's scrape retries it twice, and after a 429 the next request waits 60 s, as today. Each attempt is capped at 357 + 20 + 40 = 417 requests, where today's scrape has no cap (a direct-mode attempt is today's scrape, unchanged). The one extra trial request per pass is 0.3% more. The User-Agent is the same honest one that names Tabulator and the repo. The trial tests whether shared GitHub runner addresses are the problem. It is not a way around a block aimed at us. If the evidence says the block targets us, we stop and ask Snow-Forecast. We do not rotate addresses.

## What is proven and what is not
- **Proven by tests (offline):**
  - With `direct` (or no switch), the code makes the same requests, pauses, rows, logs and results as main's code. A 28-scenario equivalence run against the pre-trial file covered all-ok, all-403, isolated 403, four 403s, network faults, mixed statuses, a late block and the deadline abort, each both with and without the switch. A permanent test pins the call sequence.
  - The relay refuses over 40 allowlist-bypass forms (userinfo, ports, IP and decimal-IP hosts, case, trailing dot, unicode and punycode hosts, single- and double-encoded dot-dot, encoded slash, query, fragment, backslash, extra segments, other paths and tiers) with no outgoing request.
  - The relay fails closed with no token, never follows a redirect, caps size, and never logs or echoes the token.
  - The fallback, set-aside, pacing and trial-pairing rules work as described, including: a relay fault re-asks that page direct at once, and both routes refused on page 1 means direct stops after 5 distinct pages.
  - A route problem, or the relay set aside for its own fault, is loud and ends the run red. The workflow's own retry decision lines, run on such a manifest, do not start a paid re-scrape while the paid source is ok.
  - The report pairs only trial runs and leaves fallback legs out of the rates. The verifier's 20-run relay-mode demo now gives 0 pairs.
  - Annotations, the step summary, the issue text and the workflow's own jq line never name the paid source. The jq is run in a test.
  - Mutation checks, verifier round 1: 46 mutants, 42 killed. The 4 that survived are equivalent and change no behaviour:
    - 3 remove the Worker's second, URL-parser check (hostname, password, or fetching the caller's string), which repeats what the anchored pattern already guarantees;
    - 1 lets the report pair any mode, which cannot happen now that non-trial fallback legs are excluded before pairing.
- **Round 2 (second review), proven by tests:**
  - The reviewer's scenarios run end to end through the real relay client and the real Worker code: a 200 challenge page, a 302, a 503, an intermittent Worker, a mid-run block followed by a direct 503 storm, both routes refused, and an 80-world random fuzz in each mode.
  - Request counts are asserted exactly, along with strict 2-second pacing between any two requests and elapsed virtual time.
  - Before → after, per attempt:

    | Scenario | Before | After |
    |---|---|---|
    | relay 503, relay mode | 1,071 requests, 0 pages, 77 min | 358 requests, 357 pages, 14 min |
    | challenge page | 0 pages | 357 pages, 358 requests |
    | 302 in trial | 1 page | 357 pages |
    | intermittent relay | 711 requests, 39 min | 362 requests, 14 min |
  - Mutation checks: 27 mutants, 25 killed. The 2 survivors are the budget backstops: the hard cap, and the budget check on extra requests. With today's caps they cannot be reached: at most 1 (trial second leg) + 9 (4 relay faults then one re-asked 5-denial streak) + 10 (direct retries) = 20 extra requests. A test pins that the caps fit inside the slack, so the budget becomes the active guard if a cap is ever raised.
- **Round 3 (third review), proven by tests** (`test/sf-route-round3.test.js`, written first and seen failing on round 2's code, 17 of 18):
  - D1: a relay that serves page 1 and then refuses every other page now keeps 357 of 357 pages (round 2: 179). Each refused page is asked direct, and the relay is set aside after 3 refusals. The retry flag is 1 when the relay refused or faulted on any page.
  - D2: the report counts a 429, 302, 503 or 404 through the relay as a relay fault, not as "not refused". These are kept out of the rate and the pairs. Dropped trial runs are counted.
  - D3: a slug that is 404 on every tier no longer sets the relay aside, whether it comes first or later.
  - D4: with the relay refused and 30 direct pages answering 503 once, 357 pages are kept (round 2: 337), the same as today's loop on the same answers. After a 429 the next request waits 60 s.
  - D5: a relay request times out after 20 s. A slow relay, or one too slow for the time cap, is set aside as its own fault. A killed run, an attempt with no record, or an unreadable manifest gives `prev_relay_failed=1`.
  - D6–D9: the unknown-key warning shows in every route. The name scrubber also catches U+200B, U+2060, `%2D` and `&#8209;`, and the workflow uses the same scrubber instead of a jq copy. No log line says a page was "asked again" when it was not. The client refuses a relay body over 3 MB, whether the header says so or the bytes do.
  - A relay refused on a page or two without being set aside is now a `::warning` that gives the count.
  - Mutation checks, round 3: 33 mutants, 31 killed. Three were killed only after tests were added for them: the combined fault-and-refusal total, the 20-request route pool, and direct retries going direct. The 2 survivors are the budget backstops: the hard stop, and the budget check when an extra request is reserved. Both are equivalent by construction, because the two pools (20 + 40) add up to exactly the slack (60), and a test pins that sum.
  - Before → after, per attempt (357 pages):

    | Scenario | Round 2 | Round 3 |
    |---|---|---|
    | relay serves page 1, then refuses every other page | 179 pages, 357 requests, retry relay-first | 357 pages, 360 requests, retry direct |
    | relay serves page 1, then refuses every page | 357 pages, 362 requests | 357 pages, 360 requests |
    | one slug 404 on every tier, first in the list | 354 pages, 358 requests, relay set aside on page 1 | 354 pages, 358 requests, relay kept |
    | relay refused; 30 direct pages answer 503 once | 337 pages, 368 requests | 357 pages, 388 requests (today's loop: 357 pages, 387) |
    | relay takes 12 s a page | relay kept, 357 pages, about 83 minutes (past the cap) | set aside after 10 requests (red), 357 pages, about 16 minutes |
    | Collect killed mid-run, retry | relay-first again | direct |
- **Not proven, because it needs the live services:**
  - whether Snow-Forecast refuses Cloudflare's addresses (the point of the trial);
  - whether snow-forecast.com sits behind Cloudflare (the probe's "answered by" line will show it);
  - real CPU time and per-page latency on Workers;
  - that the existing `CLOUDFLARE_API_TOKEN` can create a new Worker and set its secret (the scheduler deploy suggests it can);
  - the real page size against the 3 MB cap;
  - that the deploy and probe workflows can run before they are on main (GitHub only offers "Run workflow" for files on the default branch).
