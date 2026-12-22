/* Publish gate: the rules, one synthetic case each. Lives in test/ops/ (not test/*.test.js) so a failing gate test can never
 * block pages.yml; .github/workflows/gate-tests.yml runs it and opens one issue when it fails. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { extract, compare, effectiveMode, applyMode, verdict, activeAllow, median, loadConfig, artifactConfig, newerOf, summaryMarkdown, runCompare, GATE_VERSION, KINDS } from "../../scripts/ops/publish-gate.mjs";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const at = (hAgo) => new Date(NOW - hAgo * 3600_000).toISOString();
const ALL = loadConfig();
const cfgOf = (name, patch = {}) => ({ ...artifactConfig(ALL, name), ...patch });
const ids = (n, from = 0) => Array.from({ length: n }, (_, i) => `r${from + i}`);
const days = (n) => Array.from({ length: n }, () => ({}));

/* Documents shaped like the real files, content-free. */
const fc = ({ n = 65, gen = at(0), d = 6, from = 0 } = {}) => ({ generatedAt: gen, resorts: ids(n, from).map((id) => ({ id, days: days(d) })) });
const map = ({ n = 65, gen = at(0), key = "generatedAt", from = 0, carried = 0, extra = {} } = {}) =>
  ({ [key]: gen, ...extra, resorts: Object.fromEntries(ids(n, from).map((id, i) => [id, i < carried ? { carried: true } : {}])) });
const blend = ({ n = 65, gen = at(0), runs = { ecmwf_ifs025: at(6), gfs: at(6), gem: at(12), hrrr: at(1) }, nbm = { on: true, resorts: 14 } } = {}) =>
  ({ ...map({ n, gen }), modelRuns: runs, nbmSnowLine: nbm });
const X = (cfg, doc, bytes = 100_000) => extract(cfg.kind, doc, { inner: cfg.inner, bytes, now: NOW });
const run = (name, live, cand, { liveBytes, candBytes, patch, ...o } = {}) => {
  const cfg = cfgOf(name, patch);
  return compare(cfg, live === null ? null : X(cfg, live, liveBytes), X(cfg, cand, candBytes), { now: NOW, ...o });
};
const checks = (r, verdictName) => r.reasons.filter((x) => x.verdict === verdictName).map((x) => x.check);

test("config: every artifact has a kind the extractor knows, and fail-open files are the fresh ones", () => {
  for (const [name, c] of Object.entries(ALL.artifacts)) {
    assert.ok(KINDS.includes(c.kind), name);
    assert.ok(["open", "closed"].includes(c.failMode), name);
    assert.ok(["dry", "enforce"].includes(c.mode), `${name} ships dry`);
  }
  for (const n of ["forecast", "history", "weather", "reports", "temps", "blend-forecast", "editorial", "editorial-ours", "projections", "longrange", "terrain"]) assert.equal(ALL.artifacts[n].failMode, "open", n);
  for (const n of ["params-temps", "params-blend-refit", "params-longrange", "verify-latest"]) assert.equal(ALL.artifacts[n].failMode, "closed", n);
  assert.equal(ALL.gateVersion, GATE_VERSION);
});

test("a normal newer build publishes", () => {
  const r = run("forecast", fc({ gen: at(12) }), fc({ gen: at(0) }));
  assert.equal(r.decision, "publish");
  assert.equal(r.staleOverride, false);
});

test("truncated resorts: forecast 40 of 65 is held, 58 of 65 publishes, 57 is held (0.9 x 65 = 58.5)", () => {
  assert.equal(run("forecast", fc({ gen: at(12) }), fc({ n: 40 })).decision, "hold");
  assert.equal(run("forecast", fc({ gen: at(12) }), fc({ n: 59 })).decision, "publish");
  const r = run("forecast", fc({ gen: at(12) }), fc({ n: 58 }));
  assert.equal(r.decision, "hold");
  assert.deepEqual(checks(r, "hold"), ["resort coverage"]);
});

test("an older generatedAt is held; the same time is not (a rebuild of the same run is not a regression)", () => {
  const r = run("forecast", fc({ gen: at(0) }), fc({ gen: at(5) }));
  assert.equal(r.decision, "hold");
  assert.ok(checks(r, "hold").includes("generatedAt not older"));
  assert.equal(run("forecast", fc({ gen: at(3) }), fc({ gen: at(3) })).decision, "publish");
});

test("one older blend model run is a WARNING while the file itself is newer; a hold when the file is older too", () => {
  const live = blend({ gen: at(3) });
  const cand = blend({ gen: at(0), runs: { ecmwf_ifs025: at(0), gfs: at(12), gem: at(6), hrrr: at(0) } }); // gfs went back 6 h
  const r = run("blend-forecast", live, cand);
  assert.equal(r.decision, "warn");
  assert.deepEqual(checks(r, "warn"), ["modelRuns.gfs not older"]);
  const older = run("blend-forecast", live, blend({ gen: at(4), runs: { ecmwf_ifs025: at(0), gfs: at(12), gem: at(6), hrrr: at(0) } }));
  assert.deepEqual(checks(older, "hold"), ["generatedAt not older", "modelRuns.gfs not older"]);
});

