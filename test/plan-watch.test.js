// The test-plan watch (scripts/plans/watch.mjs), on made-up lists only. The real list is judged by the workflow, not here:
// a list mistake must raise an issue, never block a deploy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { alert, fileProblems, judgeFeed, listProblems, lookProblems, removedProblems, sha256, testData, unlistedProblems } from "../scripts/plans/watch.mjs";

const now = new Date("2027-05-02T12:00:00Z");
const T = (o) => ({ id: "a", status: "bound", files: [], looks: [], feeds: [], ...o });
const keys = (p) => p.map((x) => x.key.split(":")[0]);

test("done needs a result pointer, dropped needs a date and Brian's decision, removal is reported", () => {
  const bad = { feeds: {}, tests: [T({ id: "d", status: "done" }), T({ id: "x", status: "dropped", dropped: { date: "2027-01-01", decided_by: "forecasting", decision: "no" } })] };
  assert.equal(listProblems(bad).length, 2);
  assert.equal(listProblems({ feeds: {}, tests: [T({ status: "done", result: "run 1" }), T({ id: "b", status: "dropped", dropped: { date: "2027-01-01", decided_by: "Brian", decision: "drop" } })] }).length, 0);
  assert.deepEqual(keys(removedProblems(bad, new Set(["d", "gone"]))), ["removed"]);
});

test("looks: overdue without a result, near within 30 days, a month counts to its last day, recorded or closed is quiet", () => {
  const doc = { tests: [T({ looks: [{ date: "2027-05-01", kind: "fixed" }, { date: "2027-05-20", kind: "fixed" }, { date: "2027-07-01", kind: "fixed" }, { date: "2027-04-01", kind: "fixed", result: "r" }] }),
    T({ id: "m", looks: [{ date: "2027-05", kind: "fixed" }] }), T({ id: "d", status: "done", looks: [{ date: "2027-01-01", kind: "fixed" }] })] };
  assert.deepEqual(keys(lookProblems(doc, now)), ["overdue", "soon", "soon"]);
});

test("an earliest look that has passed is never OVERDUE: it may be due once the minimum is met", () => {
  const got = lookProblems({ tests: [T({ looks: [{ date: "2027-01-02", kind: "earliest" }] })] }, now);
  assert.deepEqual(keys(got), ["due"]);
  assert.match(got[0].text, /may be due, check the minimum first/);
  assert.doesNotMatch(got[0].text, /OVERDUE/);
});

test("a branch copy that is there but unreadable is NOT CHECKED, never LOST or fine", () => {
  const doc = { tests: [T({ files: [{ path: "p.md", sha256: sha256("r"), source_branch: "br" }], off_main: [{ branch: "br", path: "o.md" }] })] };
  const got = fileProblems(doc, { read: () => Buffer.from("r"), show: () => undefined, branches: new Set(["br"]) });
  assert.deepEqual(keys(got), ["unread", "unread", "offmain"]);
});

test("plan files: changed, gone, a different branch copy, and a bound plan that lives off main", () => {
  const main = { "p.md": Buffer.from("rules"), "q.md": Buffer.from("edited") };
  const doc = { tests: [T({ files: [{ path: "p.md", sha256: sha256("rules"), source_branch: "br" }, { path: "q.md", sha256: sha256("rules") }, { path: "r.md", sha256: "0" }], off_main: [{ branch: "br", path: "o.md", sha256: sha256("o") }] })] };
  const got = fileProblems(doc, { read: (p) => main[p] ?? null, show: (b, p) => Buffer.from(p === "o.md" ? "o" : "newer"), branches: new Set(["br"]) });
  assert.deepEqual(keys(got), ["branch", "changed", "missing", "offmain"]);
  assert.deepEqual(keys(fileProblems({ tests: [T({ off_main: [{ branch: "no", path: "o.md" }] })] }, { read: () => null, show: () => null, branches: new Set() })), ["lost", "offmain"]);
});

test("a prereg-like file on main or any branch that is not listed is named; listed and ignored ones are not", () => {
  const doc = { ignore: { "claude/run-gate-1/": "outputs" }, tests: [T({ files: [{ path: "claude/prereg-a.md" }], alias_paths: ["scripts/wind/prereg.json"] })] };
  const got = unlistedProblems(doc, [["main", ["claude/prereg-a.md", "scripts/wind/prereg.json", "claude/prereg-new.md", "src/gate.js", "claude/state-investigate.md"]],
    ["side", ["claude/plan-x-gate-2027.md", "claude/run-gate-1/g0.json", "claude/x-scoring-decision.md", ".claude/agents/prereg.md"]]]);
  assert.deepEqual(got.map((p) => p.key), ["unlisted:claude/prereg-new.md", "unlisted:claude/plan-x-gate-2027.md", "unlisted:claude/x-scoring-decision.md"]);
});

test("feeds: stopped, behind, not due, and a test with unchecked inputs is never plain arriving", () => {
  const at = (d) => now - d * 86400e3, spec = { max_age_days: 2, min_days_in_7: 6 };
  assert.equal(judgeFeed(spec, [], now).state, "STOPPED");
  assert.equal(judgeFeed(spec, [at(3)], now).state, "STOPPED");
  assert.equal(judgeFeed(spec, [at(0.5), at(1.5)], now).state, "BEHIND");
  assert.equal(judgeFeed(spec, [0, 1, 2, 3, 4, 5].map((d) => at(d + 0.1)), now).state, "arriving");
  assert.equal(judgeFeed({ ...spec, not_before: "2027-06-01" }, [], now).state, "NOT CHECKED");
  const judged = { f: { state: "arriving" } };
  assert.equal(testData(T({ feeds: ["f"] }), judged), "arriving");
  assert.equal(testData(T({ feeds: ["f"], unchecked: "grids" }), judged), "PARTLY CHECKED");
  assert.equal(testData(T(), judged), "NOT CHECKED");
});

test("alerts: one issue, updated; a comment only when the problems change; closed when clear", () => {
  const sent = [], send = (method, path, body) => sent.push({ method, path, body });
  const problems = [{ key: "k1", text: "one" }];
  alert({ repo: "o/r", problems, text: "t", get: () => [], send });
  assert.equal(sent[0].method, "POST");
  const issue = { number: 7, body: sent[0].body.body };
  sent.length = 0;
  alert({ repo: "o/r", problems, text: "t2", get: () => [issue], send });
  assert.deepEqual(sent.map((s) => s.method), ["PATCH"]);
  sent.length = 0;
  alert({ repo: "o/r", problems: [], text: "t3", get: () => [issue], send });
  assert.equal(sent[0].body.state, "closed");
  assert.equal(sent.length, 2);
});

test("the workflow wakes on the names those workflows really have", () => {
  const wf = readFileSync(new URL("../.github/workflows/plan-watch.yml", import.meta.url), "utf8");
  for (const f of ["season.yml", "longrange.yml"]) {
    const name = readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8").match(/^name: (.*)$/m)[1];
    assert.ok(wf.includes(`"${name}"`), `${f} was renamed to "${name}": update plan-watch.yml`);
  }
});
