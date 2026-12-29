#!/usr/bin/env node
/* The two weekly reports and the project page's plan.json. No model, no scoring: it only prints what is recorded in
 * claude/{test-plans,trials,ideas-ledger,sources}.json, public/flags.json and the health registry. A blank is shown as blank
 * ("no suggestion yet", "can't estimate"). A missing field or an unknown link stops the run.
 *
 *   node scripts/plans/report.mjs [--out DIR] [--check check.json] [--today YYYY-MM-DD] [--goals goals.json] [--chats chats.json] [--page]
 *
 * --chats is {"default": {name, url}, "<page_id>": {name, url}}; --page builds the copy that goes on the page and requires it.
 * Keep both input files and that copy outside the repository.
 *
 * --goals is Brian's goal date per card, {page_id: "YYYY-MM-DD"}, from the page's database (the weekly task passes it in).
 *
 * --check is the weekly watch's own feed result (published next to the reports), so nothing is counted twice.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { R2_CHECKS } from "../ops/health-registry.mjs";
import { testData } from "./watch.mjs";

export const STAGES = ["stopped", "waiting", "design", "testing", "trial", "ready", "live", "parked", "you"];
export const IDEA_STATUSES = ["open", "parked", "rejected", "in-trial", "in-use", "proven", "dropped"];
export const USE = ["in the live forecast", "shown in the app, not a forecast input", "behind a switch, off", "running alongside, not shown", "collected but unused", "waiting for a test", "not collected", "failed", "dropped"];
/* A list of sources or ideas says what we meant, not what runs: it proves nothing. */
export const NOT_PROOF = ["claude/sources.json", "claude/ideas-ledger.json"];
const PAGE_FIELDS = ["thread", "stage", "title", "does", "found", "dataUsed", "next", "better", "use", "usableEstimate", "usableSort", "usableBasis", "links", "resultPointer", "lastRun"];
const STALE_DAYS = 21;

/* Paid sources are only ever called "paid benchmark" in anything generated. */
export const scrub = (s) => String(s).replace(/(source-)?snow-?forecast(\.com)?(-hindcast)?|opensnow/gi, "paid benchmark");
const days = (from, today) => Math.round((Date.parse(today) - Date.parse(from)) / 86400e3);
const cell = (s) => String(s ?? "").replaceAll("|", "/").replaceAll("\n", " ");
const stop = (msg) => { throw new Error(`report: ${msg}`); };
/* A real calendar day, written YYYY-MM-DD. Date.parse alone accepts 2027-02-31. */
export const realDay = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
export const NO_GOALS = "goals not in this copy";
export const lastRan = (i) => i.entry.lastRun ? `run ${i.entry.lastRun.run}, ${i.entry.lastRun.date}` : i.type === "trial" && i.entry.runs.length ? `run ${i.entry.runs.at(-1).run_id}, ${i.entry.runs.at(-1).date}`
  : i.last ? `${i.last} (an earlier run; this entry itself has not run)` : "never";

export function load(root = ".") {
  const json = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));
  return { list: json("claude/test-plans.json"), trials: json("claude/trials.json"), ledger: json("claude/ideas-ledger.json"),
    sources: json("claude/sources.json"), flags: json("public/flags.json"), registry: R2_CHECKS,
    read: (p) => existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : null };
}

