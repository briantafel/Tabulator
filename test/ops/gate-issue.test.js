/* scripts/ops/gate-issue.mjs: one deduped issue per subject, same state machine as scripts/ops/watchdog-issue.js. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, REMIND_MS, reportsMain, testsMain, gateTitle, TESTS_TITLE, gateFailBody, gateOkBody, testsFailBody, testsOkBody } from "../../scripts/ops/gate-issue.mjs";
import { decide as wdDecide, FAIL_MARK, OK_MARK } from "../../scripts/ops/watchdog-issue.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const iso = (hAgo) => new Date(NOW - hAgo * 3600_000).toISOString();
const issue = (hAgo) => ({ number: 7, title: gateTitle("temps"), created_at: iso(hAgo) });
const KEY = "temps";
const fail = (hAgo, key = KEY) => ({ body: `x <!-- gate-state:${key}:failing -->`, created_at: iso(hAgo) });
const ok = (hAgo, key = KEY) => ({ body: `x <!-- gate-state:${key}:recovered -->`, created_at: iso(hAgo) });

test("decide: create, remind at most every 6 h, comment at once after a recovery, one recovered comment", () => {
  const d = (o) => decide({ key: KEY, now: NOW, ...o });
  assert.equal(d({ failed: true, issue: null }), "create");
  assert.equal(d({ failed: true, issue: issue(30) }), "comment", "first post is old enough");
  assert.equal(d({ failed: true, issue: issue(30), comments: [fail(2)] }), "none", "reminded 2 h ago");
  assert.equal(d({ failed: true, issue: issue(30), comments: [fail(6.01)] }), "comment");
  assert.equal(d({ failed: true, issue: issue(30), comments: [fail(10), ok(8)] }), "comment", "a new failure after a recovery is posted at once");
  assert.equal(d({ failed: false, issue: issue(30), comments: [fail(2)] }), "recovered");
  assert.equal(d({ failed: false, issue: issue(30), comments: [fail(10), ok(2)] }), "none", "recovered once, not twice");
  assert.equal(d({ failed: false, issue: null }), "none");
  assert.equal(d({ failed: true, issue: issue(0.5) }), "none", "just opened");
  assert.equal(REMIND_MS, 6 * 3600_000);
});

test("decide: another subject's markers do not count", () => {
  assert.equal(decide({ key: "temps", failed: true, issue: issue(30), comments: [fail(1, "forecast")], now: NOW }), "comment");
  assert.equal(decide({ key: "temps", failed: false, issue: issue(30), comments: [ok(1, "forecast")], now: NOW }), "recovered");
});

test("decide: same answers as the watchdog's state machine on the same scenarios (the pattern is reused, not changed)", () => {
  const wdFail = (h) => ({ body: FAIL_MARK, created_at: iso(h) }), wdOk = (h) => ({ body: OK_MARK, created_at: iso(h) });
  const scenarios = [
    [true, null, [], []], [true, 30, [], []], [true, 30, [2], []], [true, 30, [7], []], [true, 30, [10], [8]], [true, 30, [], [2]],
    [false, 30, [2], []], [false, 30, [10], [2]], [false, null, [], []], [true, 30, [9, 5, 1], [7, 3]], [false, 30, [9, 5], [7]],
  ];
  for (const [failed, iAge, fails, oks] of scenarios) {
    const mk = (f, o) => [...fails.map((h) => ({ at: h, c: f(h) })), ...oks.map((h) => ({ at: h, c: o(h) }))].sort((a, b) => b.at - a.at).map((x) => x.c);
    const mine = decide({ key: KEY, failed, issue: iAge === null ? null : issue(iAge), comments: mk(fail, ok), now: NOW });
    const theirs = wdDecide({ failed, issue: iAge === null ? null : issue(iAge), comments: mk(wdFail, wdOk), now: NOW });
    assert.equal(mine, theirs, JSON.stringify([failed, iAge, fails, oks]));
  }
});

/* A fake GitHub: open issues by label, comments by issue number, and a log of what was posted. */
function fakeGh({ issues = [], comments = {}, failList = false } = {}) {
  const posts = [];
  const gh = ([path]) => {
    if (failList && path.includes("/issues?state=open")) throw new Error("HTTP 502");
    if (path.includes("/comments")) return comments[Number(path.match(/issues\/(\d+)\/comments/)[1])] ?? [];
    if (path.includes("/issues?state=open")) return issues;
    throw new Error(`unexpected ${path}`);
  };
  const post = (path, fields) => posts.push({ path, fields });
  return { gh, post, posts };
}
const rep = (artifact, extra = {}) => ({ artifact, gateVersion: "gate-1", mode: "enforce", decision: "publish", reasons: [], alert: null, sha: "abc", liveAgeH: 3, ...extra });
const dir = (...reports) => { const d = mkdtempSync(join(tmpdir(), "gi-")); reports.forEach((r) => writeFileSync(join(d, `${r.artifact}.json`), JSON.stringify(r))); return d; };
const log = () => { const l = []; const f = (m) => l.push(m); f.lines = l; return f; };

test("reports: a hold opens ONE labelled issue with the reasons, the run URL and the sha; a clean artifact opens nothing", () => {
  const held = rep("temps", { decision: "hold", alert: "hold", reasons: [{ verdict: "hold", check: "resort coverage", detail: "40 of 57 resorts" }] });
  const d = dir(held, rep("forecast"));
  const f = fakeGh();
  const out = reportsMain({ dir: d, repo: "o/r", runUrl: "https://x/runs/1", now: NOW, gh: f.gh, post: f.post, log: log() });
  assert.deepEqual(out, { forecast: "none", temps: "create" });
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].path, "repos/o/r/issues");
  assert.equal(f.posts[0].fields.title, "Publish gate holding temps");
  assert.deepEqual(f.posts[0].fields.labels, ["publish-gate"]);
  assert.match(f.posts[0].fields.body, /https:\/\/x\/runs\/1/);
  assert.match(f.posts[0].fields.body, /Commit: abc/);
  assert.match(f.posts[0].fields.body, /40 of 57 resorts/);
  assert.match(f.posts[0].fields.body, /HELD the new file/);
});

