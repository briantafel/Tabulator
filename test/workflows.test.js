import { test } from "node:test";
import { due } from "../workers/scheduler/index.js";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parse } from "yaml";

/* CI config is code, and it broke in a way nothing else would have caught:
 * a JS template literal inside `script: |` with continuation lines at column 0
 * silently invalidated the whole file. GitHub reported five failed runs that
 * had nothing to do with scraping, and the failure-reporting step — the very
 * thing meant to surface problems — was the thing that was broken.
 *
 * Parsing the workflows in the test suite makes that a caught error rather
 * than a red X in a tab nobody is watching. */

const DIR = new URL("../.github/workflows/", import.meta.url).pathname;
const files = readdirSync(DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

test("there are workflow files to check", () => {
  assert.ok(files.length >= 2, `expected the scrape and pages workflows, found ${files}`);
});

for (const file of files) {
  test(`${file} is valid YAML with a runnable job`, () => {
    const raw = readFileSync(DIR + file, "utf8");
    let doc;
    try {
      doc = parse(raw);
    } catch (e) {
      assert.fail(`${file} does not parse: ${e.message}`);
    }

    assert.ok(doc.name, "workflow needs a name — GitHub falls back to the filename without one, " +
      "which is the visible symptom of an unparseable file");

    // `on:` is the YAML 1.1 boolean `true` once parsed. Accept either.
    const triggers = doc.on ?? doc[true];
    assert.ok(triggers && Object.keys(triggers).length, `${file} has no triggers`);

    assert.ok(doc.jobs && Object.keys(doc.jobs).length, `${file} has no jobs`);
    for (const [name, job] of Object.entries(doc.jobs)) {
      // A job that calls a reusable workflow (`uses: ./.github/workflows/x.yml`) runs on that workflow's runner.
      if (job.uses) {
        assert.match(job.uses, /^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/, `job "${name}" calls something that is not a workflow in this repo`);
        assert.ok(existsSync(DIR + job.uses.split("/").pop()), `job "${name}" calls ${job.uses}, which does not exist`);
        continue;
      }
      assert.ok(job["runs-on"], `job "${name}" has no runs-on`);
      const steps = job.steps ?? [];
      if (!steps.length && !job.uses) assert.fail(`job "${name}" has no steps`);
      for (const s of steps) {
        assert.ok(s.uses || s.run, `a step in "${name}" has neither uses nor run`);
      }
    }
  });
}

test("npm test does not rely on Node's own glob expansion", () => {
  /* `node --test 'test/*.test.js'` only works on Node >= 21 — earlier versions
     take the pattern as a literal filename and exit 1. CI was pinned to Node
     20, so the Pages build failed on its test step while the same command
     passed locally on 22. Leaving the glob UNQUOTED hands it to the shell,
     which every version expands the same way. */
  const pkg = JSON.parse(readFileSync(DIR + "../../package.json", "utf8"));
  assert.doesNotMatch(pkg.scripts.test, /['"]test\/\*/,
    "quote the test glob and it stops working on older Node");

  // And the runners must not be older than what the code is developed against.
  for (const f of ["pages.yml", "forecast.yml", "probe-reports.yml"]) {
    const raw = readFileSync(DIR + f, "utf8");
    for (const [, v] of raw.matchAll(/node-version:\s*"(\d+)"/g)) {
      assert.ok(Number(v) >= 22, `${f} pins Node ${v}; the tests need >= 22`);
    }
  }
});

test("the scrape workflow can be triggered by hand", () => {
  const doc = parse(readFileSync(DIR + "forecast.yml", "utf8"));
  const triggers = doc.on ?? doc[true];
  assert.ok("workflow_dispatch" in triggers,
    "without workflow_dispatch there is no Run workflow button, and the only " +
    "way to test a scrape is to wait for the cron");
  /* 2026-11-23: the scrape's clock is the Cloudflare Worker (workers/scheduler),
     not a GitHub cron. What this test protects is unchanged: the twice-daily
     scrape must not silently lose its schedule. (Before 11-23 that meant the
     two cron lines had to survive in this file.) */
  const raw = readFileSync(DIR + "forecast.yml", "utf8");
  assert.ok(!("schedule" in triggers),
    "forecast.yml must not also run on GitHub cron: the Worker starts it, and a second clock starts it twice");
  assert.match(raw, /scheduled by workers\/scheduler/,
    "say IN THE FILE where the schedule lives, or the next person reads a missing cron as a bug");
  const hours = [...Array(24).keys()].filter((h) => due(h).includes("forecast.yml"));
  assert.deepEqual(hours, [6, 21], "the Worker must start the scrape at 06:07 and 21:07 UTC");
});

/* 2026-11-10: resorts outside the US and Canada are archive-only. They must
   be collected (every one has a slug, a point and a time zone) but must not
   leak into the app's resort list. */
import intlData from "../src/data/resorts.json" with { type: "json" };
import { RESORT_META } from "../src/lib/forecast.js";
test("archiveOnly resorts are complete for the archive and absent from the app", () => {
  const intl = intlData.resorts.filter((r) => r.archiveOnly);
  assert.ok(intl.length >= 50, `expected the international set, got ${intl.length}`);
  for (const r of intl) {
    assert.ok(r.slugs?.length && r.tz && r.country, `${r.id} is missing slugs/tz/country`);
    assert.ok(Array.isArray(r.latlon) && r.latlon.length === 2, `${r.id} has no latlon`);
    assert.ok(!r.nws && !r.otsPath, `${r.id} should not carry US-only fields`);
  }
  const shown = new Set(RESORT_META.map((r) => r.id));
  for (const r of intl) assert.ok(!shown.has(r.id), `${r.id} leaked into RESORT_META`);
  const ids = intlData.resorts.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "duplicate resort id");
});

/* 2026-12-19: the Python tests once ran inside pages.yml, so a PyPI hiccup or a failing archive/terrain test blocked the
 * deploy that carries fresh data to the app. They live in python-tests.yml now; pages.yml must stay free of them. */
test("pages.yml deploys without Python tests or pip, and alerts on a real failure only", () => {
  const raw = readFileSync(DIR + "pages.yml", "utf8");
  assert.doesNotMatch(raw, /pip install|pytest|setup-python|scripts\/maps\/test_|scripts\/archive\/test_/, "no Python test step may sit in front of the deploy");
  const doc = parse(raw);
  assert.deepEqual(doc.jobs.alert.needs, ["build", "deploy"]);
  const cond = doc.jobs.alert.if;
  assert.match(cond, /needs\.build\.result == 'failure'/);
  assert.match(cond, /needs\.deploy\.result == 'failure'/);
  assert.doesNotMatch(cond, /cancelled/, "a run cancelled by cancel-in-progress must not raise an alert");
  assert.match(raw, /pages-deploy-failing/);
});

test("python-tests.yml runs the Python tests apart from the deploy, pinned, with a deduped alert", () => {
  const raw = readFileSync(DIR + "python-tests.yml", "utf8");
  const doc = parse(raw);
  const on = doc.on ?? doc[true];
  assert.ok("workflow_dispatch" in on && on.push.paths.includes("scripts/**"));
  assert.match(raw, /python-tests-failing/);
  const req = readFileSync(DIR + "../../scripts/requirements-python-tests.txt", "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  assert.ok(req.length >= 4 && req.every((l) => /==\d/.test(l)), `every package must be pinned: ${req}`);
  assert.match(raw, /for i in 1 2 3/);
  for (const t of ["test_regional_status.py", "test_fetch_osm.py", "test_refresh_workflow.py", "test_refresh_plan.py"]) assert.ok(raw.includes(t), t);
});