test("a null model run is unknown: a warning, never a hold and never zero", () => {
  const r = run("blend-forecast", blend({ gen: at(3) }), blend({ gen: at(0), runs: { ecmwf_ifs025: null, gfs: at(0), gem: at(6), hrrr: at(0) } }));
  assert.equal(r.decision, "warn");
  assert.deepEqual(checks(r, "warn"), ["modelRuns.ecmwf_ifs025 not older"]);
});

test("a model run that vanished from the file is a schema hold", () => {
  const cand = blend({ gen: at(0), runs: { ecmwf_ifs025: at(0), gfs: at(0), hrrr: at(0) } });
  const r = run("blend-forecast", blend({ gen: at(3) }), cand);
  assert.equal(r.decision, "hold");
  assert.deepEqual(checks(r, "hold"), ["modelRuns.gem not older"]);
});

test("missing keys: no generatedAt, no resorts, not JSON", () => {
  assert.equal(run("forecast", fc(), { resorts: fc().resorts }).decision, "hold");
  const r = run("forecast", fc({ gen: at(12) }), { generatedAt: at(0) });
  assert.equal(r.decision, "hold");
  assert.ok(checks(r, "hold").includes("required keys"));
  const cfg = cfgOf("forecast");
  const bad = compare(cfg, X(cfg, fc()), { ...extract("resortsArray", null), unparsed: true }, { now: NOW });
  assert.equal(bad.decision, "hold");
  assert.ok(checks(bad, "hold").includes("valid JSON"));
});

test("an unreadable timestamp is a schema hold", () => {
  const r = run("weather", map({ gen: at(12) }), map({ gen: "yesterday-ish" }));
  assert.equal(r.decision, "hold");
  assert.ok(checks(r, "hold").includes("timestamps"));
});

test("median days under 6 and a file under half the live size are held", () => {
  assert.deepEqual(checks(run("forecast", fc({ gen: at(12) }), fc({ d: 3 })), "hold"), ["median days per resort"]);
  const r = run("forecast", fc({ gen: at(12) }), fc(), { liveBytes: 360_000, candBytes: 150_000 });
  assert.deepEqual(checks(r, "hold"), ["file size"]);
  assert.equal(run("forecast", fc({ gen: at(12) }), fc(), { liveBytes: 360_000, candBytes: 190_000 }).decision, "publish");
});

test("temps: 54 of 57 is a warning (partial file), 51 of 57 is held, 57 publishes", () => {
  const live = map({ n: 57, gen: at(6) });
  const w = run("temps", live, map({ n: 54 }));
  assert.equal(w.decision, "warn");
  assert.deepEqual(checks(w, "warn"), ["resort coverage"]);
  assert.equal(run("temps", live, map({ n: 51 })).decision, "hold");
  assert.equal(run("temps", live, map({ n: 57 })).decision, "publish");
});

test("resort additions publish, with or without the app list", () => {
  assert.equal(run("forecast", fc({ n: 57, gen: at(12) }), fc({ n: 65 })).decision, "publish");
  assert.equal(run("temps", map({ n: 57, gen: at(6) }), map({ n: 65 }), { expectedIds: ids(65) }).decision, "publish");
});

test("a resort removed from resorts.json is an expected decrease, no allow-list needed", () => {
  const exp = ids(65).filter((i) => i !== "r10");
  // live still has r10; candidate (built from the new list) lacks it
  const r = run("temps", map({ n: 65, gen: at(6) }), { ...map({ n: 64, gen: at(0) }), resorts: Object.fromEntries(exp.map((i) => [i, {}])) }, { expectedIds: exp });
  assert.equal(r.decision, "publish");
  // the same drop WITHOUT the removal is a partial file
  const bad = run("temps", map({ n: 65, gen: at(6) }), map({ n: 64, gen: at(0) }), { expectedIds: ids(65) });
  assert.equal(bad.decision, "warn");
});

test("coverage counts only the resorts the app expects: extra ids do not make up for missing ones", () => {
  const exp = ids(65);
  const cand = map({ n: 55, gen: at(0) });
  cand.resorts = { ...cand.resorts, ...Object.fromEntries(ids(15, 1000).map((i) => [i, {}])) }; // 70 keys, 55 expected (the raw count 70 would pass)
  assert.equal(run("weather", map({ n: 65, gen: at(12) }), cand, { expectedIds: exp }).decision, "hold");
});

