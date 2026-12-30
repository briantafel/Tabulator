import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import worker, { due, DEFAULT_MINUTE, SCHEDULE } from "../workers/scheduler/index.js";

const wf = parse(readFileSync(new URL("../.github/workflows/wind-dev.yml", import.meta.url), "utf8"));

test("the Worker starts wind-dev Tuesdays 16:07 UTC and no other time", () => {
  for (let dow = 0; dow < 7; dow++) {
    const hours = [...Array(24).keys()].filter((h) => due(h, SCHEDULE, DEFAULT_MINUTE, dow).includes("wind-dev.yml"));
    assert.deepEqual(hours, dow === 2 ? [16] : [], `weekday ${dow}`);
  }
});

test("the dispatch the Worker sends says mode week (sample stores nothing)", async (t) => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { status: 204 }; });
  t.mock.method(console, "log", () => {});
  await worker.scheduled({ scheduledTime: Date.parse("2027-01-05T16:07:00Z") }, { GITHUB_TOKEN: "test", REPO: "o/r" });
  const mine = sent.filter((s) => s.url.includes("/workflows/wind-dev.yml/"));
  assert.deepEqual(mine.map((s) => s.body), [{ ref: "main", inputs: { mode: "week" } }]);
  assert.ok(wf.on.workflow_dispatch.inputs.mode.options.includes("week"));
});

test("a failed or cancelled run opens an issue that carries the run link and nothing from the run", () => {
  const step = wf.jobs["wind-dev"].steps.at(-1);
  assert.equal(step.if, "failure() || cancelled()");
  assert.equal(wf.permissions.issues, "write");
  assert.match(step.with.script, /const body = `Run: \$\{context\.serverUrl\}\/\$\{owner\}\/\$\{repo\}\/actions\/runs\/\$\{context\.runId\}`;/);
  assert.doesNotMatch(step.with.script, /readFileSync|process\.env/);
});

test("a run started without a mode is a week run, so a rerun cannot turn the health check green without doing the week", async () => {
  const { readFile } = await import("node:fs/promises");
  const yml = await readFile(new URL("../.github/workflows/wind-dev.yml", import.meta.url), "utf8");
  assert.match(yml, /options: \[sample, pull, week, score-past\]\n\s+default: week\n/);
});
