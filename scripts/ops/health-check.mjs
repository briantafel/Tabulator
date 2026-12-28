#!/usr/bin/env node
/* Is every data source and scheduled job healthy? Plain arithmetic over scripts/ops/health-registry.mjs.
 *
 *   node scripts/ops/health-check.mjs            look only: prints the table, posts nothing
 *   node scripts/ops/health-check.mjs --alert    also open / remind / close the GitHub issues (the hourly workflow)
 *
 * Needs `gh` (GH_TOKEN) and REPO. The R2 checks also need the aws CLI, R2_ACCOUNT_ID, R2_BUCKET and the AWS keys; without
 * them they are UNKNOWN. Exit 1 when anything is red or UNKNOWN (UNKNOWN is never green). Reads only: it starts nothing,
 * fetches nothing from any weather source and changes no data.
 *
 * Alerts: one issue per broken item (label `health`, assigned to the repo owner), a reminder comment every 24 h while it
 * stays broken, closed with a comment when it recovers; breaking again opens a NEW issue. Everything that could not be
 * checked goes into one shared issue. The repo is public: issue texts hold ages, counts of files and stations, never
 * values, error strings from a source, bucket names or endpoints; paid sources do not even get row counts. */
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RECORD_STEP, git, hasTrailer, judge, loadConfig, readCommits } from "./guard.mjs";
import { allPages, defaultGh, defaultPost } from "./cancelled-runs.js";
import { JOBS, OBJECTS, PUBLIC_FILES, R2_CHECKS } from "./health-registry.mjs";
import { NETWORKS, stationId } from "../archive/wind-world.js";

const ROOT = new URL("../../", import.meta.url);
export const LABEL = "health";
export const REMIND_H = 24;
export const LOOKBACK_DAYS = 10;
export const CANNOT = "cannot-check";
const HOUR = 3600_000;

// Age in hours. A time that cannot be read, or lies in the future (beyond clock skew), is NaN: it is never "fresh".
export const FUTURE_SLACK_H = 1;
const hrs = (now, t) => { const a = (now - t) / HOUR; return a >= -FUTURE_SLACK_H ? a : NaN; };
const BAD_TIME = "a time that cannot be read or lies in the future";
const h = (x) => `${x.toFixed(1)} h`;
export const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const item = (spec, id, status, msg) => ({ id, owner: spec.owner, paid: !!spec.paid, status, msg });
const red = (s, id, msg) => item(s, id, "red", msg), ok = (s, id, msg) => item(s, id, "ok", msg), unknown = (s, id, msg) => item(s, id, "unknown", msg);
const waiting = (spec, now) => spec.notBefore && now < Date.parse(spec.notBefore);
export const jobId = (file) => `job-${file.replace(/\.yml$/, "")}`;

