import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const root = new URL("..", import.meta.url).pathname;

// Runs the real script with a fake fetch: the first resort gets a 404, the rest a good answer.
const MOCK = `
const realTimeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => { process.stderr.write("limit " + ms + "\\n"); return realTimeout(ms); };
const realSet = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => realSet(fn, 0, ...a);
let n = 0;
globalThis.fetch = async (url, opts) => {
  n++;
  process.stderr.write("call " + n + (opts.signal ? " signalled" : " unbounded") + "\\n");
  if (n === 1) return new Response("nope", { status: 404 });
  const time = [], t = [], start = Date.now() - 86400e3;
  for (let d = 0; d < 14; d++) for (let h = 0; h < 24; h++) {
    time.push(new Date(start + d * 86400e3).toISOString().slice(0, 10) + "T" + String(h).padStart(2, "0") + ":00"); t.push(-5);
  }
  const hourly = { time }, hourly_units = {};
  for (const m of new URL(url).searchParams.get("models").split(",")) { hourly["temperature_2m_" + m] = t; hourly_units["temperature_2m_" + m] = "°C"; }
  return new Response(JSON.stringify({ hourly, hourly_units }), { status: 200 });
};
`;

test("temps build: each request is capped at 20 s and a failed resort is logged when it fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "temps-"));
  try {
    const mock = join(dir, "mock.mjs");
    await writeFile(mock, MOCK);
    const { stderr } = await promisify(execFile)(process.execPath, ["--import", mock, join(root, "scripts/temps/build.js"), dir]);
    assert.match(stderr, /limit 20000\n/);
    assert.doesNotMatch(stderr, /unbounded/);
    const at = (s) => stderr.indexOf(s);
    assert.ok(at("✗ ") > -1 && at("✗ ") < at("call 2 "), "the failure is logged before the next resort is asked for");
    assert.equal(stderr.split("✗ ").length - 1, 1);
    assert.ok(Object.keys(JSON.parse(await readFile(join(dir, "temps.json"), "utf8")).resorts).length > 40);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("temps.yml: the build step times out before the job does", async () => {
  const y = await readFile(join(root, ".github/workflows/temps.yml"), "utf8");
  assert.match(y, /- name: Build public\/temps\.json\n\s+timeout-minutes: 12\b/);
  assert.match(y, /\n {4}timeout-minutes: 15\n/);
});
