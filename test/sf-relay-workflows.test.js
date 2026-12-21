/* Relay trial workflows (2026-12-21): nothing new runs by itself, and no secret is ever echoed. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import YAML from "yaml";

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
   runs, the relay fetcher and route are passed only for relay/trial, and a route problem prints ::error and exits 1. */
test("collect.js wiring: route read, relay passed only off direct, a route problem is loud and ends the run red", () => {
  const src = readFileSync(new URL("../scripts/archive/collect.js", import.meta.url), "utf8");
  assert.match(src, /const sfRoute = wanted\("snow-forecast"\) \? resolveRoute\(\{ \.\.\.\(await readSwitch\(\)\), env: process\.env/);
  assert.match(src, /const sfIo = sfRoute && sfRoute\.mode !== "direct" \? \{ relayFetch: makeRelayFetch/);
  assert.match(src, /\.\.\.\(sfIo \? \{ io: sfIo, route: sfRoute \} : \{\}\)/);
  assert.match(src, /if \(sfRoute\.problem\) console\.log\(`::error title=archive route switch::/);
  assert.match(src, /if \(sfRoute\?\.problem\) \{\n\s+log\([^\n]+\);\n\s+process\.exit\(1\);\n\}/);
  assert.match(src, /manifest\.paidSourceRoute = \{ switch: ROUTE_KEY, \.\.\.sfRoute \}/);
  assert.doesNotMatch(src, /SF_RELAY_TOKEN[^\n]*log\(|log\([^\n]*SF_RELAY/);
});