/* ---------------- jobs */
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
export function judgeJob(job, { state, runs }, now) {
  const id = jobId(job.file);
  if (state === "disabled_manually" && !job.required) return item(job, id, "off", "disabled by hand in GitHub Actions");
  if (state !== "active") return red(job, id, `the workflow is "${state}": it cannot be started`);
  const done = runs.filter((r) => r.conclusion === "success" || FAILED.has(r.conclusion)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  let streak = 0;
  while (streak < done.length && FAILED.has(done[streak].conclusion)) streak++;
  const good = done.find((r) => r.conclusion === "success");
  const age = good ? hrs(now, Date.parse(good.created_at)) : null;
  const why = [];
  if (job.failLimit && streak >= job.failLimit) why.push(`the last ${streak} finished run(s) failed (newest: ${done[0].html_url})`);
  if (good && Number.isNaN(age)) why.push(`the newest successful run has ${BAD_TIME}`);
  if (job.maxAgeH != null) {
    if (age == null && waiting(job, now)) return item(job, id, "waiting", `first run not due until ${job.notBefore}`);
    if (age == null) why.push(`no successful run among the newest ${runs.length}`);
    else if (age > job.maxAgeH) why.push(`last successful run ${h(age)} ago (limit ${job.maxAgeH} h)`);
  }
  return why.length ? red(job, id, why.join("; ")) : ok(job, id, age == null ? "no failures" : `last success ${h(age)} ago`);
}

export function checkJobs({ repo, gh = defaultGh, now, jobs = JOBS }) {
  return jobs.map((job) => {
    try {
      const wf = gh([`repos/${repo}/actions/workflows/${job.file}`]);
      const { workflow_runs: runs } = gh([`repos/${repo}/actions/workflows/${job.file}/runs?branch=main&per_page=30`]);
      if (typeof wf?.state !== "string" || !Array.isArray(runs)) throw new Error("unusable answer");
      return judgeJob(job, { state: wf.state, runs }, now);
    } catch (e) {
      console.error(`${job.file}: ${String(e.message).slice(0, 200)}`);
      return unknown(job, jobId(job.file), "GitHub could not be asked about this workflow (see the run log)");
    }
  });
}

/* ---------------- public files */
export function judgeFile(spec, json, { now, appResorts }) {
  const field = spec.field ?? "generatedAt", at = Date.parse(json?.[field]);
  if (Number.isNaN(hrs(now, at))) return red(spec, spec.id, `${spec.file}: ${field} is ${BAD_TIME}`);
  const why = [], age = hrs(now, at);
  if (age > spec.maxAgeH) why.push(`${h(age)} old (limit ${spec.maxAgeH} h)`);
  const n = json.resorts == null ? 0 : Array.isArray(json.resorts) ? json.resorts.length : Object.keys(json.resorts).length;
  const min = spec.minResorts ? Math.ceil(spec.minResorts * appResorts) : spec.minCount;
  if (min && n < min) why.push(`holds ${n} resorts (at least ${min} expected)`);
  if (spec.noFailures && json[spec.noFailures]?.length) why.push(`lists ${json[spec.noFailures].length} failed resort(s)`);
  return why.length ? red(spec, spec.id, `${spec.file}: ${why.join("; ")}`) : ok(spec, spec.id, `${h(age)} old`);
}

export function checkPublic({ now, specs = PUBLIC_FILES, read = (f) => readFileSync(new URL(f, ROOT), "utf8"), appResorts }) {
  const total = appResorts ?? JSON.parse(read("src/data/resorts.json")).resorts.filter((r) => !r.archiveOnly).length;
  return specs.map((spec) => {
    try { return judgeFile(spec, JSON.parse(read(spec.file)), { now, appResorts: total }); }
    catch (e) { return red(spec, spec.id, `${spec.file} is missing or not valid JSON`); }
  });
}

/* ---------------- R2: run manifests */
export function judgeManifest(spec, manifests, now) {
  if (!manifests.length) return unknown(spec, spec.id, "no run manifests could be listed");
  const all = manifests.filter((m) => m.sources?.[spec.source] && (!spec.idMatch || spec.idMatch.test(m.runId ?? "")));
  if (all.some((m) => Number.isNaN(hrs(now, Date.parse(m.fetchedAt))))) return red(spec, spec.id, `a run manifest has ${BAD_TIME}`);
  const mine = all.sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt));
  const good = mine.filter((m) => m.sources[spec.source].ok === true && m.sources[spec.source].rows > 0);
  if (!good.length) return red(spec, spec.id, `no successful collection in the last ${LOOKBACK_DAYS} days (${mine.length} attempt(s) recorded)`);
  const age = hrs(now, Date.parse(good[0].fetchedAt)), why = [], noBase = [];
  if (age > spec.maxAgeH) why.push(`newest successful collection ${h(age)} ago (limit ${spec.maxAgeH} h)${mine[0] !== good[0] ? "; later attempts failed or were empty" : ""}`);
  const before = good.slice(1, 15);
  for (const f of spec.counts) {
    const cur = good[0].sources[spec.source][f];
    const past = before.map((m) => m.sources[spec.source][f]).filter(Number.isFinite);
    if (past.length < 3) { noBase.push(f); continue; }
    const base = median(past);
    if (!Number.isFinite(cur)) why.push(`the newest run does not report ${f}`);
    else if (cur < spec.minRatio * base) why.push(spec.paid ? `${f} are under ${spec.minRatio * 100}% of recent runs` : `${f} = ${cur}, under ${spec.minRatio * 100}% of the recent median ${base}`);
  }
  if (why.length) return red(spec, spec.id, why.join("; "));
  if (noBase.length) return unknown(spec, spec.id, `fewer than 3 earlier runs to compare ${noBase.join(", ")} with`);
  return ok(spec, spec.id, `${h(age)} old`);
}

