import { test } from "node:test";
import assert from "node:assert/strict";
import { outlook, RANGES, membersOf, titleOf } from "../src/lib/outlook.js";
import resortData from "../src/data/resorts.json" with { type: "json" };

const NOW = new Date("2026-11-01T12:00:00");
const days = (cm) => cm.map((snow, i) => ({ date: `2026-11-0${i + 1}`, snow }));
// Adjacent red segments read as one bracket, as they look on screen.
const say = (segs) => {
  let out = "", open = false;
  for (const s of segs) {
    if (s.hot && !open) { out += "["; open = true; }
    if (!s.hot && open) { out += "]"; open = false; }
    out += s.t;
  }
  return out + (open ? "]" : "");
};
const feed = (snowById) => resortData.resorts.map((r) => ({
  id: r.id, name: r.name, days: days(snowById[r.id] ?? [0, 0, 0, 0, 0, 0]),
}));

test("every resort has a range", () => {
  for (const r of resortData.resorts.filter((x) => !x.archiveOnly)) assert.ok(RANGES[r.id], `${r.id} has no range`);
});

test("Brian's own example comes out as he wrote it", () => {
  const s = say(outlook(feed({
    "big-sky": [0, 10, 15, 10, 8, 0], "jackson-hole": [0, 5, 8, 6, 0, 0],
    telluride: [0, 0, 3, 4, 0, 0],
  }), { now: NOW }));
  assert.equal(s,
    'A moderate storm is moving through [the Rockies], with up to [17"] falling over ' +
    "[the next 5 days]. The best bet for snow is [the northern Rockies], with [Montana] " +
    "the strongest move right now.");
});

test("a one-state range names the resort, not the state again", () => {
  const s = say(outlook(feed({ kirkwood: [0, 20, 20, 0, 0, 0], palisades: [0, 10, 5, 0, 0, 0] }), { now: NOW }));
  assert.match(s, /best bet for snow is \[Tahoe\], with \[Kirkwood\]/);
});

test("the storm's ranges are listed in the order it reaches them", () => {
  const s = say(outlook(feed({ kirkwood: [20, 10, 0, 0, 0, 0], alta: [0, 5, 15, 0, 0, 0], telluride: [0, 0, 5, 15, 0, 0] }), { now: NOW }));
  assert.match(s, /through \[the Sierra, the Wasatch and the Rockies\]/);
});

test("a quiet week says so instead of inventing a storm", () => {
  assert.equal(say(outlook(feed({ stowe: [1, 0, 0, 0, 0, 0] }), { now: NOW })),
    "No significant snow anywhere in the next 6 days.");
});

test("days before today are not counted", () => {
  // All the snow is on the 1st; viewed from the 3rd there is none left.
  const s = say(outlook(feed({ alta: [40, 0, 0, 0, 0, 0] }), { now: new Date("2026-11-03T12:00:00") }));
  assert.match(s, /^No significant snow/);
});

test("the ranges and the closing place are tappable, nothing else is", () => {
  const segs = outlook(feed({
    kirkwood: [0, 20, 20, 0, 0, 0], palisades: [0, 10, 5, 0, 0, 0],
    alta: [0, 0, 10, 0, 0, 0], "big-sky": [0, 0, 0, 12, 0, 0],
  }), { now: NOW });
  const links = segs.filter((s) => s.link).map((s) => s.t);
  assert.deepEqual(links, ["Sierra", "Wasatch", "Rockies", "Tahoe", "Kirkwood"]);
  const kirk = segs.find((s) => s.t === "Kirkwood").link;
  assert.deepEqual(membersOf(kirk), ["kirkwood"]);
  assert.deepEqual(membersOf({ kind: "range", key: "the Wasatch" }).sort(),
    ["alta", "brighton", "park-city", "powder-mountain", "snowbasin", "snowbird", "solitude"]);
});

test("a state or a part of the Rockies opens just those resorts", () => {
  const segs = outlook(feed({ "big-sky": [0, 10, 15, 10, 8, 0], "jackson-hole": [0, 5, 8, 6, 0, 0] }), { now: NOW });
  const best = segs.find((s) => s.t === "northern Rockies").link;
  assert.equal(titleOf(best), "Northern Rockies");
  assert.deepEqual(membersOf(best).sort(), ["big-sky", "grand-targhee", "jackson-hole", "sun-valley", "whitefish"]);
  const state = segs.find((s) => s.t === "Montana").link;
  assert.deepEqual(membersOf(state).sort(), ["big-sky", "whitefish"]);
});

