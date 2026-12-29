import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { parse } from "yaml";
import { SCHEDULE } from "../workers/scheduler/index.js";
import { EXEMPT, FILE_SOURCES, JOBS, MANIFEST_SOURCES, PUBLIC_FILES, R2_CHECKS, STATES, UNWATCHED_SOURCES } from "../scripts/ops/health-registry.mjs";
import { CANNOT, alert, checkJobs, checkPublic, checkR2, expectedStations, judgeFile, judgeFiles, judgeJob, judgeManifest, judgeObject, judgeState, marker } from "../scripts/ops/health-check.mjs";

const at = (rel) => new URL(`../${rel}`, import.meta.url);
const read = (rel) => readFileSync(at(rel), "utf8");
const files = readdirSync(at(".github/workflows/")).filter((f) => f.endsWith(".yml"));
const NOW = Date.parse("2026-12-27T16:00:00Z");
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();

/* ---------------- coverage: nothing scheduled may be missing from the registry */
function mustBeListed() {
  const need = new Set(SCHEDULE.map((s) => s.file));
  for (const f of files) {
    const text = read(`.github/workflows/${f}`), y = parse(text), on = y.on ?? y[true];
    if (on?.schedule?.length) need.add(f);
    // started by another workflow
    for (const m of text.matchAll(/gh workflow run ([\w.-]+\.yml)|actions\/workflows\/([\w.-]+\.yml)\/dispatches|uses: \.\/\.github\/workflows\/([\w.-]+\.yml)/g)) need.add(m[1] ?? m[2] ?? m[3]);
  }
  return [...need].sort();
}

test("every scheduled or workflow-started workflow is in the health registry, or exempt with a reason", () => {
  const listed = new Set([...JOBS.map((j) => j.file), ...Object.keys(EXEMPT)]);
  assert.deepEqual(mustBeListed().filter((f) => !listed.has(f)), [], "add these to JOBS in scripts/ops/health-registry.mjs (or EXEMPT with a reason)");
  for (const f of listed) assert.ok(files.includes(f), `${f} is in the registry but does not exist`);
  for (const [f, why] of Object.entries(EXEMPT)) assert.ok(why.length > 10, `${f} needs a reason`);
  assert.equal(new Set(JOBS.map((j) => j.file)).size, JOBS.length);
});

test("every collector's source is watched in R2, or named with a reason", () => {
  const found = new Set([...read("scripts/archive/collect.js").matchAll(/await run\("([a-z0-9-]+)"/g)].map((m) => m[1]));
  found.add("snow-forecast");
  for (const f of readdirSync(at("scripts/archive/"))) {
    if (/^test_|probe/.test(f) || !/\.(py|js)$/.test(f)) continue;
    for (const m of read(`scripts/archive/${f}`).matchAll(/(?:^(?:export const )?SOURCE = |\bsource=)"([a-z0-9-]+)"/gm)) found.add(m[1]);
  }
  const watched = new Set([...MANIFEST_SOURCES, ...FILE_SOURCES].map((s) => s.source));
  assert.ok(found.size > 20, `the scan found only ${[...found]}`);
  assert.deepEqual([...found].filter((s) => !watched.has(s) && !UNWATCHED_SOURCES[s]), []);
});

test("ids are unique, every public file exists, every entry has an owner agent", () => {
  const ids = [...R2_CHECKS, ...PUBLIC_FILES].map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of PUBLIC_FILES) assert.ok(JSON.parse(read(s.file)), s.file);
  for (const s of [...JOBS, ...R2_CHECKS, ...PUBLIC_FILES]) assert.ok(read(`.claude/agents/${s.owner}.md`), s.owner);
  const stations = STATES.find((s) => s.expected);
  assert.ok(expectedStations(stations.expected, read).length > 100);
});

/* ---------------- judgements */
const run = (h, conclusion) => ({ created_at: ago(h), conclusion, html_url: `https://x/${h}` });
const job = { file: "wind-obs.yml", owner: "data-engineer", maxAgeH: 3, failLimit: 3 };

