/* Finds archive/forecast runs that ended "cancelled" and raises a tracked issue for each, once.
 *
 * Why: a run can end grey with no alert from its own steps. (1) GitHub keeps one pending run per concurrency group; a
 * newer run cancels the waiting one before any job starts (no jobs, no steps, nothing to report). (2) A job that hits
 * its timeout-minutes ends "cancelled", and a step that only says failure() never runs. Both lose a twice-daily
 * snapshot that cannot be refilled, so the hourly watchdog calls this. Called from .github/workflows/watchdog.yml.
 *
 * A hand-cancel looks the same; the issue text says so. Each run is reported once (marker `cancelled-run:<id>` in the
 * issue body or a comment). Nothing here edits or closes an issue. All comment pages are read (an issue can pass 100
 * comments, and a marker that falls off page 1 would be re-reported every hour). An issue closed inside the look-back
 * window still counts as "the issue": its markers are read and a new report is commented on it (never a duplicate). */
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

const defaultGh = (args) => JSON.parse(execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 50e6 }) || "null");
const defaultPost = (path, fields) => execFileSync("gh", ["api", "-X", "POST", path, ...Object.entries(fields).flatMap(([k, v]) => (Array.isArray(v) ? v.flatMap((x) => ["-f", `${k}[]=${x}`]) : ["-f", `${k}=${v}`]))], { encoding: "utf8" });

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

export async function main({ repo, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log } = {}) {
  let raised = 0;
  for (const w of WATCHED) {
    const { workflow_runs: runs } = gh([`repos/${repo}/actions/workflows/${w.workflow}/runs?status=cancelled&per_page=30`]);
    const cut = now - LOOKBACK_HOURS * 3600_000;
    // open issues, plus issues closed inside the window (a run reported there must not be reported again, and a new
    // report goes onto it as a comment instead of a duplicate issue); open ones first
    const issuesNow = () => gh([`repos/${repo}/issues?state=all&labels=${w.label}&per_page=30`])
      .filter((i) => i.state !== "closed" || Date.parse(i.closed_at) >= cut)
      .sort((a, b) => (a.state === "closed") - (b.state === "closed"));
    const open = issuesNow();
    let text = "";
    for (const i of open) {
      text += `${i.body ?? ""}\n`;
      for (const c of allPages(gh, `repos/${repo}/issues/${i.number}/comments`)) text += `${c.body ?? ""}\n`;
    }
    for (const r of unreported(runs, { now, reportedText: text })) {
      const jobs = gh([`repos/${repo}/actions/runs/${r.id}/jobs?per_page=1`]).total_count ?? 0;
      const body = describe(r, jobs, w);
      log(`::error title=${w.workflow} run ${r.id} was cancelled::${jobs === 0 ? "displaced before any job started" : "cancelled mid-run (timeout?)"}; raising an issue`);
      if (open.length) post(`repos/${repo}/issues/${open[0].number}/comments`, { body });
      else post(`repos/${repo}/issues`, { title: w.title, body, labels: [w.label] });
      raised++;
      // a second run in this loop must find the issue we just made: re-read next time round
      if (!open.length) open.push(...issuesNow());
    }
  }
  log(raised ? `${raised} cancelled run(s) reported.` : "No unreported cancelled archive/forecast runs in the last 26 h.");
  return raised;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main({ repo: process.env.REPO }).catch((e) => { console.error(e); process.exit(1); });
}
