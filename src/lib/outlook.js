/* The forecaster's paragraph under the radar grid.
 *
 * Brian's design (Figma 2142:872) and his wording, 2026-10-29:
 *
 *   A moderate storm is moving through the Rockies, with up to 17" falling
 *   over the next 5 days. The best bet for snow is the northern Rockies, with
 *   Montana the strongest move right now.
 *
 * Every word in a slot is read off the scraped numbers — no model, no prose
 * from anywhere else. It zooms in step by step: the storm, the ranges it
 * crosses, the best part of one range, then the state or resort inside it.
 *
 * 2026-12-18: with `namePeak` on (the live setting) the sentence runs strictly
 * from regional to local and the amount moves to the end, beside the place it
 * belongs to:
 *
 *   A strong storm is moving through the Cascades, the BC Interior and the
 *   Rockies. The best bet for snow is the Cascades. Oregon is the strongest
 *   move with up to 70" falling at Mt. Bachelor over the next 5 days.
 *
 * Returned as segments, like verdict.js, so the view colours the computed
 * parts without parsing its own sentence. `hot` marks the five his mock draws
 * in red; the storm's strength is drawn grey there, so it stays grey here.
 */

import { cmToIn } from "./units.js";

/* Ranges, as Brian drew the lines: the Wasatch apart from the Rockies, the
   Canadian Rockies apart from both, and the coast — Whistler — on its own.
   The Rockies split into northern, central and southern; the Sierra into
   Tahoe, the Central Sierra (Bear Valley) and the Eastern Sierra (Mammoth,
   June) — a different trip, a different
   airport, and often a different storm. Splits only ever name the best bet;
   the "moving through" list stays at range level.
   Canada, 2026-10-31 (Brian approved): the Columbia Mountains resorts move
   out of the Canadian Rockies into a new "BC Interior", split for the best
   bet into the Kootenays and the Okanagan — the names skiers use. Fernie is
   in the Rockies strictly but is filed with the Kootenays, as everyone does.
   Marmot joins the Canadian Rockies, Cypress the Coast Mountains, and the
   Quebec and Ontario resorts the Northeast, where the closing line names the
   province. Blue Mountain's snow is lake-effect off Georgian Bay, but one
   resort does not earn a range of its own. */
/* `warnIn`: the snowfall, in inches, at which the forecaster for that
   mountain issues a winter storm warning (Brian, 2026-10-30: "6\" on the
   east coast is a big day, but in Tahoe that's a moderate day"). US values
   are the NWS's own heavy-snow criteria for the forecast zone each resort's
   `nws` point falls in, read from weather.gov/snow-criteria (layer
   HeavySnowCriteria2026, field SnowCriter) on 2026-10-30: Wasatch UT110/111
   18; Sierra CA072/073/133/136 and NV002 12; Colorado CO004/010/012/018/
   034/068 12; Cascades WA301/302/304 12, OR509 12 above 5,000 ft; Tetons
   WY012 12; Sun Valley ID073 12; Taos NM213 10; Big Sky MT330 9; Whitefish MT002 10 (8 below 4,000 ft, 10 above; its base is 4,475 ft) and Ski Santa Fe NM214 10 (read 2026-12-07 by scripts/data/snow_criteria_probe.py, which also confirms Mt Bachelor OR509 is 12 above 5,000 ft); Vermont
   VT003/006/019 and Whiteface NY034 7. Snowbird and Solitude sit between
   Alta and Brighton, both read as UT111. Canada publishes no amounts any
   more (impact-based alerts since 2025), so Brian set them: 10" in the
   west, and 7" in the east to match the US Northeast. */
