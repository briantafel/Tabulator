/* Relay trial workflows (2026-12-21): nothing new runs by itself, and no secret is ever echoed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const wf = (f) => { const text = readFileSync(new URL(`../.github/workflows/${f}`, import.meta.url), "utf8"); return { text, y: YAML.parse(text) }; };

test("the relay deploy and probe workflows start only by hand", () => {
  for (const f of ["deploy-sf-relay.yml", "sf-relay-probe.yml"]) {
    const { y } = wf(f);
    assert.deepEqual(Object.keys(y.on), ["workflow_dispatch"], f);
    assert.deepEqual(y.permissions, { contents: "read" }, f);
  }
});

test("the deploy is a dry run unless unticked, and every step that touches Cloudflare is skipped in a dry run", () => {
  const { y } = wf("deploy-sf-relay.yml");
  assert.equal(y.on.workflow_dispatch.inputs.dry_run.default, true);
  for (const s of y.jobs.deploy.steps) {
    const touches = /wrangler@[\d.]+ (deploy|secret)(?! .*--dry-run)/.test(s.run ?? "") || /CLOUDFLARE_API_TOKEN/.test(JSON.stringify(s.env ?? {}));
    if (touches) assert.match(String(s.if), /!inputs\.dry_run/, s.name);
  }
  const dry = y.jobs.deploy.steps.find((s) => /Dry run/.test(s.name ?? ""));
  assert.match(dry.run, /--dry-run/);
  assert.equal(dry.if, "inputs.dry_run");
  assert.equal(JSON.stringify(dry.env ?? {}).includes("secrets."), false, "the dry run gets no secret");
});

test("the deploy runs from main only, deploys before setting the secret, and passes the secret on stdin", () => {
  const { y } = wf("deploy-sf-relay.yml");
  const names = y.jobs.deploy.steps.map((s) => s.name ?? s.uses);
  assert.equal(names[0], "Only from main");
  assert.ok(names.indexOf("Deploy") < names.indexOf("Set the Worker secret RELAY_TOKEN from SF_RELAY_TOKEN"));
  const put = y.jobs.deploy.steps.find((s) => /secret put/.test(s.run ?? ""));
  assert.match(put.run, /^printf '%s' "\$RELAY_TOKEN" \| npx --yes wrangler@4\.176\.1 secret put RELAY_TOKEN$/);
  assert.equal(put["working-directory"], "workers/sf-relay");
  const dep = y.jobs.deploy.steps.find((s) => s.name === "Deploy");
  assert.equal(dep["working-directory"], "workers/sf-relay", "never the scheduler's folder");
});

test("no workflow step echoes a relay secret", () => {
  for (const f of ["deploy-sf-relay.yml", "sf-relay-probe.yml", "archive.yml"]) {
    const { text } = wf(f);
    assert.doesNotMatch(text, /echo[^\n]*\$\{?(RELAY_TOKEN|SF_RELAY_TOKEN|SF_RELAY_URL|CF_TOKEN)/, f);
    assert.doesNotMatch(text, /echo[^\n]*secrets\.SF_RELAY/, f);
  }
});

test("archive.yml passes the relay secrets to the Collect step only", () => {
  const { y } = wf("archive.yml");
  const steps = y.jobs.archive.steps;
  const withRelay = steps.filter((s) => /SF_RELAY/.test(JSON.stringify(s.env ?? {})));
  assert.deepEqual(withRelay.map((s) => s.name), ["Collect"]);
  assert.equal(withRelay[0].env.SF_RELAY_URL, "${{ secrets.SF_RELAY_URL }}");
  assert.equal(withRelay[0].env.SF_RELAY_TOKEN, "${{ secrets.SF_RELAY_TOKEN }}");
});

test("the scheduler's auto-deploy does not pick up the relay Worker", () => {
  const { y } = wf("deploy-scheduler.yml");
  for (const p of y.on.push.paths) assert.doesNotMatch(p, /sf-relay|workers\/\*\*/);
});

test("the probe asks for the relay secrets only in its probe step, and runs from main only", () => {
  const { y } = wf("sf-relay-probe.yml");
  const steps = y.jobs.probe.steps;
  assert.equal(steps[0].name, "Only from main");
  assert.deepEqual(steps.filter((s) => /SF_RELAY/.test(JSON.stringify(s.env ?? {}))).map((s) => s.name), ["Probe"]);
  assert.match(steps.at(-1).run, /^node scripts\/archive\/sf-relay-probe\.js "\$SLUG" "\$TIER"$/);
});

