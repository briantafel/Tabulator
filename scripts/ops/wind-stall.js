/* "Wind build stopped" alert. Called by the watchdog (.github/workflows/watchdog.yml) on every tick.
 * Spec: claude/wind-veto-spec-2026-12-22.md section 6.
 *
 * wind.yml is started every 3 h by the Worker and after each archive run. Its own failure issue covers a RED run; this covers
 * no run at all. When public/flags.json forecast.summitWind is not "off" and the newest successful wind.yml run on main is
 * over WIND_STALL_HOURS old (two missed starts), ONE deduped issue (label wind-stopped), with the state machine of
 * watchdog-issue.js (open, remind at most every 6 h, one "recovered" comment). Runs titled "(count)" read and log but
 * write nothing, so they do not count. Switch off (or missing) = nothing is expected; a workflow disabled by hand is
 * skipped, as in scheduler-stall.js. The step stays GREEN for a stopped build; it is red only when it cannot tell. */
import { appendFileSync, readFileSync } from "node:fs";
import { defaultGh, defaultPost } from "./cancelled-runs.js";
import { runStateMachine } from "./watchdog-issue.js";
import { SKIP_STATE } from "./scheduler-stall.js";

export const WIND_STALL_HOURS = 7;
export const FLAG = "forecast.summitWind";
export const LABEL = "wind-stopped";
export const TITLE = "Wind build stopped";
export const FAIL_MARK = "<!-- wind-stopped:failing -->";
export const OK_MARK = "<!-- wind-stopped:recovered -->";
export const COUNT_RUN = /\(count\)/;

/* Impure: the switch, then (only when it is not off) the workflow's state and newest successful run. An answer we cannot
   read throws: never "fine". */
export function gather({ repo, gh = defaultGh, readFlags = () => readFileSync(new URL("../../public/flags.json", import.meta.url), "utf8") }) {
  // the same reading as build.js switchMode: only these values turn it on. A flags.json that does not parse throws here.
  const v = JSON.parse(readFlags())[FLAG];
  const mode = v === true || v === "on" ? "on" : v === "preview" ? "preview" : "off";
  if (mode === "off") return { mode, skipped: false, lastAt: null };
  const base = `repos/${repo}/actions/workflows/wind.yml`;
  const wf = gh([base]);
  if (!wf || typeof wf.state !== "string") throw new Error("workflows/wind.yml: no state in the answer");
  if (wf.state === SKIP_STATE) return { mode, skipped: true, lastAt: null };
  const runs = gh([`${base}/runs?branch=main&status=success&per_page=50`])?.workflow_runs;
  if (!Array.isArray(runs) || !runs.every((r) => "head_branch" in r)) throw new Error("wind.yml runs: no workflow_runs with head_branch in the answer");
  const times = runs.filter((r) => r.head_branch === "main" && r.conclusion === "success" && !COUNT_RUN.test(r.display_title ?? ""))
    .map((r) => r.run_started_at ?? r.created_at).filter(Boolean).sort();
  return { mode, skipped: false, lastAt: times.at(-1) ?? null };
}

/* Pure. */
export function evaluate({ now, mode, skipped, lastAt }) {
  if (mode === "off") return { stopped: false, line: `wind build: switch ${FLAG} is off, nothing expected` };
  if (skipped) return { stopped: false, line: "wind build: wind.yml is disabled by hand in GitHub Actions, not checked" };
  const h = lastAt ? (now - Date.parse(lastAt)) / 3600_000 : null;
  const age = h === null ? "never (none found)" : `${h.toFixed(1)} h ago`;
  return { stopped: h === null || !(h <= WIND_STALL_HOURS), line: `wind build (switch ${mode}): last successful run ${age} (limit ${WIND_STALL_HOURS} h)` };
}

const failText = (line) => (runUrl, again) => `Run: ${runUrl}

The wind build is not running: ${line}.

The app keeps using the last public/wind.json until each value expires, then shows today's mid-mountain wind. Open the "Wind build" runs (wind.yml) under Actions; if there are none at all, check the scheduler Worker's Cron Events in Cloudflare.${again ? "\n\nThis is a reminder (at most every 6 hours while it continues)." : ""}

${FAIL_MARK}`;
const okText = (runUrl) => `Run: ${runUrl}

Recovered: the wind build ran successfully again, or its switch is now off or its workflow disabled by hand. Close this issue if the cause is understood; a new stop will be commented here again.

${OK_MARK}`;

export async function main({ repo, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, log = console.log, summary = () => {}, readFlags } = {}) {
  const ev = evaluate({ now, ...gather({ repo, gh, ...(readFlags ? { readFlags } : {}) }) });
  summary(`**Wind build check** (${ev.stopped ? "STOPPED" : "ok"}): ${ev.line}\n`);
  log(ev.stopped ? `::warning title=Wind build stopped::${ev.line}` : ev.line);
  const act = await runStateMachine({ repo, runUrl, now, gh, post, log, failed: ev.stopped, label: LABEL, title: TITLE, failMark: FAIL_MARK, okMark: OK_MARK, failText: failText(ev.line), okText, what: "wind-stopped" });
  return { ...ev, act };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sum = process.env.GITHUB_STEP_SUMMARY;
  main({ repo: process.env.REPO, runUrl: process.env.RUN_URL, summary: (t) => { if (sum) appendFileSync(sum, t + "\n"); } })
    .catch((e) => { console.error(`::error title=Wind build check could not run::${String(e.message).slice(0, 300)}`); process.exit(1); });
}