export const RANGES = {
  palisades: { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  heavenly: { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  kirkwood: { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  mammoth: { range: "the Sierra", sub: "the Eastern Sierra", state: "California", warnIn: 12 },
  "june-mountain": { range: "the Sierra", sub: "the Eastern Sierra", state: "California", warnIn: 12 },
  "bear-valley": { range: "the Sierra", sub: "the Central Sierra", state: "California", warnIn: 12 },
  "sugar-bowl": { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  northstar: { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  "mt-rose": { range: "the Sierra", sub: "Tahoe", state: "Nevada", warnIn: 12 },
  "sierra-at-tahoe": { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  homewood: { range: "the Sierra", sub: "Tahoe", state: "California", warnIn: 12 },
  brighton: { range: "the Wasatch", state: "Utah", warnIn: 18 },
  solitude: { range: "the Wasatch", state: "Utah", warnIn: 18 },
  "park-city": { range: "the Wasatch", state: "Utah", warnIn: 18 },
  snowbasin: { range: "the Wasatch", state: "Utah", warnIn: 18 },
  "powder-mountain": { range: "the Wasatch", state: "Utah", warnIn: 18 },
  vail: { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  breckenridge: { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  "arapahoe-basin": { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  "wolf-creek": { range: "the Rockies", sub: "the southern Rockies", state: "Colorado", warnIn: 12 },
  "mt-baker": { range: "the Cascades", state: "Washington", warnIn: 12 },
  crystal: { range: "the Cascades", state: "Washington", warnIn: 12 },
  "stevens-pass": { range: "the Cascades", state: "Washington", warnIn: 12 },
  "mt-bachelor": { range: "the Cascades", state: "Oregon", warnIn: 12 },
  "mt-hood-meadows": { range: "the Cascades", state: "Oregon", warnIn: 12 },
  timberline: { range: "the Cascades", state: "Oregon", warnIn: 12 },
  "mt-hood-skibowl": { range: "the Cascades", state: "Oregon", warnIn: 8 },
  whistler: { range: "the Coast Mountains", state: "British Columbia", warnIn: 10 },
  snowbird: { range: "the Wasatch", state: "Utah", warnIn: 18 },
  alta: { range: "the Wasatch", state: "Utah", warnIn: 18 },
  "big-sky": { range: "the Rockies", sub: "the northern Rockies", state: "Montana", warnIn: 9 },
  "jackson-hole": { range: "the Rockies", sub: "the northern Rockies", state: "Wyoming", warnIn: 12 },
  "grand-targhee": { range: "the Rockies", sub: "the northern Rockies", state: "Wyoming", warnIn: 12 },
  "sun-valley": { range: "the Rockies", sub: "the northern Rockies", state: "Idaho", warnIn: 12 },
  telluride: { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  "crested-butte": { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  "aspen-highlands": { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  steamboat: { range: "the Rockies", sub: "the central Rockies", state: "Colorado", warnIn: 12 },
  taos: { range: "the Rockies", sub: "the southern Rockies", state: "New Mexico", warnIn: 10 },
  "ski-santa-fe": { range: "the Rockies", sub: "the southern Rockies", state: "New Mexico", warnIn: 10 },
  whitefish: { range: "the Rockies", sub: "the northern Rockies", state: "Montana", warnIn: 10 },
  revelstoke: { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  "kicking-horse": { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  fernie: { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  "red-mountain": { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  whitewater: { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  panorama: { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  kimberley: { range: "the BC Interior", sub: "the Kootenays", state: "British Columbia", warnIn: 10 },
  "big-white": { range: "the BC Interior", sub: "the Okanagan", state: "British Columbia", warnIn: 10 },
  silverstar: { range: "the BC Interior", sub: "the Okanagan", state: "British Columbia", warnIn: 10 },
  "sun-peaks": { range: "the BC Interior", sub: "the Okanagan", state: "British Columbia", warnIn: 10 },
  "lake-louise": { range: "the Canadian Rockies", state: "Alberta", warnIn: 10 },
  sunshine: { range: "the Canadian Rockies", state: "Alberta", warnIn: 10 },
  norquay: { range: "the Canadian Rockies", state: "Alberta", warnIn: 10 },
  marmot: { range: "the Canadian Rockies", state: "Alberta", warnIn: 10 },
  cypress: { range: "the Coast Mountains", state: "British Columbia", warnIn: 10 },
  whiteface: { range: "the Northeast", state: "New York", warnIn: 7 },
  stowe: { range: "the Northeast", state: "Vermont", warnIn: 7 },
  killington: { range: "the Northeast", state: "Vermont", warnIn: 7 },
  "jay-peak": { range: "the Northeast", state: "Vermont", warnIn: 7 },
  tremblant: { range: "the Northeast", state: "Quebec", warnIn: 7 },
  "le-massif": { range: "the Northeast", state: "Quebec", warnIn: 7 },
  "mont-sainte-anne": { range: "the Northeast", state: "Quebec", warnIn: 7 },
  "blue-mountain": { range: "the Northeast", state: "Ontario", warnIn: 7 },
  stratton: { range: "the Northeast", state: "Vermont", warnIn: 7 },
  sugarbush: { range: "the Northeast", state: "Vermont", warnIn: 7 },
  gore: { range: "the Northeast", state: "New York", warnIn: 7 },
  "smugglers-notch": { range: "the Northeast", state: "Vermont", warnIn: 7 },
  "mount-snow": { range: "the Northeast", state: "Vermont", warnIn: 7 },
  pico: { range: "the Northeast", state: "Vermont", warnIn: 7 },
};

/* Below QUIET (inches, biggest total anywhere) there is nothing worth a
   paragraph. A range joins the "moving through" list when its best resort
   gets at least a quarter of the biggest total.

   The storm's strength — Brian, 2026-10-30, after "a strong storm" sat
   beside "up to 16\" over 5 days": let the forecasters decide, but only
   when the snow is really there.
     strong    a winter storm, blizzard or snowfall WARNING (NWS or
               Environment Canada) is in effect at a resort the storm is
               crossing, AND our table has that resort at or above its own
               region's warning amount (`warnIn`) over the window;
     moderate  a watch or advisory, a warning without the snow to back it,
               or 3"+ in a day with no alert;
     light     no alert and under 3" on the heaviest day.
   A feed with no weather at all (the demo, the tests) falls back to the
   old reading of the heaviest single day: under 3" light, over 8" strong.
   Brian's own example calls 17" over five days "moderate", and by either
   rule it is. */
export const QUIET_IN = 1;
const LIGHT_BELOW_IN_DAY = 3;
const STRONG_ABOVE_IN_DAY = 8;
/* Warnings and watches as either agency names them: NWS "Winter Storm
   Warning"; Environment Canada "Snowfall Warning", "Winter Storm Warning",
   "Blizzard Warning", "Snow Squall Warning". */
const WARNING = /^(Winter Storm|Blizzard|Lake Effect Snow|Heavy Snow|Snowfall|Snow Squall) Warning$/i;
const WATCH_OR_ADVISORY = /^(Winter Storm|Blizzard|Lake Effect Snow|Snowfall|Snow Squall) Watch$|^(Winter Weather|Lake Effect Snow) Advisory$/i;

/** "light" | "moderate" | "strong".
 *  rows     snowRows() for the resorts the storm is crossing
 *  weather  weather.json `resorts` map (NWS + Environment Canada)
 *  peakDayIn the storm's heaviest single day, inches */
export function stormWord(rows, weather, peakDayIn) {
  const covered = rows.filter((r) => weather?.[r.id]);
  if (!covered.length) {
    return peakDayIn < LIGHT_BELOW_IN_DAY ? "light" : peakDayIn > STRONG_ABOVE_IN_DAY ? "strong" : "moderate";
  }
  const events = (r) => (weather[r.id].alerts ?? []).map((a) => a.event ?? "");
  const warned = covered.filter((r) => events(r).some((e) => WARNING.test(e)));
  if (warned.some((r) => cmToIn(r.total) >= (RANGES[r.id]?.warnIn ?? Infinity))) return "strong";
  if (warned.length || covered.some((r) => events(r).some((e) => WATCH_OR_ADVISORY.test(e)))) return "moderate";
  return peakDayIn < LIGHT_BELOW_IN_DAY ? "light" : "moderate";
}
const JOIN_SHARE = 0.25;
/* Brian, 2026-12-31: "the Rockies" runs almost the whole country north to south, so the list of ranges names the part or
   parts of it getting snow, north to south. Wording only: which ranges are listed, their order and every threshold are the
   same; a part is named when its best resort passes the range's own test (so at least one always does). */
const ROCKIES = "the Rockies";
const ROCKIES_PARTS = ["northern", "central", "southern"];
const MAX_RANGES = 3;
const WET_DAY_CM = 1; // a day counts toward "over the next N days" from here

const iso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Mean of a group's two best totals — one lucky resort should not make a
 *  range the best bet on its own. */
const strength = (totals) => {
  const top = [...totals].sort((a, b) => b - a).slice(0, 2);
  return top.reduce((s, v) => s + v, 0) / top.length;
};

/** Each resort's snow from today on, with its range, sub-range and state.
 *  Shared with the radar read-out (readout.js) so the two can never rank
 *  the week differently. */
export function snowRows(resorts, now = new Date()) {
  const today = iso(now);
  return (resorts ?? [])
    .filter((r) => RANGES[r.id])
    .map((r) => {
      const days = (r.days ?? []).filter((d) => d.date && d.date >= today);
      const snow = days.map((d) => d.snow ?? 0);
      const total = snow.reduce((s, v) => s + v, 0);
      // Snow-weighted mean day: where in the week this resort's snow lands.
      const when = total ? snow.reduce((s, v, i) => s + v * i, 0) / total : Infinity;
      return { ...r, ...RANGES[r.id], days, snow, total, when };
    });
}

/** Rows grouped into the units the best bet is chosen from — ranges, with
 *  the Rockies and the Sierra broken into their parts — strongest first.
 *  The first entry IS the paragraph's best bet. */
export function unitsOf(rows) {
  const units = new Map();
  for (const r of rows) {
    const key = r.sub ?? r.range;
    if (!units.has(key)) units.set(key, []);
    units.get(key).push(r);
  }
  return new Map([...units.entries()]
    .sort((a, b) => strength(b[1].map((r) => r.total)) - strength(a[1].map((r) => r.total))));
}

/**
 * @param resorts  forecast.json resorts (cm)
 * @param opts.now     defaults to now; days before today are ignored
 * @param opts.metric  amount in cm rather than inches
 * @param opts.weather weather.json `resorts` map — its alerts decide how
 *                     strong the storm is (see stormWord)
 * @param opts.namePeak the regional-to-local sentence: ranges, best bet, then
 *                     the state or resort with its own "up to" amount and the
 *                     resort it belongs to (flags.json `peakResort`, Brian
 *                     2026-11-19; reordered 2026-12-18). Off: the original
 *                     sentence in the header comment.
 * @returns segments [{ t, hot }] — never null
 */
export function outlook(resorts, { now = new Date(), metric = false, weather = null, namePeak = false } = {}) {
  const rows = snowRows(resorts, now);

  const nDays = Math.max(0, ...rows.map((r) => r.snow.length));
  const biggest = rows.reduce((a, b) => (b.total > (a?.total ?? -1) ? b : a), null);
  if (!biggest || cmToIn(biggest.total) < QUIET_IN) {
    return [{ t: `No significant snow anywhere in the next ${nDays || 6} days.`, hot: false }];
  }

  // What a range's best resort needs to be listed.
  const enough = Math.max(biggest.total * JOIN_SHARE, QUIET_IN * 2.54);

  // The ranges the storm is crossing, in the order it reaches them.
  const byRange = new Map();
  for (const r of rows) {
    if (!byRange.has(r.range)) byRange.set(r.range, []);
    byRange.get(r.range).push(r);
  }
  const crossing = [...byRange.entries()]
    .map(([name, rs]) => {
      const top = Math.max(...rs.map((r) => r.total));
      const wet = rs.filter((r) => r.total > 0);
      const when = wet.reduce((s, r) => s + r.when * r.total, 0) / (wet.reduce((s, r) => s + r.total, 0) || 1);
      return { name, top, when };
    })
    .filter((g) => g.top >= enough)
    .sort((a, b) => b.top - a.top)
    .slice(0, MAX_RANGES)
    .sort((a, b) => a.when - b.when || b.top - a.top);
  const crossingNames = new Set(crossing.map((g) => g.name));

  // Over how many days: up to the last day that range gets real snow.
  let lastWet = 0;
  for (const r of rows) {
    if (!crossingNames.has(r.range)) continue;
    r.snow.forEach((v, i) => { if (v >= WET_DAY_CM) lastWet = Math.max(lastWet, i); });
  }
  const span = lastWet + 1;
  const over = span === 1 ? "today" : `the next ${span} days`;

  // Best bet: ranges, with the Rockies broken into their parts.
  // Never from a resort under Extreme avalanche danger (lib/avalanche-safety.js).
  const safe = rows.filter((r) => !r.avyUnsafe);
  const units = unitsOf(safe);
  // Areas the storm reaches where a whole sub-range is ruled out: said out loud.
  const blocked = [...unitsOf(rows).values()]
    .filter((rs) => rs.every((r) => r.avyUnsafe > 0) && Math.max(...rs.map((r) => r.total)) >= enough);
  const unrated = rows.every((r) => r.avyUnsafe === -1); // lib/avalanche-safety.js UNKNOWN_LEVEL
  const danger = unrated
    ? [{ t: " Avalanche ratings unavailable.", hot: true }]
    : blocked.length
    ? [{ t: ` Avalanche danger is ${blocked.some((rs) => rs.some((r) => r.avyUnsafe >= 5)) ? "extreme" : "high"} in ${blocked.map((rs) => rs[0].sub ?? rs[0].range).join(" and ")}, so don't plan to go there right now.`, hot: true }]
    : [];
  const safeTop = safe.reduce((a, b) => (b.total > (a?.total ?? -1) ? b : a), null);
  const noPick = !safeTop || cmToIn(safeTop.total) < QUIET_IN;
  const [bestName, bestRows] = noPick ? [null, rows] : units.entries().next().value;

  // Then one step closer: the state, or the resort when the unit is one state
  // — "the Sierra, with California" says the same place twice. Tahoe always
  // names the resort: Mt. Rose puts it across a state line, but "Tahoe, with
  // Nevada" is not how anyone talks about a lake you can drive around.
  const states = new Map();
  for (const r of bestRows) states.set(r.state, Math.max(states.get(r.state) ?? 0, r.total));
  const topResort = bestRows.reduce((a, b) => (b.total > a.total ? b : a));
  const closer = states.size > 1 && bestName !== "Tahoe"
    ? { t: [...states.entries()].sort((a, b) => b[1] - a[1])[0][0], link: { kind: "state" } }
    : { t: topResort.name, link: { kind: "resort", id: topResort.id } };
  closer.link.key = closer.t;

  /* Brian, 2026-10-29: each range is tappable, and so is the place the
     sentence closes on. "the" stays outside the link — he bracketed
     "the [Sierra]" — but inside the red, which runs across the whole list. */
  const place = (label, link) => (label.startsWith("the ")
    ? [{ t: "the ", hot: true }, { t: label.slice(4), hot: true, link }]
    : [{ t: label, hot: true, link }]); // "Tahoe" takes no article
  const kindOf = (name) => (units.has(name) && rows.some((r) => r.sub === name) ? "sub" : "range");
  const through = [];
  crossing.forEach((g, i) => {
    if (i) through.push({ t: i === crossing.length - 1 ? " and " : ", ", hot: true });
    if (g.name !== ROCKIES) {
      through.push(...place(g.name, { kind: "range", key: g.name }));
      return;
    }
    // "the northern Rockies", "the northern and southern Rockies": each word opens its own part.
    const named = ROCKIES_PARTS.filter((p) => rows.some((r) => r.sub === `the ${p} Rockies` && r.total >= enough));
    through.push({ t: "the ", hot: true });
    named.forEach((p, j) => {
      const last = j === named.length - 1;
      if (j) through.push({ t: last ? " and " : ", ", hot: true });
      through.push({ t: last ? `${p} Rockies` : p, hot: true, link: { kind: "sub", key: `the ${p} Rockies` } });
    });
  });

  if (noPick) {
    return [
      { t: `A ${stormWord(rows.filter((r) => crossingNames.has(r.range)), weather, cmToIn(Math.max(...rows.filter((r) => crossingNames.has(r.range)).flatMap((r) => r.snow))))} storm is moving through `, hot: false },
      ...through,
      { t: ".", hot: false },
      ...danger,
      { t: " No pick for now.", hot: false },
    ];
  }

  const inches = cmToIn(safeTop.total);
  const peakDay = cmToIn(Math.max(...rows.filter((r) => crossingNames.has(r.range)).flatMap((r) => r.snow)));
  const word = stormWord(rows.filter((r) => crossingNames.has(r.range)), weather, peakDay);
  const amount = metric
    ? `${Math.max(1, Math.round(safeTop.total))}cm`
    : `${Math.max(1, Math.round(inches))}"`;

  /* Brian, 2026-11-19: "up to 39\"" sat beside "the Wasatch, with Brighton"
     while the 39\" was Kirkwood's, so it read as Brighton's number. Name the
     resort it belongs to — unless the sentence already closes on that resort. */
  const peakAt = namePeak && !(closer.link.kind === "resort" && closer.link.id === safeTop.id)
    ? [{ t: " at ", hot: false }, { t: safeTop.name, hot: true, link: { kind: "resort", id: safeTop.id, key: safeTop.name } }]
    : [];

  /* Brian, 2026-12-18: the sentence should go from regional to local, and the
     amount belongs to the local place, not to the storm:
       A strong storm is moving through the Cascades, the BC Interior and the
       Rockies. The best bet for snow is the Cascades. Oregon is the strongest
       move with up to 70" falling at Mt. Bachelor over the next 5 days.
     The amount is the deepest resort inside the closing place (the state, or
     the resort itself, which then is not named twice), so it can never be a
     number from a different range than the one the sentence points at. On
     with the same switch as the resort name (`radar.peakResort`); off keeps
     the sentence below exactly as it was. */
  if (namePeak) {
    const inPlace = closer.link.kind === "state" ? bestRows.filter((r) => r.state === closer.t) : [topResort];
    const local = inPlace.reduce((a, b) => (b.total > a.total ? b : a));
    const localAmount = metric
      ? `${Math.max(1, Math.round(local.total))}cm`
      : `${Math.max(1, Math.round(cmToIn(local.total)))}"`;
    return [
      { t: `A ${word} storm is moving through `, hot: false },
      ...through,
      { t: ".", hot: false },
      ...danger,
      { t: " The best bet for snow is ", hot: false },
      ...place(bestName, { kind: kindOf(bestName), key: bestName }),
      { t: ". ", hot: false },
      { t: closer.t, hot: true, link: closer.link },
      { t: " is the strongest move with up to ", hot: false },
      { t: localAmount, hot: true },
      { t: " falling", hot: false },
      ...(closer.link.kind === "state"
        ? [{ t: " at ", hot: false }, { t: local.name, hot: true, link: { kind: "resort", id: local.id, key: local.name } }]
        : []),
      ...(span === 1
        ? [{ t: " ", hot: false }, { t: "today", hot: true }]
        : [{ t: " over ", hot: false }, { t: over, hot: true }]),
      { t: ".", hot: false },
    ];
  }

  return [
    { t: `A ${word} storm is moving through `, hot: false },
    ...through,
    { t: ", with up to ", hot: false },
    { t: amount, hot: true },
    ...(peakAt.length ? [{ t: " falling", hot: false }, ...peakAt, { t: " over ", hot: false }] : [{ t: " falling over ", hot: false }]),
    { t: over, hot: true },
    { t: ".", hot: false },
    ...danger,
    { t: " The best bet for snow is ", hot: false },
    ...place(bestName, { kind: kindOf(bestName), key: bestName }),
    { t: ", with ", hot: false },
    { t: closer.t, hot: true, link: closer.link },
    { t: " the strongest move right now.", hot: false },
  ];
}

/* Pages that also list a neighbour their map shows (Brian, 2026-12-31: the Central Sierra map has Kirkwood). Listing
   only: the neighbour keeps its own group for the headline and write-up. */
const ALSO_LISTED = { "the Central Sierra": ["kirkwood"] };

/** The resorts a tapped place stands for. */
export function membersOf(link) {
  if (!link) return [];
  if (link.kind === "resort") return [link.id];
  const field = link.kind === "sub" ? "sub" : link.kind === "state" ? "state" : "range";
  const own = Object.entries(RANGES).filter(([, v]) => v[field] === link.key).map(([id]) => id);
  return link.kind === "sub" ? [...own, ...(ALSO_LISTED[link.key] ?? [])] : own;
}

/** Heading for a place's card: "Sierra", "Northern Rockies", "Montana". */
export const titleOf = (link) => {
  const t = String(link?.key ?? "").replace(/^the /, "");
  return t.charAt(0).toUpperCase() + t.slice(1);
};
