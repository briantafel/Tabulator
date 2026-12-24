import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, { due, SCHEDULE } from "../workers/scheduler/index.js";
import { decide, MARK } from "../scripts/ops/wind-world-gate.js";

const yml = readFileSync(new URL("../.github/workflows/wind-world.yml", import.meta.url), "utf8");

test("the Worker starts the live wind pull at 02, 08, 14 and 20 UTC", () => {
  assert.deepEqual([...Array(24).keys()].filter((h) => due(h).includes("wind-world.yml")), [2, 8, 14, 20]);
});

async function send(at, answer = () => new Response(null, { status: 204 })) {
  const sent = {}, real = globalThis.fetch, log = console.log;
  globalThis.fetch = async (url, o) => { const f = url.split("/workflows/")[1].split("/")[0]; sent[f] = JSON.parse(o.body); return answer(f); };
  console.log = () => {};
  try { await worker.scheduled({ scheduledTime: Date.parse(at) }, { GITHUB_TOKEN: "x", REPO: "o/r" }); }
  finally { globalThis.fetch = real; console.log = log; }
  return sent;
}

test("the dispatch says live and not dry; other workflows still get only the ref", async () => {
  const sent = await send("2026-12-24T02:07:00Z");
  assert.deepEqual(sent["wind-world.yml"], { ref: "main", inputs: { mode: "live", dry_run: "false", clock: "true" } });
  assert.deepEqual(sent["wind-obs.yml"], { ref: "main" });
});

test("every input the Worker sends exists in that workflow (GitHub refuses unknown inputs)", () => {
  for (const { file, inputs } of SCHEDULE.filter((s) => s.inputs)) {
    const y = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");
    for (const k of Object.keys(inputs)) assert.match(y, new RegExp(`^      ${k}:$`, "m"), `${file}: ${k}`);
  }
});

test("a 422 on a dispatch with inputs is loud unless the workflow is disabled", async () => {
  const only = (body) => (f) => (f === "wind-world.yml" ? new Response(body, { status: 422 }) : new Response(null, { status: 204 }));
  await assert.rejects(send("2026-12-24T02:07:00Z", only('{"message":"Unexpected inputs provided"}')), /wind-world\.yml: HTTP 422/);
  await send("2026-12-24T02:07:00Z", only('{"message":"Cannot trigger a \'workflow_dispatch\' on a disabled workflow"}'));
});

test("manual runs stay dry by default and are never gated; the marker step matches the gate", () => {
  assert.match(yml, /dry_run:\n(.*\n){2} {8}default: true/);
  assert.match(yml, /clock:\n(.*\n){2} {8}default: false/);
  assert.match(yml, /if: github\.event_name == 'schedule' \|\| inputs\.clock\n/);
  assert.ok(yml.includes(`- name: ${MARK}\n`));
});

const NOW = Date.parse("2026-12-24T08:07:00Z");
const gh = (stepAt, name = MARK, conclusion = "success") => ([path]) => path.includes("/jobs")
  ? { jobs: [{ steps: [{ name, conclusion, completed_at: stepAt }] }] }
  : { workflow_runs: [{ id: 1, updated_at: stepAt }] };
const run = (g) => decide({ repo: "o/r", runId: "9", now: NOW, gh: g });

test("gate: skips only after a real live pull inside 4 h", () => {
  assert.equal(run(gh("2026-12-24T05:00:00Z")).skip, true);
  assert.match(run(gh("2026-12-24T05:00:00Z")).message, /^Skipped: .*run 1/);
  assert.equal(run(gh("2026-12-24T02:20:00Z")).skip, false);                      // older than 4 h
  assert.equal(run(gh("2026-12-24T05:00:00Z", MARK, "skipped")).skip, false);     // a skipped or dry run does not count
  assert.equal(run(gh("2026-12-24T05:00:00Z", "Run")).skip, false);               // a backfill's Run step does not count
});

test("gate: if GitHub cannot answer it pulls and warns", () => {
  const r = run(() => { throw new Error("HTTP 502"); });
  assert.equal(r.skip, false);
  assert.match(r.message, /^::warning::/);
});

test("only a live pull of every network counts as completed for the 4 h skip", () => {
  const cond = yml.split("- name: Live pull completed\n")[1].split("\n")[0];
  assert.match(cond, /inputs\.net == 'all'/);
  assert.match(cond, /!inputs\.station/);
});
