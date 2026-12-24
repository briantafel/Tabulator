/* The done-marker listing: larger than execFileSync's 1 MB buffer, empty, and failing. A fake `aws` stands in on PATH. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { listDoneKeys } from "../scripts/archive/done-markers.js";

function withFakeAws(body, fn) {
  const dir = mkdtempSync(join(tmpdir(), "fake-aws-"));
  writeFileSync(join(dir, "aws"), `#!/usr/bin/env node\n${body}\n`);
  chmodSync(join(dir, "aws"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${before}`;
  try { return fn(dir); } finally { process.env.PATH = before; rmSync(dir, { recursive: true, force: true }); }
}
const ARGS = { bucket: "b", endpoint: "https://x.invalid" };
const FAILS = `process.stderr.write("An error occurred (InternalError) when calling ListObjectsV2"); process.exit(255);`;

test("a listing well over 1 MB is read whole", () => {
  const body = `const k = Array.from({ length: 40000 }, (_, i) => "backfill/done/wind-asos-2025-01-STATION" + i + ".json");
process.stdout.write(JSON.stringify([...k, "backfill/done/snotel-2024.json"]));`;
  const done = withFakeAws(body, () => listDoneKeys(ARGS));
  assert.equal(done.size, 40001);
  assert.ok(done.has("snotel-2024") && done.has("wind-asos-2025-01-STATION39999"));
});

test("an empty prefix is an empty set", () => {
  for (const out of ["null\n", ""]) assert.equal(withFakeAws(`process.stdout.write(${JSON.stringify(out)});`, () => listDoneKeys(ARGS)).size, 0);
});

test("a failed or cut-off listing throws", () => {
  assert.throws(() => withFakeAws(FAILS, () => listDoneKeys(ARGS)), /could not list the done markers.*InternalError/);
  assert.throws(() => withFakeAws(`process.stdout.write('["backfill/done/a.js');`, () => listDoneKeys(ARGS)), /could not list the done markers/);
});

test("the backfill runner stops before any piece when the listing fails", () => {
  withFakeAws(FAILS, (dir) => {
    const r = spawnSync(process.execPath, ["scripts/archive/backfill-runner.js", join(dir, "work")], { encoding: "utf8", timeout: 60000,
      env: { ...process.env, R2_BUCKET: "b", R2_ACCOUNT_ID: "x", BACKFILL_LOCAL_BUCKET: "", REFILL_RESORTS: "", BACKFILL_ONLY: "" } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /could not list the done markers/);
    assert.doesNotMatch(r.stderr, /to go|✓|✗/);
  });
});
