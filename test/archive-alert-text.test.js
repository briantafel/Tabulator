import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { alertBody, REFETCHABLE } from "../scripts/archive/alert-text.js";

/* The archive-failure issue text says which sources failed and whether the paid source was fine (2026-12-21). */

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const wf = parse(read("../.github/workflows/archive.yml"));
const steps = wf.jobs.archive.steps;
const step = (re) => steps.find((s) => re.test(s.name ?? ""));

function sandbox(files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "arch-wf-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, p, ".."), { recursive: true }); writeFileSync(join(dir, p), c); }
  writeFileSync(join(dir, "gh_out"), ""); writeFileSync(join(dir, "gh_sum"), "");
  const fake = (name, body) => { writeFileSync(join(dir, "bin", name), `#!/bin/bash\n${body}\n`); chmodSync(join(dir, "bin", name), 0o755); };
  fake("sleep", "exit 0");
  return { dir, fake };
}


/* ---------------- item 4: the alert text ---------------- */

const URL_ = "https://github.com/o/r/actions/runs/1";
/* The issue is public: the paid source's name never appears, in any case or spelling, whatever the manifest holds. */
const assertNoPaidName = (body) => { assert.doesNotMatch(body, /snow[\s_-]*forecast/i, "the paid source is not named in a public issue"); };
const sfOk = { ok: true, rows: 64654, attempt: { status: "ok", pagesOk: 357, pagesTotal: 357 } };

