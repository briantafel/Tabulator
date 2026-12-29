// The weekly reports and the data register (scripts/plans/), on made-up data: a mistake in the real lists must raise an
// issue, never block a deploy. The exceptions are two static checks: no chat link committed, no source proved by a list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildItems, NOT_PROOF, planJson, readArgs, readGoals, realDay, testsReport, useReport, useRows, writeReports } from "../scripts/plans/report.mjs";
import { closedIds, holdProblems, reportWeek, testData } from "../scripts/plans/watch.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = (o) => ({ id: "a", title: "A", owner: "forecasting", status: "bound", thread: "T", stage: "testing", does: "d", found: "Not read yet.", dataUsed: ["S"],
  next: "n", better: "", use: "", usableEstimate: "", usableSort: "", usableBasis: "", links: [], resultPointer: "p", lastRun: null, looks: [], ...o });
const idea = (o) => ({ id: "i1", date: "2027-01-01", about: "a", kind: "better", change: "try x", owner: "forecasting", moved: "2027-01-01", status: "open", ...o });
const chat = { name: "c", url: "https://example.invalid/c" };
const data = (o = {}) => ({ list: { tests: [entry(o.test)], page: o.page }, trials: { trials: [] }, ledger: { ideas: o.ideas ?? [] },
  sources: { sources: o.sources ?? [] }, flags: o.flags ?? {}, registry: o.registry ?? [], read: () => "needle" });
const today = "2027-02-01";

test("a missing field, an unknown link and an idea about nothing stop the build", () => {
  assert.throws(() => buildItems(data({ test: { found: undefined } })), /missing the field "found"/);
  assert.throws(() => buildItems(data({ test: { links: [{ to: "nope", how: "x" }] } })), /bad link/);
  assert.throws(() => buildItems(data({ ideas: [idea({ about: "nope" })] })), /not a test, trial or source/);
  assert.throws(() => buildItems(data({ ideas: [idea({ status: "rejected" })] })), /no reason/);
});