test("carried resorts count as present but are reported separately", () => {
  const r = run("projections", map({ n: 65, gen: at(24) }), map({ n: 65, gen: at(0), carried: 9 }));
  assert.equal(r.decision, "publish");
  assert.match(r.reasons.find((x) => x.check === "resort coverage").detail, /9 of them carried forward/);
  assert.equal(extract("resortsMap", map({ n: 65, carried: 9 })).carried, 9);
});

test("allow-list: an active entry removes a missing resort from the baseline; an expired one is ignored with a warning", () => {
  const live = map({ n: 65, gen: at(12) }), cand = map({ n: 57, gen: at(0), from: 8 }); // r0..r7 missing
  assert.equal(run("weather", live, cand).decision, "hold");
  const entries = ids(8).map((e) => ({ artifact: "weather", entity: e, change: "missing", reason: "source retired", by: "Brian", expires: "2026-12-30T00:00:00Z" }));
  const ok = run("weather", live, cand, { allow: entries });
  assert.equal(ok.decision, "publish");
  assert.equal(ok.allowApplied.length, 8);
  const old = entries.map((e) => ({ ...e, expires: "2026-12-01T00:00:00Z" }));
  const r = run("weather", live, cand, { allow: old });
  assert.equal(r.decision, "hold");
  assert.equal(r.reasons.filter((x) => x.check === "allow-list").length, 8);
  assert.match(r.reasons.find((x) => x.check === "allow-list").detail, /expired/);
  const forever = activeAllow([{ artifact: "weather", entity: "x", change: "missing" }], "weather", NOW);
  assert.equal(forever.active.length, 0, "an entry with no expiry never applies");
  assert.match(forever.warnings[0], /no valid expires/);
  assert.equal(activeAllow([{ artifact: "temps", entity: "x", change: "missing", expires: "2027-01-01" }], "weather", NOW).active.length, 0, "another artifact's entry is not ours");
});

test("staleness override: a hold may not outlast the stale threshold, only for fail-open files that are otherwise sound", () => {
  const live = fc({ gen: at(40) }); // forecast staleAfterH is 30
  const partial = run("forecast", live, fc({ n: 55 })); // 55/65 = 0.85: held normally, above the producer's own 0.8
  assert.equal(partial.decision, "warn");
  assert.equal(partial.staleOverride, true);
  assert.equal(partial.liveAgeH, 40);
  assert.ok(partial.reasons.some((x) => x.check === "stale override"));
  // below the producer's own minimum (0.8 x 65 = 52): still held
  assert.equal(run("forecast", live, fc({ n: 40 })).decision, "hold");
  // a schema problem is never overridden
  assert.equal(run("forecast", live, { generatedAt: at(0) }).decision, "hold");
  // a file OLDER than live is never lifted by the override: a stale live file does not make an older one better
  const older = run("forecast", live, fc({ gen: at(50), n: 65 }));
  assert.equal(older.decision, "hold");
  assert.equal(older.staleOverride, false);
  // fresh live: no override
  assert.equal(run("forecast", fc({ gen: at(10) }), fc({ n: 55 })).decision, "hold");
  // fail closed never overrides
  const closed = run("forecast", live, fc({ n: 55 }), { patch: { failMode: "closed" } });
  assert.equal(closed.decision, "hold");
  assert.equal(closed.staleOverride, false);
});

test("blend: nbm snow-line coverage falling to nothing while the line is on is a warning only", () => {
  const r = run("blend-forecast", blend({ gen: at(3) }), blend({ gen: at(0), nbm: { on: true, resorts: 0 } }));
  assert.equal(r.decision, "warn");
  assert.deepEqual(checks(r, "warn"), ["nbm snow-line coverage"]);
  assert.equal(run("blend-forecast", blend({ gen: at(3) }), blend({ gen: at(0), nbm: { on: false, resorts: 0 } })).decision, "publish");
});

test("editorial must describe the forecast and blend published beside it", () => {
  const ed = (f, b) => ({ generatedAt: at(0), forecastGeneratedAt: f, blendGeneratedAt: b });
  const liveEd = ed(at(14), at(13));
  const beside = { forecastGeneratedAt: at(2), blendGeneratedAt: at(1) };
  assert.equal(run("editorial-ours", liveEd, ed(at(2), at(1)), { beside }).decision, "publish");
  const r = run("editorial-ours", liveEd, ed(at(2), at(5)), { beside });
  assert.equal(r.decision, "hold");
  assert.deepEqual(checks(r, "hold"), ["blendGeneratedAt matches published"]);
  assert.equal(r.reasons.find((x) => x.verdict === "hold").class, "dependency", "never lifted by the staleness override");
  const nobeside = run("editorial-ours", liveEd, ed(at(2), at(5)));
  assert.equal(nobeside.decision, "publish");
  assert.ok(nobeside.reasons.some((x) => x.verdict === "skip"));
});