/* collect.js is top-level code (no export to call); these pin its wiring: the switch is read only when the paid source
   runs, the relay fetcher and route are passed only for relay/trial, every route annotation is printed (routeAnnotations,
   tested in sf-route.test.js), and a route failure (switch problem OR relay set aside for its own fault) exits 1. */
test("collect.js wiring: route read, relay passed only off direct, route annotations printed, a route failure ends the run red", () => {
  const src = readFileSync(new URL("../scripts/archive/collect.js", import.meta.url), "utf8");
  assert.match(src, /const sfRoute = wanted\("snow-forecast"\) \? resolveRoute\(\{ \.\.\.\(await readSwitch\(\)\), env: process\.env/);
  assert.match(src, /const sfIo = sfRoute && sfRoute\.mode !== "direct" \? \{ relayFetch: makeRelayFetch/);
  assert.match(src, /\.\.\.\(sfIo \? \{ io: \{ \.\.\.sfIo, capAtMs: Date\.now\(\) \+ budget\.capMsFor\("snow-forecast"\) \}, route: sfRoute \} : \{\}\)/);
  assert.match(src, /const sfAttempt = manifest\.sources\["snow-forecast"\]\?\.attempt;/);
  assert.match(src, /const sfRouteFailure = sfRoute \? routeFailure\(\{ route: sfRoute, attempt: sfAttempt \}\) : null;/);
  assert.match(src, /if \(sfRoute\) for \(const line of routeAnnotations\(\{ route: sfRoute, attempt: sfAttempt \}\)\) console\.log\(line\);/);
  assert.match(src, /if \(sfRouteFailure\) \{\n\s+log\([^\n]+\);\n\s+process\.exit\(1\);\n\}/);
  assert.match(src, /manifest\.paidSourceRoute = \{ switch: ROUTE_KEY, \.\.\.sfRoute \}/);
  // no other ::error / ::warning about the route is hand-built (all go through the scrubbed helper)
  assert.doesNotMatch(src, /::(error|warning) title=archive (route|relay)/);
  assert.doesNotMatch(src, /SF_RELAY_TOKEN[^\n]*log\(|log\([^\n]*SF_RELAY/);
});

/* archive.yml's fail step prints the route ::error lines through sf-route-cli.js (round 3, D7: one copy of the name pattern). */
test("D5: archive.yml's route ::error line is scrubbed and one line per problem (runs the workflow's own command)", () => {
  const { text } = wf("archive.yml");
  const line = text.split("\n").find((l) => l.includes("sf-route-cli.js problems"));
  assert.equal(line.trim(), "node scripts/archive/sf-route-cli.js problems out/manifest.json || true");
  const root = new URL("..", import.meta.url).pathname;
  const dir = mkdtempSync(join(tmpdir(), "jqm-"));
  mkdirSync(join(dir, "out"));
  symlinkSync(join(root, "scripts"), join(dir, "scripts"));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const m = join(dir, "out", "manifest.json");
  const go = () => execFileSync("bash", ["-c", line.trim()], { cwd: dir, encoding: "utf8" }).trim();
  writeFileSync(m, JSON.stringify({ paidSourceRoute: { problem: "Snow-Forecast A\nsnow_forecast B snow.forecast Snow\u2011Forecast Snow\u00a0Forecast Snow\u2212Forecast Snow\u00adForecast" }, sources: { "snow-forecast": { attempt: { route: { relayProblem: "SNOW FORECAST C Snow\u2014Forecast Snow\uff0dForecast Snow\u200bForecast Snow%2DForecast" } } } } }));
  const out = go().split("\n");
  assert.equal(out.length, 2);
  assert.ok(out.every((l) => l.startsWith("::error::Route problem")));
  assert.doesNotMatch(out.join("\n"), /snow|forecast/i);
  writeFileSync(m, JSON.stringify({ paidSourceRoute: { mode: "direct" }, sources: { "snow-forecast": { attempt: { status: "ok" } } } }));
  assert.equal(go(), "");
  writeFileSync(m, "{ not json");
  assert.equal(go(), "", "an unreadable manifest prints nothing and does not fail the step");
});

/* D1: the relay set aside while the paid source is ok makes Collect fail (red), and the retry step must NOT start a paid
   re-scrape. Runs the retry step's own decision lines (from `st=$(jq` to its "no retry" exit) on such a manifest. */
test("D1: the retry step does not re-scrape when only the relay failed and the paid source is ok", (t) => {
  try { execFileSync("jq", ["--version"]); } catch { return t.skip("jq not installed here"); }
  const { y } = wf("archive.yml");
  const run = y.jobs.archive.steps.find((s) => s.name === "Start a later Snow-Forecast retry").run;
  const from = run.indexOf("st=$(jq"), to = run.indexOf("no retry.\"; exit 0; fi") + "no retry.\"; exit 0; fi".length;
  assert.ok(from > 0 && to > from);
  const decide = run.slice(from, to) + "\necho WOULD_RETRY\n";
  const dir = mkdtempSync(join(tmpdir(), "rty-"));
  mkdirSync(join(dir, "out"));
  const go = (manifest) => { writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify(manifest)); return execFileSync("bash", ["-c", decide], { cwd: dir, encoding: "utf8" }); };
  const relayBroken = { collect: { complete: true }, sources: { "snow-forecast": { ok: true, attempt: { status: "ok", route: { relayProblem: "relay misconfigured (unauthorized)" } } } } };
  assert.match(go(relayBroken), /no retry/);
  assert.doesNotMatch(go(relayBroken), /WOULD_RETRY/);
  // and a refused paid pass (relay broken AND direct refused) still retries, as today
  const refused = { collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "refused", route: { relayProblem: "x" } } } } };
  assert.match(go(refused), /WOULD_RETRY/);
});

/* ---- verifier round 2: a retry never goes relay-first after the relay failed ---- */
function retrySandbox(manifest) {
  const dir = mkdtempSync(join(tmpdir(), "rr-"));
  mkdirSync(join(dir, "bin")); mkdirSync(join(dir, "out"));
  writeFileSync(join(dir, "out", "manifest.json"), JSON.stringify(manifest));
  // the step runs scripts/archive/sf-route-cli.js from the checkout
  const root = new URL("..", import.meta.url).pathname;
  symlinkSync(join(root, "scripts"), join(dir, "scripts"));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "bin", "gh"), `#!/bin/bash\necho "gh $*" >> "${dir}/calls.log"\nif [ "$1" = api ]; then echo '{"workflow_runs":[]}'; fi\n`);
  chmodSync(join(dir, "bin", "gh"), 0o755);
  return dir;
}
function runRetry(manifest, prev) {
  const { y } = wf("archive.yml");
  const s = y.jobs.archive.steps.find((x) => x.name === "Start a later Snow-Forecast retry");
  const dir = retrySandbox(manifest);
  const r = spawnSync("bash", ["-e", "-c", s.run], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, CUR: "0", REPO: "o/r", SELF: "1", ...(prev ? { PREV_RELAY_FAILED: prev } : {}) } });
  let calls = ""; try { calls = readFileSync(join(dir, "calls.log"), "utf8"); } catch { /* none */ }
  return { ...r, calls };
}

