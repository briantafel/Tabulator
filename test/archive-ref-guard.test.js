import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

/* archive.yml: a dispatch on a branch must not scrape or write to the production R2 bucket (2026-12-21). */

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wf = parse(read("../.github/workflows/archive.yml"));

function sandbox(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arch-wf-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  writeFileSync(join(dir, "gh_out"), ""); writeFileSync(join(dir, "gh_sum"), "");
  const fake = (name, body) => { writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, "bin", name), 0o755); };
  fake("sleep", "exit 0");
  return { dir, fake };
}
function runStep(s, sb, env = {}) {
  const e = { ...process.env, GITHUB_ENV: join(sb.dir, "gh_env"), GITHUB_OUTPUT: join(sb.dir, "gh_out"), GITHUB_STEP_SUMMARY: join(sb.dir, "gh_sum"), PATH: `${sb.dir}/bin:${process.env.PATH}`, ...Object.fromEntries(Object.entries(s.env ?? {}).filter(([, v]) => !String(v).includes("${{"))), ...env };
  const r = spawnSync("bash", ["-e", "-c", s.run], { cwd: sb.dir, env: e, encoding: "utf8" });
  return { ...r, out: readFileSync(join(sb.dir, "gh_out"), "utf8"), calls: existsSync(join(sb.dir, "calls.log")) ? readFileSync(join(sb.dir, "calls.log"), "utf8") : "" };
}


test("item 3: a dispatch on a branch is SKIPPED before any wait, scrape or R2 write, with a clear message; main goes ahead", () => {
  const gate = wf.jobs.gate.steps.find((s) => s.id === "check");
  const sb = sandbox(); sb.fake("gh", `echo "gh $*" >> ${sb.dir}/calls.log`);
  const off = runStep(gate, sb, { REF: "refs/heads/some-branch", EVENT: "workflow_dispatch", RETRY: "2", SELF: "1", REPO: "o/r" });
  assert.equal(off.status, 0, off.stderr);
  assert.match(off.out, /go=false/);
  assert.match(off.stdout, /::warning::Archive run SKIPPED: it was started on refs\/heads\/some-branch/);
  assert.match(readFileSync(join(sb.dir, "gh_sum"), "utf8"), /Skipped: started on refs\/heads\/some-branch/);
  assert.equal(off.calls, "", "no API calls, and no 25-minute retry wait (sleep is faked, but the message comes first)");
  const on = runStep(gate, sandbox(), { REF: "refs/heads/main", EVENT: "workflow_dispatch", RETRY: "0", SELF: "1", REPO: "o/r" });
  assert.match(on.out, /go=true/);
  assert.match(wf.jobs.archive.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(wf.jobs.archive.if, /needs\.gate\.outputs\.go == 'true'/);
  assert.deepEqual(wf.on.workflow_dispatch.inputs.retry_attempt.default, "0");
  assert.deepEqual(Object.keys(wf.on), ["workflow_dispatch"], "on: is dispatch only (no push, no schedule): a push cannot start it");
});