test("reports: still held 2 h later is silent; 7 h later one reminder; clean run posts ONE recovered comment", () => {
  const held = rep("temps", { decision: "hold", alert: "hold", reasons: [{ verdict: "hold", check: "c", detail: "d" }] });
  const open = [{ number: 7, title: gateTitle("temps"), created_at: iso(30) }];
  const run = (report, comments) => {
    const f = fakeGh({ issues: open, comments: { 7: comments } });
    const out = reportsMain({ dir: dir(report), repo: "o/r", runUrl: "u", now: NOW, gh: f.gh, post: f.post, log: log() });
    return { out: out.temps, posts: f.posts };
  };
  assert.equal(run(held, [fail(2)]).out, "none");
  const r7 = run(held, [fail(7)]);
  assert.equal(r7.out, "comment");
  assert.equal(r7.posts[0].path, "repos/o/r/issues/7/comments");
  assert.match(r7.posts[0].fields.body, /reminder/);
  const rec = run(rep("temps"), [fail(7)]);
  assert.equal(rec.out, "recovered");
  assert.match(rec.posts[0].fields.body, /Recovered/);
  assert.equal(run(rep("temps"), [fail(7), ok(1)]).out, "none");
});

test("reports: a stale override and a temps warning are alerts; a dry run (alert null) is not", () => {
  const f = fakeGh();
  const out = reportsMain({ dir: dir(rep("forecast", { decision: "warn", staleOverride: true, alert: "stale", reasons: [{ verdict: "warn", check: "stale override", detail: "live 40 h" }] }), rep("temps", { mode: "dry", decision: "warn", wouldHold: true })), repo: "o/r", runUrl: "u", now: NOW, gh: f.gh, post: f.post, log: log() });
  assert.deepEqual(out, { forecast: "create", temps: "none" });
  assert.match(f.posts[0].fields.body, /published a file that failed a check/);
});

test("reports: an issue for one artifact is not touched by another artifact's report", () => {
  const f = fakeGh({ issues: [{ number: 9, title: gateTitle("weather"), created_at: iso(30) }], comments: { 9: [fail(10, "weather")] } });
  const out = reportsMain({ dir: dir(rep("temps")), repo: "o/r", runUrl: "u", now: NOW, gh: f.gh, post: f.post, log: log() });
  assert.deepEqual(out, { temps: "none" });
  assert.equal(f.posts.length, 0);
});

test("reports: if GitHub cannot be asked, an alert that was needed is RED (throws); a clean run is only a warning", () => {
  const f = fakeGh({ failList: true });
  assert.throws(() => reportsMain({ dir: dir(rep("temps", { decision: "hold", alert: "hold" })), repo: "o/r", runUrl: "u", now: NOW, gh: f.gh, post: f.post, log: log() }), /HTTP 502/);
  const l = log();
  assert.deepEqual(reportsMain({ dir: dir(rep("temps")), repo: "o/r", runUrl: "u", now: NOW, gh: f.gh, post: f.post, log: l }), {});
  assert.match(l.lines[0], /^::warning::/);
});

test("tests issue: one 'Gate tests failing' issue labelled gate-tests-failing, deduped, one recovered comment", () => {
  const f1 = fakeGh();
  assert.equal(testsMain({ outcome: "failure", repo: "o/r", runUrl: "u", now: NOW, gh: f1.gh, post: f1.post, log: log() }), "create");
  assert.equal(f1.posts[0].fields.title, TESTS_TITLE);
  assert.deepEqual(f1.posts[0].fields.labels, ["gate-tests-failing"]);
  const open = [{ number: 3, title: TESTS_TITLE, created_at: iso(30) }];
  const f2 = fakeGh({ issues: open, comments: { 3: [{ body: testsFailBody("u", false), created_at: iso(1) }] } });
  assert.equal(testsMain({ outcome: "failure", repo: "o/r", runUrl: "u", now: NOW, gh: f2.gh, post: f2.post, log: log() }), "none");
  assert.equal(testsMain({ outcome: "success", repo: "o/r", runUrl: "u", now: NOW, gh: f2.gh, post: f2.post, log: log() }), "recovered");
  assert.match(f2.posts[0].fields.body, /Recovered/);
  const f3 = fakeGh({ issues: open, comments: { 3: [{ body: testsFailBody("u", false), created_at: iso(1) }, { body: testsOkBody("u"), created_at: iso(0.5) }] } });
  assert.equal(testsMain({ outcome: "success", repo: "o/r", runUrl: "u", now: NOW, gh: f3.gh, post: f3.post, log: log() }), "none");
  assert.equal(testsMain({ outcome: "cancelled", repo: "o/r", runUrl: "u", now: NOW, gh: f3.gh, post: f3.post, log: log() }), "none");
  assert.throws(() => testsMain({ outcome: "failure", repo: "o/r", runUrl: "u", now: NOW, gh: fakeGh({ failList: true }).gh, post: () => {}, log: log() }), /HTTP 502/, "cannot raise the alert: red");
});

test("body helpers carry their hidden state markers", () => {
  assert.match(gateFailBody(rep("temps", { alert: "hold" }), "u", false), /<!-- gate-state:temps:failing -->/);
  assert.match(gateOkBody("temps", "u"), /<!-- gate-state:temps:recovered -->/);
  assert.match(testsFailBody("u", true), /reminder/);
});