const WEEK = 7 * 86400e3;
/* Brian's goal against our estimate. Positive weeks: the goal is that much EARLIER than the estimate. */
export function goalLine(i, goals) {
  if (!goals) return NO_GOALS;
  const goal = goals[i.id];
  if (!goal) return "no goal set";
  const est = i.stage === "live" ? "already live" : i.stage === "stopped" ? "finished, no launch planned" : i.sort ? `${i.sort} (${i.launch})` : "no honest date yet";
  let gap = "no estimate to compare";
  if (i.stage === "live" || i.stage === "stopped") gap = "none to close";
  else if (i.sort) { const w = Math.round((Date.parse(i.sort) - Date.parse(goal)) / WEEK); gap = w > 0 ? `about ${w} ${w === 1 ? "week" : "weeks"} short` : "the estimate is in time"; }
  const lever = i.entry.lever ? `${i.entry.lever}${i.entry.cannot ? `. Cannot move: ${i.entry.cannot}` : ""}` : "no suggestion yet";
  return `${goal}. Estimate: ${est}. Gap: ${gap}. Could bring it forward: ${lever}`;
}
export function readGoals(obj) {
  for (const [id, d] of Object.entries(obj)) if (d && !realDay(d)) stop(`the goal for "${id}" is not a YYYY-MM-DD date: ${d}`);
  return obj;
}

/* One shape for a test, a trial and an idea that has its own place on the page. */
function toItem(e, type) {
  const id = e.page_id ?? e.id;
  const step = type === "trial" ? e.next?.step : e.next;
  for (const f of PAGE_FIELDS) if (e[f] === undefined) stop(`${type} "${e.id}" is missing the field "${f}"`);
  if (!STAGES.includes(e.stage)) stop(`${type} "${e.id}" has an unknown stage "${e.stage}"`);
  const who = e.nextWho ?? e.next?.who ?? e.owner;
  for (const [f, v] of Object.entries({ thread: e.thread, title: e.title, does: e.does, found: e.found, next: step, who })) if (!v) stop(`${type} "${e.id}" has an empty "${f}"`);
  if (!e.dataUsed.length) stop(`${type} "${e.id}" names no data`);
  const look = (e.looks ?? []).find((l) => !l.result)?.date ?? "";
  return { id, type, entry: e, thread: e.thread, stage: e.stage, title: e.pageTitle ?? e.title, does: e.does, found: e.found, data: e.dataUsed, next: step, who,
    when: e.nextDate || (e.status === "done" ? "" : look), launch: e.usableEstimate, sort: e.usableSort, basis: e.usableBasis, last: e.pageLast ?? e.lastRun?.date ?? "",
    links: e.links, better: e.better, use: e.use, src: e.resultPointer, kind: e.pageKind ?? (type === "test" ? (e.kind ?? "Test") : type === "trial" ? "Trial" : "Idea") };
}

export function buildItems(d) {
  for (const i of d.ledger.ideas) {
    if (!IDEA_STATUSES.includes(i.status)) stop(`idea "${i.id}" has an unknown status "${i.status}"`);
    for (const f of ["id", "date", "about", "kind", "change", "owner", "moved"]) if (!i[f]) stop(`idea "${i.id}" is missing "${f}"`);
    if (i.status === "rejected" && !i.screen?.reason) stop(`idea "${i.id}" is rejected with no reason`);
    if (i.status === "dropped" && !i.brian_decision) stop(`idea "${i.id}" is dropped without Brian's decision`);
  }
  /* A trial that is the next step of a listed test has no card of its own: it is shown on that test's row. */
  const own = d.trials.trials.filter((t) => !(t.thread === undefined && d.list.tests.some((x) => x.id === t.test_plan_id)));
  const items = [...d.list.tests.map((t) => toItem(t, "test")), ...own.map((t) => toItem(t, "trial")),
    ...d.ledger.ideas.filter((i) => i.thread !== undefined).map((i) => toItem({ ...i, pageKind: i.pageKind ?? "Idea" }, "idea"))];
  const ids = new Set();
  for (const i of items) { if (ids.has(i.id)) stop(`id "${i.id}" is used twice`); ids.add(i.id); }
  for (const i of items) for (const l of i.links) if (!ids.has(l.to) || !l.how) stop(`"${i.id}" has a bad link to "${l.to}"`);
  const known = new Set([...ids, ...d.list.tests.map((t) => t.id), ...d.sources.sources.flatMap((s) => [s.id, s.name])]);
  for (const i of d.ledger.ideas) if (i.thread === undefined && !known.has(i.about)) stop(`idea "${i.id}" is about "${i.about}", which is not a test, trial or source; give it the page fields`);
  return items;
}

