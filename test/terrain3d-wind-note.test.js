import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// archive-scores.mjs treats a visible #cwarn as "weather not loaded" and refuses
// to archive, so a missing-wind note must use its own element.
test("missing wind does not trip the archiver's stale-weather check", () => {
  const page = readFileSync("public/terrain3d/index.html", "utf8");
  const line = page.split("\n").find((l) => l.includes("if(noWs||noWd)"));
  assert.ok(line.includes("'cwind'"));
  assert.ok(!line.includes("cwarn"));
  assert.ok(page.includes('id="cwind"'));
});