test("model parameters: NaN (null in JSON), weights not summing to 1, fewer leads or factors, older fit, no provenance", () => {
  const p = ({ w = { 1: { a: 0.5, b: 0.5 }, 2: { a: 0.4, b: 0.6 } }, f = { "a|1|X": 1, "a|2|X": 1.1 }, cutoff = "2026-11-22", extra = {} } = {}) => ({ version: "v", weights: w, factors: f, cutoff, ...extra });
  const prov = { event: "schedule", conclusion: "success" };
  const go = (live, cand, o = {}) => run("params-blend-refit", live, cand, { provenance: prov, ...o });
  assert.equal(go(p(), p()).decision, "publish");
  assert.deepEqual(checks(go(p(), p({ f: { "a|1|X": null, "a|2|X": 1.1 } })), "hold"), ["finite numbers"]);
  assert.deepEqual(checks(go(p(), p({ w: { 1: { a: 0.5, b: null }, 2: { a: 0.4, b: 0.6 } } })), "hold").slice(0, 1), ["finite numbers"]);
  assert.ok(checks(go(p(), p({ w: { 1: { a: 0.5, b: 0.3 }, 2: { a: 0.4, b: 0.6 } } })), "hold").includes("weights sum to 1"));
  assert.equal(go(p(), p({ w: { 1: { a: 0.5, b: 0.505 }, 2: { a: 0.4, b: 0.6 } } })).decision, "publish", "within +/- 0.01");
  assert.deepEqual(checks(go(p(), p({ w: { 1: { a: 0.5, b: 0.5 } } })), "hold"), ["leads count"]);
  assert.deepEqual(checks(go(p(), p({ f: { "a|1|X": 1 } })), "hold"), ["factors count"]);
  assert.deepEqual(checks(go(p(), p({ cutoff: "2026-11-01" })), "hold"), ["fitted through not older"]);
  assert.deepEqual(checks(go(p(), p(), { provenance: { event: "push", conclusion: "success" } }), "hold"), ["source run provenance"]);
  assert.deepEqual(checks(go(p(), p(), { provenance: null }), "hold"), ["source run provenance"]);
  assert.deepEqual(checks(go(p(), { version: "v", factors: {} }), "hold").slice(0, 1), ["required keys"]);
});

test("longrange-calib: a null coefficient is caught; the words beside it are not mistaken for numbers", () => {
  const lc = (coef) => ({ version: "v", leads: { 3: { form: "spread", coef, bss_cal: 0.4 }, 4: { form: "slope", coef: [0.1, 0.7] } } });
  const go = (c) => run("params-longrange", lc([0.7]), lc(c), { provenance: { event: "schedule", conclusion: "success" } });
  assert.equal(go([0.69]).decision, "publish");
  assert.deepEqual(checks(go([null]), "hold"), ["finite numbers"]);
});

test("verify/latest: scored pairs, strict resorts and per-source days may not shrink; allow-list lets one source drop", () => {
  const v = ({ pairs = 100_000, strict = 55, through = "2026-12-18", d = { a: 1000, b: 2000 } } = {}) => ({ pairs_with_truth: pairs, resorts_with_strict_pair: strict, through, days_by_source: d });
  assert.equal(run("verify-latest", v(), v({ pairs: 101_000 })).decision, "publish");
  assert.deepEqual(checks(run("verify-latest", v(), v({ pairs: 97_000 })), "hold"), ["pairs with truth"]);
  assert.equal(run("verify-latest", v(), v({ pairs: 98_000 })).decision, "publish", "exactly 0.98 passes");
  assert.deepEqual(checks(run("verify-latest", v(), v({ strict: 54 })), "hold"), ["resorts with a strict pair"]);
  const drop = v({ d: { a: 1000, b: 1990 } }); // b down 0.5% is allowed, a 0.6% drop is not
  assert.equal(run("verify-latest", v(), drop).decision, "publish");
  const bad = v({ d: { a: 1000, b: 1980 } });
  assert.deepEqual(checks(run("verify-latest", v(), bad), "hold"), ["days of b"]);
  const allow = [{ artifact: "verify-latest", entity: "b", change: "days-drop", reason: "upstream rebuilt", by: "Brian", expires: "2026-12-30" }];
  assert.equal(run("verify-latest", v(), bad, { allow }).decision, "warn");
  assert.deepEqual(checks(run("verify-latest", v(), v({ d: { a: 1000 } })), "hold"), ["days of b"], "a source that disappeared is held");
  const other = run("verify-latest", v(), v({ through: "2026-12-19", d: { a: 5, b: 5 } }));
  assert.equal(other.decision, "publish", "different `through`: days are not comparable");
  assert.ok(other.reasons.some((x) => x.check === "days per source" && x.verdict === "skip"));
});