/* The recorded suggestion, plus ledger ideas about this row. kind "use" feeds "put it to use"; the rest "make it better". */
function suggestions(d, keys, better, use) {
  const about = d.ledger.ideas.filter((i) => keys.includes(i.about) && !keys.includes(i.id));
  const fmt = (i) => `${i.change} [idea ${i.id}: ${i.status}${i.status === "rejected" ? `, ${i.screen.reason}` : ""}]${i.steps_to_live?.length ? ` Steps left: ${i.steps_to_live.join("; ")}.` : ""}`;
  return { better: [better, ...about.filter((i) => i.kind !== "use").map(fmt)].filter(Boolean).join(" "),
    use: [use, ...about.filter((i) => i.kind === "use").map(fmt)].filter(Boolean).join(" ") };
}
const keysOf = (i) => [i.id, i.entry.id];

export const NO_CHATS = "No chat links in this copy: the weekly task must add them (--chats) before updating the page.";

/* Chat names and links are private and this repository is public: they are only ever passed in, never committed.
 * chats = {"default": {name, url}, "<page_id>": {name, url}}. pageReady refuses a copy that would drop them from the page. */
export function planJson(d, today, { chats = null, pageReady = false } = {}) {
  if (pageReady && !chats) stop("a page-ready plan.json needs --chats; without it the page loses its chat links");
  for (const [id, c] of Object.entries(chats ?? {})) if (!c?.name || !c?.url) stop(`the chat for "${id}" needs both "name" and "url"`);
  if (chats && !chats.default) stop('--chats needs a "default" chat');
  const items = buildItems(d).map((i) => {
    const s = suggestions(d, keysOf(i), i.better, i.use);
    return { id: i.id, thread: i.thread, stage: i.stage, title: i.title, does: i.does, found: i.found, data: i.data, next: i.next, who: i.who, when: i.when,
      launch: i.launch, sort: i.sort, basis: i.basis, last: i.last, links: i.links, better: s.better, use: s.use, src: i.src, kind: i.kind, ...(chats?.[i.id] ? { chat: chats[i.id] } : {}) };
  });
  for (const id of Object.keys(chats ?? {})) if (id !== "default" && !items.some((i) => i.id === id)) stop(`--chats names "${id}", which is not a card`);
  if (pageReady) for (const id of d.list.page?.chat_on ?? []) if (!chats[id]) stop(`"${id}" has its own chat on the page, and --chats does not carry it`);
  const sources = d.sources.sources.map((x) => {
    for (const f of ["name", "now", "better", "use", "state"]) if (x[f] === undefined) stop(`source "${x.id}" is missing "${f}"`);
    if (!["used", "partly", "unused"].includes(x.state)) stop(`source "${x.id}" has an unknown state "${x.state}"`);
    const s = suggestions(d, [x.id, x.name], x.better, x.use);
    return { name: x.name, now: x.now, better: s.better, use: s.use, state: x.state };
  });
  return { asOf: today, status: `Made by script from the test list, trials, ideas ledger and source list. It prints what is recorded; it scores nothing.${chats ? "" : ` ${NO_CHATS}`}`,
    items, sources, decisions: d.ledger.decisions_waiting ?? [], ...(chats ? { chat: chats.default } : {}) };
}

const flagUse = (v) => v === "on" || v === true ? "in the live forecast" : "behind a switch, off";
const flagProof = (d, f) => `${f} = ${d.flags[f]} in public/flags.json`;

