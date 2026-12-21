import { test } from "node:test";
import assert from "node:assert/strict";
import { minutesToNextSlot } from "../scripts/ops/archive-slot.js";
import { SCHEDULE } from "../workers/scheduler/index.js";

const at = (s) => Date.parse(s);
test("archive-slot: reads the Worker table (06:45 and 21:45 UTC) and counts minutes to the next one", () => {
  assert.deepEqual(SCHEDULE.filter((s) => s.file === "archive.yml").map((s) => [s.offset, s.minute]).sort(), [[21, 45], [6, 45]].sort());
  assert.equal(minutesToNextSlot(at("2026-12-18T21:07:00Z")), 38);
  assert.equal(minutesToNextSlot(at("2026-12-18T21:45:00Z")), 0);
  assert.equal(minutesToNextSlot(at("2026-12-18T21:46:00Z")), 539);
  assert.equal(minutesToNextSlot(at("2026-12-18T23:30:00Z")), 435);
});
test("archive-slot: dow filter and a missing workflow are honoured / loud", () => {
  const sch = [{ file: "x.yml", every: 24, offset: 14, dow: 1 }]; // Monday 14:07
  assert.equal(minutesToNextSlot(at("2026-12-21T14:00:00Z"), { file: "x.yml", schedule: sch }), 7); // 2026-12-21 is a Monday
  assert.equal(minutesToNextSlot(at("2026-12-21T14:08:00Z"), { file: "x.yml", schedule: sch }), 7 * 24 * 60 - 1);
  assert.throws(() => minutesToNextSlot(Date.now(), { file: "nope.yml" }), /not in the Worker schedule/);
});
