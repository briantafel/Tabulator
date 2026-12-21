/* scripts/ops/gated-commit.sh against a LOCAL bare git repo: no network, no GitHub. A pre-push hook in the producer's clone
 * plays "another run pushes a newer file while we are pushing", and a failing pre-push hook plays a push that cannot get through. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../../scripts/ops/publish-gate.mjs";

const SCRIPT = new URL("../../scripts/ops/gated-commit.sh", import.meta.url).pathname;
const H = 3600_000;
const iso = (hAgo) => new Date(Date.now() - hAgo * H).toISOString();
const IDS = Array.from({ length: 57 }, (_, i) => `r${i}`);
const temps = (n, gen) => JSON.stringify({ generatedAt: gen, version: "t", resorts: Object.fromEntries(IDS.slice(0, n).map((i) => [i, { days: [] }])) });
const GENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const clean = () => { const e = { ...process.env, ...GENV }; for (const k of Object.keys(e)) if ((k.startsWith("GIT_") && !(k in GENV)) || k.startsWith("GITHUB_")) delete e[k]; return e; };
const sh = (cmd, args, cwd, env = {}) => spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...clean(), ...env } });
const git = (cwd, ...args) => { const r = sh("git", args, cwd); assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`); return r.stdout; };

/* Settings the real files do not have: every artifact enforcing, temps fail-open, and a copy of temps that fails closed. */
function settings(root, { flags = { "ops.publishGate": "on" } } = {}) {
  const all = loadConfig();
  const arts = Object.fromEntries(Object.entries(all.artifacts).map(([k, v]) => [k, { ...v, mode: "enforce" }]));
  arts["temps-closed"] = { ...arts.temps, failMode: "closed" };
  const cfg = join(root, "gate-config.json"); writeFileSync(cfg, JSON.stringify({ ...all, artifacts: arts }));
  const resorts = join(root, "resorts.json"); writeFileSync(resorts, JSON.stringify({ resorts: IDS.map((id) => ({ id })) }));
  return { cfg, resorts, flags };
}

function world({ flags } = {}) {
  const root = mkdtempSync(join(tmpdir(), "gated-"));
  const cfg = settings(root, { flags });
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const clone = (name) => { git(root, "clone", "-q", origin, name); git(join(root, name), "config", "user.name", "t"); git(join(root, name), "config", "user.email", "t@t"); return join(root, name); };
  const seed = clone("seed");
  mkdirSync(join(seed, "public"), { recursive: true });
  writeFileSync(join(seed, "public/flags.json"), JSON.stringify(cfg.flags));
  writeFileSync(join(seed, "public/temps.json"), temps(57, iso(6)));
  writeFileSync(join(seed, "public/history.json"), JSON.stringify({ n: 1 }));
  git(seed, "add", "."); git(seed, "commit", "-q", "-m", "seed"); git(seed, "push", "-q", "origin", "HEAD:main");
  const work = clone("work"), other = clone("other");
  const reports = join(root, "reports"), summary = join(root, "summary.md"); writeFileSync(summary, "");
  const env = { GATE_CONFIG: cfg.cfg, GATE_RESORTS: cfg.resorts, GATE_REPORT_DIR: reports, GATE_PUSH_SLEEP: "0", GITHUB_STEP_SUMMARY: summary };
  const run = (args, extra = {}) => sh("bash", [SCRIPT, ...args], work, { ...env, ...extra });
  const originFile = (p) => git(root, "--git-dir", origin, "show", `main:${p}`);
  const originLog = () => git(root, "--git-dir", origin, "log", "--format=%s", "main").trim().split("\n");
  return { root, origin, work, other, reports, summary, run, originFile, originLog, env };
}