test("terrain maps: the number of maps inside the age limit may not fall by more than 2", () => {
  const t = (n, old = 0) => ({ _note: "x", ...Object.fromEntries([...ids(n).map((i) => [i, { run: at(5) }]), ...ids(old, 500).map((i) => [i, { run: at(60) }])]) });
  assert.equal(run("terrain", t(40), t(38)).decision, "publish");
  assert.equal(run("terrain", t(40), t(37, 3)).decision, "hold");
  assert.equal(extract("terrainIndex", t(10, 4), { now: NOW }).maps, 14);
  assert.equal(extract("terrainIndex", t(10, 4), { now: NOW }).fresh, 10);
  assert.throws(() => extract("terrainIndex", t(1)), /needs opts.now/);
});

test("no live file: schema checks only, nothing is held for lack of a baseline", () => {
  const r = run("forecast", null, fc());
  assert.equal(r.decision, "publish");
  assert.ok(r.reasons.some((x) => x.check === "live baseline"));
  assert.equal(run("forecast", null, { resorts: [] }).decision, "hold");
});

test("modes: off is today's behaviour, preview is all dry, on is each artifact's own mode", () => {
  assert.equal(effectiveMode("off", "enforce"), "off");
  assert.equal(effectiveMode(undefined, "enforce"), "off");
  assert.equal(effectiveMode("on-ish", "enforce"), "off");
  assert.equal(effectiveMode("preview", "enforce"), "dry");
  assert.equal(effectiveMode("on", "enforce"), "enforce");
  assert.equal(effectiveMode("on", "dry"), "dry");
  const held = run("forecast", fc({ gen: at(12) }), fc({ n: 40 }));
  assert.equal(applyMode(held, "enforce").decision, "hold");
  const dry = applyMode(held, "dry");
  assert.equal(dry.decision, "warn");
  assert.equal(dry.wouldHold, true);
  assert.equal(dry.computed, "hold");
  const off = applyMode(held, "off");
  assert.equal(off.decision, "publish");
  assert.deepEqual(off.reasons, []);
});

test("gate failure: fail-open publishes (loudly), fail-closed holds, a missing or unreadable report is a failure", () => {
  const good = { artifact: "x", decision: "publish" };
  assert.deepEqual(verdict({ report: good, exitCode: 0, failMode: "open", mode: "enforce" }), { action: "publish", loud: null, red: false });
  assert.equal(verdict({ report: { ...good, decision: "hold" }, exitCode: 10, failMode: "open", mode: "enforce" }).action, "hold");
  assert.equal(verdict({ report: { ...good, decision: "hold" }, exitCode: 10, failMode: "closed", mode: "enforce" }).action, "hold");
  for (const report of [null, undefined, {}, { decision: "maybe" }, "text"]) {
    const o = verdict({ report, exitCode: 3, failMode: "open", mode: "enforce" });
    assert.equal(o.action, "publish");
    assert.match(o.loud, /^::error::/);
    assert.equal(o.red, true, "a broken gate makes the run red");
    const c = verdict({ report, exitCode: 3, failMode: "closed", mode: "enforce" });
    assert.equal(c.action, "hold");
    assert.match(c.loud, /^::error::/);
  }
  assert.equal(verdict({ report: { ...good, decision: "hold" }, exitCode: 3, failMode: "open", mode: "enforce" }).action, "publish", "exit 3 means the gate broke: a hold in a half-written report is not believed");
  assert.equal(verdict({ report: { ...good, decision: "hold" }, exitCode: 10, failMode: "open", mode: "dry" }).action, "publish", "a dry run never holds");
  assert.equal(verdict({ report: null, exitCode: 3, failMode: "closed", mode: "dry" }).action, "publish");
  assert.equal(verdict({ report: null, exitCode: 3, failMode: "closed", mode: "off" }).loud, null);
});

test("extract: counts and times only, nothing else leaks into the metrics", () => {
  const doc = { generatedAt: at(1), source: "SECRET-PAID", resorts: [{ id: "alta", name: "Alta", days: [{ snow: 41.5 }] }] };
  const m = extract("resortsArray", doc, { bytes: 10, inner: { key: "days", min: 6 } });
  const text = JSON.stringify(m);
  assert.ok(!text.includes("SECRET") && !text.includes("41.5") && !text.includes("Alta"), text);
  assert.deepEqual(m.ids, ["alta"]);
  assert.equal(m.innerMedian, 1);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.throws(() => extract("nope", {}), /unknown kind/);
  assert.equal(extract("resortsMap", { generatedAt: at(1) }).resorts, null, "no resorts block is unknown (null), not zero");
});

