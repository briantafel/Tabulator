/* "Has the live wind pull outside North America already run?" Called by .github/workflows/wind-world.yml on scheduled starts only
 * (the Cloudflare Worker's clock=true dispatch and the backup GitHub cron), never on a run started by hand. Writes skip=true|false
 * to GITHUB_OUTPUT and says why in the log and the step summary.
 *
 * "Ran" means a run on main whose step named MARK succeeded in the last WINDOW_HOURS. A run that itself skipped, a dry run and a
 * backfill never run that step, so they cannot hold off the next pull. If GitHub cannot answer, it pulls (a second pull only
 * re-reads what is new) and warns. */
import { appendFileSync } from "node:fs";
import { defaultGh } from "./cancelled-runs.js";

export const WINDOW_HOURS = 4;
export const MARK = "Live pull completed";

/* The newest completion of MARK inside the window, as {id, at}, or null. */
export function recentPull({ repo, runId, now = Date.now(), gh = defaultGh }) {
  const { workflow_runs: runs } = gh([`repos/${repo}/actions/workflows/wind-world.yml/runs?branch=main&status=success&per_page=30`]);
  if (!Array.isArray(runs)) throw new Error("no workflow_runs in the answer");
  let best = null;
  for (const r of runs) {
    // a run last touched before the window cannot hold a step completed inside it
    if (String(r.id) === String(runId) || now - Date.parse(r.updated_at) > WINDOW_HOURS * 3600e3) continue;
    const { jobs } = gh([`repos/${repo}/actions/runs/${r.id}/jobs?per_page=10`]);
    if (!Array.isArray(jobs)) throw new Error(`run ${r.id}: no jobs in the answer`);
    for (const s of jobs.flatMap((j) => j.steps ?? [])) {
      const age = now - Date.parse(s.completed_at);
      if (s.name === MARK && s.conclusion === "success" && age <= WINDOW_HOURS * 3600e3 && (!best || Date.parse(s.completed_at) > Date.parse(best.at))) best = { id: r.id, at: s.completed_at };
    }
  }
  return best;
}

export function decide(args) {
  try {
    const hit = recentPull(args);
    return hit
      ? { skip: true, message: `Skipped: a live pull already completed at ${hit.at} (run ${hit.id}), within the last ${WINDOW_HOURS} h. Nothing was fetched.` }
      : { skip: false, message: `No live pull completed in the last ${WINDOW_HOURS} h: pulling now.` };
  } catch (e) {
    return { skip: false, message: `::warning::Could not check for a recent live pull (${String(e.message).slice(0, 200)}): pulling now.` };
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { skip, message } = decide({ repo: process.env.REPO, runId: process.env.GITHUB_RUN_ID });
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message.replace("::warning::", "")}\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `skip=${skip}\n`);
}