export function useRows(d, today) {
  const items = buildItems(d), rows = [];
  for (const i of items) {
    const e = i.entry;
    let status, proof;
    if (e.flag) {
      if (d.flags[e.flag] === undefined) stop(`"${e.id}" names a switch that is not in public/flags.json: ${e.flag}`);
      status = flagUse(d.flags[e.flag]); proof = flagProof(d, e.flag);
    } else {
      status = e.status === "dropped" ? "dropped" : e.useStatus ?? (i.type === "trial" ? (e.status === "killed" ? "failed" : e.status === "running" ? "running alongside, not shown" : "waiting for a test")
        : i.type === "idea" ? (e.status === "rejected" || e.status === "dropped" ? "dropped" : "waiting for a test") : e.status === "done" ? stop(`finished test "${e.id}" needs "useStatus" or "flag"`) : "waiting for a test");
      proof = i.src;
    }
    if (!USE.includes(status)) stop(`"${e.id}" has an unknown use status "${status}"`);
    const s = suggestions(d, keysOf(i), i.better, i.use);
    rows.push({ name: i.title, id: i.id, kind: i.kind.toLowerCase(), status, proof, feeds: i.thread, since: status === "in the live forecast" ? "in use" : i.last ? `${days(i.last, today)}` : "never run",
      next: i.next, who: i.who, ...s });
  }
  const covered = new Set(d.sources.sources.flatMap((x) => x.registry));
  for (const x of d.sources.sources) {
    if (!USE.includes(x.status)) stop(`source "${x.id}" has an unknown status "${x.status}"`);
    const none = x.status === "not collected";
    if (!none && !x.proof) stop(`source "${x.id}" has no proof`);
    if (NOT_PROOF.includes(x.proof?.file)) stop(`source "${x.id}" is proved by ${x.proof.file}, which proves nothing`);
    const found = !none && d.read(x.proof.file)?.includes(x.proof.contains);
    const tested = items.filter((i) => i.last && i.data.some((n) => x.aliases.includes(n))).map((i) => i.last).sort().at(-1);
    const s = suggestions(d, [x.id, x.name], x.better, x.use);
    rows.push({ name: x.name, id: x.id, kind: "source", status: x.status, proof: none ? "nothing to prove: not collected" : found ? `"${x.proof.contains}" in ${x.proof.file}` : `PROOF NOT FOUND: "${x.proof.contains}" is not in ${x.proof.file}`,
      feeds: x.now, since: x.status === "in the live forecast" || x.status === USE[1] ? "in use" : tested ? `${days(tested, today)}` : "never tested", next: s.use ? "see Put it to use" : "no suggestion yet", who: "data-engineer", ...s });
  }
  /* A collector the health check watches with no entry here is, as far as we know, unused. Show it, do not hide it. */
  for (const c of d.registry) {
    if (covered.has(c.id) || !(c.type === "manifest" || c.type === "files" || c.type === "state")) continue;
    rows.push({ name: c.id, id: c.id, kind: "source", status: "collected but unused", proof: "watched in scripts/ops/health-registry.mjs; NOT in claude/sources.json", feeds: "nothing recorded",
      since: "never tested", next: "Record what it is for in claude/sources.json", who: c.owner, better: "", use: "" });
  }
  const tied = new Set(items.map((i) => i.entry.flag).filter(Boolean));
  for (const [f, v] of Object.entries(d.flags)) {
    if (!f.startsWith("forecast.") || tied.has(f)) continue;
    rows.push({ name: f, id: f, kind: "switch", status: flagUse(v), proof: flagProof(d, f), feeds: "forecast", since: flagUse(v) === "in the live forecast" ? "in use" : "no test listed",
      next: "No test in the list names this switch", who: "forecasting", better: "", use: "" });
  }
  return rows;
}

