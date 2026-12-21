/* Shared by the watchdog tests: runs the real "Start the archive if it is overdue" step in bash against a fake `gh` that
 * serves recorded GitHub REST shapes. Not a test file (the npm test glob only takes test/*.test.js). */
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

export const newStepScript = () => parse(readFileSync(new URL("../.github/workflows/watchdog.yml", import.meta.url), "utf8")).jobs.check.steps.find((s) => /Start the archive/.test(s.name));
export const oldStepRun = () => readFileSync(new URL("./fixtures/watchdog/overdue-step-before-2026-12-21.sh", import.meta.url), "utf8");

/* runs: array of run objects (newest first, as GitHub returns them). jobs: { [runId]: {total_count, jobs:[{name,conclusion,steps:[{name,conclusion}]}]} | {raw, code} } */
export function runStep({ run, env = {}, runs, jobs = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "wdh-")); mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "runs.json"), JSON.stringify({ workflow_runs: runs }));
  writeFileSync(join(dir, "jobs.json"), JSON.stringify(jobs));
  writeFileSync(join(dir, "gh.cjs"), `const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, "gh " + a.join(" ") + "\\n");
if (a[0] === "workflow") process.exit(0);
const url = a[1] || "";
let m;
if ((m = url.match(/actions\\/runs\\/(\\d+)\\/jobs/))) {
  const j = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "jobs.json"))}, "utf8"))[m[1]];
  const out = j === undefined ? { total_count: 0, jobs: [] } : j;
  if (out.raw !== undefined) { process.stdout.write(String(out.raw) + "\\n"); process.exit(out.code ?? 0); }
  process.stdout.write((a.includes("--jq") ? String(out.total_count) : JSON.stringify(out)) + "\\n");
  process.exit(0);
}
process.stdout.write(fs.readFileSync(${JSON.stringify(join(dir, "runs.json"))}, "utf8"));
`);
  writeFileSync(join(dir, "bin/gh"), `#!/bin/bash\nexec node ${join(dir, "gh.cjs")} "$@"\n`);
  chmodSync(join(dir, "bin/gh"), 0o755);
  writeFileSync(join(dir, "out"), ""); writeFileSync(join(dir, "sum.md"), "");
  const r = spawnSync("bash", ["-eo", "pipefail", "-c", run], {
    cwd: new URL("..", import.meta.url).pathname, encoding: "utf8",
    env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, REPO: "o/r", MAX_AGE_HOURS: "13", SETUP_RETRY: "1", SETUP_CAP: "2", SLOT_WAIT_MIN: "120", NOW_OVERRIDE: "2026-01-01T10:00:00Z", GITHUB_STEP_SUMMARY: join(dir, "sum.md"), GITHUB_OUTPUT: join(dir, "out"), ...env },
  });
  const rd = (f) => { try { return readFileSync(join(dir, f), "utf8"); } catch { return ""; } };
  const calls = rd("calls.log");
  return { ...r, started: /gh workflow run archive\.yml/.test(calls), calls, jobCalls: (calls.match(/\/jobs/g) ?? []).length, summary: rd("sum.md"), outputs: rd("out") };
}