test("Tahoe and the Eastern Sierra are the Sierra's best-bet parts", () => {
  const s = say(outlook(feed({ kirkwood: [0, 20, 20, 0, 0, 0], heavenly: [0, 15, 10, 0, 0, 0], mammoth: [0, 5, 0, 0, 0, 0] }), { now: NOW }));
  assert.match(s, /through \[the Sierra\]/, "the moving-through list stays at range level");
  assert.match(s, /best bet for snow is \[Tahoe\], with \[Kirkwood\]/, "no article before Tahoe");
});

test("the Cascades name a state when Oregon and Washington both count", () => {
  const s = say(outlook(feed({ "mt-baker": [0, 30, 20, 0, 0, 0], "mt-bachelor": [0, 25, 30, 0, 0, 0], crystal: [0, 5, 5, 0, 0, 0] }), { now: NOW }));
  assert.match(s, /through \[the Cascades\]/);
  assert.match(s, /best bet for snow is \[the Cascades\], with \[(Washington|Oregon)\]/);
});

test("Tahoe names the resort even though Mt. Rose is in Nevada", () => {
  const s = say(outlook(feed({ "mt-rose": [0, 25, 20, 0, 0, 0], northstar: [0, 20, 15, 0, 0, 0] }), { now: NOW }));
  assert.match(s, /best bet for snow is \[Tahoe\], with \[Mt\. Rose\]/);
});