/* ---------------- R2: archive files. keys = [{key, size, modified}] for this month and last month. */
const CYCLE = /^(\d{4}-\d\d-\d\d)T(\d\d)(\d\d)Z/;
const cycleAt = (name) => { const [, d, H, M] = name.match(CYCLE); return Date.parse(`${d}T${H}:${M}:00Z`); };
export function judgeFiles(spec, keys, now) {
  const mine = keys.map((k) => ({ ...k, name: k.key.split("/").pop(), at: Date.parse(k.modified) }))
    .filter((k) => CYCLE.test(k.name) && (!spec.match || spec.match.test(k.name)));
  if (!mine.length) return waiting(spec, now) ? item(spec, spec.id, "waiting", `not due until ${spec.notBefore}`) : red(spec, spec.id, `no archive files for ${spec.source} this month or last`);
  if (mine.some((k) => Number.isNaN(hrs(now, k.at)) || Number.isNaN(hrs(now, cycleAt(k.name))))) return red(spec, spec.id, `an archive file has ${BAD_TIME}`);
  const why = [];
  const age = hrs(now, Math.max(...mine.map((k) => k.at)));
  if (age > spec.maxAgeH) why.push(`nothing uploaded for ${h(age)} (limit ${spec.maxAgeH} h)`);
  const cycle = hrs(now, Math.max(...mine.map((k) => cycleAt(k.name))));
  if (cycle > spec.maxCycleAgeH) why.push(`newest model run held is ${h(cycle)} old (limit ${spec.maxCycleAgeH} h)`);
  const W = spec.windowH * HOUR;
  const sum = (i) => mine.filter((k) => k.at > now - (i + 1) * W && k.at <= now - i * W).reduce((t, k) => t + k.size, 0);
  const past = [1, 2, 3, 4, 5, 6, 7].map(sum).filter((x) => x > 0);
  if (past.length >= 3 && sum(0) < spec.minRatio * median(past)) why.push(`the last ${spec.windowH} h brought ${Math.round((100 * sum(0)) / median(past))}% of the usual volume (floor ${spec.minRatio * 100}%)`);
  if (why.length) return red(spec, spec.id, why.join("; "));
  // A new source has no history to compare with until historyFrom; after that, too little history is unknown again.
  if (past.length < 3 && spec.historyFrom && now < Date.parse(spec.historyFrom)) return item(spec, spec.id, "waiting", `collecting history until ${spec.historyFrom}`);
  if (past.length < 3) return unknown(spec, spec.id, "too little history to compare the volume with");
  return ok(spec, spec.id, `uploaded ${h(age)} ago`);
}

export function judgeObject(spec, keys, now) {
  if (!keys.length) return waiting(spec, now) ? item(spec, spec.id, "waiting", `not due until ${spec.notBefore}`) : red(spec, spec.id, `${spec.prefix} does not exist${spec.hint ? `. ${spec.hint}` : ""}`);
  const ages = keys.map((k) => hrs(now, Date.parse(k.modified)));
  if (ages.some(Number.isNaN)) return red(spec, spec.id, `${spec.prefix} has ${BAD_TIME}`);
  const age = Math.min(...ages);
  return age > spec.maxAgeH ? red(spec, spec.id, `${spec.prefix} last written ${h(age)} ago (limit ${spec.maxAgeH} h)`) : ok(spec, spec.id, `${h(age)} old`);
}

export function judgeState(spec, json, now, expected) {
  const times = json?.[spec.field];
  if (!times || typeof times !== "object" || !Object.keys(times).length) return red(spec, spec.id, `${spec.key} holds no "${spec.field}" entries`);
  const ids = [...new Set([...(expected ?? []), ...Object.keys(times)])];
  // some networks publish less often: maxAgeByPrefix {"mf:": 36} gives ids with that prefix their own limit
  const own = Object.entries(spec.maxAgeByPrefix ?? {});
  const limit = (id) => own.find(([p]) => id.startsWith(p))?.[1] ?? spec.maxAgeH;
  const behind = ids.filter((id) => !(hrs(now, Date.parse(times[id])) <= limit(id)));
  if (behind.length / ids.length <= spec.maxStaleShare) return ok(spec, spec.id, `${behind.length} of ${ids.length} behind (allowed)`);
  const list = behind.slice(0, 40).map((id) => `${id} (${times[id] == null ? "never" : Number.isNaN(Date.parse(times[id])) ? "unreadable" : new Date(times[id]).toISOString()})`).join(", ");
  const limits = [`${spec.maxAgeH} h`, ...own.map(([p, v]) => `${p} ${v} h`)].join("; ");
  return red(spec, spec.id, `${behind.length} of ${ids.length} more than ${limits} behind: ${list}${behind.length > 40 ? ", ..." : ""}`);
}