test("a good build is gated, committed and pushed; the step summary has the table; the report is public-safe", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1)));
  writeFileSync(join(w.work, "public/history.json"), JSON.stringify({ n: 2 }));
  const r = w.run(["-m", "temps: new run", "temps=public/temps.json", "public/history.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::notice::pushed \(try 1\)/);
  assert.equal(JSON.parse(w.originFile("public/history.json")).n, 2);
  assert.equal(JSON.parse(w.originFile("public/temps.json")).generatedAt > iso(2), true);
  assert.equal(w.originLog()[0], "temps: new run");
  const rep = JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8"));
  assert.equal(rep.decision, "publish");
  assert.equal(rep.mode, "enforce");
  assert.match(readFileSync(w.summary, "utf8"), /### Publish gate[\s\S]*\| temps \| enforce \| publish \|/);
});

test("a partial file is HELD: origin's copy stays, the other files still go, ::error names it, the report says hold", () => {
  const w = world();
  const live = w.originFile("public/temps.json");
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  writeFileSync(join(w.work, "public/history.json"), JSON.stringify({ n: 2 }));
  const r = w.run(["-m", "temps: partial", "temps=public/temps.json", "public/history.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::publish gate HELD temps/);
  assert.equal(w.originFile("public/temps.json"), live, "the live temps.json is untouched");
  assert.equal(readFileSync(join(w.work, "public/temps.json"), "utf8"), live, "and restored in the working tree");
  assert.equal(JSON.parse(w.originFile("public/history.json")).n, 2, "the ungated file went through");
  const rep = JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8"));
  assert.equal(rep.decision, "hold");
  assert.equal(rep.alert, "hold");
});

test("held and nothing else changed: nothing is committed or pushed", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  const before = w.originLog().length;
  const r = w.run(["-m", "temps: partial", "temps=public/temps.json"]);
  assert.equal(r.status, 4, "gate-3 contract: held, nothing pushed");
  assert.match(r.stdout, /nothing to commit/);
  assert.equal(w.originLog().length, before);
});

test("switch off (or missing flags.json entry): today's behaviour, no gate, no report, the partial file ships", () => {
  const w = world({ flags: {} });
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  const r = w.run(["-m", "temps: partial", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(Object.keys(JSON.parse(w.originFile("public/temps.json")).resorts).length, 40);
  assert.equal(existsSync(join(w.reports, "temps.json")), false);
});

test("preview: everything is dry. The partial file ships, with a would-hold report and a warning", () => {
  const w = world({ flags: { "ops.publishGate": "preview" } });
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  const r = w.run(["-m", "temps: partial", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /::warning::publish gate \[temps\] dry run: would have held/);
  assert.equal(Object.keys(JSON.parse(w.originFile("public/temps.json")).resorts).length, 40);
  const rep = JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8"));
  assert.equal(rep.mode, "dry");
  assert.equal(rep.wouldHold, true);
});

/* A hook that, on the first push only, makes `other` push a NEWER temps.json to origin before ours arrives. */
function newerPushHook(w, gen) {
  const script = join(w.root, "other-push.sh");
  writeFileSync(script, `#!/bin/sh\nset -e\ncd "${w.other}"\ngit pull -q origin main\nprintf '%s' '${temps(57, gen)}' > public/temps.json\ngit add public/temps.json\ngit commit -q -m "newer temps from another run"\ngit push -q origin HEAD:main\n`);
  const hook = join(w.work, ".git/hooks/pre-push"), mark = join(w.root, "hook-ran");
  writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${mark}" ]; then touch "${mark}"; env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE sh "${script}" || exit 1; fi\nexit 0\n`);
  chmodSync(hook, 0o755);
}

test("OLDER OVERWRITES NEWER: another run pushes a newer temps.json while we push; the gate keeps the newer one and drops ours", () => {
  const w = world();
  const newer = iso(0.2);
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1))); // ours: valid vs live (6 h old), but older than what lands next
  newerPushHook(w, newer);
  const r = w.run(["-m", "temps: ours", "temps=public/temps.json"]);
  assert.equal(r.status, 3, r.stdout + r.stderr); // gate-3 contract: nothing pushed
  assert.match(r.stdout, /push rejected or failed \(try 1 of 3\)/);
  assert.match(r.stdout, /public\/temps\.json on origin\/main \([0-9a-f]{8}\) is newer than the build in this run; keeping the newer file/);
  assert.equal(JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8")).events.map((e) => e.kind).join(), "keep-newer", "the event is in the report");
  assert.equal(JSON.parse(w.originFile("public/temps.json")).generatedAt, newer, "origin keeps the newer file");
  assert.ok(!w.originLog().includes("temps: ours"), "our older commit never reached main");
  assert.match(r.stdout, /nothing to push/);
});

test("the same race with the switch OFF: keep-newer still runs for a named file (gate-3, D6; gate-2 let the older build win)", () => {
  const w = world({ flags: {} });
  const newer = iso(0.2), ours = iso(1);
  writeFileSync(join(w.work, "public/temps.json"), temps(57, ours));
  newerPushHook(w, newer);
  const r = w.run(["-m", "temps: ours", "temps=public/temps.json"]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(JSON.parse(w.originFile("public/temps.json")).generatedAt, newer, "origin keeps the newer file");
  assert.equal(existsSync(join(w.reports, "temps.json")), false, "still no gate report with the switch off");
});

test("a race on a different file just rebases and pushes; our newer gated file goes through", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1)));
  const script = join(w.root, "other-push.sh");
  writeFileSync(script, `#!/bin/sh\nset -e\ncd "${w.other}"\ngit pull -q origin main\necho '{"n":99}' > public/history.json\ngit add .\ngit commit -q -m "history from elsewhere"\ngit push -q origin HEAD:main\n`);
  const hook = join(w.work, ".git/hooks/pre-push"), mark = join(w.root, "hook-ran");
  writeFileSync(hook, `#!/bin/sh\nif [ ! -f "${mark}" ]; then touch "${mark}"; env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE sh "${script}" || exit 1; fi\nexit 0\n`);
  chmodSync(hook, 0o755);
  const r = w.run(["-m", "temps: ours", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /pushed \(try 2\)/);
  assert.equal(JSON.parse(w.originFile("public/history.json")).n, 99);
  assert.equal(w.originLog()[0], "temps: ours");
});

test("a push that can never succeed: exit 1, ::error, three tries, nothing reaches origin", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1)));
  const hook = join(w.work, ".git/hooks/pre-push");
  writeFileSync(hook, "#!/bin/sh\necho 'simulated push failure' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const before = w.originLog();
  const r = w.run(["-m", "temps: ours", "temps=public/temps.json"]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /::error::push failed 3 times/);
  assert.equal((r.stdout.match(/push rejected or failed \(try \d of 3\)/g) ?? []).length, 3);
  assert.deepEqual(w.originLog(), before);
  assert.match(readFileSync(w.summary, "utf8"), /Publish gate/, "the summary is still written on a failure");
});

