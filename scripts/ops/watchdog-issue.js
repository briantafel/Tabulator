/* One deduped issue for "the archive watchdog cannot run its overdue check" (label watchdog-failing), once per state change.
 *
 * Called by the last-but-one step of .github/workflows/watchdog.yml on EVERY hourly tick (always()), with the outcome of the
 * overdue step. Before 2026-12-19 each failing tick added a comment (24 a day). Now:
 *   - first failing tick (no open issue)            -> open the issue
 *   - still failing, last post >= 6 h ago            -> one reminder comment (never more often than every 6 h)
 *   - failing again after a recovery                 -> comment at once (it is a new failure)
 *   - a passing tick while the issue is in "failing" -> ONE "recovered" comment
 * State lives in the issue itself: hidden markers in the comments. Nothing is closed (the owner closes it). A failure of this
 * script on a failing tick is red (we could not raise the alert); on a passing tick it is a warning (nothing is wrong). */
import { allPages, defaultGh, defaultPost } from "./cancelled-runs.js";

export const LABEL = "watchdog-failing";
export const REMIND_MS = 6 * 3600_000;
export const FAIL_MARK = "<!-- watchdog-state:failing -->";
export const OK_MARK = "<!-- watchdog-state:recovered -->";
export const TITLE = "Archive watchdog cannot run its overdue check";

/* Pure. issue = the open watchdog-failing issue or null; comments oldest first. */
export function decide({ failed, issue, comments = [], now }) {
  let state = "failing", lastAt = issue ? Date.parse(issue.created_at) : null;
  for (const c of comments) {
    if (String(c.body ?? "").includes(OK_MARK)) { state = "recovered"; lastAt = Date.parse(c.created_at); }
    else if (String(c.body ?? "").includes(FAIL_MARK)) { state = "failing"; lastAt = Date.parse(c.created_at); }
  }
  if (failed) {
    if (!issue) return "create";
    if (state === "recovered") return "comment";
    return now - lastAt >= REMIND_MS ? "comment" : "none";
  }
  return issue && state === "failing" ? "recovered" : "none";
}

export const failBody = (runUrl, again) => `Run: ${runUrl}

The archive watchdog could not complete its overdue check (see the ::error:: lines in the run, or a step that hung). It started no archive run on this tick, so if the archive is overdue nothing will start it until this is fixed.${again ? "\n\nThis is a reminder (sent at most every 6 hours while the failure continues) or a new failure after a recovery." : ""}

${FAIL_MARK}`;
export const okBody = (runUrl) => `Run: ${runUrl}

Recovered: the overdue check passed on this tick. Close this issue if the cause is understood; a new failure will be commented here again.

${OK_MARK}`;

export async function main({ repo, outcome, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log } = {}) {
  if (outcome !== "failure" && outcome !== "success") { log(`overdue step outcome '${outcome}': nothing to do`); return "none"; }
  const failed = outcome === "failure";
  let issue = null, comments = [];
  try {
    issue = gh([`repos/${repo}/issues?state=open&labels=${LABEL}&per_page=1`])?.[0] ?? null;
    if (issue) comments = allPages(gh, `repos/${repo}/issues/${issue.number}/comments`);
  } catch (e) {
    if (failed) throw e;
    log(`::warning::watchdog-failing issue lookup failed on a passing tick (${String(e.message).slice(0, 120)}); no recovery comment`);
    return "none";
  }
  const act = decide({ failed, issue, comments, now });
  if (act === "create") post(`repos/${repo}/issues`, { title: TITLE, body: failBody(runUrl, false), labels: [LABEL] });
  else if (act === "comment") post(`repos/${repo}/issues/${issue.number}/comments`, { body: failBody(runUrl, true) });
  else if (act === "recovered") {
    try { post(`repos/${repo}/issues/${issue.number}/comments`, { body: okBody(runUrl) }); }
    catch (e) { log(`::warning::could not post the recovered comment (${String(e.message).slice(0, 120)})`); return "none"; }
  }
  log(act === "none" ? (failed ? "::notice::watchdog-failing issue already up to date (reminder not due)" : "watchdog passed; no open failure to close out") : `::notice::watchdog-failing issue: ${act}`);
  return act;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main({ repo: process.env.REPO, outcome: process.env.OVERDUE_OUTCOME, runUrl: process.env.RUN_URL }).catch((e) => { console.error(e); process.exit(1); });
}