test("jobs: the 12-26 wind-obs outage is red; unknown and waiting are never ok", () => {
  const failing = [...Array.from({ length: 18 }, (_, i) => run(i, "failure")), run(19, "success")];
  const r = judgeJob(job, { state: "active", runs: failing }, NOW);
  assert.equal(r.status, "red");
  assert.match(r.msg, /last 18 finished run\(s\) failed/);
  assert.match(r.msg, /19\.0 h ago/);
  assert.equal(judgeJob(job, { state: "active", runs: [run(1, "success")] }, NOW).status, "ok");
  assert.equal(judgeJob(job, { state: "active", runs: [run(0.1, null), run(1, "cancelled"), run(9, "success")] }, NOW).status, "red");
  assert.equal(judgeJob(job, { state: "active", runs: [] }, NOW).status, "red");
  assert.equal(judgeJob(job, { state: "disabled_manually", runs: [] }, NOW).status, "off");
  assert.equal(judgeJob(job, { state: "disabled_inactivity", runs: [run(1, "success")] }, NOW).status, "red");
  assert.equal(judgeJob({ ...job, notBefore: ago(-48) }, { state: "active", runs: [] }, NOW).status, "waiting");
  const cannot = checkJobs({ repo: "o/r", now: NOW, jobs: [job], gh: () => { throw new Error("502"); } });
  assert.equal(cannot[0].status, "unknown");
});

test("public files: old, short or unreadable is red", () => {
  const spec = { id: "f", file: "public/x.json", owner: "ops", maxAgeH: 6, minResorts: 0.97 };
  const good = { generatedAt: ago(1), resorts: Array(70).fill(0) };
  assert.equal(judgeFile(spec, good, { now: NOW, appResorts: 70 }).status, "ok");
  assert.equal(judgeFile(spec, { ...good, generatedAt: ago(7) }, { now: NOW, appResorts: 70 }).status, "red");
  assert.equal(judgeFile(spec, { ...good, resorts: Array(60).fill(0) }, { now: NOW, appResorts: 70 }).status, "red");
  assert.equal(judgeFile(spec, {}, { now: NOW, appResorts: 70 }).status, "red");
  assert.equal(checkPublic({ now: NOW, specs: [spec], appResorts: 70, read: () => "<html>" })[0].status, "red");
});

const manifest = (h, o = {}) => ({ runId: `r-${h}`, fetchedAt: ago(h), sources: { snotel: { ok: true, rows: 1000, ...o } } });
const snotel = { id: "source-snotel", source: "snotel", owner: "data-engineer", maxAgeH: 18, minRatio: 0.5, counts: ["rows"] };

test("manifests: stale, empty, failed or shrunken data is red even when runs are green", () => {
  const past = [13, 25, 37, 49].map((h) => manifest(h));
  assert.equal(judgeManifest(snotel, [manifest(1), ...past], NOW).status, "ok");
  assert.equal(judgeManifest(snotel, [manifest(1, { rows: 100 }), ...past], NOW).status, "red");
  assert.equal(judgeManifest(snotel, [manifest(19), manifest(1, { ok: false, rows: 0 }), ...past.slice(1)], NOW).status, "red");
  assert.equal(judgeManifest(snotel, [manifest(1, { rows: 0 })], NOW).status, "red");
  assert.equal(judgeManifest(snotel, [manifest(1)], NOW).status, "unknown", "no history to compare with");
  assert.equal(judgeManifest(snotel, [], NOW).status, "unknown");
  const paid = judgeManifest({ ...snotel, paid: true }, [manifest(1, { rows: 123 }), ...past], NOW);
  assert.equal(paid.status, "red");
  assert.doesNotMatch(paid.msg, /123|1000/, "paid counts stay out of public text");
});

const arch = { id: "source-nbm", source: "nbm", owner: "data-engineer", maxAgeH: 14, maxCycleAgeH: 20, windowH: 24, minRatio: 0.4 };
const file = (h, size = 100, cycleH = h) => ({ key: `archive/source=nbm/month=2026-12/${new Date(NOW - cycleH * 3600_000).toISOString().slice(0, 16).replace(":", "")}Z-nbm-1.parquet`, size, modified: ago(h) });
const week = Array.from({ length: 30 }, (_, i) => file(2 + i * 6));

test("archive files: nothing new, an old model run, or a collapsed volume is red; no history is unknown", () => {
  assert.equal(judgeFiles(arch, week, NOW).status, "ok");
  assert.equal(judgeFiles(arch, week.filter((_, i) => i > 3), NOW).status, "red");
  assert.equal(judgeFiles(arch, [...week.slice(4), file(1, 100, 60)], NOW).status, "red");
  assert.match(judgeFiles(arch, [file(1, 5), ...week.slice(4)], NOW).msg, /usual volume/);
  assert.equal(judgeFiles(arch, [file(1)], NOW).status, "unknown");
  assert.equal(judgeFiles(arch, [], NOW).status, "red");
});

