#!/usr/bin/env node
/* Weekly watch over every pre-registered or pending test (claude/test-plans.json).
 *
 * It looks ONLY at names, dates and counts: file listings (git, R2 object names and upload times) and Actions run dates.
 * It never opens a data file, never scores, never computes an outcome and so never uses up a plan's look. The logs are public.
 *
 *   node scripts/plans/watch.mjs              check and print (no issue, no state)
 *   node scripts/plans/watch.mjs run          the workflow's mode: skip if this week is done, check, post the issue, save state
 *   node scripts/plans/watch.mjs render       rewrite claude/test-plans.md from the JSON
 *   node scripts/plans/watch.mjs pin          fill MISSING file hashes (never overwrites one)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load, NO_CHATS, planJson, writeReports } from "./report.mjs";

export const LIST = "claude/test-plans.json";
export const READABLE = "claude/test-plans.md";
export const LABEL = "test-plans";
export const STATE_KEY = "plan-watch/latest.json";
export const SOON_DAYS = 30;
export const TRIALS = "claude/trials.json";
export const LEDGER = "claude/ideas-ledger.json";
export const STATUSES = ["planned", "draft", "bound", "done", "dropped"];
const PREREG_NAME = /(pre-?reg|[-_]gates?([-_.]|$)|scoring-decision)[^/]*$/i;
const DAY = 86400e3;

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
/* "2027-03" means the whole month: the look is past only after its last day. */
export const lookDay = (d) => d.length === 7 ? ymd(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0)) : d;
export const isoWeek = (now) => {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const w = Math.ceil(((d - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(w).padStart(2, "0")}`;
};
/* The reporting week starts on Friday, so the first wake of each Friday checks and writes the reports. */
export const reportWeek = (now) => isoWeek(new Date(now.getTime() + 3 * DAY));
export const isPreregName = (path) => /\.(md|json|ya?ml)$/i.test(path) && !/^(\.claude|\.github|node_modules|public)\//.test(path)
  && path !== LIST && path !== READABLE && PREREG_NAME.test(path.split("/").pop());

/* ---------------- the list itself ---------------- */
export function listProblems(doc) {
  const out = [], seen = new Set();
  const bad = (id, text) => out.push({ key: `list:${id}:${text}`, text: `${id}: ${text}` });
  for (const t of doc.tests) {
    if (seen.has(t.id)) bad(t.id, "id used twice");
    seen.add(t.id);
    if (!STATUSES.includes(t.status)) bad(t.id, `unknown status "${t.status}"`);
    if (t.status === "done" && !t.result) bad(t.id, "marked done with no pointer to the recorded result");
    if (t.status === "dropped" && !(t.dropped?.date && t.dropped?.decided_by === "Brian" && t.dropped?.decision)) bad(t.id, "marked dropped without a date and Brian's decision");
    for (const f of t.feeds ?? []) if (!doc.feeds[f]) bad(t.id, `unknown feed "${f}"`);
    for (const f of t.files ?? []) if (!f.sha256) bad(t.id, `no hash for ${f.path} (run: node scripts/plans/watch.mjs pin)`);
  }
  for (const r of doc.data_register ?? []) {
    for (const f of ["what", "where", "holder", "why", "may_use", "release"]) if (!r[f]) bad(r.id, `data hold is missing "${f}"`);
    if (!["held", "proposed", "released"].includes(r.status)) bad(r.id, `data hold has an unknown status "${r.status}"`);
    if (!r.release_when?.closed?.length && !r.release_when?.date) bad(r.id, "data hold has no release condition");
    if (r.status === "released" && !r.released?.date) bad(r.id, "data released with no date");
  }
  return out;
}

/* Ids whose work is finished: tests done or dropped, trials closed, ideas decided. */
export function closedIds(doc, trials = { trials: [] }, ledger = { ideas: [] }) {
  const tests = doc.tests.map((t) => [t.id, t.status === "done" || t.status === "dropped"]), listed = new Set(tests.map(([id]) => id));
  /* A listed test's status decides: an idea or trial that shares its id cannot close it. */
  const all = [...tests, ...[...trials.trials.map((t) => [t.id, !!t.closed || t.status === "killed" || t.status === "dropped"]),
    ...ledger.ideas.map((i) => [i.id, ["rejected", "dropped", "proven", "in-use"].includes(i.status)])].filter(([id]) => !listed.has(id))];
  return { known: new Set(all.map(([id]) => id)), closed: new Set(all.filter(([, c]) => c).map(([id]) => id)) };
}

/* A hold whose release condition is met but still says held. Reads ids, statuses and dates only, never the data. */
export function holdProblems(doc, { known, closed }, now) {
  const out = [];
  for (const r of doc.data_register ?? []) {
    const ids = r.release_when?.closed ?? [], date = r.release_when?.date;
    for (const id of ids) if (!known.has(id)) out.push({ key: `hold-unknown:${r.id}:${id}`, text: `data hold ${r.id}: release waits on "${id}", which is not a test, trial or idea` });
    const met = (ids.length && ids.every((id) => closed.has(id))) || (date && ymd(now.getTime()) >= date);
    if (met && r.status === "held") out.push({ key: `release:${r.id}`, text: `RELEASE DUE: data hold ${r.id} has met its condition (${r.release}) and is still marked held` });
  }
  return out;
}

export function lookProblems(doc, now) {
  const out = [], today = ymd(now.getTime());
  for (const t of doc.tests) {
    if (t.status === "done" || t.status === "dropped") continue;
    for (const l of t.looks ?? []) {
      if (l.result) continue;
      if (l.kind === "deadline" && t.status !== "draft") continue;
      const day = lookDay(l.date), left = Math.round((Date.parse(day) - Date.parse(today)) / DAY);
      const what = l.kind === "deadline" ? "deadline" : l.kind === "earliest" ? "earliest look" : "look";
      const name = l.label ? ` (${l.label})` : "";
      if (left < 0 && l.kind === "earliest") out.push({ key: `due:${t.id}:${l.date}`, text: `${t.id}: earliest look ${l.date}${name} has been reached; may be due, check the minimum first` });
      else if (left < 0) out.push({ key: `overdue:${t.id}:${l.date}`, text: `OVERDUE ${t.id}: ${what} ${l.date}${name} has passed with no recorded result` });
      else if (left <= SOON_DAYS) out.push({ key: `soon:${t.id}:${l.date}`, text: `${t.id}: ${what} ${l.date}${name} is within ${SOON_DAYS} days`, detail: `${left} days` });
    }
  }
  return out;
}

/* read(path) -> Buffer|null on main; show(branch, path) -> Buffer|null. branches = Set of branch names. */
export function fileProblems(doc, { read, show, branches }) {
  const out = [], add = (key, text) => out.push({ key, text });
  for (const t of doc.tests) {
    for (const f of t.files ?? []) {
      const b = read(f.path);
      if (!b) { add(`missing:${t.id}:${f.path}`, `${t.id}: plan file is GONE from main: ${f.path}`); continue; }
      if (f.sha256 && sha256(b) !== f.sha256) add(`changed:${t.id}:${f.path}:${sha256(b).slice(0, 8)}`, `${t.id}: plan file CHANGED: ${f.path}`);
      if (t.status !== "done" && f.source_branch && branches.has(f.source_branch)) {
        const other = show(f.source_branch, f.source_path ?? f.path);
        if (other === undefined) add(`unread:${t.id}:${f.path}`, `${t.id}: NOT CHECKED, could not read ${f.path} on branch ${f.source_branch}`);
        else if (other && sha256(other) !== sha256(b)) add(`branch:${t.id}:${f.path}:${sha256(other).slice(0, 8)}`, `${t.id}: branch ${f.source_branch} holds a different version of ${f.path}`);
      }
    }
    if (t.status === "done" || t.status === "dropped") continue;
    for (const f of t.off_main ?? []) {
      const b = branches.has(f.branch) ? show(f.branch, f.path) : null;
      if (b === undefined) add(`unread:${t.id}:${f.path}`, `${t.id}: NOT CHECKED, could not read ${f.path} on branch ${f.branch}`);
      else if (!b) add(`lost:${t.id}:${f.path}`, `${t.id}: plan is LOST: ${f.path} is not on branch ${f.branch}`);
      else if (t.status === "bound" && sha256(b) !== f.sha256) add(`changed:${t.id}:${f.path}:${sha256(b).slice(0, 8)}`, `${t.id}: plan file CHANGED on branch ${f.branch}: ${f.path}`);
      if (t.status === "bound") add(`offmain:${t.id}:${f.path}`, `${t.id}: bound test whose plan is not on main (${f.branch}: ${f.path})`);
    }
  }
  return out;
}

/* trees = [[branch, [paths]]], main included as "main". */
export function unlistedProblems(doc, trees) {
  const known = new Set(doc.tests.flatMap((t) => [...(t.files ?? []).map((f) => f.path), ...(t.off_main ?? []).map((f) => f.path), ...(t.alias_paths ?? [])]));
  const ignored = (p) => Object.keys(doc.ignore ?? {}).some((i) => i.endsWith("/") ? p.startsWith(i) : p === i);
  const found = new Map();
  for (const [branch, paths] of trees) for (const p of paths) {
    if (!isPreregName(p) || known.has(p) || ignored(p)) continue;
    found.set(p, [...(found.get(p) ?? []), branch]);
  }
  return [...found].map(([p, on]) => ({ key: `unlisted:${p}`, text: `NOT IN THE LIST: ${p} (on ${on.includes("main") ? "main" : on.slice(0, 3).join(", ")}${on.length > 3 ? " and more" : ""})` }));
}

export const removedProblems = (doc, everIds) => [...everIds].filter((id) => !doc.tests.some((t) => t.id === id) && !doc.data_register?.some((r) => r.id === id))
  .map((id) => ({ key: `removed:${id}`, text: `REMOVED from the list without a record: ${id} (entries are never deleted; mark done or dropped)` }));

/* ---------------- feeds: newest arrival and number of days with arrivals. times = upload / commit times in ms. */
export function judgeFeed(spec, times, now) {
  if (spec.not_before && ymd(now.getTime()) < spec.not_before) return { state: "NOT CHECKED", note: `first due ${spec.not_before}` };
  if (!times.length) return { state: "STOPPED", note: "nothing found" };
  const newest = Math.max(...times), age = (now - newest) / DAY;
  if (!Number.isFinite(age) || age < -0.1) return { state: "NOT CHECKED", note: "unreadable time" };
  const week = new Set(times.filter((t) => now - t < 7 * DAY).map((t) => Math.max(0, Math.floor((now - t) / DAY)))).size;   // 24 h slots, at most 7
  const note = `newest ${ymd(newest)}${spec.run || spec.r2_object ? "" : `, ${week} days with new files in the last 7`}`;
  if (age > spec.max_age_days) return { state: "STOPPED", note };
  if (spec.min_days_in_7 && week < spec.min_days_in_7) return { state: "BEHIND", note };
  return { state: "arriving", note };
}

export function testData(t, judged) {
  const feeds = (t.feeds ?? []).map((f) => ({ f, ...judged[f] }));
  const worst = ["STOPPED", "BEHIND"].find((s) => feeds.some((x) => x.state === s));
  if (worst) return worst;
  /* Only an explicit "arriving" counts as checked: a feed with no verdict, or one we do not know, was not. */
  const unseen = feeds.filter((x) => x.state !== "arriving").length;
  if (unseen === feeds.length) return "NOT CHECKED";
  return t.unchecked || unseen ? "PARTLY CHECKED" : "arriving";
}

const open = (t) => t.status !== "done" && t.status !== "dropped";

export function feedProblems(doc, judged) {
  const out = [];
  for (const [id, j] of Object.entries(judged)) {
    if (j.state !== "STOPPED" && j.state !== "BEHIND" && !j.error) continue;
    const users = doc.tests.filter((t) => open(t) && t.feeds?.includes(id)).map((t) => t.id);
    out.push({ key: `feed:${id}:${j.state}`, text: `feed ${id} ${j.error ? "COULD NOT BE CHECKED" : j.state}, needed by ${users.join(", ")}`, detail: j.note });
  }
  return out;
}

export function report(doc, judged, problems, now) {
  const L = [`# Test plan watch ${ymd(now.getTime())}`, "", "Names, dates and counts only. Nothing was scored and no data file was opened.", ""];
  L.push(problems.length ? `## Needs attention (${problems.length})` : "## Nothing needs attention", "");
  for (const p of problems) L.push(`- ${p.text}${p.detail ? ` (${p.detail})` : ""}`);
  L.push("", "## Open tests", "", "Minimums are counted in events or storms, which would mean reading values: they are NOT CHECKED for every test.", "",
    "| test | status | next look | data | minimum reached |", "|---|---|---|---|---|");
  for (const t of doc.tests.filter(open)) {
    const next = (t.looks ?? []).find((l) => !l.result)?.date ?? "not stated";
    const data = testData(t, judged) + (t.unchecked ? `; NOT CHECKED: ${t.unchecked}` : "");
    L.push(`| ${t.id} | ${t.status} | ${next} | ${data} | NOT CHECKED |`);
  }
  L.push("", "## Feeds", "");
  for (const [id, j] of Object.entries(judged)) L.push(`- ${id}: ${j.state} (${j.note})`);
  return L.join("\n") + "\n";
}

export function render(doc) {
  const esc = (s) => String(s ?? "").replaceAll("|", "/");
  const L = ["# Test plans", "", "Every pre-registered or pending test. Made from `claude/test-plans.json` (edit that, then `node scripts/plans/watch.mjs render`).",
    "A weekly check (`.github/workflows/plan-watch.yml`) raises the issue labelled `test-plans`.", "",
    "Rule (Brian, 2026-12-29): a pre-registered or pending test gets its plan and frozen rules on main, and an entry here, when it is designed, not later.",
    "A test that exists only on a side branch counts as not existing. Every entry stays open until it has a recorded result or Brian decides to drop it. Nothing is silently removed.",
    "A plan missing from this list is only noticed by its file name (prereg, pre-reg, gate, scoring-decision). One named otherwise is not noticed.", ""];
  for (const [head, pick] of [["Open", open], ["Closed", (t) => !open(t)]]) {
    L.push(`## ${head}`, "");
    for (const t of doc.tests.filter(pick)) {
      L.push(`### ${t.id}: ${t.title}`, "", `- Status: ${t.status}. Owner: ${t.owner}.`);
      const files = [...(t.files ?? []).map((f) => `\`${f.path}\``), ...(t.off_main ?? []).map((f) => `\`${f.path}\` (branch ${f.branch}, not on main)`), ...(t.code_rule ? [`rule in \`${t.code_rule}\``] : [])];
      L.push(`- Plan: ${files.join(", ") || "no file in the repo"}`);
      if (open(t)) {
        const looks = (t.looks ?? []).map((l) => `${l.date}${l.label ? ` (${l.label})` : ""}${l.kind !== "fixed" ? ` [${l.kind}]` : ""}${l.result ? `, recorded: ${l.result}` : ""}`);
        L.push(`- Looks: ${looks.join("; ") || "not stated"}${t.look_note ? ` (${t.look_note})` : ""}`, `- Needs: ${esc(t.needs)}`, `- How much: ${esc(t.how_much)}`, `- From: ${esc(t.source)}`);
      }
      L.push(`- Results: ${esc(t.status === "done" ? t.result : t.results_where)}`);
      if (t.dropped) L.push(`- Dropped ${t.dropped.date} (${t.dropped.decided_by}): ${esc(t.dropped.decision)}`);
      if (t.notes) L.push(`- Note: ${t.notes}`);
      L.push("");
    }
  }
  if (doc.data_register) {
    L.push("## Data held, reserved or set aside", "", "Holding deletes nothing. Every hold has a release condition. PROPOSED means not in force until Brian approves.", "");
    for (const r of doc.data_register) L.push(`### ${r.id}: ${r.status === "proposed" ? "PROPOSED, not in force" : r.status}`, "", `- What: ${esc(r.what)}`, `- Where: ${esc(r.where)}`, `- Held by: ${r.holder}. Why: ${esc(r.why)}`,
      `- May still use it: ${esc(r.may_use)}`, `- Released when: ${esc(r.release)}${r.release_into ? `, into ${r.release_into}` : ""}`, ...(r.rules?.length ? [`- Rules: ${r.rules.map((f) => `\`${f}\``).join(", ")}`] : []), "");
  }
  if (doc.to_rule_on) L.push("## For forecasting to rule on (test or not; not watched)", "", ...doc.to_rule_on.items.map((x) => `- \`${x}\``), "");
  return L.join("\n");
}

/* ---------------- the outside world ---------------- */
const git = (args, opts = {}) => execFileSync("git", args, { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...opts });
const gitText = (args) => git(args).toString().split("\n").filter(Boolean);
const gh = (path) => JSON.parse(execFileSync("gh", ["api", path], { maxBuffer: 16 * 1024 * 1024 }).toString());
const ghSend = (method, path, body) => JSON.parse(execFileSync("gh", ["api", "-X", method, path, "--input", "-"], { input: JSON.stringify(body) }).toString());

function awsCli(env = process.env) {
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET || !env.AWS_ACCESS_KEY_ID) return null;
  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, dir = mkdtempSync(join(tmpdir(), "planw-"));
  const run = (args, out = "ignore") => execFileSync("aws", [...args, "--endpoint-url", endpoint], { stdio: ["ignore", out, "pipe"], timeout: 5 * 60_000 });
  let n = 0;
  return {
    list(prefix) {
      const file = join(dir, `${n++}.json`), fd = openSync(file, "w");   // to a file: big listings overflow a pipe buffer
      try { run(["s3api", "list-objects-v2", "--bucket", env.R2_BUCKET, "--prefix", prefix, "--query", "Contents[].{key:Key,modified:LastModified}", "--output", "json"], fd); }
      finally { closeSync(fd); }
      return JSON.parse(readFileSync(file, "utf8").trim() || "null") ?? [];
    },
    get(key) {
      if (!this.list(key).some((o) => o.key === key)) return null;
      const file = join(dir, "state.json");
      run(["s3", "cp", `s3://${env.R2_BUCKET}/${key}`, file, "--only-show-errors"]);
      return JSON.parse(readFileSync(file, "utf8"));
    },
    put(key, value) {
      const file = join(dir, "new.json");
      writeFileSync(file, JSON.stringify(value));
      run(["s3", "cp", file, `s3://${env.R2_BUCKET}/${key}`, "--only-show-errors"]);
    },
  };
}

const months = (from, now) => {
  const out = [], d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  if (from && Date.parse(from) < d) d.setTime(Date.parse(`${from.slice(0, 7)}-01`));
  for (; d <= now; d.setUTCMonth(d.getUTCMonth() + 1)) out.push(d.toISOString().slice(0, 7));
  return out;
};

export function collectFeeds(doc, { r2, repo, now }) {
  const judged = {};
  const used = new Set(doc.tests.filter(open).flatMap((t) => t.feeds ?? []));
  for (const id of used) {
    const spec = doc.feeds[id];
    if (!spec) continue;
    try {
      let times;
      if (spec.git) times = gitText(["log", "--since=30.days", "--format=%ct", "--", spec.git]).map((s) => s * 1000);
      else if (spec.run) {
        if (!repo) { judged[id] = { state: "NOT CHECKED", note: "no REPO / GitHub access" }; continue; }
        times = gh(`repos/${repo}/actions/workflows/${spec.run}/runs?branch=main&status=success&per_page=1`).workflow_runs.map((r) => Date.parse(r.created_at));
      } else {
        if (!r2) { judged[id] = { state: "NOT CHECKED", note: "no archive access here" }; continue; }
        const objs = spec.r2_object ? r2.list(spec.r2_object) : months(null, now).flatMap((m) => r2.list(`archive/source=${spec.r2_source}/month=${m}/`));
        times = objs.map((o) => Date.parse(o.modified));
      }
      judged[id] = judgeFeed(spec, times, now);
    } catch (e) {
      judged[id] = { state: "NOT CHECKED", note: "the listing failed", error: String(e.message).split("\n")[0] };
    }
  }
  return judged;
}

export function check({ root = ".", now = new Date(), env = process.env, r2 = awsCli(env) } = {}) {
  const doc = JSON.parse(readFileSync(join(root, LIST), "utf8"));
  const refs = gitText(["for-each-ref", "--format=%(refname:strip=3)", "refs/remotes/origin"]).filter((b) => b !== "HEAD");
  const branches = new Set(refs);
  const trees = [["main", gitText(["ls-files"])], ...refs.filter((b) => b !== "main").map((b) => [b, gitText(["ls-tree", "-r", "--name-only", `refs/remotes/origin/${b}`])])];
  const read = (p) => existsSync(join(root, p)) ? readFileSync(join(root, p)) : null;
  /* null: the branch has no such file. undefined: it has, but it could not be read. */
  const show = (b, p) => { try { return git(["cat-file", "blob", `refs/remotes/origin/${b}:${p}`]); }
    catch { return trees.find(([n]) => n === b)?.[1].includes(p) ? undefined : null; } };
  const everIds = new Set(), unread = [];
  for (const sha of gitText(["log", "--format=%H", "--", LIST])) {
    let old;
    try { old = JSON.parse(git(["cat-file", "blob", `${sha}:${LIST}`]).toString()); } catch { unread.push({ key: `unread:list:${sha.slice(0, 8)}`, text: `NOT CHECKED: the list as of ${sha.slice(0, 8)} could not be read, so an entry removed since then would be missed` }); continue; }
    for (const t of [...(old.tests ?? []), ...(old.data_register ?? [])]) everIds.add(t.id);
  }
  /* The trials file and the ideas ledger: nothing is deleted from those either, and they must still build the reports. */
  const reportProblems = [];
  let trials, ledger;
  for (const [file, key] of [[TRIALS, "trials"], [LEDGER, "ideas"]]) {
    const now_ = read(file) ? JSON.parse(read(file))[key] : [];
    if (key === "trials") trials = { trials: now_ }; else ledger = { ideas: now_ };
    for (const sha of gitText(["log", "--format=%H", "--", file])) {
      let old;
      try { old = JSON.parse(git(["cat-file", "blob", `${sha}:${file}`]).toString()); } catch { unread.push({ key: `unread:${key}:${sha.slice(0, 8)}`, text: `NOT CHECKED: ${file} as of ${sha.slice(0, 8)} could not be read` }); continue; }
      for (const e of old[key] ?? []) if (!now_.some((x) => x.id === e.id)) reportProblems.push({ key: `removed:${e.id}`, text: `REMOVED from ${file} without a record: ${e.id}` });
    }
  }
  try { planJson(load(root), ymd(now.getTime())); }
  catch (e) { reportProblems.push({ key: "reports", text: `The weekly reports and project page CANNOT be built: ${e.message}` }); }
  const judged = collectFeeds(doc, { r2, repo: env.REPO, now });
  const problems = [...listProblems(doc), ...removedProblems(doc, everIds), ...unread, ...new Map(reportProblems.map((p) => [p.key, p])).values(), ...holdProblems(doc, closedIds(doc, trials, ledger), now),
    ...fileProblems(doc, { read, show, branches }),
    ...unlistedProblems(doc, trees), ...lookProblems(doc, now), ...feedProblems(doc, judged)];
  if (read(READABLE)?.toString() !== render(doc)) problems.push({ key: "readable", text: `${READABLE} is out of date (node scripts/plans/watch.mjs render)` });
  return { doc, judged, problems, text: report(doc, judged, problems, now), branches: branches.size, broken: Object.values(judged).some((j) => j.error) };
}

/* One issue: its body is always the latest report; a comment (which notifies) only when the set of problems changes. */
export function alert({ repo, problems, text, get = gh, send = ghSend }) {
  const issue = get(`repos/${repo}/issues?state=open&labels=${LABEL}&per_page=100`).find((i) => !i.pull_request && i.body?.includes("<!-- plan-watch:"));
  const keys = problems.map((p) => p.key).sort();
  const body = `${text.slice(0, 60000)}\n<!-- plan-watch:${JSON.stringify(keys).replaceAll("-->", "")} -->`;
  if (!issue) {
    if (!problems.length) return "nothing to report";
    send("POST", `repos/${repo}/issues`, { title: "Test plans need attention", body, labels: [LABEL], assignees: [repo.split("/")[0]] });
    return "opened the issue";
  }
  const before = JSON.parse(issue.body.match(/<!-- plan-watch:(.*) -->/s)?.[1] ?? "[]");
  const added = problems.filter((p) => !before.includes(p.key)), gone = before.filter((k) => !keys.includes(k));
  send("PATCH", `repos/${repo}/issues/${issue.number}`, { body, ...(problems.length ? {} : { state: "closed" }) });
  if (added.length || gone.length) send("POST", `repos/${repo}/issues/${issue.number}/comments`, {
    body: [...added.map((p) => `New: ${p.text}`), gone.length ? `No longer showing: ${gone.length}` : "", problems.length ? "" : "All clear."].filter(Boolean).join("\n") });
  return "updated the issue";
}

export const MODES = [undefined, "run", "render", "pin"];
function main(mode, ...extra) {
  if (!MODES.includes(mode) || extra.length) throw new Error(`watch: unknown argument: ${[mode, ...extra].join(" ")}`);
  const doc = () => JSON.parse(readFileSync(LIST, "utf8"));
  if (mode === "render") return writeFileSync(READABLE, render(doc()));
  if (mode === "pin") {
    const d = doc();
    for (const t of d.tests) for (const f of t.files ?? []) f.sha256 ??= sha256(readFileSync(f.path));
    return writeFileSync(LIST, JSON.stringify(d, null, 1) + "\n");
  }
  const now = new Date(), env = process.env, week = reportWeek(now);
  if (mode !== "run") return console.log(check({ now }).text);
  const r2 = awsCli(env);
  if (!r2 || !env.REPO) throw new Error("the workflow mode needs the archive secrets and REPO: nothing was checked");
  if (env.EVENT === "workflow_run") {
    const last = r2.get(STATE_KEY);
    if (last?.week === week) return console.log(`Skipped: this week (${week}) is already checked, run ${last.run}.`);
  }
  const res = check({ now, r2 });
  console.log(res.text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, res.text);
  const dry = env.DRY === "true";
  if (!dry) console.log(alert({ repo: env.REPO, problems: res.problems, text: res.text }));
  if (env.REPORT_DIR) {
    console.log(`Reports written: ${writeReports(env.REPORT_DIR, { today: ymd(now.getTime()), judged: res.judged }).join(", ")}`);
    console.log(NO_CHATS);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, "made=true\n");
  }
  if (dry) return console.log("Dry run: no issue, no state, nothing published.");
  if (res.broken) throw new Error("part of the check could not run (see NOT CHECKED above)");
  r2.put(STATE_KEY, { week, run: env.GITHUB_RUN_ID, problems: res.problems.map((p) => p.key) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(...process.argv.slice(2));