export const expectedStations = (path, read) => JSON.parse(read(path)).stations.filter((s) => NETWORKS[s.net]?.live && !NETWORKS[s.net].key).map(stationId);

export function checkR2({ r2, now, checks = R2_CHECKS, read = (f) => readFileSync(new URL(f, ROOT), "utf8") }) {
  if (!r2) return checks.map((s) => unknown(s, s.id, "no R2 credentials here, so the data itself was not looked at"));
  let manifests = null;
  const months = [0, 1].map((back) => { const d = new Date(now); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - back); return d.toISOString().slice(0, 7); });
  const listed = new Map();
  const list = (prefix) => listed.get(prefix) ?? listed.set(prefix, r2.list(prefix)).get(prefix);
  return checks.map((spec) => {
    try {
      if (spec.type === "manifest") return judgeManifest(spec, (manifests ??= r2.manifests(now)), now);
      if (spec.type === "files") return judgeFiles(spec, months.flatMap((m) => list(`archive/source=${spec.source}/month=${m}/`)), now);
      if (spec.type === "object") return judgeObject(spec, list(spec.prefix), now);
      return judgeState(spec, r2.getJson(spec.key), now, spec.expected ? expectedStations(spec.expected, read) : undefined);
    } catch (e) {
      console.error(`${spec.id}: ${String(e.stderr || e.message).trim().slice(0, 300)}`);
      return unknown(spec, spec.id, "R2 could not be read (see the run log)");
    }
  });
}

/* The aws CLI. Listings go to a file: execFileSync's 1 MB buffer overflows on big folders (done-markers.js, 2026-12-24). */
export function awsR2(env = process.env) {
  const { R2_BUCKET: bucket, R2_ACCOUNT_ID: account, AWS_ACCESS_KEY_ID: key } = env;
  if (!bucket || !account || !key) return null;
  const endpoint = `https://${account}.r2.cloudflarestorage.com`;
  const dir = mkdtempSync(join(tmpdir(), "health-"));
  let n = 0;
  const aws = (args, stdout = "ignore") => execFileSync("aws", [...args, "--endpoint-url", endpoint], { stdio: ["ignore", stdout, "pipe"], timeout: 5 * 60_000 });
  return {
    list(prefix) {
      const file = join(dir, `list-${n++}.json`), fd = openSync(file, "w");
      try { aws(["s3api", "list-objects-v2", "--bucket", bucket, "--prefix", prefix, "--query", "Contents[].{key:Key,size:Size,modified:LastModified}", "--output", "json"], fd); }
      finally { closeSync(fd); }
      const out = readFileSync(file, "utf8").trim();
      return (out ? JSON.parse(out) : null) ?? [];
    },
    getJson(k) {
      const file = join(dir, `get-${n++}.json`);
      aws(["s3", "cp", `s3://${bucket}/${k}`, file, "--only-show-errors"]);
      return JSON.parse(readFileSync(file, "utf8"));
    },
    manifests(now) {
      const into = join(dir, "runs");
      mkdirSync(into, { recursive: true });
      const include = Array.from({ length: LOOKBACK_DAYS + 1 }, (_, i) => ["--include", `${new Date(now - i * 24 * HOUR).toISOString().slice(0, 10)}*`]).flat();
      aws(["s3", "cp", `s3://${bucket}/runs/`, into, "--recursive", "--exclude", "*", ...include, "--only-show-errors"]);
      return readdirSync(into).filter((f) => f.endsWith(".json")).flatMap((f) => {
        try { return [JSON.parse(readFileSync(join(into, f), "utf8"))]; }
        catch { console.error(`::warning::unreadable run manifest runs/${f}`); return []; }
      });
    },
  };
}

/* ---------------- the guard on main: present, changed only with approval, and caught up with the newest code */
export const GUARD_FILES = [".github/workflows/guard.yml", "scripts/ops/guard.mjs", "scripts/ops/guard-tests.sh", "scripts/ops/guard-paths.json"];
export const GUARD_LAG_H = 3;
const spec = { owner: "ops" };

export function checkedSha({ repo, gh }) {
  const { workflow_runs: runs } = gh([`repos/${repo}/actions/workflows/guard.yml/runs?branch=main&status=completed&per_page=40`]);
  return runs.find((r) => gh([`repos/${repo}/actions/runs/${r.id}/jobs`]).jobs.some((j) => j.steps?.some((s) => s.name === RECORD_STEP && s.conclusion === "success")))?.head_sha ?? null;
}

