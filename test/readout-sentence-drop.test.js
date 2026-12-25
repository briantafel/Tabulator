import test from "node:test";
import assert from "node:assert/strict";
import { readoutClashes, dropClashing } from "../src/lib/readout.js";

const day = (dow, inches, base = "snow") => ({ date: "2026-12-27", dow, in: inches, tiers: { base, mid: "snow", top: "snow" } });
const res = (name, days) => ({ name, days });
const coast = (base) => ({ key: "the Coast Mountains", resorts: [res("Cypress Mountain", [day("Sunday", 8, base)])] });
const rockies = (lead) => ({ key: "the central Rockies", resorts: [
  res("Steamboat", [day("Sunday", lead)]), res("Vail", [day("Sunday", 2)]), res("Arapahoe Basin", [day("Sunday", 2)])] });

test("rain at the base passes only when our base tier has rain or mix", () => {
  const s = "Rain falls at the base of Cypress Sunday.";
  assert.deepEqual(readoutClashes(s, coast("rain")), []);
  assert.deepEqual(readoutClashes(s, coast("mix")), []);
  assert.equal(readoutClashes(s, coast("snow")).length, 1);
  assert.equal(readoutClashes("Rain falls at Cypress Sunday.", coast("rain")).length, 1);
});

test("light snow with no resort named is judged on the typical resort", () => {
  const s = "Quick systems bring light snow Sunday.";
  assert.deepEqual(readoutClashes(s, rockies(6)), []);
  assert.equal(readoutClashes(s, rockies(14)).length, 1); // the leader has a huge day
  assert.equal(readoutClashes("Light snow at Steamboat Sunday.", rockies(6)).length, 1);
});

test("only the failing sentence, and one that leans on it, is dropped", () => {
  const g = rockies(8);
  const clashes = (s) => readoutClashes(s, g);
  assert.equal(dropClashing("Mt. Baker is cold. Light snow at Steamboat Sunday. It tapers late. Winds are strong.", clashes),
    "Mt. Baker is cold. Winds are strong.");
  assert.equal(dropClashing("Light snow at Steamboat Sunday.", clashes), null);
  assert.equal(dropClashing("Winds are strong.", clashes), null);
});