test("retry after the relay was set aside passes prev_relay_failed=1; a clean relay passes 0; an earlier failure is carried on", (t) => {
  try { execFileSync("jq", ["--version"]); } catch { return t.skip("jq not installed here"); }
  const refusedWith = (relay) => ({ collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "refused", route: { perRoute: { relay } } } } } });
  let r = runRetry(refusedWith({ setAside: "refused (HTTP 403) before serving any page" }));
  assert.match(r.calls, /gh workflow run archive\.yml --ref main -f retry_attempt=1 -f prev_relay_failed=1/, r.stderr);
  r = runRetry(refusedWith({ requests: 357 }));
  assert.match(r.calls, /-f retry_attempt=1 -f prev_relay_failed=0/);
  r = runRetry(refusedWith({ requests: 357 }), "1");
  assert.match(r.calls, /-f prev_relay_failed=1/);
  // a direct-mode attempt passes 0; an attempt with no route record (round 3: doubt) or an unreadable manifest passes 1
  r = runRetry({ collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "refused", route: { mode: "direct" } } } } });
  assert.match(r.calls, /-f prev_relay_failed=0/);
  r = runRetry({ collect: { complete: true }, sources: { "snow-forecast": { ok: false, attempt: { status: "refused" } } } });
  assert.match(r.calls, /-f prev_relay_failed=1/);
});

test("archive.yml declares prev_relay_failed (default 0) and hands it to Collect; collect.js reads it", () => {
  const { y } = wf("archive.yml");
  assert.equal(y.on.workflow_dispatch.inputs.prev_relay_failed.default, "0");
  const c = y.jobs.archive.steps.find((s) => s.name === "Collect");
  assert.equal(c.env.ARCHIVE_PREV_RELAY_FAILED, "${{ inputs.prev_relay_failed || '0' }}");
  const src = readFileSync(new URL("../scripts/archive/collect.js", import.meta.url), "utf8");
  assert.match(src, /prevRelayFailed: prevRelayFailedFlag\(process\.env\.ARCHIVE_PREV_RELAY_FAILED\)/);
});