/* A first-parent change carries approval if it has the trailer itself, or, for a merge, if every merged commit that
 * touched a guard file has it (and at least one did). */
export function approvedChange(cwd, sha, cfg) {
  const body = (c) => git(cwd, ["show", "-s", "--format=%B", c]);
  if (hasTrailer(body(sha), cfg)) return true;
  if (git(cwd, ["show", "-s", "--format=%P", sha]).trim().split(" ").length < 2) return false;
  const inner = git(cwd, ["log", "--no-merges", "--format=%H", `${sha}^1..${sha}^2`, "--", ...GUARD_FILES]).split("\n").filter(Boolean);
  return inner.length > 0 && inner.every((c) => hasTrailer(body(c), cfg));
}

export function checkGuard({ repo, now, cwd = fileURLToPath(ROOT), gh = defaultGh, cfg }) {
  const missing = GUARD_FILES.filter((f) => !existsSync(join(cwd, f)));
  if (missing.length) return [red(spec, "guard-present", `the guard is gone or incomplete: ${missing.join(", ")}`)];
  const items = [ok(spec, "guard-present", "all guard files are there")];
  try {
    cfg ??= loadConfig(join(cwd, "scripts/ops/guard-paths.json"));
    // the guard files must hold what they held after the last change that was allowed: the commit that installed them,
    // or a later one with approval. (A change that was put back is therefore fine again.)
    const installed = git(cwd, ["log", "--first-parent", "--diff-filter=A", "--format=%H", "--", GUARD_FILES[0]]).trim().split("\n").at(-1);
    if (!installed) items.push(unknown(spec, "guard-unchanged", "the commit that installed the guard is not in the history here"));
    else {
      const later = git(cwd, ["log", "--first-parent", "-m", "--format=%H", `${installed}..HEAD`, "--", ...GUARD_FILES]).split("\n").filter(Boolean);
      const approved = [...new Set(later)].find((c) => approvedChange(cwd, c, cfg)) ?? installed;
      const drift = git(cwd, ["diff", "--name-only", approved, "HEAD", "--", ...GUARD_FILES]).split("\n").filter(Boolean);
      items.push(drift.length ? red(spec, "guard-unchanged", `changed without the approval trailer since ${approved.slice(0, 8)}: ${drift.join(", ")}`) : ok(spec, "guard-unchanged", "no unapproved change"));
    }
    const sha = checkedSha({ repo, gh });
    if (!sha) items.push(red(spec, "guard-current", "no guard run has ever finished checking main"));
    else {
      const late = readCommits(cwd, sha, "HEAD", cfg).map((c) => judge(c, cfg, () => false)).filter((c) => c.code && hrs(now, Date.parse(c.date)) > GUARD_LAG_H);
      items.push(late.length ? red(spec, "guard-current", `${late.length} code commit(s) on main unchecked for over ${GUARD_LAG_H} h, oldest ${late[0].sha.slice(0, 8)}`) : ok(spec, "guard-current", `checked up to ${sha.slice(0, 8)}`));
    }
  } catch (e) {
    console.error(`guard check: ${String(e.stderr || e.message).slice(0, 200)}`);
    items.push(unknown(spec, "guard-current", "the guard's state could not be read (see the run log)"));
  }
  return items;
}

/* ---------------- alerts */
export const marker = (id) => `<!-- health:${id} -->`;
const REMINDER = "<!-- health-reminder -->";
const body = (i, runUrl) => `**${i.id}** is broken.

${i.msg}

Triage: \`data-health\` agent. Code owner: \`${i.owner}\` agent. Check run: ${runUrl}

This issue closes itself when the check passes again. The limits are in scripts/ops/health-registry.mjs.

${marker(i.id)}`;
const cannotBody = (list, runUrl) => `These could not be checked, so they may be broken without anyone knowing:

${list.map((i) => `- **${i.id}**: ${i.msg}`).join("\n")}

Check run: ${runUrl}

This issue closes itself when everything can be checked again.

${marker(CANNOT)}`;