test("namePeak: goes from regional to local, amount last (Brian's 2026-12-18 example)", () => {
  const s = say(outlook(feed({
    "mt-bachelor": [0, 25, 30, 20, 10, 0], "mt-baker": [0, 20, 20, 10, 5, 0], crystal: [0, 5, 5, 0, 0, 0],
    fernie: [0, 10, 15, 5, 0, 0], "big-sky": [0, 5, 10, 5, 0, 0],
  }), { now: NOW, namePeak: true }));
  assert.match(s, /^A \w+ storm is moving through \[.*the Cascades.*\]\. The best bet for snow is \[the Cascades\]\. /);
  assert.match(s, /\[Oregon\] is the strongest move with up to \[\d+"\] falling at \[Mt\. Bachelor\] over \[the next 5 days\]\.$/);
  assert.doesNotMatch(s, /right now|, with /);
});

test("namePeak: the amount is the deepest resort in the closing place, not elsewhere", () => {
  // Kirkwood is the single deepest in the country; the Wasatch wins on its top two.
  // cm: Kirkwood 100, Mt. Rose 70 (Tahoe 85) vs Brighton 95, Solitude 92 (Wasatch 93.5).
  const snow = { kirkwood: [75, 3, 0, 13, 1, 8], "mt-rose": [56, 3, 0, 6, 0, 5],
    brighton: [37, 31, 5, 1, 21, 0], solitude: [33, 30, 5, 1, 23, 0] };
  const s = say(outlook(feed(snow), { now: NOW, namePeak: true }));
  // The Wasatch is all Utah, so the sentence closes on the resort, with the resort's own 37", not Kirkwood's 39".
  assert.match(s, /best bet for snow is \[the Wasatch\]\. \[Brighton\] is the strongest move with up to \[37"\] falling over \[the next 6 days\]\./);
  assert.doesNotMatch(s, /Kirkwood/);
  // Off: the old sentence, unchanged.
  const off = say(outlook(feed(snow), { now: NOW }));
  assert.match(off, /, with up to \[\d+"\] falling over \[the next/);
  assert.match(off, /best bet for snow is \[the Wasatch\], with \[Brighton\] the strongest move right now\.$/);
});

test("namePeak: a resort that closes the sentence is not named twice", () => {
  const s = say(outlook(feed({ kirkwood: [0, 20, 20, 0, 0, 0], palisades: [0, 10, 5, 0, 0, 0] }), { now: NOW, namePeak: true }));
  assert.match(s, /best bet for snow is \[Tahoe\]\. \[Kirkwood\] is the strongest move with up to \[16"\] falling over \[the next 3 days\]\.$/);
  assert.doesNotMatch(s, / at \[/);
});

test("namePeak: a one-day storm says today, and cm comes through", () => {
  const one = say(outlook(feed({ alta: [0, 20, 0, 0, 0, 0] }), { now: new Date("2026-11-02T12:00:00"), namePeak: true }));
  assert.match(one, /\[Alta\] is the strongest move with up to \[8"\] falling \[today\]\.$/);
  const cm = say(outlook(feed({ kirkwood: [0, 20, 20, 0, 0, 0] }), { now: NOW, namePeak: true, metric: true }));
  assert.match(cm, /with up to \[40cm\] falling/);
});

test("namePeak: the ranges, state and resort are all still tappable", () => {
  const segs = outlook(feed({ "mt-bachelor": [0, 25, 30, 0, 0, 0], "mt-baker": [0, 20, 20, 0, 0, 0] }), { now: NOW, namePeak: true });
  const links = segs.filter((x) => x.link).map((x) => x.t);
  assert.deepEqual(links, ["Cascades", "Cascades", "Oregon", "Mt. Bachelor"]);
  assert.deepEqual(membersOf(segs.find((x) => x.t === "Oregon").link).sort(), ["mt-bachelor", "mt-hood-meadows", "mt-hood-skibowl", "timberline"]);
  assert.deepEqual(membersOf(segs.find((x) => x.t === "Mt. Bachelor").link), ["mt-bachelor"]);
});

/* radar.rockiesParts (Brian, 2026-12-31): the list names the part of the Rockies getting snow, not "the Rockies". */
const bothWays = (week) => [say(outlook(feed(week), { now: NOW })), say(outlook(feed(week), { now: NOW, parts: true }))];

test("Rockies by part: one part, two parts, three parts, north to south", () => {
  const [off, one] = bothWays({ "big-sky": [0, 10, 15, 10, 8, 0] });
  assert.match(off, /through \[the Rockies\]/);
  assert.match(one, /through \[the northern Rockies\]/);
  assert.match(bothWays({ "big-sky": [0, 20, 0, 0, 0, 0], taos: [0, 18, 0, 0, 0, 0] })[1], /through \[the northern and southern Rockies\]/);
  assert.match(bothWays({ taos: [0, 20, 0, 0, 0, 0], vail: [0, 18, 0, 0, 0, 0], "big-sky": [0, 16, 0, 0, 0, 0] })[1],
    /through \[the northern, central and southern Rockies\]/);
});

test("Rockies by part: a part under the range's own threshold is not named; the other ranges and the rest of the text do not move", () => {
  const [off, on] = bothWays({ kirkwood: [0, 40, 0, 0, 0, 0], alta: [0, 0, 30, 0, 0, 0], "big-sky": [0, 0, 0, 20, 0, 0], taos: [0, 0, 0, 3, 0, 0] });
  assert.match(off, /through \[the Sierra, the Wasatch and the Rockies\]/);
  assert.equal(on, off.replace("the Rockies]", "the northern Rockies]"));
  // the Rockies under the threshold as a whole: not named either way
  const [a, b] = bothWays({ kirkwood: [0, 60, 0, 0, 0, 0], vail: [0, 3, 0, 0, 0, 0] });
  assert.equal(a, b);
});

test("Rockies by part: each part opens only its own resorts; Telluride is central", () => {
  const segs = outlook(feed({ "big-sky": [0, 20, 0, 0, 0, 0], telluride: [0, 18, 0, 0, 0, 0] }), { now: NOW, parts: true });
  const link = (t) => segs.find((s) => s.t === t).link;
  assert.equal(titleOf(link("northern")), "Northern Rockies");
  assert.ok(membersOf(link("northern")).includes("big-sky") && !membersOf(link("northern")).includes("telluride"));
  assert.ok(membersOf(link("central Rockies")).includes("telluride") && !membersOf(link("central Rockies")).includes("wolf-creek"));
});

test("Rockies by part: the Canadian Rockies are untouched", () => {
  const [off, on] = bothWays({ "lake-louise": [0, 20, 0, 0, 0, 0] });
  assert.equal(on, off);
});
