/* The new workflow's shape (text checks only: no YAML library, so this suite needs no `npm ci`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("../../", import.meta.url).pathname;
const yml = readFileSync(ROOT + ".github/workflows/gate-tests.yml", "utf8");
const pkg = JSON.parse(readFileSync(ROOT + "package.json", "utf8"));

test("gate-tests.yml: triggers, node 20, bash on every run step, limits on every step", () => {
  assert.match(yml, /on:\n {2}push:\n {4}branches: \[main\]\n {4}paths:\n {6}- "scripts\/ops\/\*\*"\n {6}- "test\/ops\/\*\*"/);
  assert.match(yml, /workflow_dispatch:/);
  assert.equal((yml.match(/node-version: "20"/g) ?? []).length, 2);
  const runs = (yml.match(/^\s+run: /gm) ?? []).length, shells = (yml.match(/^\s+shell: bash$/gm) ?? []).length;
  assert.equal(runs, 2);
  assert.equal(shells, runs, "every run step says shell: bash");
  const steps = (yml.match(/^ {6}- (uses|name):/gm) ?? []).length, limits = (yml.match(/^\s+timeout-minutes: /gm) ?? []).length;
  assert.ok(limits >= steps + 2, `${limits} limits for ${steps} steps and 2 jobs`);
});

test("gate-tests.yml: no arithmetic or string-building inside ${{ }}", () => {
  for (const m of yml.matchAll(/\$\{\{([^}]*)\}\}/g)) assert.doesNotMatch(m[1], /[+*/]|\s-\s|\d\s*[<>]/, m[0]);
});

test("gate-tests.yml: read-only by default; issues: write only in the alert job", () => {
  const top = yml.slice(0, yml.indexOf("jobs:"));
  assert.match(top, /permissions:\n {2}contents: read\n/);
  assert.ok(!top.includes("issues: write"));
  const alert = yml.slice(yml.indexOf("  alert:"));
  assert.equal((yml.match(/issues: write/g) ?? []).length, 1);
  assert.match(alert, /permissions:\n {6}contents: read\n {6}issues: write/);
  assert.ok(!yml.slice(0, yml.indexOf("  alert:")).includes("issues: write"), "the test job cannot write issues");
  assert.ok(!/contents: write|actions: write/.test(yml));
});

test("gate tests are outside the glob npm test (pages.yml) runs, so they can never block a deploy", () => {
  assert.match(pkg.scripts.test, /^node --test test\/\*\.test\.js$/);
  assert.ok(!pkg.scripts.test.includes("ops"));
});
