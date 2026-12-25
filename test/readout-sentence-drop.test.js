import test from "node:test";
import assert from "node:assert/strict";
import { readoutClashes, dropClashing, carryForward, regionBasis, salvageReadout } from "../src/lib/readout.js";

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

test("base rain: no excuse for summit claims, snowy-base days or a snowy-base resort", () => {
  const g = { key: "the Coast Mountains", resorts: [
    res("Cypress Mountain", [day("Friday", 9, "mix"), day("Saturday", 8, "snow")]),
    res("Whistler", [day("Friday", 7, "snow")])] };
  for (const t of ["Rain falls from base to summit at Cypress Friday.", "Rain falls from top to bottom at Cypress Friday.",
    "Rain at both the base and summit of Cypress Friday.", "Rain at the base of Cypress Friday and Saturday.",
    "Rain at the base of Cypress all week.", "Rain at the base of Cypress and Whistler Friday.",
    "Heavy rain at Cypress Friday washes out the base."]) assert.equal(readoutClashes(t, g).length, 1, t);
  assert.deepEqual(readoutClashes("Rain at the base of Cypress Friday.", g), []);
});

test("light snow everywhere is judged on the leader", () => {
  for (const t of ["Every resort sees light snow Sunday.", "Only light snow falls everywhere Sunday."])
    assert.equal(readoutClashes(t, rockies(11)).length, 1, t);
});

test("a trimmed region ships only with its leader and figure, and stays marked", () => {
  const g = rockies(8); g.resorts[0].totalIn = 10; g.resorts[0].peak = { dow: "Sunday", in: 8 };
  const facts = { quiet: false, regions: [g] };
  const good = 'Steamboat leads with 10". Light snow at Steamboat Sunday.';
  const scrap = "Winds are strong. Light snow at Steamboat Sunday.";
  const draft = (text) => ({ regions: [{ key: g.key, text }], overview: null, ahead: null });
  assert.equal(salvageReadout([draft(scrap)], facts), null);
  const out = salvageReadout([draft(good)], facts);
  assert.equal(out.regions[0].text, 'Steamboat leads with 10".');
  assert.equal(out.regions[0].trimmed, true);
  const now = new Date("2026-12-27T00:00:00Z");
  const prev = { writer: "claude", writtenAt: now.toISOString(), regions: [{ ...out.regions[0], basis: regionBasis(g) }] };
  assert.equal(carryForward(prev, facts, now).complete, false);
});

test('a region led by a "Mt." resort can be trimmed too', () => {
  const g = rockies(8); g.resorts[0].name = "Mt. Baker"; g.resorts[0].totalIn = 47;
  const out = salvageReadout([{ regions: [{ key: g.key, text: 'Mt. Baker leads with 47". Light snow at Mt. Baker Sunday.' }], overview: null, ahead: null }], { quiet: false, regions: [g] });
  assert.equal(out.regions[0].text, 'Mt. Baker leads with 47".');
});
