/* Finds archive/forecast runs that ended "cancelled" and raises a tracked issue for each, once.
 *
 * Why: a run can end grey with no alert from its own steps. (1) GitHub keeps one pending run per concurrency group; a
 * newer run cancels the waiting one before any job starts (no jobs, no steps, nothing to report). (2) A job that hits
 * its timeout-minutes ends "cancelled", and a step that only says failure() never runs. Both lose a twice-daily
 * snapshot that cannot be refilled, so the hourly watchdog calls this. Called from .github/workflows/watchdog.yml.
 *
 * A hand-cancel looks the same; the issue text says so. Each run is reported once (marker `cancelled-run:<id>` in the
 * issue body or a comment). Nothing here closes an issue. All comment pages are read (an issue can pass 100 comments,
 * and a marker that falls off page 1 would be re-reported every hour). Open issues are queried on their own (30 recent
 * closed ones cannot hide an open one). An issue closed inside the look-back window is read for its markers (so a run
 * reported there is not reported again), but a NEW report is never commented onto a closed issue, where nobody looks:
 * the issue is reopened first (REST PATCH state=open) and then commented on, so the history stays in one place; if the
 * reopen fails, a new issue is opened instead. */
import { execFileSync } from "node:child_process";

export const WATCHED = [
  { workflow: "archive.yml", label: "archive-failure", title: "Forecast archive run failed", what: "archive pass (Snow-Forecast, SNOTEL, NWS, ... — cannot be refilled later)" },
  { workflow: "forecast.yml", label: "scrape-failure", title: "Forecast scrape failed", what: "forecast scrape (the sheet's numbers)" },
];
export const LOOKBACK_HOURS = 26;
export const marker = (id) => `cancelled-run:${id}`;

/* Pure: which cancelled runs inside the look-back window have not been reported yet. */
export function unreported(runs, { now, reportedText = "", hours = LOOKBACK_HOURS }) {
  const cut = now - hours * 3600_000;
  return runs.filter((r) => r.conclusion === "cancelled" && Date.parse(r.created_at) >= cut && !reportedText.includes(marker(r.id)));
}

export function describe(run, jobCount, w) {
  const how = jobCount === 0
    ? "It was cancelled BEFORE any job started. That is what happens when a newer run arrives while another run is already waiting in the same concurrency group: GitHub cancels the older waiting run. This " + w.what + " did not run."
    : "It was cancelled while running (" + jobCount + " job(s) started). A job time limit is the likely cause; a hand cancel looks the same.";
  return [
    `Run: ${run.html_url}`, `Started: ${run.created_at} (${run.event})`, "",
    `A scheduled-or-manual ${w.workflow} run ended grey "cancelled", which raises no alert of its own.`, how, "",
    "If you cancelled it yourself, ignore this. Otherwise check that the next run covered it; the watchdog starts an overdue archive pass on its own.",
    "", `<!-- ${marker(run.id)} -->`,
  ].join("\n");
}

export const defaultGh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50e6 }) || "null");
const defaultReopen = (path) => execFileSync("gh", ["api", "-X", "PATCH", path, "-f", "state=open"], { encoding: "utf8" });
export const defaultPost = (path, fields) => execFileSync("gh", ["api", "-X", "POST", path, ...Object.entries(fields).flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap((x) => ["-f", `${k}[]=${x}`]) : ["-f", `${k}=${v}`]))], { encoding: "utf8" });

/* Every page of a list endpoint (100 per page). */
export function allPages(gh, path, { pageSize = 100, maxPages = 50 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const got = gh([`${path}${path.includes("?") ? "&" : "?"}per_page=${pageSize}&page=${page}`]);
    out.push(...got);
    if (got.length < pageSize) return out;
  }
  throw new Error(`${path}: more than ${maxPages * pageSize} items; refusing to guess what is missing`);
}

export async function main({ repo, now = Date.now(), gh = defaultGh, post = defaultPost, reopen = defaultReopen, log = console.log } = {}) {
  let raised = 0;
  for (const w of WATCHED) {
    const { workflow_runs: runs } = gh([`repos/${repo}/actions/workflows/${w.workflow}/runs?status=cancelled&per_page=30`]);
    const cut = now - LOOKBACK_HOURS * 3600_000;
    // Open issues are queried alone (all pages); issues closed inside the window are queried alone too, for their markers
    // and as reopen candidates. Neither list can crowd out the other.
    const readIssues = () => ({
      open: allPages(gh, `repos/${repo}/issues?state=open&labels=${w.label}`),
      closed: allPages(gh, `repos/${repo}/issues?state=closed&labels=${w.label}&since=${new Date(cut).toISOString()}`)
        .filter((i) => Date.parse(i.closed_at) >= cut)
        .sort((a, b) => Date.parse(b.closed_at) - Date.parse(a.closed_at)),
    });
    let { open, closed } = readIssues();
    let text = "";
    for (const i of [...open, ...closed]) {
      text += `${i.body ?? ""}\n`;
      for (const c of allPages(gh, `repos/${repo}/issues/${i.number}/comments`)) text += `${c.body ?? ""}\n`;
    }
    for (const r of unreported(runs, { now, reportedText: text })) {
      const jobs = gh([`repos/${repo}/actions/runs/${r.id}/jobs?per_page=1`]).total_count ?? 0;
      const body = describe(r, jobs, w);
      log(`::error title=${w.workflow} run ${r.id} was cancelled::${jobs === 0 ? "displaced before any job started" : "cancelled mid-run (timeout?)"}; raising an issue`);
      let target = open[0];
      if (!target && closed.length) {
        // never comment onto a closed issue (nobody sees it): reopen it, or open a new one if the reopen is refused
        try { reopen(`repos/${repo}/issues/${closed[0].number}`); target = closed[0]; log(`::notice::reopened issue #${target.number} for run ${r.id}`); } catch (e) { log(`::warning::could not reopen issue #${closed[0].number} (${String(e.message).slice(0, 120)}); opening a new issue`); }
      }
      if (target) post(`repos/${repo}/issues/${target.number}/comments`, { body });
      else post(`repos/${repo}/issues`, { title: w.title, body, labels: [w.label] });
      raised++;
      // the next run in this loop must find the issue we just opened or reopened: re-read
      ({ open, closed } = readIssues());
    }
  }
  log(raised ? `${raised} cancelled run(s) reported.` : "No unreported cancelled archive/forecast runs in the last 26 h.");
  return raised;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main({ repo: process.env.REPO }).catch((e) => { console.error(e); process.exit(1); });
}