test("newerOf and summaryMarkdown", () => {
  const cfg = cfgOf("temps");
  assert.equal(newerOf(cfg, JSON.stringify(map({ gen: at(1) })), JSON.stringify(map({ gen: at(5) }))), "ours-newer");
  assert.equal(newerOf(cfg, JSON.stringify(map({ gen: at(5) })), JSON.stringify(map({ gen: at(1) }))), "theirs-newer");
  assert.equal(newerOf(cfg, JSON.stringify(map({ gen: at(5) })), JSON.stringify(map({ gen: at(5) }))), "equal");
  assert.equal(newerOf(cfg, "not json", JSON.stringify(map())), "unknown");
  assert.equal(newerOf(cfgOf("terrain"), "{}", "{}"), "unknown");
  const md = summaryMarkdown([{ artifact: "temps", mode: "dry", decision: "warn", wouldHold: true, staleOverride: false, reasons: [{ verdict: "hold", check: "resort coverage", detail: "a | b" }] }]);
  assert.match(md, /\| temps \| dry \| warn \(would hold\) \|/);
  assert.ok(!md.includes("a | b"));
});

/* ---- the CLI, end to end on real files ---- */

const dir = mkdtempSync(join(tmpdir(), "gate-cli-"));
const put = (name, obj) => { const p = join(dir, name); writeFileSync(p, typeof obj === "string" ? obj : JSON.stringify(obj)); return p; };
const resortsFile = put("resorts.json", { resorts: ids(65).map((id) => ({ id })).concat([{ id: "arch", archiveOnly: true }]) });
const flagsOn = put("flags-on.json", { "ops.publishGate": "on" });
const flagsPreview = put("flags-prev.json", { "ops.publishGate": "preview" });
const flagsOff = put("flags-off.json", {});
const cfgEnforce = put("cfg.json", { ...ALL, artifacts: Object.fromEntries(Object.entries(ALL.artifacts).map(([k, v]) => [k, { ...v, mode: "enforce" }])) });
const cli = (args) => spawnSync(process.execPath, [new URL("../../scripts/ops/publish-gate.mjs", import.meta.url).pathname, ...args], { encoding: "utf8" });

test("CLI compare: exit 0 publish, exit 10 hold (enforce), report is written and public-safe", () => {
  const live = put("live.json", fc({ gen: at(12) }));
  const good = put("good.json", fc({ gen: at(0) }));
  const bad = put("bad.json", fc({ gen: at(0), n: 30 }));
  const base = ["compare", "--artifact", "forecast", "--live", live, "--flags", flagsOn, "--config", cfgEnforce, "--resorts", resortsFile, "--now", at(0), "--event", "schedule", "--sha", "abc123"];
  const r1 = cli([...base, "--candidate", good, "--report", join(dir, "r1.json")]);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const rep1 = JSON.parse(readFileSync(join(dir, "r1.json"), "utf8"));
  assert.equal(rep1.decision, "publish");
  assert.equal(rep1.mode, "enforce");
  assert.equal(rep1.sha, "abc123");
  assert.equal(rep1.gateVersion, GATE_VERSION);
  assert.equal(rep1.alert, null);
  assert.ok(!JSON.stringify(rep1).includes('"r1"'), "resort ids are not in the report");
  const r2 = cli([...base, "--candidate", bad, "--report", join(dir, "r2.json")]);
  assert.equal(r2.status, 10);
  assert.match(r2.stdout, /::error::publish gate \[forecast\] is HOLDING/);
  assert.equal(JSON.parse(readFileSync(join(dir, "r2.json"), "utf8")).alert, "hold");
  // preview: the same candidate is dry: exit 0, would hold
  const r3 = cli(["compare", "--artifact", "forecast", "--candidate", bad, "--live", live, "--flags", flagsPreview, "--config", cfgEnforce, "--resorts", resortsFile, "--now", at(0), "--report", join(dir, "r3.json")]);
  assert.equal(r3.status, 0);
  const rep3 = JSON.parse(readFileSync(join(dir, "r3.json"), "utf8"));
  assert.equal(rep3.mode, "dry");
  assert.equal(rep3.wouldHold, true);
  assert.equal(rep3.alert, null);
  assert.match(r3.stdout, /::warning::publish gate \[forecast\] dry run: would have held/);
  // flag off: nothing is looked at, even a missing candidate
  const r4 = cli(["compare", "--artifact", "forecast", "--candidate", join(dir, "nope.json"), "--live", live, "--flags", flagsOff, "--report", join(dir, "r4.json")]);
  assert.equal(r4.status, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, "r4.json"), "utf8")).mode, "off");
});

test("CLI compare: a missing candidate is a HOLD with a report (exit 10), never a gate failure", () => {
  const live = put("live3.json", fc());
  const rep = join(dir, "missing-rep.json");
  const r = cli(["compare", "--artifact", "forecast", "--candidate", join(dir, "missing.json"), "--live", live, "--mode", "enforce", "--resorts", resortsFile, "--report", rep]);
  assert.equal(r.status, 10, r.stdout + r.stderr);
  const j = JSON.parse(readFileSync(rep, "utf8"));
  assert.equal(j.decision, "hold");
  assert.equal(j.reasons[0].check, "candidate file");
  assert.equal(j.reasons[0].class, "fatal");
  const d = cli(["compare", "--artifact", "forecast", "--candidate", dir, "--live", live, "--mode", "dry", "--resorts", resortsFile, "--report", rep]);
  assert.equal(d.status, 0, "a directory is unreadable as a file: dry run says would hold");
  assert.equal(JSON.parse(readFileSync(rep, "utf8")).wouldHold, true);
});