test("a new file source waits instead of alarming: no files before notBefore, short history before historyFrom", async () => {
  const { FILE_SOURCES } = await import("../scripts/ops/health-registry.mjs");
  const gem = FILE_SOURCES.filter((s) => s.id.startsWith("source-open-meteo-gem_"));
  assert.equal(gem.length, 3);
  for (const spec of gem) {
    assert.equal(judgeFiles(spec, [], Date.parse("2026-12-28T00:00:00Z")).status, "waiting");
    assert.equal(judgeFiles(spec, [], Date.parse("2026-12-30T00:00:00Z")).status, "red");
    const one = (now) => [{ key: `x/${new Date(now - 3600e3).toISOString().slice(0, 13)}00Z-a.parquet`, size: 10, modified: new Date(now - 3600e3).toISOString() }];
    const early = Date.parse("2026-12-30T12:00:00Z"), late = Date.parse(spec.historyFrom) + 3600e3;
    assert.equal(judgeFiles(spec, one(early), early).status, "waiting");
    assert.equal(judgeFiles(spec, one(late), late).status, "unknown");
  }
});

test("per-resort and per-station state: one behind resort is red; missing expected stations count", () => {
  const spec = { id: "s", key: "k", field: "eccc", owner: "data-engineer", maxAgeH: 6, maxStaleShare: 0 };
  assert.equal(judgeState(spec, { eccc: { a: ago(1), b: ago(2) } }, NOW).status, "ok");
  assert.match(judgeState(spec, { eccc: { a: ago(1), b: ago(30) } }, NOW).msg, /1 of 2 .* b /);
  assert.equal(judgeState(spec, { eccc: { a: ago(1) } }, NOW, ["a", "gone"]).status, "red");
  assert.equal(judgeState(spec, {}, NOW).status, "red");
});

test("wind-world-stations: Météo-France (mf:) gets 36 h, every other station stays 24 h (Brian, 2026-12-28)", () => {
  const spec = STATES.find((s) => s.id === "wind-world-stations");
  assert.equal(spec.maxAgeH, 24);
  assert.deepEqual(spec.maxAgeByPrefix, { "mf:": 36 });
  assert.equal(spec.maxStaleShare, 0.1);
  const ids = expectedStations(spec.expected, read);
  const mf = ids.filter((id) => id.startsWith("mf:"));
  assert.equal(mf.length, 29);
  const check = (when, mfEnd, over = {}) => {
    const now = Date.parse(when), fresh = new Date(now - 6 * 3600_000).toISOString();
    return judgeState(spec, { stations: { ...Object.fromEntries(ids.map((id) => [id, mf.includes(id) ? mfEnd : fresh])), ...over } }, now, ids);
  };
  // issue #73: yesterday's file, checked before and as the once-a-day pull runs (at most ~29 h old)
  for (const when of ["2026-12-28T04:07Z", "2026-12-28T08:07Z"]) assert.equal(check(when, "2026-12-27T03:00Z").msg, "0 of " + ids.length + " behind (allowed)", when);
  // exactly 36 h is not behind; a missed publication turns red
  assert.equal(check("2026-12-28T15:00Z", "2026-12-27T03:00Z").msg, "0 of " + ids.length + " behind (allowed)");
  const red = check("2026-12-28T16:07Z", "2026-12-27T03:00Z");
  assert.equal(red.status, "red");
  assert.match(red.msg, /^29 of \d+ more than 24 h; mf: 36 h behind: mf:/);
  // other networks keep 24 h
  const others = ids.filter((id) => !mf.includes(id));
  const day = (h) => Object.fromEntries(others.map((id) => [id, new Date(Date.parse("2026-12-28T08:07Z") - h * 3600_000).toISOString()]));
  assert.equal(check("2026-12-28T08:07Z", "2026-12-27T03:00Z", day(25)).status, "red");
  assert.equal(check("2026-12-28T08:07Z", "2026-12-27T03:00Z", day(23)).status, "ok");
});

test("R2 absent or unreadable is unknown for every data check, never ok", () => {
  assert.ok(checkR2({ r2: null, now: NOW }).every((i) => i.status === "unknown"));
  const boom = () => { throw new Error("AccessDenied https://secret.endpoint"); };
  const items = checkR2({ r2: { list: boom, getJson: boom, manifests: boom }, now: NOW });
  assert.equal(items.length, R2_CHECKS.length);
  assert.ok(items.every((i) => i.status === "unknown" && !i.msg.includes("secret")));
});