function ideasSection(d, today) {
  const L = ["## Ideas", "", "<!-- ideas:begin -->", "From `claude/ideas-ledger.json`. The weekly Claude step adds entries there (on a branch) and runs this script again.", ""];
  const ago = (i) => days(i.date, today);
  const line = (i) => `- ${i.id} (${i.about}, ${i.kind}): ${i.change} Status: ${i.status}${i.screen?.reason ? `, ${i.screen.reason}` : ""}${i.outcome ? `. Outcome: ${i.outcome}` : ""}. Expected gain: ${i.expected_gain?.value ?? i.expected_gain?.basis ?? "unknown"}. Effort: ${i.effort ?? "not stated"}. Risk: ${i.fools_us ?? "not stated"}. Owner: ${i.owner}. Next: ${i.next?.step ?? i.next ?? i.first_step ?? "not stated"}.`;
  const block = (head, list, f = line) => { L.push(`### ${head}`, ""); L.push(...(list.length ? list.map(f) : ["- none"]), ""); };
  block("New this week", d.ledger.ideas.filter((i) => ago(i) < 7));
  block("What happened to last week's ideas", d.ledger.ideas.filter((i) => ago(i) >= 7 && ago(i) < 14));
  block("Open ideas and their age", d.ledger.ideas.filter((i) => i.status === "open" || i.status === "in-trial"),
    (i) => `- ${i.id}: ${ago(i)} days old${days(i.moved, today) > STALE_DAYS ? `. **NO MOVEMENT for ${days(i.moved, today)} days**` : ""}`);
  block("Rejected or dropped (do not propose again without a new fact)", d.ledger.ideas.filter((i) => i.status === "rejected" || i.status === "dropped"));
  L.push("<!-- ideas:end -->", "", "## Waiting on Brian", "", ...(d.ledger.decisions_waiting ?? []).map((x) => `- ${x}`), "");
  return L;
}

