import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parse } from "yaml";
import { WATCHED, EXEMPT, MAX_INDIVIDUAL, DAILY_CAP, LOOKBACK_HOURS, marker, main } from "../scripts/ops/cancelled-runs.js";
import { SCHEDULE } from "../workers/scheduler/index.js";

/* Item C: every scheduled workflow is watched for grey "cancelled" runs. Derived from the code, so adding a scheduled workflow
 * without covering it fails here. */
const WF_DIR = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(WF_DIR).filter((f) => f.endsWith(".yml"));
const text = (f) => readFileSync(new URL(f, WF_DIR), "utf8");
const scheduledByCron = files.filter((f) => { const y = parse(text(f)); const on = y.on ?? y[true]; return Array.isArray(on?.schedule) && on.schedule.length > 0; });
const scheduledByWorker = [...new Set(SCHEDULE.map((s) => s.file))];
const derived = [...new Set([...scheduledByWorker, ...scheduledByCron])].sort();

test("C: WATCHED + EXEMPT is exactly the Worker's files plus every workflow with a schedule: cron", () => {
  const covered = [...WATCHED.map((w) => w.workflow), ...Object.keys(EXEMPT)].sort();
  const missing = derived.filter((f) => !covered.includes(f));
  const stale = covered.filter((f) => !derived.includes(f));
  assert.deepEqual(missing, [], `scheduled workflow(s) NOT covered by scripts/ops/cancelled-runs.js: add them to WATCHED (or EXEMPT with a reason): ${missing}`);
  assert.deepEqual(stale, [], `WATCHED/EXEMPT names a workflow that is no longer scheduled: ${stale}`);
  assert.equal(new Set(WATCHED.map((w) => w.workflow)).size, WATCHED.length, "duplicate workflow in WATCHED");
  console.log(`  [coverage] ${derived.length} scheduled workflows: ${WATCHED.length} watched, ${Object.keys(EXEMPT).length} exempt (${Object.keys(EXEMPT)}); ${scheduledByWorker.length} from the Worker, ${scheduledByCron.length} with a cron`);
});

test("C: every watched workflow exists, and every entry has a label, a title and a what", () => {
  for (const w of WATCHED) {
    assert.ok(files.includes(w.workflow), `${w.workflow} does not exist`);
    assert.match(w.label, /^[a-z0-9-]+-failure$/);
    assert.ok(w.title.length > 8 && w.what.length > 8, w.workflow);
  }
  for (const [f, why] of Object.entries(EXEMPT)) assert.ok(why.length > 10, `${f} is exempt without a reason`);
});

test("C: where a workflow's own failure issue already has a label, the cancelled report uses the SAME label", () => {
  for (const w of WATCHED) {
    const t = text(w.workflow);
    const own = [...t.matchAll(/labels: \[?"([a-z0-9-]+)"/g)].map((m) => m[1]).filter((l) => l !== "verify-failing-streak");
    const lit = [...t.matchAll(/const LABEL = "([a-z0-9-]+)"/g)].map((m) => m[1]);
    for (const l of [...own, ...lit]) assert.equal(l, w.label, `${w.workflow} opens its own issues with label ${l}, WATCHED says ${w.label}`);
  }
});

test("C: no watched workflow cancels runs by design (cancel-in-progress: true would turn every overlap into a report)", () => {
  for (const w of WATCHED) assert.doesNotMatch(text(w.workflow), /cancel-in-progress:\s*true/, `${w.workflow} cancels in-progress runs on purpose; reporting those would be noise`);
});

/* Item D: volume. A stateful fake of the issue tracker: posted comments are visible to the next pass. */
const NOW0 = Date.parse("2026-12-21T00:07:00Z");
function world() {
  const w = { now: NOW0, cancelled: {}, issues: [], comments: {}, posts: [], jobs: {}, n: 100 };
  const labelOf = (i) => i.labels[0];
  w.gh = ([path]) => {
    let m;
    if ((m = path.match(/workflows\/([\w.-]+)\/runs\?status=cancelled/))) return { workflow_runs: w.cancelled[m[1]] ?? [] };
    if ((m = path.match(/issues\?state=(open|closed)&labels=([\w-]+)/))) {
      const all = w.issues.filter((i) => labelOf(i) === m[2] && (m[1] === "open") === (i.state === "open"));
      const pg = path.match(/per_page=(\d+)&page=(\d+)/); return all.slice((pg[2] - 1) * pg[1], pg[2] * pg[1]);
    }
    if ((m = path.match(/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)/))) return (w.comments[m[1]] ?? []).slice((m[3] - 1) * m[2], m[3] * m[2]);
    if ((m = path.match(/actions\/runs\/(\d+)\/jobs/))) return { total_count: w.jobs[m[1]] ?? 0 };
    throw new Error("unexpected " + path);
  };
  w.post = (p, f) => {
    const wf = (Object.entries(w.cancelled).find(([, rs]) => rs.some((r) => f.body.includes(marker(r.id)))) ?? ["?"])[0];
    w.posts.push({ p, wf, at: w.now });
    let m;
    if (/\/issues$/.test(p)) { const n = w.n++; w.issues.push({ number: n, state: "open", labels: f.labels, body: f.body, created_at: new Date(w.now).toISOString() }); w.comments[n] = []; }
    else if ((m = p.match(/issues\/(\d+)\/comments$/))) w.comments[m[1]].push({ body: f.body, created_at: new Date(w.now).toISOString() });
  };
  w.tick = () => main({ repo: "o/r", now: w.now, gh: w.gh, post: w.post, reopen: () => { throw new Error("no"); }, log: () => {} });
  w.cancel = (file, id, ageH = 0, jobs = 0) => { (w.cancelled[file] ??= []).push({ id, conclusion: "cancelled", created_at: new Date(w.now - ageH * 3600_000).toISOString(), event: "workflow_dispatch", html_url: `https://x/runs/${id}` }); w.jobs[id] = jobs; };
  return w;
}