test("a time that is unreadable or in the future is never ok, in any check", () => {
  const spec = { id: "f", file: "public/x.json", owner: "ops", maxAgeH: 6 };
  for (const bad of ["nonsense", null, undefined, ago(-48)]) {
    assert.equal(judgeFile(spec, { generatedAt: bad }, { now: NOW, appResorts: 0 }).status, "red", `file ${bad}`);
    assert.equal(judgeJob(job, { state: "active", runs: [{ created_at: bad, conclusion: "success", html_url: "u" }] }, NOW).status, "red", `job ${bad}`);
    const past = [13, 25, 37, 49].map((h) => manifest(h));
    assert.equal(judgeManifest(snotel, [{ ...manifest(1), fetchedAt: bad }, ...past], NOW).status, "red", `manifest ${bad}`);
    assert.equal(judgeFiles(arch, [...week, { ...file(1), modified: bad }], NOW).status, "red", `archive file ${bad}`);
    const obj = { id: "o", prefix: "p", owner: "ops", maxAgeH: 6 };
    assert.equal(judgeObject(obj, [{ modified: bad }, { modified: ago(1) }], NOW).status, "red", `object ${bad}`);
    const state = { id: "s", key: "k", field: "eccc", owner: "ops", maxAgeH: 6, maxStaleShare: 0 };
    assert.equal(judgeState(state, { eccc: { a: bad } }, NOW).status, "red", `state ${bad}`);
  }
  assert.equal(judgeFiles(arch, [...week, file(1, 100, -48)], NOW).status, "red", "a model cycle in the future");
  assert.equal(judgeFile(spec, { generatedAt: ago(-0.5) }, { now: NOW, appResorts: 0 }).status, "ok", "small clock skew is fine");
});

/* ---------------- alerts */
function tracker() {
  const t = { issues: [], n: 1, now: NOW };
  t.gh = ([path]) => {
    const c = path.match(/issues\/(\d+)\/comments/);
    if (c) return t.issues[c[1] - 1].comments;
    return t.issues.filter((i) => i.state === "open");
  };
  t.post = (path, fields) => {
    const c = path.match(/issues\/(\d+)\/comments/);
    if (c) t.issues[c[1] - 1].comments.push({ body: fields.body, created_at: new Date(t.now).toISOString() });
    else t.issues.push({ number: t.n++, state: "open", comments: [], created_at: new Date(t.now).toISOString(), ...fields });
  };
  t.close = (path) => { t.issues[path.split("/").pop() - 1].state = "closed"; };
  t.tick = (items, h = 0) => { t.now = NOW + h * 3600_000; return alert(items, { repo: "o/r", runUrl: "u", now: t.now, gh: t.gh, post: t.post, close: t.close, log: () => {} }); };
  return t;
}
const it = (id, status) => ({ id, status, owner: "ops", msg: "m" });

test("alerts: one issue per broken item, daily reminder, closed on recovery, a NEW issue next time", () => {
  const t = tracker();
  for (let h = 0; h < 25; h++) t.tick([it("a", "red"), it("b", "red"), it("c", "ok")], h);
  assert.equal(t.issues.length, 2);
  assert.deepEqual(t.issues[0].assignees, ["o"]);
  assert.equal(t.issues[0].comments.length, 1, "one reminder in 25 h");
  t.tick([it("a", "ok"), it("b", "unknown")], 26);
  assert.equal(t.issues[0].state, "closed");
  assert.equal(t.issues[1].state, "open", "unknown is not a recovery");
  assert.ok(t.issues[2].body.includes(marker(CANNOT)));
  t.tick([it("a", "red"), it("b", "ok")], 27);
  assert.equal(t.issues[1].state, "closed");
  assert.equal(t.issues[2].state, "closed");
  assert.equal(t.issues.length, 4);
  assert.ok(t.issues[3].body.includes(marker("a")));
});

test("alerts: a post that fails is reported, and the others still go out", () => {
  const t = tracker(), post = t.post;
  t.post = (p, f) => { if (f.title === "BROKEN: a") throw new Error("403"); post(p, f); };
  const errors = t.tick([it("a", "red"), it("b", "red")]);
  assert.equal(errors.length, 1);
  assert.equal(t.issues.length, 1);
});

test("health.yml: Worker hourly (so the watchdog's stall check covers it) plus its own cron, with the R2 secrets", () => {
  assert.ok(SCHEDULE.some((s) => s.file === "health.yml" && s.every === 1));
  const y = parse(read(".github/workflows/health.yml"));
  assert.ok((y.on ?? y[true]).schedule.length);
  const step = y.jobs.check.steps.find((s) => s.run?.includes("health-check.mjs"));
  for (const k of ["R2_BUCKET", "R2_ACCOUNT_ID", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "GH_TOKEN"]) assert.ok(step.env[k], k);
  assert.equal(y.jobs.check["continue-on-error"], undefined);
});