test("CLI compare: a broken gate exits 3 and writes no report (an unknown artifact, a broken config, a disabled artifact)", () => {
  const live = put("live2.json", fc());
  for (const args of [
    ["--artifact", "verify-latest", "--candidate", live, "--live", live, "--mode", "enforce"],
    ["--artifact", "nonesuch", "--candidate", live, "--live", live, "--mode", "enforce"],
    ["--artifact", "forecast", "--candidate", live, "--live", live, "--mode", "enforce", "--config", put("broken.json", "{not json")],
  ]) {
    const rep = join(dir, "never.json");
    const r = cli(["compare", ...args, "--report", rep]);
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stderr, /::error::publish gate failed to run/);
    assert.equal(existsSync(rep), false);
  }
  assert.equal(cli(["bogus"]).status, 3);
});

test("CLI: plan, flag, fresh, beside, verdict, annotate, summary", () => {
  const plan = (flags, items, cfg) => cli(["plan", "--flags", flags, "--items", items, ...(cfg ? ["--config", cfg] : [])]);
  assert.equal(plan(flagsOn, "temps=public/temps.json").stdout.trim(), "temps\tpublic/temps.json\tdry\topen\tok\t-\t-");
  assert.equal(plan(flagsOn, "temps=public/temps.json", cfgEnforce).stdout.trim(), "temps\tpublic/temps.json\tenforce\topen\tok\t-\t-");
  assert.equal(plan(flagsPreview, "params-temps=public/temp-model.json", cfgEnforce).stdout.trim(), "params-temps\tpublic/temp-model.json\tdry\tclosed\tok\t-\t-");
  assert.equal(plan(join(dir, "absent.json"), "temps=public/temps.json").stdout.trim(), "temps\tpublic/temps.json\toff\topen\tok\t-\t-");
  assert.equal(plan(put("junk.json", "{"), "temps=public/temps.json").stdout.trim(), "temps\tpublic/temps.json\toff\topen\tok\t-\t-");
  // gate-5: a name for another artifact's file is gated with THAT file's own rules (renamed); a path no artifact owns is a mismatch
  assert.equal(plan(flagsOn, "weather=public/temps.json", cfgEnforce).stdout.trim(), "temps\tpublic/temps.json\tenforce\topen\trenamed=weather\t-\t-");
  assert.deepEqual(plan(flagsOn, "temps=public/blend-refit.json", cfgEnforce).stdout.trim().split("\t").slice(0, 5), ["params-blend-refit", "public/blend-refit.json", "enforce", "closed", "renamed=temps"]);
  assert.equal(plan(flagsOn, "weather=public/nobody.json", cfgEnforce).stdout.trim(), "weather\tpublic/nobody.json\tenforce\t?\tmismatch\t-\t-");
  // gate order: what is described first, whatever the order on the command line; an unknown name takes the failMode of its file
  const order = plan(flagsOn, "editorial-ours=public/editorial-ours.json,typo=public/blend-refit.json,blend-forecast=public/blend-forecast.json,forecast=public/forecast.json", cfgEnforce).stdout.trim().split("\n").map((l) => l.split("\t"));
  assert.deepEqual(order.map((l) => l[0]), ["blend-forecast", "forecast", "editorial-ours", "typo"]);
  assert.deepEqual(order[2].slice(4), ["ok", "forecast,blend-forecast", "beside"]);
  assert.deepEqual(order[3].slice(2), ["enforce", "closed", "unknown", "-", "-"]);
  assert.deepEqual(plan(flagsOn, "verify-latest=verify/latest/stats.json").stdout.trim().split("\t").slice(2, 5), ["enforce", "closed", "disabled"]);
  const broken = plan(flagsOn, "temps=t.json", put("broken-cfg.json", "{x"));
  assert.equal(broken.status, 4);
  assert.equal(broken.stdout, "");
  assert.equal(cli(["flag", "--flags", put("flag-true.json", { "ops.publishGate": true })]).stdout.trim(), "on", "read as the app reads it");
  const a = put("a.json", map({ gen: at(1) })), b = put("b.json", map({ gen: at(9) }));
  assert.equal(cli(["fresh", "--artifact", "temps", "--ours", a, "--theirs", b]).stdout.trim(), "ours-newer");
  assert.equal(cli(["fresh", "--artifact", "temps", "--ours", b, "--theirs", a]).stdout.trim(), "theirs-newer");
  assert.equal(cli(["fresh", "--artifact", "temps", "--ours", a, "--theirs", "none"]).stdout.trim(), "unknown");
  const fut = put("fut.json", map({ gen: new Date(Date.now() + 5 * 86400e3).toISOString() }));
  assert.equal(cli(["fresh", "--artifact", "temps", "--ours", a, "--theirs", fut]).stdout.trim(), "unknown", "a future stamp is not a time");
  const fcFile = put("fc-raw.json", { generatedAt: "2026-12-20T21:00:00Z", resorts: [] });
  assert.deepEqual(JSON.parse(cli(["beside", "--ref", "HEAD", "--items", `forecast=${fcFile},blend-forecast=${join(dir, "absent.json")}`]).stdout), { forecastGeneratedAt: "2026-12-20T21:00:00Z" }, "the string exactly as written");
  const rep = put("rep.json", { artifact: "x", decision: "hold" });
  assert.equal(cli(["verdict", "--report", rep, "--exit", "10", "--fail-mode", "open", "--mode", "enforce"]).stdout.trim(), "hold ok");
  const gone = join(dir, "gone.json");
  const none = cli(["verdict", "--artifact", "x", "--report", gone, "--exit", "3", "--fail-mode", "closed", "--mode", "enforce"]);
  assert.equal(none.stdout.trim(), "hold red");
  assert.match(none.stderr, /::error::/);
  assert.equal(JSON.parse(readFileSync(gone, "utf8")).gateFailed, true, "a minimal report is left saying the gate failed");
  const cfgRep = put("cfgrep.json", { artifact: "p", decision: "hold", configProblem: true });
  assert.equal(cli(["verdict", "--report", cfgRep, "--exit", "10", "--fail-mode", "closed", "--mode", "enforce"]).stdout.trim(), "hold red", "a missing input is red");
  cli(["annotate", "--report", rep, "--kind", "keep-newer", "--detail", "origin newer"]);
  const ann = JSON.parse(readFileSync(rep, "utf8"));
  assert.equal(ann.events[0].kind, "keep-newer");
  assert.equal(ann.firstDecision, "hold");
  const s = cli(["summary", "--files", `${rep},${join(dir, "absent.json")}`]).stdout;
  assert.equal((s.match(/^\| x \|/gm) ?? []).length, 1);
  assert.match(s, /push: keep-newer: origin newer/);
});