test("D: 24 hourly ticks per workflow with ONE cancelled run: exactly 1 post, one issue with the right label, nothing repeated", async () => {
  const rows = [];
  for (const wf of WATCHED) {
    const w = world(); let id = 1;
    for (let h = 0; h < 24; h++) {
      w.now = NOW0 + h * 3600_000;
      if (h === 3) w.cancel(wf.workflow, id++, 0.5, h % 2);
      await w.tick();
    }
    rows.push(`${wf.workflow.padEnd(24)} posts=${w.posts.length} issues=${w.issues.length}`);
    assert.equal(w.posts.length, 1, `${wf.workflow}: ${w.posts.length} posts`);
    assert.equal(w.issues.length, 1);
    assert.deepEqual(w.issues[0].labels, [wf.label]);
  }
  console.log(`  [24-tick sim, one cancelled run at tick 3]\n    ${rows.join("\n    ")}`);
});

test("D: a storm of 40 cancelled runs on one workflow in one pass = ONE comment; the next 23 ticks add nothing", async () => {
  const w = world(); w.issues.push({ number: 7, state: "open", labels: ["archive-failure"], body: "", created_at: new Date(NOW0 - 9e8).toISOString() }); w.comments[7] = [];
  for (let i = 0; i < 40; i++) w.cancel("archive.yml", 500 + i, 1 + i * 0.5);
  w.cancelled["archive.yml"] = w.cancelled["archive.yml"].filter((r) => Date.parse(r.created_at) >= NOW0 - LOOKBACK_HOURS * 3600_000);
  const nFresh = w.cancelled["archive.yml"].length;
  for (let h = 0; h < 24; h++) { w.now = NOW0 + h * 3600_000; await w.tick(); }
  console.log(`  [storm] ${nFresh} runs inside the window -> ${w.posts.length} comment(s)`);
  assert.equal(w.posts.length, 1);
  for (const r of w.cancelled["archive.yml"]) assert.ok(w.comments[7][0].body.includes(marker(r.id)), "every run id is recorded so none is reported again");
});

test("D: a run cancelled EVERY hour for 48 h -> at most DAILY_CAP comments in any rolling 24 h, none lost (held runs go out in one comment)", async () => {
  const w = world(); let id = 1;
  const perDay = [];
  for (let h = 0; h < 48; h++) {
    w.now = NOW0 + h * 3600_000;
    w.cancel("blend.yml", id++, 0.3);
    await w.tick();
  }
  const stamps = w.posts.map((x) => x.at);
  for (let h = 0; h < 48; h++) { const t = NOW0 + h * 3600_000; perDay.push(stamps.filter((s) => s > t - 24 * 3600_000 && s <= t).length); }
  console.log(`  [hourly cancels, 48 h] posts=${w.posts.length}, max in any rolling 24 h=${Math.max(...perDay)} (cap ${DAILY_CAP}), issues=${w.issues.length}`);
  assert.ok(Math.max(...perDay) <= DAILY_CAP, `rolling-24h posts: ${perDay}`);
  assert.equal(w.issues.length, 1);
  // every run still inside the look-back window at the end is recorded or held (held ones are shown as a warning, never silently dropped)
  // runs still held at hour 47 are all younger than the look-back window, so each is released (as one comment) when the cap frees; none ages out unreported
  const pending = () => w.cancelled["blend.yml"].filter((r) => Date.parse(r.created_at) >= w.now - LOOKBACK_HOURS * 3600_000 && !(Object.values(w.comments).flat().map((c) => c.body).join("\n") + w.issues.map((i) => i.body).join("\n")).includes(marker(r.id)));
  const held = pending();
  console.log(`  [hourly cancels] still held at hour 47: ${held.length} runs, oldest ${((w.now - Date.parse(held[0].created_at)) / 3600_000).toFixed(1)} h old`);
  assert.ok(held.every((r) => w.now - Date.parse(r.created_at) < (LOOKBACK_HOURS - 1) * 3600_000));
  for (let h = 48; h < 56; h++) { w.now = NOW0 + h * 3600_000; await w.tick(); }
  assert.equal(pending().length, 0, "after the cap frees, everything held was reported");
});

test("D: at most MAX_INDIVIDUAL individual comments per workflow per pass, even across all workflows at once: comments <= watched * MAX_INDIVIDUAL", async () => {
  const w = world(); let id = 1;
  for (const wf of WATCHED) for (let k = 0; k < MAX_INDIVIDUAL; k++) w.cancel(wf.workflow, id++, 1 + k);
  await w.tick();
  console.log(`  [every workflow has ${MAX_INDIVIDUAL} cancelled runs] comments/issues created in one pass: ${w.posts.length}`);
  assert.ok(w.posts.length <= WATCHED.length * MAX_INDIVIDUAL);
  const before = w.posts.length;
  for (let h = 1; h < 24; h++) { w.now = NOW0 + h * 3600_000; await w.tick(); }
  assert.equal(w.posts.length, before, "nothing repeats on the next 23 ticks");
});