export function testsReport(d, today, judged = null, goals = null, checked = null) {
  const all = buildItems(d), items = all.filter((i) => i.type !== "idea");
  const L = [`# Tests, week of ${today}`, "", "What is recorded. Nothing here was scored for this report. Minimum samples are counted in storms, which means reading values, so they are not counted here.", "",
    judged ? `Data feeds as checked on ${checked}.` : "Data feeds are not checked in this copy.", "",
    "| test | stage | last ran | next look | our estimate | goal |", "|---|---|---|---|---|---|"];
  for (const i of items) L.push(`| ${i.id} | ${i.stage} | ${lastRan(i)} | ${cell(i.when) || "none set"} | ${cell(i.launch) || "can't estimate"} | ${goals ? goals[i.id] || "no goal set" : NO_GOALS} |`);
  L.push("");
  const unknown = Object.keys(goals ?? {}).filter((id) => goals[id] && !all.some((i) => i.id === id));
  if (unknown.length) L.push(`**Goals saved against ids that no longer exist: ${unknown.join(", ")}.**`, "");
  const ideaGoals = all.filter((i) => i.type === "idea" && goals?.[i.id]);
  if (ideaGoals.length) L.push("## Goals set on ideas and sources", "", ...ideaGoals.map((i) => `- ${i.id}: ${goalLine(i, goals)}`), "");
  for (const i of items) {
    const e = i.entry, s = suggestions(d, keysOf(i), i.better, i.use);
    const feed = i.type === "trial" ? "no trial run yet" : judged ? testData(e, judged) : "not checked in this copy";
    L.push(`## ${i.id}: ${i.title}`, "",
      `- Last ran: ${lastRan(i)}`,
      `- Found: ${i.found} (pointer: ${i.src})`,
      `- Data: feeds ${feed}${e.unchecked ? `, not checked: ${e.unchecked}` : ""}. So far: ${e.soFar ?? "not counted"}. Needed: ${e.how_much ?? "not stated"}.`,
      `- Next: ${i.next} (${i.who})${i.when ? `, ${i.when}` : ""}`,
      `- Could be used: ${i.launch ? `${i.launch}. Basis: ${i.basis || "not stated"}` : `can't estimate${i.basis ? `. ${i.basis}` : ""}`}`,
      `- Goal: ${goalLine(i, goals)}`,
      ...d.trials.trials.filter((t) => t.test_plan_id === e.id && t.thread === undefined).map((t) => `- Trial ${t.id}: ${t.status}. ${t.blocked ?? t.next?.step}`),
      `- Make it better: ${s.better || "no suggestion yet"}`,
      `- Put it to use: ${s.use || "no suggestion yet"}${e.flag ? ` Switch: ${flagProof(d, e.flag)}; turning it on needs Brian's yes.` : ""}`, "");
  }
  L.push(...ideasSection(d, today));
  return scrub(L.join("\n"));
}

export function useReport(d, today) {
  const rows = useRows(d, today), unused = rows.filter((r) => r.status === "collected but unused");
  const L = [`# What is used in the forecast, week of ${today}`, "", `## COLLECTED BUT UNUSED (${unused.length})`, "",
    ...(unused.length ? unused.map((r) => `- **${r.name}**: ${r.feeds}. Next: ${r.next}`) : ["- none"]), "", "## Count by status", "",
    ...USE.map((u) => `- ${u}: ${rows.filter((r) => r.status === u).length}`), ""];
  for (const u of USE) {
    const group = rows.filter((r) => r.status === u);
    if (!group.length) continue;
    L.push(`## ${u} (${group.length})`, "");
    for (const r of group) L.push(`### ${r.name} (${r.kind})`, "", `- Proof: ${r.proof}`, `- Feeds: ${r.feeds}`, `- Days since last use or test: ${r.since}`, `- Next: ${r.next} (${r.who})`,
      `- Make it better: ${r.better || "no suggestion yet"}`, `- Put it to use: ${r.use || "no suggestion yet"}`, "");
  }
  L.push("## Data held, reserved or set aside", "", ...(d.list.data_register ?? []).map((h) => `- ${h.id}: ${h.status === "proposed" ? "PROPOSED, not in force" : h.status}. Held by ${h.holder}. Released when: ${h.release}.`), "");
  L.push(...ideasSection(d, today));
  return scrub(L.join("\n"));
}

export function writeReports(out, { root = ".", today = new Date().toISOString().slice(0, 10), judged = null, checked = today, goals = null, chats = null, pageReady = false } = {}) {
  if (!realDay(today)) stop(`not a real YYYY-MM-DD date: ${today}`);
  if (judged && !realDay(checked)) stop(`the check has no real date: ${checked}`);
  const d = load(root);
  const files = { "tests-weekly.md": testsReport(d, today, judged, goals && readGoals(goals), checked), "use-weekly.md": useReport(d, today),
    "plan.json": scrub(JSON.stringify(planJson(d, today, { chats, pageReady }), null, 1)) + "\n", "check.json": JSON.stringify({ date: checked, judged }, null, 1) + "\n" };
  mkdirSync(out, { recursive: true });
  for (const [name, text] of Object.entries(files)) if (name !== "check.json" || judged) writeFileSync(join(out, name), text);
  return Object.keys(files);
}

/* Anything it does not understand stops the run: a mistyped --goals must not give a report without goals. */
export function readArgs(argv) {
  const str = { type: "string" };
  const { values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: { out: str, check: str, today: str, goals: str, chats: str, page: { type: "boolean" } } });
  for (const [k, v] of Object.entries(values)) if (v === "") stop(`--${k} has no value`);
  if (values.today && !realDay(values.today)) stop(`--today is not a real YYYY-MM-DD date: ${values.today}`);
  return values;
}

const json = (p) => JSON.parse(readFileSync(p, "utf8"));
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = readArgs(process.argv.slice(2));
  const out = a.out ?? join(tmpdir(), "plan-reports");
  const check = a.check ? json(a.check) : null;
  if (check && (!check.judged || !realDay(check.date))) stop(`${a.check} lacks "judged" or a real "date"`);
  writeReports(out, { today: a.today, judged: check?.judged ?? null, checked: check?.date, goals: a.goals ? json(a.goals) : null, chats: a.chats ? json(a.chats) : null, pageReady: !!a.page });
  console.log(`Wrote ${out}: tests-weekly.md, use-weekly.md, plan.json`);
  if (!a.chats) console.log(NO_CHATS);
}