export function alert(items, { repo, runUrl, now = Date.now(), gh = defaultGh, post = defaultPost, close, log = console.log }) {
  const open = allPages(gh, `repos/${repo}/issues?state=open&labels=${LABEL}`);
  const find = (id) => open.find((x) => String(x.body ?? "").includes(marker(id)));
  const owner = repo.split("/")[0];
  const unknowns = items.filter((i) => i.status === "unknown");
  const wanted = [
    ...items.filter((i) => i.status === "red").map((i) => ({ id: i.id, title: `BROKEN: ${i.id}`, text: body(i, runUrl), now: i.msg })),
    ...(unknowns.length ? [{ id: CANNOT, title: "BROKEN: some things cannot be checked", text: cannotBody(unknowns, runUrl), now: unknowns.map((i) => i.id).join(", ") }] : []),
  ];
  const errors = [];
  const attempt = (what, fn) => { try { fn(); log(what); } catch (e) { errors.push(`${what}: ${String(e.message).slice(0, 160)}`); } };
  for (const w of wanted) {
    const issue = find(w.id);
    if (!issue) { attempt(`opened an issue for ${w.id}`, () => post(`repos/${repo}/issues`, { title: w.title, body: w.text, labels: [LABEL], assignees: [owner] })); continue; }
    attempt(`issue #${issue.number} (${w.id}) checked`, () => {
      const posted = allPages(gh, `repos/${repo}/issues/${issue.number}/comments`).filter((c) => String(c.body ?? "").includes(REMINDER));
      const last = Math.max(Date.parse(issue.created_at), ...posted.map((c) => Date.parse(c.created_at)));
      if (now - last >= REMIND_H * HOUR) post(`repos/${repo}/issues/${issue.number}/comments`, { body: `Still broken: ${w.now}\n\nRun: ${runUrl}\n\n${REMINDER}` });
    });
  }
  // close what is no longer wrong. An UNKNOWN item is not a recovery: its issue stays open.
  const healthy = new Set(items.filter((i) => i.status === "ok" || i.status === "off").map((i) => i.id));
  if (!unknowns.length) healthy.add(CANNOT);
  for (const id of healthy) {
    const issue = find(id);
    if (!issue) continue;
    const off = items.find((i) => i.id === id)?.status === "off";
    attempt(`closed issue #${issue.number} (${id})`, () => {
      post(`repos/${repo}/issues/${issue.number}/comments`, { body: `${off ? "Closed: the workflow was disabled by hand." : "Recovered: the check passes again."}\n\nRun: ${runUrl}` });
      close(`repos/${repo}/issues/${issue.number}`);
    });
  }
  return errors;
}

const defaultClose = (path) => execFileSync("gh", ["api", "-X", "PATCH", path, "-f", "state=closed", "-f", "state_reason=completed"], { encoding: "utf8" });

/* ---------------- main */
export function report(items) {
  const rank = { red: 0, unknown: 1, waiting: 2, off: 3, ok: 4 };
  const count = (s) => items.filter((i) => i.status === s).length;
  const rows = [...items].sort((a, b) => rank[a.status] - rank[b.status] || a.id.localeCompare(b.id))
    .map((i) => `| ${i.status === "ok" ? "ok" : i.status.toUpperCase()} | ${i.id} | ${i.owner} | ${i.msg.replace(/\|/g, "/")} |`);
  return `## Data health: ${count("red")} broken, ${count("unknown")} unknown, ${count("ok")} ok, ${count("waiting") + count("off")} waiting or off\n\n| | item | owner | what |\n|---|---|---|---|\n${rows.join("\n")}\n`;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const now = Date.now(), repo = env.REPO ?? "briantafel/tabulator";
  const items = [...checkJobs({ repo, now }), ...checkPublic({ now }), ...checkR2({ r2: awsR2(env), now }), ...checkGuard({ repo, now })];
  // a data folder whose workflow the owner disabled by hand is off, not broken
  for (const s of OBJECTS) {
    const i = items.find((x) => x.id === s.id);
    if (s.workflow && items.find((x) => x.id === jobId(s.workflow))?.status === "off") Object.assign(i, { status: "off", msg: `${s.workflow} is disabled by hand` });
  }
  const text = report(items);
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, text);
  if (env.HEALTH_OUT) writeFileSync(env.HEALTH_OUT, JSON.stringify({ at: new Date(now).toISOString(), items }, null, 1));
  let errors = [];
  if (argv.includes("--alert")) errors = alert(items, { repo, now, runUrl: env.RUN_URL ?? "(run by hand)", close: defaultClose });
  for (const e of errors) console.log(`::error title=Health alert could not be posted::${e}`);
  const bad = items.filter((i) => i.status === "red" || i.status === "unknown");
  for (const i of bad) console.log(`::error title=${i.status === "red" ? "BROKEN" : "UNKNOWN"} ${i.id}::${i.msg.slice(0, 300)}`);
  return bad.length || errors.length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
