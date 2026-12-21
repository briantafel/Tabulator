/* Deduped issues for the publish gate and its tests. Same state machine as scripts/ops/watchdog-issue.js (which is NOT
 * edited): one open issue per subject, hidden markers in its comments carry the state, nothing is ever closed here.
 *
 *   - first alert (no open issue)                 -> open the issue
 *   - still alerting, last post >= 6 h ago         -> one reminder comment (never more often than every 6 h)
 *   - alerting again after a recovery              -> comment at once (a new failure)
 *   - a clean run while the issue is "failing"     -> ONE "recovered" comment
 * A failure to raise an alert is red when something is wrong, only a warning when nothing is.
 *
 *   node gate-issue.mjs reports --dir <report dir> --repo owner/name --run-url <url> [--sha <sha>]
 *       one issue per artifact, label publish-gate, title "Publish gate holding <artifact>"; a report's `alert`
 *       (hold | stale | warn) is a failing run, a report without one is a clean run.
 *   node gate-issue.mjs tests --outcome success|failure --repo owner/name --run-url <url>
 *       the one issue "Gate tests failing", label gate-tests-failing. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { allPages, defaultGh, defaultPost } from "./cancelled-runs.js";

export const REMIND_MS = 6 * 3600_000;
const failMark = (key) => `<!-- gate-state:${key}:failing -->`;
const okMark = (key) => `<!-- gate-state:${key}:recovered -->`;

/* Pure. issue = the open issue or null; comments oldest first. Returns create | comment | recovered | none. */
export function decide({ key, failed, issue, comments = [], now }) {
  let state = "failing", lastAt = issue ? Date.parse(issue.created_at) : null;
  for (const c of comments) {
    const body = String(c.body ?? "");
    if (body.includes(okMark(key))) { state = "recovered"; lastAt = Date.parse(c.created_at); }
    else if (body.includes(failMark(key))) { state = "failing"; lastAt = Date.parse(c.created_at); }
  }
  if (failed) {
    if (!issue) return "create";
    if (state === "recovered") return "comment";
    return now - lastAt >= REMIND_MS ? "comment" : "none";
  }
  return issue && state === "failing" ? "recovered" : "none";
}

const LABELS = { gate: "publish-gate", tests: "gate-tests-failing" };
export const gateTitle = (artifact) => `Publish gate holding ${artifact}`;
export const TESTS_TITLE = "Gate tests failing";

export function gateFailBody(report, runUrl, again) {
  const why = report.reasons.filter((r) => r.verdict === "hold" || r.verdict === "warn").map((r) => `- ${r.verdict}: ${r.check}: ${r.detail ?? ""}`).join("\n") || "- (no reason recorded)";
  const what = report.alert === "hold" ? "HELD the new file and kept the live one" : report.alert === "stale" ? "published a file that failed a check, because the live file was too old to keep holding" : report.alert === "broken" ? `could not run (it ${report.decision === "hold" ? "held the file, which fails closed" : "published the file unchecked, which fails open"})` : "published a file but flagged a problem with it";
  return `Run: ${runUrl}\nCommit: ${report.sha ?? "(unknown)"}\n\nThe publish gate ${what} for **${report.artifact}** (mode ${report.mode}, gate ${report.gateVersion}).\n\n${why}\n\nLive file age: ${report.liveAgeH ?? "unknown"} h. The full report is the gate-report artifact of that run.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues) or a new failure after a recovery." : ""}\n\n${failMark(report.artifact)}`;
}
export const gateOkBody = (artifact, runUrl) => `Run: ${runUrl}\n\nRecovered: the gate let ${artifact} through on this run. Close this issue if the cause is understood; a new problem will be commented here again.\n\n${okMark(artifact)}`;
export const testsFailBody = (runUrl, again) => `Run: ${runUrl}\n\nThe publish-gate tests (test/ops/, run by .github/workflows/gate-tests.yml) failed. The gate does nothing to any live file yet, but its rules are no longer proven.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues) or a new failure after a recovery." : ""}\n\n${failMark("tests")}`;
export const testsOkBody = (runUrl) => `Run: ${runUrl}\n\nRecovered: the gate tests passed on this run. Close this issue if the cause is understood.\n\n${okMark("tests")}`;

/* One subject: look up its open issue, decide, post. `failed` with a lookup error is thrown (red). */
export function raise({ repo, label, title, key, failed, failBody, okBody, now, gh, post, log, issues }) {
  let issue = null, comments = [];
  try {
    const open = issues ?? allPages(gh, `repos/${repo}/issues?state=open&labels=${label}`);
    issue = open.find((i) => i.title === title) ?? null;
    if (issue) comments = allPages(gh, `repos/${repo}/issues/${issue.number}/comments`);
  } catch (e) {
    if (failed) throw e;
    log(`::warning::${label} issue lookup failed on a clean run (${String(e.message).slice(0, 120)}); no recovery comment`);
    return "none";
  }
  const act = decide({ key, failed, issue, comments, now });
  if (act === "create") post(`repos/${repo}/issues`, { title, body: failBody(false), labels: [label] });
  else if (act === "comment") post(`repos/${repo}/issues/${issue.number}/comments`, { body: failBody(true) });
  else if (act === "recovered") {
    try { post(`repos/${repo}/issues/${issue.number}/comments`, { body: okBody() }); }
    catch (e) { log(`::warning::could not post the recovered comment (${String(e.message).slice(0, 120)})`); return "none"; }
  }
  log(act === "none" ? `${title}: nothing to post` : `::notice::${title}: ${act}`);
  return act;
}

export function reportsMain({ dir, repo, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log }) {
  const reports = readdirSync(dir).filter((f) => f.endsWith(".json")).sort().map((f) => JSON.parse(readFileSync(join(dir, f), "utf8"))).filter((r) => r.artifact && r.decision);
  let issues;
  try { issues = allPages(gh, `repos/${repo}/issues?state=open&labels=${LABELS.gate}`); } catch (e) {
    if (reports.some((r) => r.alert)) throw e; // we could not raise an alert that was needed
    log(`::warning::publish-gate issue lookup failed (${String(e.message).slice(0, 120)}); nothing to alert on this run`);
    return {};
  }
  const out = {};
  for (const r of reports) {
    const title = gateTitle(r.artifact);
    out[r.artifact] = raise({ repo, label: LABELS.gate, title, key: r.artifact, failed: !!r.alert, failBody: (again) => gateFailBody(r, runUrl, again), okBody: () => gateOkBody(r.artifact, runUrl), now, gh, post, log, issues });
  }
  return out;
}

export function testsMain({ outcome, repo, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log }) {
  if (outcome !== "failure" && outcome !== "success") { log(`gate tests outcome '${outcome}': nothing to do`); return "none"; }
  return raise({ repo, label: LABELS.tests, title: TESTS_TITLE, key: "tests", failed: outcome === "failure", failBody: (again) => testsFailBody(runUrl, again), okBody: () => testsOkBody(runUrl), now, gh, post, log });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = process.argv.slice(2), cmd = a.shift(), o = {};
  for (let i = 0; i < a.length; i += 2) o[a[i].replace(/^--/, "")] = a[i + 1];
  try {
    if (cmd === "reports") reportsMain({ dir: o.dir, repo: o.repo, runUrl: o["run-url"] });
    else if (cmd === "tests") testsMain({ outcome: o.outcome, repo: o.repo, runUrl: o["run-url"] });
    else { console.error("usage: gate-issue.mjs reports|tests ..."); process.exit(2); }
  } catch (e) { console.error(`::error::could not raise the gate issue: ${e.message}`); process.exit(1); }
}