test("the gate itself crashing: a fail-open artifact publishes with ::error and a RED run (exit 2); a fail-closed one is held, red", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1)));
  // compare cannot read its resort list (plan can): exit 3, no report from compare
  const open = w.run(["-m", "temps: ours", "temps=public/temps.json"], { GATE_RESORTS: join(w.root, "no-such-file.json") });
  assert.equal(open.status, 2, open.stdout + open.stderr);
  const openLog = open.stdout + open.stderr;
  assert.match(openLog, /::error::publish gate failed to run/);
  assert.match(openLog, /::error::publish gate failed \(no report\).*fails open/);
  assert.match(openLog, /this run must end red/);
  assert.equal(JSON.parse(w.originFile("public/temps.json")).generatedAt > iso(2), true, "published");
  const rep = JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8"));
  assert.equal(rep.gateFailed, true, "the verdict step leaves a report saying the gate failed");
  assert.equal(rep.alert, "broken");

  const c = world();
  writeFileSync(join(c.work, "public/temps.json"), temps(57, iso(1)));
  const live = c.originFile("public/temps.json");
  const closed = c.run(["-m", "temps: ours", "temps-closed=public/temps.json"], { GATE_RESORTS: join(c.root, "no-such-file.json") });
  assert.equal(closed.status, 2, closed.stdout + closed.stderr);
  assert.match(closed.stdout + closed.stderr, /::error::publish gate failed \(no report\).*held/);
  assert.equal(c.originFile("public/temps.json"), live, "held");
});

test("a broken gate config: the safest default. Fail-open files publish without a gate, model parameters are held, the run is red", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  writeFileSync(join(w.work, "public/temp-model.json"), JSON.stringify({ version: "x", weights: { 1: { a: null } } }));
  writeFileSync(join(w.root, "broken.json"), "{nope");
  const r = w.run(["-m", "temps: ours", "temps=public/temps.json", "params-temps=public/temp-model.json"], { GATE_CONFIG: join(w.root, "broken.json") });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /::error::publish gate settings could not be read/);
  assert.match(r.stdout, /cannot judge 'params-temps' \(public\/temp-model\.json\) and it fails closed: HELD/);
  assert.match(r.stdout, /cannot judge 'temps' \(public\/temps\.json\): published WITHOUT a gate/);
  assert.equal(Object.keys(JSON.parse(w.originFile("public/temps.json")).resorts).length, 40);
  assert.throws(() => w.originFile("public/temp-model.json"), "the parameter file did not reach origin");
});

test("--gate-only: reports are written, nothing is restored, committed or pushed (a dry_run dispatch)", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(40, iso(1)));
  const before = w.originLog();
  const r = w.run(["--gate-only", "temps=public/temps.json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(readFileSync(join(w.reports, "temps.json"), "utf8")).decision, "hold");
  assert.equal(Object.keys(JSON.parse(readFileSync(join(w.work, "public/temps.json"), "utf8")).resorts).length, 40, "working file untouched");
  assert.deepEqual(w.originLog(), before);
  assert.equal(git(w.work, "status", "--porcelain").includes("temps.json"), true, "still uncommitted");
});

test("usage errors are loud: no message, no files", () => {
  const w = world();
  assert.equal(w.run(["temps=public/temps.json"]).status, 1);
  assert.match(w.run(["-m", "x"]).stdout, /::error::gated-commit\.sh needs at least one file/);
});

test("the reports folder holds only counts and times (no resort contents)", () => {
  const w = world();
  writeFileSync(join(w.work, "public/temps.json"), temps(57, iso(1)));
  w.run(["-m", "temps: ours", "temps=public/temps.json"]);
  for (const f of readdirSync(w.reports).filter((x) => x.endsWith(".json") && x !== "flags.json")) {
    const text = readFileSync(join(w.reports, f), "utf8");
    assert.ok(!text.includes('"r12"'), `${f} names a resort`);
  }
});
