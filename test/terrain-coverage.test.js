import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const json = (p) => JSON.parse(read(p));
const anchored = new Set(read(".github/workflows/terrain-refresh.yml").match(/inputs\.anchor \|\| '([^']*)'/)[1].split(" "));
const hidden = json("src/data/terrain-hidden.json");
delete hidden._note;
const skips = json("scripts/maps/terrain-skip.json");

test("every app resort's terrain map is anchored to the sheet, hidden, or held out of the refresh", () => {
  const loose = json("src/data/resorts.json").resorts
    .filter((r) => !r.archiveOnly && !anchored.has(r.id) && !hidden[r.id] && !skips[r.id])
    .map((r) => r.id);
  assert.deepEqual(loose, []);
});

test("a hidden map says why and since when, and the sheet reads the list", () => {
  for (const e of Object.values(hidden)) assert.ok(e.reason && e.since);
  assert.match(read("src/components/TerrainMap.jsx"), /!HIDDEN\[id\] && idx\?\.\[id\]/);
});
