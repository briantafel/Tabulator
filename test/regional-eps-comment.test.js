import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

/* Runs the real github-script text from regional-eps.yml against a fake GitHub, to prove the "check could not run"
 * comment is posted once per state change and not once per run (up to ~8 a day). */
const step = parse(readFileSync(new URL("../.github/workflows/regional-eps.yml", import.meta.url), "utf8")).jobs.collect.steps.find((s) => /Update the alert issue/.test(s.name));
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const fn = new AsyncFunction("github", "context", "core", "require", step.with.script);

async function runOnce({ issues, comments }) {
  const calls = [];
  const github = {
    rest: { issues: {
      listForRepo: async () => ({ data: issues }),
      listComments: "listComments",
      createComment: async (a) => { calls.push(["comment", a.body]); comments.push({ body: a.body }); },
      create: async (a) => { calls.push(["create", a.body]); issues.push({ number: 1, body: a.body }); return { data: { number: 1 } }; },
      update: async () => {}, addLabels: async () => {}, removeLabel: async () => {},
    } },
    paginate: async () => comments,
  };
  const context = { repo: { owner: "o", repo: "r" }, serverUrl: "https://github.com", runId: 5 };
  const warnings = [];
  Object.assign(process.env, { ALERT_FILE: "/nonexistent/alert.json", CHECK_OUTCOME: "failure", COLLECT_OUTCOME: "success" });
  await fn(github, context, { warning: (m) => warnings.push(m) }, require_);
  return { calls, warnings };
}
const require_ = (m) => (m === "fs" ? { readFileSync } : (() => { throw new Error(m); })());

test("check_failed: first run opens the issue, the next 7 runs say nothing, a different comment in between re-arms it", async () => {
  const issues = [], comments = [];
  const first = await runOnce({ issues, comments });
  assert.equal(first.calls.length, 1); assert.equal(first.calls[0][0], "create");
  for (let i = 0; i < 7; i++) { const r = await runOnce({ issues, comments }); assert.equal(r.calls.length, 0, `run ${i + 2} stayed quiet`); assert.equal(r.warnings.length, 1, "but not silent: it warns in the log"); }
  comments.push({ body: "RECOVERED. ..." }); // the state changed (a real alert cycle happened)
  const again = await runOnce({ issues, comments });
  assert.equal(again.calls.length, 1); assert.equal(again.calls[0][0], "comment");
});

test("check_failed with an existing open issue and no marker yet comments once, then stops", async () => {
  const issues = [{ number: 9, body: "old alert" }], comments = [{ body: "STILL DOWN" }];
  assert.equal((await runOnce({ issues, comments })).calls.length, 1);
  assert.equal((await runOnce({ issues, comments })).calls.length, 0);
});
