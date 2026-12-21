import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

const load = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8"));

test("refit-blend has the deduped alert issue step on failure or cancel, and can write issues", () => {
  const w = load("refit-blend.yml");
  assert.equal(w.permissions.issues, "write");
  assert.equal(w.permissions.contents, "write");
  const s = w.jobs.refit.steps.at(-1);
  assert.match(s.name, /Open an issue on failure/);
  assert.equal(s.if, "failure() || cancelled()");
  assert.match(s.with.script, /listForRepo/);
  assert.match(s.with.script, /labels: "refit-failure"/);
  assert.match(s.with.script, /createComment/);
  // it comes after the step that turns a reverted/failed refit red
  assert.ok(w.jobs.refit.steps.findIndex((x) => /Fail loudly/.test(x.name)) < w.jobs.refit.steps.length - 1);
});