test("item 4: only ECCC failed and the paid source was fine -> the alert says so and does NOT claim an unrefillable gap", () => {
  const body = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": sfOk, "eccc-daily": { ok: false, error: "6119296: fetch failed" }, nws: { ok: true } }, collect: { complete: true } }, outcomes: {} });
  assert.match(body, /The paid source: OK \(357\/357 pages/);
  assert.match(body, /- eccc-daily: 6119296: fetch failed \(re-read by later runs: 30 days\)/);
  assert.match(body, /Sources that succeeded: the paid source, nws/);
  assert.match(body, /paid source is fine/);
  assert.doesNotMatch(body, /cannot be refilled later \(/);
  assertNoPaidName(body);
});

test("item 4: paid source failed, or a snapshot source failed -> it says which and that the gap cannot be refilled", () => {
  const paid = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": { ok: false, error: "secret text 403", attempt: { status: "refused", pagesOk: 3, pagesTotal: 357 } }, snotel: { ok: false, error: "HTTP 500" } } }, outcomes: {} });
  assert.match(paid, /The paid source FAILED \(status refused, 3\/357 pages ok\)/);
  assert.doesNotMatch(paid, /secret text/);
  assert.match(paid, /cannot be refilled later \(the paid source\)/);
  const nws = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": sfOk, nws: { ok: false, error: "aborted: ran past its time cap of 693 s" } } }, outcomes: {} });
  assert.match(nws, /- nws: aborted: ran past its time cap of 693 s \(a forecast as issued: cannot be refilled\)/);
  assert.match(nws, /cannot be refilled later \(nws\)/);
});

test("item 4: no manifest, a cut Collect, and failed uploads are each said plainly", () => {
  assert.match(alertBody({ runUrl: URL_, manifest: null, outcomes: {} }), /No manifest was written.*paid source as NOT collected/s);
  const cut = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": sfOk }, collect: { complete: false, running: "eccc-daily" } }, outcomes: { package: "failure", projcommit: "failure" } });
  assert.match(cut, /Collect did NOT finish \(it was stopped while running "eccc-daily"\)/);
  assertNoPaidName(cut);
  assert.match(cut, /packaging failed, so nothing from this run reached R2/);
  assert.match(cut, /pushing sf-elevations\.json to main failed/);
});

test("item 4: the issue step uses the generated text and falls back to the old generic text if it cannot be built", () => {
  const w = step(/^Write the alert text/), i = step(/^Open an issue on failure/);
  assert.equal(w["continue-on-error"], true); assert.match(w.if, /failure\(\) \|\| cancelled\(\)/);
  assert.ok(steps.indexOf(w) < steps.indexOf(i));
  assert.match(i.with.script, /readFileSync\(process\.env\.ALERT_FILE/);
  assert.match(i.with.script, /A gap in the archive cannot be refilled later, so this is worth a look\./, "generic fallback kept");
  const sb = sandbox({ "out/manifest.json": JSON.stringify({ sources: { "snow-forecast": sfOk, "eccc-daily": { ok: false, error: "boom" } } }) });
  const r2 = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/archive/alert-text.js"), join(sb.dir, "out/manifest.json")], { env: { ...process.env, RUN_URL: URL_ }, encoding: "utf8" });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /^Run: https:\/\/github\.com\/o\/r\/actions\/runs\/1/);
  assert.match(r2.stdout, /- eccc-daily: boom/);
});


test("the paid source's name never reaches the issue: succeeded list, the running line, error texts, any case", () => {
  const manifests = [
    { sources: { "snow-forecast": sfOk, nws: { ok: true } }, collect: { complete: true } },
    { sources: { "snow-forecast": sfOk }, collect: { complete: false, running: "snow-forecast" } },
    { sources: { "snow-forecast": { ok: false, error: "SNOW-FORECAST 403 Snow Forecast", attempt: { status: "refused" } }, nws: { ok: false, error: "tried Snow_Forecast and snowforecast.com" } }, collect: { complete: false, running: "Snow-Forecast" } },
    { sources: {}, collect: { complete: false, running: "snow-forecast" } },
    { sources: { slf: { ok: false, failures: ["x snow-forecast y"] } }, collect: { complete: true } },
  ];
  for (const manifest of manifests) for (const outcomes of [{}, { package: "failure", upload: "failure", manifest: "failure" }]) assertNoPaidName(alertBody({ runUrl: URL_, manifest, outcomes }));
  assert.match(alertBody({ runUrl: URL_, manifest: manifests[1], outcomes: {} }), /stopped while running "the paid source"/);
});

test("Collect killed while the paid source was running (no entry for it, collect.running says so): the paid source FAILED and cannot be refilled", () => {
  const body = alertBody({ runUrl: URL_, manifest: { sources: {}, collect: { complete: false, running: "snow-forecast" } }, outcomes: {} });
  assert.match(body, /The paid source FAILED: Collect was killed while it was collecting it/);
  assert.match(body, /no rows were written for it/);
  assert.match(body, /cannot be refilled later \(the paid source\)/);
  assert.doesNotMatch(body, /not part of this run|Its snapshot is safe/);
  assertNoPaidName(body);
  // killed in another source and the paid one finished: the paid one is fine, as before
  const other = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": sfOk }, collect: { complete: false, running: "snotel" } }, outcomes: {} });
  assert.match(other, /The paid source: OK/); assert.doesNotMatch(other, /FAILED/);
});

test("refill windows in the text are the real ones in each source's own code", () => {
  const code = (f) => read(`../scripts/archive/${f}`);
  assert.match(code("slf.js"), /^const DAYS = 3;/m);
  assert.match(code("amedas.js"), /^const DAYS = 3;/m);
  assert.match(code("cocorahs.js"), /^const DAYS = 3;/m);
  assert.match(code("snodas.js"), /^const DAYS = 3;/m);
  assert.match(code("eccc-daily.js"), /^const LIVE_DAYS = 30;/m);
  assert.match(code("bc-asws.js"), /^const HOURS_BACK = 72;/m);
  assert.match(code("snotel.js"), /\[\["HOURLY", 36\], \["DAILY", 72\]\]/);
  assert.deepEqual(Object.keys(REFETCHABLE).sort(), ["amedas", "bc-asws", "cocorahs", "eccc-daily", "slf", "snodas", "snotel"]);
  assert.equal(REFETCHABLE.snotel, "36 h of hourly readings, 3 days of daily ones");
  assert.equal(REFETCHABLE["eccc-daily"], "30 days");
  for (const n of ["slf", "amedas", "cocorahs", "snodas", "bc-asws"]) assert.equal(REFETCHABLE[n], "3 days", n);
  // what cannot be refilled: the two forecasts as issued (and the paid snapshot, handled apart)
  for (const n of ["nws", "onthesnow"]) assert.ok(!(n in REFETCHABLE));
  const body = alertBody({ runUrl: URL_, manifest: { sources: { "snow-forecast": sfOk, snodas: { ok: false, error: "x" }, onthesnow: { ok: false, error: "y" }, snotel: { ok: false, error: "z" } } }, outcomes: {} });
  assert.match(body, /- snodas: x \(re-read by later runs: 3 days\)/);
  assert.match(body, /- snotel: z \(re-read by later runs: 36 h of hourly readings, 3 days of daily ones\)/);
  assert.match(body, /- onthesnow: y \(a forecast as issued: cannot be refilled\)/);
  assert.match(body, /cannot be refilled later \(onthesnow\)/);
});
