import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { markerCounts } from "../scripts/archive/wind-backfill.js";

const root = new URL("..", import.meta.url);
const python = (cases) => JSON.parse(execFileSync("python3", ["scripts/wind/markers.py"], { cwd: root, input: JSON.stringify(cases), encoding: "utf8" }));
const old = (month, at, rows = 900) => [{ month, at, rows }, month];

test("the wind test accepts a done marker exactly when the history loader does", () => {
  const cases = [
    old("2024-01", "2026-12-23T15:00:00.000Z"), old("2024-01", "2026-12-23T15:00:00.000Z", 0),
    old("2024-01", "2024-02-01T00:00:00.000Z"), old("2024-01", "2024-01-31T23:59:59.999Z"), old("2024-01", "2024-01-15T12:00:00.000Z"),
    old("2023-12", "2024-01-01T00:00:00.000Z"), old("2023-12", "2023-12-31T23:59:59.999Z"),
    old("2026-12", "2026-12-23T15:00:00.000Z"), old("2026-12", "2026-12-23T15:00:00.000Z", 0),
    [{ month: "2024-01", to: "2024-02-01", from: "2024-01-01", at: "2026-12-24T00:00:00.000Z", rows: 5 }, "2024-01"],
  ];
  const loader = cases.map(([m]) => markerCounts(m, "iem-asos"));
  assert.ok(loader.includes(true) && loader.includes(false));
  assert.deepEqual(python(cases), loader);
});

test("where the loader has nothing to go on, the wind test says no", () => {
  const cases = [[{ month: "2024-01", rows: 3 }, "2024-01"], [{ at: "2026-12-23T15:00:00Z", rows: 3 }, "2024-01"],
    old("2024-02", "2026-12-23T15:00:00Z").with(1, "2024-01"), [{ month: "2024-01", to: "2024-02-01" }, "2024-01"],
    old("2024-01", "not a time"), [null, "2024-01"]];
  assert.deepEqual(python(cases), cases.map(() => false));
});

test("the workflows' test steps keep made-up PASS lines out of the run summary", () => {
  for (const [file, run] of [["station-gust.yml", "python3 -m pytest -q scripts/archive/test_station_gust.py"], ["wind-test.yml", "python3 -m pytest -q scripts/wind"]]) {
    const yml = readFileSync(new URL(`.github/workflows/${file}`, root), "utf8");
    // on the command itself: a step's env cannot overwrite a GITHUB_* variable
    assert.ok(yml.includes(`run: GITHUB_STEP_SUMMARY= ${run}\n`), file);
  }
});