test("runCompare: an unreadable live file is a warning, not a crash; a live file missing from git is no baseline", async () => {
  const cand = put("c.json", fc());
  const r = await runCompare({ artifact: "forecast", candidate: cand, live: put("junk-live.json", "{"), mode: "enforce", resorts: resortsFile }, {});
  assert.equal(r.decision, "warn");
  assert.ok(r.reasons.some((x) => x.check === "live file"));
  const g = await runCompare({ artifact: "forecast", candidate: cand, live: "git:origin/definitely-not-a-ref:public/forecast.json", mode: "enforce", resorts: resortsFile }, {});
  assert.equal(g.decision, "publish");
  assert.ok(g.reasons.some((x) => x.check === "live baseline"));
});

test("the real repo files pass their own gate against themselves (the config matches the shapes on main)", () => {
  const ROOT = new URL("../../", import.meta.url).pathname;
  const expected = JSON.parse(readFileSync(join(ROOT, "src/data/resorts.json"), "utf8")).resorts.filter((r) => !r.archiveOnly).map((r) => r.id);
  for (const name of ["forecast", "history", "weather", "reports", "temps", "blend-forecast", "projections", "projections-dyn", "longrange", "calibration", "editorial", "editorial-ours"]) {
    const cfg = cfgOf(name);
    const p = join(ROOT, cfg.file);
    if (!existsSync(p)) continue;
    const text = readFileSync(p, "utf8");
    const m = extract(cfg.kind, JSON.parse(text), { inner: cfg.inner, bytes: Buffer.byteLength(text), now: NOW });
    const r = compare(cfg, m, m, { expectedIds: cfg.expected === "appResorts" ? expected : null, now: Date.parse(m.stamps[cfg.freshField]) + 3600_000 });
    assert.equal(r.decision, "publish", `${name}: ${JSON.stringify(r.reasons.filter((x) => x.verdict !== "ok"))}`);
  }
  for (const name of ["params-temps", "params-blend-refit", "params-longrange"]) {
    const cfg = cfgOf(name), text = readFileSync(join(ROOT, cfg.file), "utf8"), m = extract("params", JSON.parse(text));
    /* The live params are rewritten by scheduled runs, so judge each at an hour after its own stamp (as the feeds above are);
       a pinned NOW turns red on the first refit newer than it (2026-12-22). */
    const stamp = Date.parse(JSON.parse(text).generatedAt);
    const now = Number.isFinite(stamp) ? stamp + 3600_000 : NOW;
    const r = compare(cfg, m, m, { now, provenance: { event: "schedule", conclusion: "success" } });
    assert.equal(r.decision, "publish", `${name}: ${JSON.stringify(r.reasons.filter((x) => x.verdict !== "ok"))}`);
  }
});
