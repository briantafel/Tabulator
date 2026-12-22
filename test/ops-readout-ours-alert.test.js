// The "ours" read-out step is continue-on-error, so only the final fail step can turn its failure into a red run
// (and so into an alert issue). It must do that AFTER everything else has been published.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";

const CASES = [
  { file: "forecast.yml", job: "fetch", publish: ["Commit the forecast", "Commit the weather row and read-out", "Redeploy the site (weather row and read-out)"] },
  { file: "blend.yml", job: "blend", publish: ["Commit our forecast", "Redeploy the site", "Upload to R2"] },
];

for (const { file, job, publish } of CASES) {
  const steps = parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8")).jobs[job].steps;
  const fail = steps.findIndex((s) => s.name?.startsWith("Fail the run if"));

  test(`${file}: a failed Tabulator read-out turns the run red, after publishing, and raises the issue`, () => {
    const ro = steps.find((s) => s.id === "readout_ours");
    assert.equal(ro["continue-on-error"], true, "the read-out must not cost the data its commit");
    assert.ok(steps[fail].if.split("||").some((c) => c.trim() === "steps.readout_ours.outcome == 'failure'"), "final fail step ignores readout_ours");
    for (const name of publish) {
      const at = steps.findIndex((s) => s.name === name);
      assert.ok(at >= 0 && at < fail, `${name} must run before the fail step`);
    }
    const issue = steps.findIndex((s) => s.name === "Open an issue on failure");
    assert.ok(issue > fail && /failure\(\)/.test(steps[issue].if));
  });

  test(`${file}: the fail step prints an ::error:: naming the Tabulator read-out, only when it failed`, () => {
    const run = (ours) => {
      const script = steps[fail].run.replace(/\$\{\{ steps\.(\w+)\.outcome \}\}/g, (_, id) => (id === "readout_ours" ? ours : "success"));
      return spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", script], { encoding: "utf8" });
    };
    const bad = run("failure");
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /^::error::Tabulator snowfall read-out .*failed/m);
    assert.doesNotMatch(run("success").stdout, /Tabulator snowfall read-out/);
  });
}