test("blanks are printed as blanks; ledger ideas reach their row; a stale open idea is flagged", () => {
  const d = data({ ideas: [idea()] });
  const text = testsReport(d, today);
  assert.match(text, /Could be used: can't estimate/);
  assert.match(text, /Put it to use: no suggestion yet/);
  assert.match(text, /NO MOVEMENT for 31 days/);
  assert.match(planJson(d, today).items[0].better, /try x \[idea i1: open\]/);
});

test("use status comes from the switch; unused and unrecorded sources are loud; paid sources are only 'paid benchmark'", () => {
  const src = { id: "s", name: "Snow-Forecast", now: "OpenSnow too", better: "", use: "", state: "used", status: "in the live forecast", registry: [], proof: { file: "f", contains: "absent" }, aliases: [] };
  const d = data({ test: { flag: "forecast.x" }, sources: [src], flags: { "forecast.x": "off", "forecast.y": "on" }, registry: [{ id: "source-new", type: "files", owner: "data-engineer" }] });
  const rows = useRows(d, today);
  assert.equal(rows.find((r) => r.id === "a").status, "behind a switch, off");
  assert.equal(rows.find((r) => r.id === "forecast.y").status, "in the live forecast");
  assert.equal(rows.find((r) => r.id === "source-new").status, "collected but unused");
  assert.match(rows.find((r) => r.id === "s").proof, /PROOF NOT FOUND/);
  const text = useReport(d, today);
  assert.match(text, /COLLECTED BUT UNUSED \(1\)/);
  assert.doesNotMatch(text, /snow-forecast|opensnow/i);
});

test("a hold whose release condition is met but still says held is raised; a proposed one is not", () => {
  const hold = (o) => ({ id: "h", status: "held", release: "r", release_when: { closed: ["a"] }, ...o });
  const run = (status, h) => { const doc = { tests: [entry({ status })], data_register: [h] }; return holdProblems(doc, closedIds(doc), new Date("2027-02-01T12:00:00Z")).map((p) => p.key); };
  assert.deepEqual(run("bound", hold()), []);
  assert.deepEqual(run("done", hold()), ["release:h"]);
  assert.deepEqual(run("done", hold({ status: "proposed" })), []);
  assert.deepEqual(run("bound", hold({ release_when: { closed: ["gone"] } })), ["hold-unknown:h:gone"]);
});

test("the reporting week starts on Friday", () => {
  assert.notEqual(reportWeek(new Date("2027-01-07T23:00:00Z")), reportWeek(new Date("2027-01-08T11:00:00Z")));
  assert.equal(reportWeek(new Date("2027-01-08T11:00:00Z")), reportWeek(new Date("2027-01-14T23:00:00Z")));
});

test("without chats plan.json still builds and says so; the page-ready copy stops if it would lose a link", () => {
  const plain = planJson(data(), today);
  assert.equal("chat" in plain, false);
  assert.equal("chat" in plain.items[0], false);
  assert.match(plain.status, /must add them/);
  assert.throws(() => planJson(data(), today, { pageReady: true }), /needs --chats/);
  assert.throws(() => planJson(data(), today, { chats: { a: chat } }), /needs a "default"/);
  assert.throws(() => planJson(data(), today, { chats: { default: { name: "c" } } }), /both "name" and "url"/);
  assert.throws(() => planJson(data(), today, { chats: { default: chat, gone: chat } }), /not a card/);
  const d = data({ page: { chat_on: ["a"] } });
  assert.throws(() => planJson(d, today, { chats: { default: chat }, pageReady: true }), /does not carry it/);
  const got = planJson(d, today, { chats: { default: chat, a: chat }, pageReady: true });
  assert.deepEqual(got.chat, chat);
  assert.deepEqual(got.items[0].chat, chat);
});

test("no chat link is committed in anything the reports are made from", () => {
  for (const f of ["test-plans.json", "trials.json", "ideas-ledger.json", "sources.json", "test-plans.md"])
    assert.doesNotMatch(readFileSync(new URL(`../claude/${f}`, import.meta.url), "utf8"), /claude\.ai\/chat/, f);
});

test("goals: gap in weeks and what could help; no goal says so; a bad date stops; an unknown id is shown", () => {
  const d = data({ test: { usableSort: "2027-03-01", usableEstimate: "March 2027", lever: "pull old data", cannot: "the look date" } });
  assert.match(testsReport(d, today), /Goal: goals not in this copy/);
  assert.doesNotMatch(testsReport(d, today), /no goal set/);
  assert.match(testsReport(d, today, null, {}), /Goal: no goal set/);
  const text = testsReport(d, today, null, { a: "2027-02-01", gone: "2027-02-01" });
  assert.match(text, /Gap: about 4 weeks short. Could bring it forward: pull old data. Cannot move: the look date/);
  assert.match(text, /no longer exist: gone/);
  assert.throws(() => readGoals({ a: "soon" }), /not a YYYY-MM-DD/);
});

test("the write token is only in a job that runs no repository code, and pushes only reports/weekly", () => {
  const wf = readFileSync(new URL("../.github/workflows/plan-watch.yml", import.meta.url), "utf8");
  const [check, publish] = wf.split("\n  publish:\n");
  assert.doesNotMatch(check, /contents: write/);
  assert.doesNotMatch(publish, /actions\/checkout|node |secrets\./);
  assert.deepEqual(publish.match(/git push .*$/gm), ['git push -q "$url" HEAD:refs/heads/reports/weekly']);
  assert.match(publish, /github\.ref == 'refs\/heads\/main'/);
});

test("no source is proved by the source list or the ideas ledger", () => {
  for (const s of JSON.parse(readFileSync(new URL("../claude/sources.json", import.meta.url), "utf8")).sources) assert.ok(!NOT_PROOF.includes(s.proof?.file), s.id);
  const src = { id: "s", name: "S", now: "", better: "", use: "", state: "unused", status: "waiting for a test", registry: [], aliases: [] };
  for (const file of NOT_PROOF) assert.throws(() => useRows(data({ sources: [{ ...src, proof: { file, contains: "needle" } }] }), today), /proves nothing/);
  assert.throws(() => useRows(data({ sources: [src] }), today), /has no proof/);
  assert.match(useRows(data({ sources: [{ ...src, status: "not collected" }] }), today).find((r) => r.id === "s").proof, /not collected/);
});

test("only an explicit arriving counts as checked", () => {
  const judged = { ok: { state: "arriving" }, odd: { state: "fine" }, none: { state: "NOT CHECKED" }, late: { state: "BEHIND" } };
  const got = (feeds) => testData({ feeds }, judged);
  assert.equal(got(["ok"]), "arriving");
  assert.equal(got(["odd"]), "NOT CHECKED");
  assert.equal(got(["gone"]), "NOT CHECKED");
  assert.equal(got(["ok", "gone"]), "PARTLY CHECKED");
  assert.equal(got(["ok", "odd"]), "PARTLY CHECKED");
  assert.equal(got(["gone", "late"]), "BEHIND");
  assert.equal(got([]), "NOT CHECKED");
});

test("an unknown flag stops the run", () => {
  assert.throws(() => readArgs(["--goal", "g.json"]), /Unknown option/);
  assert.throws(() => readArgs(["goals.json"]), /positional/);
  for (const [script, arg] of [["report", "--goal=x"], ["watch", "rnu"]]) {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL(`../scripts/plans/${script}.mjs`, import.meta.url)), arg], { encoding: "utf8" });
    assert.notEqual(r.status, 0, script);
    assert.match(r.stderr, /Unknown option|unknown argument/);
  }
});

test("a flag with no value stops the run", () => {
  assert.throws(() => readArgs(["--goals"]), /argument missing/);
  assert.throws(() => readArgs(["--goals", "--page"]), /ambiguous/);
  assert.throws(() => readArgs(["--chats="]), /has no value/);
  assert.deepEqual({ ...readArgs(["--page", "--today", "2027-02-28"]) }, { page: true, today: "2027-02-28" });
});

test("an impossible date stops the run", () => {
  assert.equal(realDay("2028-02-29"), true);
  assert.equal(realDay("2027-02-31"), false);
  assert.equal(realDay("2027-13-01"), false);
  assert.throws(() => readGoals({ a: "2027-02-31" }), /not a YYYY-MM-DD/);
  assert.throws(() => readArgs(["--today", "2027-02-31"]), /not a real/);
  assert.throws(() => writeReports("unused", { today: "2027-02-31" }), /not a real/);
  assert.throws(() => writeReports("unused", { judged: {}, checked: "2027-02-31" }), /no real date/);
});

test("an idea sharing a test's id cannot close it; the check's date is printed; last run never says both", () => {
  const doc = { tests: [entry({ status: "planned" })], data_register: [{ id: "h", status: "held", release: "r", release_when: { closed: ["a"] } }] };
  const ledger = { ideas: [{ id: "a", status: "proven" }] };
  assert.deepEqual(holdProblems(doc, closedIds(doc, { trials: [] }, ledger), new Date("2027-02-01T12:00:00Z")), []);
  const text = testsReport(data({ test: { pageLast: "2026-11-30" } }), today, {}, null, "2027-01-29");
  assert.match(text, /Data feeds as checked on 2027-01-29/);
  assert.match(text, /Last ran: 2026-11-30 \(an earlier run/);
  assert.doesNotMatch(text, /never/);
});
