/* The radar read-out — a few short paragraphs under the forecaster's
 * paragraph, one per region that is actually getting snow.
 *
 * Brian's rules, 2026-10-30 (claude/radar-readout-spec.md):
 *   1. Current data drives it and it must agree with the radar. The regions,
 *      their order and every total come from forecast.json, ranked by the
 *      very code the paragraph uses (snowRows / unitsOf in outlook.js).
 *   2. Only regions we have resorts in — no national forecast.
 *   3. Skip regions with no or minimal snow (CUTOFF_IN).
 *   4. "Right now" colour comes from the NWS point forecasts issued in the
 *      same run (weather.json).
 *   5. Forecaster discussions that are not current only feed "Looking ahead",
 *      about storms past the radar's window.
 *   6. Inches always come from our table, never from anyone's prose.
 *
 * Three pieces, all pure so they run in the Action and in the tests alike:
 *   readoutFacts()    — the fact sheet. Everything the read-out may say.
 *   templateReadout() — prose from the fact sheet with no model at all.
 *   validateReadout() — the gate any writer's output must pass: same regions
 *                       in the same order, no number that is not in the fact
 *                       sheet, no place that is not in it, length caps.
 */

import { snowRows, unitsOf, titleOf, QUIET_IN } from "./outlook.js";
import { cmToIn } from "./units.js";
import { snowWord } from "./wx.js";

/** A region joins the read-out when one of its resorts gets this much over
 *  the window. Proposed 2026-10-30; Brian has not confirmed the number. The
 *  paragraph's best bet is always included, whatever its total, so the
 *  read-out never fails to mention the place the sentence above it names. */
export const CUTOFF_IN = 6;

const MAX_RESORTS = 3;          // per region, strongest first
const NWS_RESORTS = 2;          // whose NWS periods go in the fact sheet
const MAX_PERIODS = 8;
const DETAIL_CHARS = 200;
/* 480: the first live run of the weather-systems read-out (2026-11-16)
   lost two good drafts at 400 and 509 against 380 — a model can't count
   characters, so the cap needs room above the ~60 words the prompt asks for. */
export const REGION_TEXT_MAX = 480;
export const OVERVIEW_TEXT_MAX = 300;
/** Inch figures per region. The chart already lists every total; the text
 *  gives one or two as the payoff and spends the rest on the weather. */
export const MAX_INCH_FIGURES = 2;
export const AHEAD_TEXT_MAX = 320;

const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-11-05" → "Thursday Nov 5". */
export const dateLabel = (iso) => {
  const d = new Date(`${iso}T12:00:00Z`);
  return `${DOW[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
};
/** "Saturday Night" → "Saturday night", "Tonight" → "tonight". */
const when = (name) => String(name).replace(/ Night$/, " night").replace(/^(Tonight|This Afternoon|Today|Overnight)$/, (m) => m.toLowerCase());
const dowOf = (date) => DOW[new Date(`${date}T12:00:00Z`).getUTCDay()];
const inch = (cm) => Math.round(cmToIn(cm));
const WET = /snow|rain|sleet|flurr|freezing|mix|storm|shower/i;

/** The NWS periods worth quoting for one resort: wet ones, inside the window. */
const inWindow = (wx, from, to) => (wx?.periods ?? []).filter((p) => {
  const d = String(p.startTime ?? "").slice(0, 10);
  return d >= from && d <= to;
});

/* NWS inch figures never reach the writer as loose text: they sat beside our
   totals in the first live read-out (2026-10-30) and made it contradict
   itself — "6\" total" next to "8 to 12 inches possible overnight". They go
   in only through `nwsHigher`, below, which code works out. */
const ACCUM = /[^.]*\b(accumulation|inches|inch|amount|cm)\b[^.]*\.\s*/gi;

/** A period's name as a day: "Tonight" is only true until morning, and the
 *  read-out is read for a day or more. "Tonight" → "Friday night". */
function periodName(p) {
  if (!/^(Tonight|This Afternoon|Today|Overnight|This Morning)$/i.test(p.name ?? "")) return p.name;
  const day = DOW[new Date(`${String(p.startTime).slice(0, 10)}T12:00:00Z`).getUTCDay()];
  return /night|overnight/i.test(p.name) ? `${day} Night` : day;
}

/** The useful part of the NWS sentence: its first clause, plus anything on
 *  snow level, wind or heavy snow. Drops the hour-by-hour chance-of lists. */
function detailOf(text) {
  const sentences = String(text ?? "").replace(ACCUM, "").split(/(?<=\.)\s+/).filter(Boolean);
  const keep = sentences.filter((x, i) => i === 0 || /snow level|gust|heavy|blowing|wind chill/i.test(x));
  return keep.join(" ").replace(/ between \d.*$/, ".").trim().slice(0, DETAIL_CHARS);
}

function nwsFor(wx, from, to) {
  return inWindow(wx, from, to)
    .filter((p) => WET.test(p.shortForecast ?? "") || /accumulation/i.test(p.detailedForecast ?? ""))
    .slice(0, MAX_PERIODS)
    .map((p) => {
      const detail = detailOf(p.detailedForecast);
      return { name: periodName(p), short: p.shortForecast, ...(detail ? { detail } : {}), tempF: p.temperature };
    });
}

const WORD_N = { one: 1, two: 2, three: 3, four: 4, five: 5, half: 0.5, "a half": 0.5 };
/** "New snow accumulation of 8 to 12 inches possible" → [8, 12];
 *  "around 2 inches" → [2, 2]; "less than one inch" → [0, 1]. */
export function accumulation(text) {
  const t = String(text ?? "");
  /* Environment Canada: "Snow at times heavy. Amount 15 to 20 cm." */
  const cm = t.match(/amount (\d+) to (\d+) cm/i) ?? t.match(/amount (\d+) cm/i);
  if (cm) {
    const toIn = (x) => Math.round(Number(x) / 2.54);
    return [toIn(cm[1]), toIn(cm[2] ?? cm[1])];
  }
  if (!/snow accumulation/i.test(t)) return null;
  let m = t.match(/accumulation of (\d+) to (\d+) inch/i);
  if (m) return [Number(m[1]), Number(m[2])];
  m = t.match(/accumulation of around (\d+|one|two|three|four|five) inch/i);
  if (m) { const n = Number(m[1]) || WORD_N[m[1].toLowerCase()]; return [n, n]; }
  m = t.match(/accumulation of less than (\d+|one|two|half|a half)\b/i);
  if (m) return [0, Number(m[1]) || WORD_N[m[1].toLowerCase()]];
  return null;
}

/** Where the NWS calls for clearly more than our table: its summed range
 *  over the window, and the period that carries most of it. Brian,
 *  2026-10-30: the read-out says so, once. */
export const NWS_HIGHER_BY_IN = 3;
export const NWS_HIGHER_RATIO = 1.5;
function nwsHigher(wx, from, to, totalIn) {
  const amounts = inWindow(wx, from, to)
    .map((p) => ({ name: periodName(p), a: accumulation(p.detailedForecast) }))
    .filter((x) => x.a);
  if (!amounts.length) return null;
  const lo = Math.round(amounts.reduce((s, x) => s + x.a[0], 0));
  const hi = Math.round(amounts.reduce((s, x) => s + x.a[1], 0));
  if (hi < totalIn + NWS_HIGHER_BY_IN || hi < totalIn * NWS_HIGHER_RATIO) return null;
  const big = amounts.reduce((a, b) => (b.a[1] > a.a[1] ? b : a));
  const wet = amounts.filter((x) => x.a[1] >= 1).map((x) => x.name);
  return {
    by: forecasterOf(wx),
    fromIn: lo, toIn: hi,
    over: wet.length > 1 ? `${when(wet[0])} through ${when(wet[wet.length - 1])}` : when(wet[0] ?? big.name),
  };
}

/* ------------------------------------------- our numbers by elevation
 * 2026-12-23: Canadian resorts have no on-mountain government forecast, so
 * the writer took the town's (Cypress got sea-level West Vancouver rain on a
 * day our numbers had 34" of snow). The sheet now says, from our numbers,
 * what falls at each tier. Anything the data does not support is left out. */
const TIER_MARGIN_M = 100; // a tier this close to the snow line is "mix"
const RAIN_WATER_MM = 2.5; // as the sky words (wx.js): less is not worth naming
const ft100 = (m) => Math.round((m * 3.28084) / 100) * 100;

function tiersFor(d, elevation) {
  const cm = d.snow ?? null;
  if (cm == null) return null;
  const water = Number.isFinite(d.ourWater) ? d.ourWater : null;
  const t = Number.isFinite(d.ourT) ? d.ourT : null;
  /* Only the line the blend itself used ("nbm"); other days carry it for the record. */
  const line = d.snowSrc === "nbm" && Number.isFinite(d.nbmLine) ? d.nbmLine : null;
  const at = (m) => (line == null || !Number.isFinite(m) ? null
    : m >= line + TIER_MARGIN_M ? "snow" : m <= line - TIER_MARGIN_M ? "rain" : "mix");

  let mid = null;
  if (cm >= 1) mid = (t != null && t >= 1) || (water > 0 && (cm * 10) / water < 6) ? "mix" : "snow";
  else if (water >= RAIN_WATER_MM && ((line != null && elevation?.mid < line) || (t != null && t >= 1))) mid = "rain";
  if (!mid) return null;
  let base = at(elevation?.bot), top = at(elevation?.top);
  if (mid === "rain") base = "rain"; // lower is never colder here
  else {
    if (base === "snow" && mid === "mix") base = "mix";
    if (mid === "snow") top = "snow";
    else if (top === "rain") top = "mix";
  }
  return { ...(base ? { base } : {}), mid, ...(top ? { top } : {}) };
}

/** One day on the sheet. `in` is our (mid-mountain) number. */
function sheetDay(d, elevation) {
  const word = snowWord(d.snow);
  const tiers = tiersFor(d, elevation);
  const line = tiers && d.snowSrc === "nbm" && Number.isFinite(d.nbmLine) ? ft100(d.nbmLine) : null;
  return {
    date: d.date, dow: dowOf(d.date), in: inch(d.snow ?? 0),
    ...(word ? { heaviness: word.replace(/ Snow$/, " snow") } : {}),
    ...(line != null ? { snowLineFt: line } : {}),
    ...(tiers ? { tiers } : {}),
  };
}

const TOWN_RAIN = /\brain|drizzle|(?<!snow )(?<!flurry )showers|higher (terrain|elevations)/i;
const TOWN_LIGHT = /flurr|\blight (snow|flurr)/i;
/** A town's periods, without the wording that would contradict our numbers on
 *  the mountain that day: rain and "higher terrain" where we have snow, and
 *  flurries or light snow where we have a heavy day. */
function townPeriods(wx, from, to, days) {
  const byDate = new Map(days.map((d) => [d.date, d]));
  const startOf = new Map(inWindow(wx, from, to).map((p) => [periodName(p), String(p.startTime).slice(0, 10)]));
  return nwsFor(wx, from, to).map((p) => {
    const day = byDate.get(startOf.get(p.name));
    const bad = (s) => (day?.heaviness && TOWN_RAIN.test(s)) || (day?.heaviness === "Heavy snow" && TOWN_LIGHT.test(s));
    const short = p.short && !bad(p.short) ? p.short : null;
    const detail = String(p.detail ?? "").split(/(?<=\.)\s*(?=[A-Z])/).filter((s) => s && !bad(s)).join(" ");
    return short || detail ? { name: p.name, ...(short ? { short } : {}), ...(detail ? { detail } : {}) } : null;
  }).filter(Boolean);
}
const townOf = (wx) => String(wx.near ?? "").replace(/\s*\(.*\)$/, "") || "the nearest town";

/** Which agency wrote a weather.json entry. */
export const forecasterOf = (wx) => (wx?.source === "eccc" ? "Environment Canada" : "NWS");

/** An alert's span as day names: "Saturday to Sunday night". */
function alertSpan(a) {
  const day = (iso) => {
    if (!iso) return null;
    const d = new Date(iso);
    const h = Number(String(iso).slice(11, 13));
    const name = DOW[new Date(`${String(iso).slice(0, 10)}T12:00:00Z`).getUTCDay()];
    return Number.isFinite(h) && h >= 18 ? `${name} night` : (Number.isFinite(d.getTime()) ? name : null);
  };
  const from = day(a.onset), to = day(a.ends);
  return { event: a.event, ...(from ? { from } : {}), ...(to && to !== from ? { to } : {}) };
}

/* Sub-range names that forecasters also use as plain geography: NWS Reno and Sacramento write "the central Sierra"
   about Tahoe. Never off limits by themselves (2026-12-23, Bear Valley); "Sierra" and the resort names still are. */
const GEOGRAPHIC = new Set(["Central Sierra"]);

/**
 * @param resorts  forecast.json resorts (cm)
 * @param weather  weather.json `resorts` map (may be empty)
 * @param ahead    [{ source, issuedAt, url, excerpt, office?, now? }] — fresh
 *                 discussions only, amounts already scrubbed; the caller
 *                 decides freshness. `excerpt` (long range) feeds "Looking
 *                 ahead"; an AFD's `now` (synopsis and short term) becomes
 *                 the `pattern` of the regions its office covers.
 */
export function readoutFacts({ resorts, weather = {}, generatedAt = null, now = new Date(), ahead: discussions = [] }) {
  /* coversThrough tells the writer the last date each source speaks to: on
     2026-11-18 Haiku twice credited WPC (valid to Nov 25) with Nov 27–28. */
  const ahead = discussions.filter((d) => d.excerpt).map(({ source, issuedAt, url, excerpt }) => {
    const end = coverageEnd({ issuedAt, excerpt });
    return { source, issuedAt, url, excerpt, ...(end ? { coversThrough: end } : {}) };
  });
  const nowByOffice = new Map(discussions.filter((d) => d.office && d.now).map((d) => [d.office, d]));
  const rows = snowRows(resorts, now);
  const all = rows.map((r) => r.days.map((d) => d.date)).find((d) => d.length) ?? [];
  const window = { from: all[0] ?? null, to: all[all.length - 1] ?? null, days: all.length };
  if (window.to) window.toLabel = dateLabel(window.to);
  const biggest = Math.max(0, ...rows.map((r) => r.total));

  if (cmToIn(biggest) < QUIET_IN) {
    return { generatedAt, window, quiet: true, regions: [], ahead: [], offLimits: [] };
  }

  const units = [...unitsOf(rows).entries()];
  const regions = [];
  units.forEach(([name, rs], i) => {
    const sorted = [...rs].sort((a, b) => b.total - a.total);
    if (i > 0 && cmToIn(sorted[0].total) < CUTOFF_IN) return;
    const top = sorted.filter((r) => inch(r.total) >= 1).slice(0, MAX_RESORTS);
    if (!top.length) return;
    /* What the forecasters covering this region say is driving the snow —
       the commentary Brian asked for on 2026-11-15, instead of restating
       the chart. One entry per NWS office among the region's top resorts. */
    const offices = [...new Set(top.map((r) => weather[r.id]?.office).filter(Boolean))];
    const pattern = offices.map((o) => nowByOffice.get(o)).filter(Boolean)
      .map((d) => ({ source: d.source, issuedAt: d.issuedAt, text: d.now }));
    regions.push({
      key: name,
      title: titleOf({ key: name }),
      range: rs[0].range,
      bestBet: i === 0,
      ...(pattern.length ? { pattern } : {}),
      resorts: top.map((r, j) => {
        const all = r.days.map((d) => sheetDay(d, r.elevation));
        const days = all.filter((d) => d.in >= 1 || d.tiers?.mid === "rain");
        const peak = days.reduce((a, b) => (b.in > (a?.in ?? -1) ? b : a), null);
        const wx = weather[r.id];
        return {
          id: r.id,
          name: r.name,
          state: r.state,
          totalIn: inch(r.total),
          ...(r.elevation ? { elevationFt: { base: ft100(r.elevation.bot), mid: ft100(r.elevation.mid), top: ft100(r.elevation.top) } } : {}),
          days,
          ...(peak ? { peak: { dow: peak.dow, in: peak.in } } : {}),
          ...(j < NWS_RESORTS && wx ? (() => {
            /* Environment Canada forecasts a TOWN, often far below the lifts:
               labelled as that, and its amounts are never set against ours. */
            if (wx.source === "eccc") {
              return {
                forecaster: forecasterOf(wx),
                townForecast: { town: townOf(wx), periods: townPeriods(wx, window.from, window.to, all) },
                ...(wx.alerts?.length ? { alerts: wx.alerts.map(alertSpan) } : {}),
              };
            }
            const higher = nwsHigher(wx, window.from, window.to, inch(r.total));
            return {
              forecaster: forecasterOf(wx),
              nws: nwsFor(wx, window.from, window.to),
              ...(higher ? { nwsHigher: higher } : {}),
              ...(wx.alerts?.length ? { alerts: wx.alerts.map(alertSpan) } : {}),
            };
          })() : {}),
        };
      }),
    });
  });

  /* Every place name the read-out must NOT use: anything belonging only to
     a region that did not make the cut. The validator reads this; the model
     never sees it. */
  const inRegions = new Set(regions.map((g) => g.key));
  const allowed = new Set();
  const universe = new Set();
  const bare = (s) => String(s).replace(/^the /, "");
  for (const r of rows) {
    const names = [r.name, r.state, bare(r.range), r.sub && bare(r.sub)].filter(Boolean);
    names.filter((n) => !GEOGRAPHIC.has(n)).forEach((n) => universe.add(n));
    if (inRegions.has(r.sub ?? r.range)) names.forEach((n) => allowed.add(n));
  }
  const offLimits = [...universe].filter((n) => !allowed.has(n) && ![...allowed].some((a) => a.includes(n)));

  /* The look-ahead may only talk about these days. Spelled out so the writer
     can turn a forecaster's "Friday" into a date, and so the check knows
     which dates are fair. */
  /* Only days some discussion speaks to. 2026-11-26..30: the radar window
     ended Dec 4–5 and WPC's extended discussion ends about Dec 7, so most of
     the nine days were not covered; the writer reached for Dec 9, or wrote
     "this week", and the look-ahead failed in every one of 26 runs. With no
     covered day after the window, no look-ahead is asked for. */
  const lastCovered = ahead.map((a) => a.coversThrough).filter(Boolean).sort().pop() ?? null;
  const afterWindow = window.to && ahead.length && lastCovered
    ? Array.from({ length: 9 }, (_, i) => {
      const d = new Date(`${window.to}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i + 1);
      const iso = d.toISOString().slice(0, 10);
      return { date: iso, label: dateLabel(iso) };
    }).filter((d) => d.date <= lastCovered)
    : [];

  return { generatedAt, window, quiet: false, regions, ahead, afterWindow, offLimits };
}

/** The fact sheet as the model sees it: without the validator's own list. */
export const factsForWriter = ({ offLimits, ...rest }) => rest; // eslint-disable-line no-unused-vars

const andList = (xs) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** Plain prose straight from the fact sheet. No model; cannot invent. */
export function templateReadout(facts) {
  if (facts.quiet) return { regions: [], overview: null, ahead: null };
  return {
    regions: facts.regions.map((g) => {
      const [top, ...rest] = g.resorts;
      const parts = [];
      let lead = `${top.name} is forecast for about ${top.totalIn}"`;
      if (top.peak && top.peak.in >= top.totalIn * 0.5 && top.peak.in < top.totalIn) lead += `, ${top.peak.in}" of it ${top.peak.dow}`;
      else if (top.peak && top.peak.in >= top.totalIn) lead += `, all of it ${top.peak.dow}`;
      parts.push(`${lead}.`);
      // Names only: the chart already shows their totals (Brian, 2026-11-15).
      if (rest.length) parts.push(`${andList(rest.map((r) => r.name))} ${rest.length > 1 ? "follow" : "follows"}.`);

      /* NWS colour, from the top two resorts: heavy snow wherever it is
         called, rain only when it falls on the big day itself. */
      const said = (pick) => g.resorts.slice(0, 2).map((r) => ({ r, ps: (r.nws ?? []).filter(pick) })).find((x) => x.ps.length);
      const heavy = said((p) => /heavy snow/i.test(p.short) || /snow at times heavy/i.test(p.detail ?? ""));
      const peakDow = top.peak?.dow ?? "";
      /* A town forecast is not the mountain's: heavy days come from our numbers. */
      const ourHeavy = top.townForecast ? top.days.filter((d) => d.heaviness === "Heavy snow").map((d) => d.dow) : [];
      const mixed = said((p) => /rain/i.test(p.short) && /snow|flurr/i.test(p.short) && p.name.startsWith(peakDow) && peakDow);
      const agency = (r) => (r.forecaster === "Environment Canada" ? "Environment Canada" : "The National Weather Service");
      if (ourHeavy.length) parts.push(`Heavy snow at ${top.name} ${andList(ourHeavy)}.`);
      if (heavy) parts.push(`${agency(heavy.r)} has heavy snow at ${heavy.r.name} ${andList(heavy.ps.map((p) => when(p.name)))}.`);
      else if (mixed) parts.push(`${agency(mixed.r)} has rain mixed in at ${mixed.r.name} ${andList(mixed.ps.map((p) => when(p.name)))}.`);
      const hi = g.resorts.slice(0, 2).find((r) => r.nwsHigher);
      if (hi) parts.push(`${hi.nwsHigher.by === "NWS" ? "The NWS" : hi.nwsHigher.by} is calling for more at ${hi.name}: ${hi.nwsHigher.fromIn} to ${hi.nwsHigher.toIn} inches ${hi.nwsHigher.over}.`);
      const alert = top.alerts?.[0];
      if (alert) parts.push(`${alert.event} at ${top.name}${alert.from ? ` from ${alert.from}${alert.to ? ` to ${alert.to}` : ""}` : ""}.`);
      // The template passes the same check as any writer: a sentence that clashes with our numbers is left out.
      return { key: g.key, text: parts.filter((x) => !readoutClashes(x, g).length).join(" ") };
    }),
    overview: null, // summarising forecasters' prose needs a model
    ahead: null,
  };
}

const numbersIn = (s) =>
  (String(s).match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => String(Number(n.replace(/,/g, ""))));
const META = /\b(fact sheet|the data provided|provided (data|discussions?|sources?)|discussions? provided|not (in|included in) the|no (fresh |recent )?discussions?|JSON|the input)\b/i;
const RELATIVE = /\b(today|tonight|tomorrow|this weekend|this week|early next week|next few days)\b/i;
const MONTH_RE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})\b/gi;
/** "Nov 7", "November 7" → ISO dates, in the year that keeps them nearest the window. */
function datesIn(text, ref) {
  const y = Number(String(ref).slice(0, 4));
  const refMonth = Number(String(ref).slice(5, 7));
  return [...String(text).matchAll(MONTH_RE)].map((m) => {
    const mon = MONTHS.indexOf(m[1].slice(0, 3)[0].toUpperCase() + m[1].slice(1, 3).toLowerCase()) + 1;
    const year = refMonth === 12 && mon === 1 ? y + 1 : y;
    return `${year}-${String(mon).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}`;
  });
}
/* NWS office id → the city the writer is told to use ("the Reno NWS office"). */
const OFFICE_CITY = {
  SLC: "Salt Lake City", REV: "Reno", STO: "Sacramento", RIW: "Riverton", TFX: "Great Falls", GJT: "Grand Junction",
  PUB: "Pueblo", ABQ: "Albuquerque", BOU: "Boulder|Denver", MSO: "Missoula", PIH: "Pocatello", BOI: "Boise",
  SEW: "Seattle", PDT: "Pendleton", PQR: "Portland", MFR: "Medford", BTV: "Burlington", ALY: "Albany",
  LKN: "Elko", HNX: "Hanford", BYZ: "Billings", OTX: "Spokane", EKA: "Eureka", VEF: "Las Vegas",
};
/** The discussions a look-ahead line names. */
function creditedSources(text, ahead = []) {
  return ahead.filter((a) => {
    if (/^WPC/.test(a.source)) return /Weather Prediction Center|\bWPC\b/i.test(text);
    if (/^CPC/.test(a.source)) return /Climate Prediction Center|\bCPC\b/i.test(text);
    const office = a.source.match(/^NWS ([A-Z]{3}) /)?.[1];
    const city = OFFICE_CITY[office];
    return !!city && new RegExp(`\\b(${city})\\b[^.]*\\b(NWS|National Weather Service|forecast office|office)\\b|\\b(NWS|National Weather Service)\\b[^.]*\\b(${city})\\b`, "i").test(text);
  });
}
/** The last date a discussion speaks for, from its own text where it says
 *  so (WPC "Valid … - 12Z Mon Nov 23 2026"; CPC "8-14 DAY OUTLOOK FOR NOV 23 - 29
 *  2026"), else ten days from issue (an NWS office's key messages). */
export function coverageEnd(src) {
  const t = String(src.excerpt ?? "");
  const y = String(src.issuedAt ?? "").slice(0, 4);
  const mon = (m) => String(MONTHS.indexOf(m.slice(0, 1).toUpperCase() + m.slice(1, 3).toLowerCase()) + 1).padStart(2, "0");
  let m = t.match(/Valid[^\n]*-\s*\d+Z\s+\w{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})/);
  if (m) return `${m[3]}-${mon(m[1])}-${m[2].padStart(2, "0")}`;
  const outlooks = [...t.matchAll(/OUTLOOK FOR ([A-Za-z]{3})\w*\s+(\d{1,2})\s*-\s*(?:([A-Za-z]{3})\w*\s+)?(\d{1,2})\s+(\d{4})/gi)];
  if (outlooks.length) {
    return outlooks.map((o) => `${o[5]}-${mon(o[3] ?? o[1])}-${o[4].padStart(2, "0")}`).sort().pop();
  }
  if (src.issuedAt && y) {
    const d = new Date(src.issuedAt);
    d.setUTCDate(d.getUTCDate() + 10); // an NWS office's key messages reach into the next week ("Thanksgiving")
    return d.toISOString().slice(0, 10);
  }
  return null;
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/* ------------------------------------------- does it agree with our numbers?
 * The number check proves a figure exists, not that the words mean the same
 * thing. 2026-12-23 13:43Z: "rain on Wednesday and Thursday, with wet snow
 * only on the highest slopes" beside 34" at Cypress, and "mostly light"
 * beside 10-13" days at Whistler. */
const RAIN_MIN_IN = 3, HEAVY_MIN_IN = 6;
const RAIN_WORDS = /(?<!freezing )\brain(?:s|y|ing|fall)?\b(?![ /-](?:snow[ -])?line)|(?<!snow )(?<!flurry )\bshowers\b/i;
const LOW_WORDS = /\b(valleys?|base|bases|bottom|lower (elevations?|slopes|mountain)|low elevations?|lowlands?|foothills?|town|city|coast(?! (?:mountains|range))|villages?|below|sea level)\b/i;
const MID_WORDS = /\bmid\b|mid-mountain|all elevations|every elevation/i;
const SPLIT_OK = /(turn\w*|chang\w*)( over)?( back)? to (all )?snow|snow (to|in|on|for|across) the (mountains|slopes)|mountain snow/i;
const LIGHT_WORDS = /\bflurr\w*|\blight(?:ly|er)?\b(?!\s+(?:to moderate\s+)?(?:winds?|rain|breez))/i;
const TOP_ONLY = /\bonly\b[^,.;]{0,25}\b(top|tops|summits?|peaks|highest|upper)\b|\b(top|summits?|peaks|highest|upper (slopes|mountain))\b[^,.;]{0,15}\bonly\b|(?<!(?:heaviest|deepest|most|best|especially)[^,.;]{0,20})\bhighest slopes\b/i;
/* "Rain mixing in" from an on-mountain NWS forecast is a fair thing to report; from a town forecast it is not. */
const MIXING = /\brain (mix(ed|ing)? in|mix(ed|ing)? with)|mix of (rain|snow) and (rain|snow)|rain and snow mix/i;
/* Read past "not rain" and "winds turn light": neither is a claim about rain or light snow. */
const NOT_RAIN = /\b(not|no|without|rather than|instead of)\s+(any\s+|just\s+)?(rain|showers)\b/gi;
const LIGHT_WIND = /\b(winds?|breezes?)\b(?:(?!snow|flurr)[^,;.]){0,25}?\blight(er)?\b/gi;
/* An overview sentence that names nowhere but claims everywhere. */
const EVERYWHERE = /\b(every|all|each)\b[^,.;]{0,20}\b(mountains?|resorts?|regions?)\b|\beverywhere\b/i;
/* "Rain at the base" is a claim about the bottom tier only, so our base tier decides it. */
const BASE_WORDS = /\b(at|near|around|on|in)\s+(the\s+)?(base|bases|bottom|lower (elevations?|slopes|mountain)|low elevations?)\b/i;
const HIGH_WORDS = /\b(summits?|tops?|peaks?|upper|to bottom|base[- ]to|both)\b/i;
const wetBase = (d) => d.tiers?.base === "rain" || d.tiers?.base === "mix";
/* A sentence naming no resort: "light" is judged on the region's typical
   (median) resort, unless the leader has a day this big. */
const HUGE_IN = 2 * HEAVY_MIN_IN;
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const DAY_WORD = `(?:${DOW.join("|")}|Christmas Eve|Christmas Day|Christmas)`;

function daysNamed(text, days) {
  const byWord = (w) => {
    const x = w.toLowerCase();
    if (x.startsWith("christmas")) {
      const md = x === "christmas eve" ? "-12-24" : "-12-25";
      return days.find((d) => d.date.endsWith(md))?.dow;
    }
    return DOW.find((n) => n.toLowerCase() === x);
  };
  const out = new Set();
  for (const m of text.matchAll(new RegExp(`\\b(${DAY_WORD})(?: night| morning)?\\s+(?:through|into|to|until)\\s+(${DAY_WORD})\\b`, "gi"))) {
    const a = DOW.indexOf(byWord(m[1])), b = DOW.indexOf(byWord(m[2]));
    if (a >= 0 && b >= 0) for (let i = a; i !== b; i = (i + 1) % 7) out.add(DOW[i]);
  }
  for (const m of text.matchAll(new RegExp(`\\b${DAY_WORD}\\b`, "gi"))) out.add(byWord(m[0]));
  /* "through Saturday" with no start: every day from the window's first. */
  const first = DOW.indexOf(dowOf(days.map((d) => d.date).sort()[0] ?? "1970-01-01"));
  for (const m of text.matchAll(new RegExp(`(?<!\\b${DAY_WORD}(?: night| morning)?\\s+)\\b(?:through|until) (${DAY_WORD})\\b`, "gi"))) {
    const b = DOW.indexOf(byWord(m[1]));
    if (days.length && b >= 0) for (let i = first; i !== b; i = (i + 1) % 7) out.add(DOW[i]);
  }
  if (/\bweekend\b/i.test(text)) { out.add("Saturday"); out.add("Sunday"); }
  out.delete(undefined);
  return out;
}

/** "Cypress Mountain" is also "Cypress". */
const namesResort = (text, r) => {
  const full = r.name.replace(/\./g, "");
  const short = full.replace(/ (Mountain|Resort|Village|Basin)$/, "");
  return [full, short.length >= 5 ? short : full].some((n) => new RegExp(`\\b${escape(n)}\\b`, "i").test(text));
};

/** `pick(clause, sentence)` says which resorts a clause is about; a list with
 *  `.region` set is a guess for a sentence that named none. */
function clashesIn(text, resorts, pick) {
  if (!resorts.length) return [];
  const dated = resorts.flatMap((r) => r.days ?? []);
  /* A town that shares a resort's name (Whistler) locates nothing. */
  const towns = resorts.map((r) => r.townForecast?.town).filter((t) => t && !resorts.some((r) => namesResort(t, r)));
  /* "rain in West Vancouver" says where the rain is, whatever else the sentence names. */
  const inTown = towns.length ? new RegExp(`\\b(rain|showers) in (${towns.map(escape).join("|")})\\b`, "gi") : null;
  const out = [];
  const sentences = String(text ?? "").replace(/\b(Mt|St)\./g, "$1").replace(/\b([ap])\.m\./gi, "$1m").split(/(?<=[.!?])\s+/);
  for (const sentence of sentences) {
    /* A low-elevation word excuses rain only in a sentence that names no resort. */
    const low = !MID_WORDS.test(sentence) && LOW_WORDS.test(sentence) && !resorts.some((r) => namesResort(sentence, r));
    const rainOk = low || SPLIT_OK.test(sentence);
    for (const clause of sentence.split(/;|,\s+|\s+(?=(?:then|but)\b)/)) {
      const about = pick(clause, sentence);
      if (!about.length) continue;
      const own = daysNamed(clause, dated);
      const days = own.size ? own : daysNamed(sentence, dated);
      const worst = (min, ok = () => true) => about
        .flatMap((r) => (r.days ?? []).filter((d) => d.in >= min && (!days.size || days.has(d.dow)) && ok(d)).map((d) => ({ r, d })))
        .sort((a, b) => b.d.in - a.d.in)[0];
      const say = (what, hit) => out.push(`says ${what} ("${clause.trim()}") but our numbers have ${hit.d.in}" at ${hit.r.name} ${hit.d.dow}`);
      const wet = clause.replace(NOT_RAIN, "");
      const rainText = inTown ? wet.replace(inTown, "") : wet;
      const mixing = MIXING.test(clause) && about.every((r) => !r.townForecast);
      /* A claim about the base only is excused day by day and resort by resort, where our base tier is wet. */
      const atBase = BASE_WORDS.test(clause) && !MID_WORDS.test(clause) && !HIGH_WORDS.test(clause);
      const rain = !rainOk && !mixing && RAIN_WORDS.test(rainText)
        && worst(RAIN_MIN_IN, (d) => d.tiers?.mid !== "mix" && !(atBase && wetBase(d)));
      if (rain) say("rain", rain);
      const typical = () => {
        const byDay = new Map();
        for (const r of about.region) for (const d of r.days ?? []) if (!days.size || days.has(d.dow)) byDay.set(d.dow, [...(byDay.get(d.dow) ?? []), d.in]);
        const [dow, v] = [...byDay].map(([k, a]) => [k, median(a)]).sort((a, b) => b[1] - a[1])[0] ?? [];
        return v >= HEAVY_MIN_IN ? { r: { name: "the region's typical resort" }, d: { dow, in: v } } : worst(HUGE_IN);
      };
      const light = LIGHT_WORDS.test(clause.replace(LIGHT_WIND, "")) && (about.region && !EVERYWHERE.test(sentence) ? typical() : worst(HEAVY_MIN_IN));
      if (light) say("light snow", light);
      const topOnly = TOP_ONLY.test(clause) && worst(RAIN_MIN_IN);
      if (topOnly) say("snow only up high", topOnly);
    }
  }
  return out;
}

/** Every place a region's text says something our numbers contradict. A
 *  sentence that names no resort is read as being about the region's top one. */
export function readoutClashes(text, region) {
  const resorts = region?.resorts ?? [];
  return clashesIn(text, resorts, (clause, sentence) => {
    for (const t of [clause, sentence]) {
      const named = resorts.filter((r) => namesResort(t, r));
      if (named.length) return named;
    }
    return Object.assign(resorts.slice(0, 1), { region: resorts });
  });
}

/** The same check on the overview, which spans regions: a clause is about the
 *  resorts or regions it (else its sentence) names, or every region's top
 *  resort when it claims everywhere. Anything else is not checked. */
export function overviewClashes(text, regions = []) {
  const resorts = regions.flatMap((g) => g.resorts ?? []);
  const tops = (gs) => gs.map((g) => g.resorts?.[0]).filter(Boolean);
  return clashesIn(text, resorts, (clause, sentence) => {
    for (const t of [clause, sentence]) {
      const named = resorts.filter((r) => namesResort(t, r));
      const areas = regions.filter((g) => new RegExp(`\\b${escape(g.key.replace(/^the /, ""))}\\b`, "i").test(t));
      if (named.length || areas.length) return [...new Set([...named, ...tops(areas)])];
    }
    return EVERYWHERE.test(sentence) ? tops(regions) : [];
  });
}

/* A sentence that leans on the one before it goes when that one goes. */
const LEANS = /^(it|its|that|this|these|those|they|then|there|also|but|and|so|both|most of (it|that))\b|\b(accompan\w+ it|the same)\b/i;

/** `text` without the sentences `clashes(sentence)` objects to (never
 *  reworded). null when nothing was objected to, or nothing is left. */
export function dropClashing(text, clashes) {
  const all = String(text ?? "").split(/(?<=[.!?])(?<!\b(?:Mt|St)\.)(?<!\b[ap]\.m\.)\s+/).filter(Boolean);
  let dropped = false;
  const left = all.filter((s) => (dropped = clashes(s).length > 0 || (dropped && LEANS.test(s))) === false);
  return left.length && left.length < all.length ? left.join(" ") : null;
}
/* A trimmed region must still carry its story: the top resort and its total or
 * biggest day. Otherwise the template says more. */
function trimRegion(text, g) {
  const left = dropClashing(text, (s) => readoutClashes(s, g)), top = g?.resorts?.[0];
  /* namesResort drops the dot in "Mt."; the text has to match it. */
  if (!left || !top || !namesResort(left.replace(/\b(Mt|St)\./g, "$1"), top)) return null;
  const figure = (n) => n != null && new RegExp(`(?<![\\d.])${n}\\s*(["”]|inch)`, "i").test(left);
  return figure(top.totalIn) || figure(top.peak?.in) ? left : null;
}
const trimOverview = (text, facts) => dropClashing(text, (s) => overviewClashes(s, facts.regions));

/** True when every problem is with "ahead": the regions and overview are
 *  fine, so the read-out can ship without its look-ahead. */
export const onlyAheadProblems = (problems) => problems.length > 0 && problems.every((p) => p.startsWith("ahead:"));

/** Every reason a writer's output may not ship. Empty means it may. */
export function validateReadout(out, facts) {
  const problems = [];
  if (!out || !Array.isArray(out.regions)) return ["output has no regions array"];

  const want = facts.regions.map((g) => g.key);
  const got = out.regions.map((r) => r?.key);
  if (want.join("|") !== got.join("|")) problems.push(`regions must be exactly [${want.join(", ")}] in that order, got [${got.join(", ")}]`);

  const sheet = JSON.stringify(factsForWriter(facts));
  const allowedNumbers = new Set(numbersIn(sheet));
  /* Forecasters write elevations as "9-10k" or "8k"; a writer spelling
     that out as "9,000 to 10,000 feet" is quoting, not inventing. */
  for (const m of sheet.matchAll(/(\d+(?:\.\d+)?)(?:\s*[-–]\s*(\d+(?:\.\d+)?))?\s*k\b/gi)) {
    for (const n of [m[1], m[2]].filter(Boolean)) allowedNumbers.add(String(Number(n) * 1000));
  }
  const check = (label, text, max) => {
    if (typeof text !== "string" || !text.trim()) { problems.push(`${label}: empty`); return; }
    if (text.length > max) problems.push(`${label}: ${text.length} chars, limit ${max}`);
    if (META.test(text)) problems.push(`${label}: talks about its own inputs ("${text.match(META)[0]}") — readers never see the fact sheet`);
    for (const n of numbersIn(text)) {
      if (!allowedNumbers.has(n)) problems.push(`${label}: the number ${n} is not in the fact sheet`);
    }
    for (const place of facts.offLimits ?? []) {
      if (new RegExp(`\\b${escape(place)}\\b`, "i").test(text)) problems.push(`${label}: names ${place}, which is not in the read-out's regions`);
    }
  };
  out.regions.forEach((r, i) => {
    const label = `region ${i + 1} (${r?.key})`;
    check(label, r?.text, REGION_TEXT_MAX);
    for (const c of readoutClashes(r?.text, facts.regions.find((g) => g.key === r?.key))) problems.push(`${label}: contradicts our numbers — ${c}`);
    const inches = String(r?.text ?? "").match(/\d+(?:\.\d+)?\s*["”]/g) ?? [];
    if (inches.length > MAX_INCH_FIGURES) problems.push(`${label}: ${inches.length} inch figures — the chart shows the totals; give at most ${MAX_INCH_FIGURES} and spend the rest on the weather`);
  });

  if (out.overview != null) {
    if (!facts.regions.some((g) => g.pattern) && !facts.ahead?.length) problems.push("overview: written with no forecaster discussion to draw on");
    else {
      check("overview", out.overview, OVERVIEW_TEXT_MAX);
      for (const c of overviewClashes(out.overview, facts.regions)) problems.push(`overview: contradicts our numbers — ${c}`);
      if ((String(out.overview).match(/\d+(?:\.\d+)?\s*["”]/g) ?? []).length) problems.push("overview: no inch figures — it describes the pattern, the regions give the numbers");
    }
  }

  if (out.ahead != null) {
    if (!facts.ahead?.length) problems.push("ahead: written with no fresh discussion to draw on");
    else if (!facts.afterWindow?.length) problems.push("ahead: no day after the radar's window is covered by a discussion — leave it null");
    else {
      check("ahead", out.ahead, AHEAD_TEXT_MAX);
      /* Brian's rule 5: past the radar's window, never inside it. It must
         name at least one date, and every date it names must be after. */
      if (RELATIVE.test(out.ahead)) problems.push(`ahead: "${out.ahead.match(RELATIVE)[0]}" is inside the radar's window — name a date after ${facts.window.toLabel}`);
      const dates = datesIn(out.ahead, facts.window.to);
      if (!dates.length) problems.push(`ahead: names no date — say when, after ${facts.window.toLabel}`);
      for (const d of dates) if (d <= facts.window.to) problems.push(`ahead: ${d} is inside the radar's window (to ${facts.window.to})`);
      /* Who said it. The first live run (2026-11-16) credited the Weather
         Prediction Center with a storm "around Thursday Nov 26" — WPC's
         discussion ran only to Nov 23. Each source covers a known span;
         a claim credited to it beyond that span cannot be its claim. */
      const credited = creditedSources(out.ahead, facts.ahead);
      if (!credited.length) problems.push("ahead: credit the agency that says it, by name (e.g. \"the Weather Prediction Center\", \"the Reno NWS office\")");
      for (const d of dates) {
        const ok = credited.some((src) => { const end = coverageEnd(src); return !end || d <= end; });
        if (credited.length && !ok) problems.push(`ahead: ${d} is beyond what ${credited.map((c) => c.source).join(" / ")} covers — that is not its claim`);
      }
    }
  }
  return problems;
}

/** Only show a read-out written from the forecast on screen. A run that
 *  failed after the scrape leaves the old file behind; this hides it rather
 *  than letting it contradict the radar above. */
/** The Tabulator read-out also has to be written from the blend now loaded. */
export const oursReadoutMatches = (editorial, blend) =>
  !!editorial && editorial.snowfall === "tabulator" && !!blend &&
  editorial.blendGeneratedAt === (blend.generatedAt ?? blend.fetchedAt ?? null);

export const readoutMatches = (editorial, generatedAt) =>
  !!editorial && !editorial.quiet && !!editorial.regions?.length &&
  !!generatedAt && editorial.forecastGeneratedAt === generatedAt;

/* ---------------------------------------------------------- carry forward */

/** How long a Claude-written read-out may be carried into later runs. */
export const CARRY_HOURS = 24;
/** Under this age, an unchanged read-out is reused without calling the API. */
export const REUSE_HOURS = 12;

/**
 * A short fingerprint of the numbers a region's text could quote: each
 * resort's total and its biggest day (day name + inches), the NWS-higher
 * range and alert names. Saved with each region. If it differs, the forecast
 * moved and the old sentence can't be trusted: the validator only checks
 * that a number appears somewhere on today's sheet, so "Mt. Baker 15\""
 * would pass even with Mt. Baker now at 47\" (2026-11-21 replay).
 *
 * The writer is told to quote a total or the big day, never a smaller day
 * (and the check allows two inch figures), so the other days of the
 * day-by-day list are left out: they moved on almost every hourly blend
 * (2026-11-26: the fingerprint changed every run and the day's calls were
 * gone by 04:22Z).
 */
export function regionBasis(g) {
  const src = JSON.stringify((g.resorts ?? []).map((r) => [
    r.id, r.totalIn, r.peak ? [r.peak.dow, r.peak.in] : null,
    r.nwsHigher ? [r.nwsHigher.fromIn, r.nwsHigher.toIn] : null,
    (r.alerts ?? []).map((a) => a.event),
    // Added 2026-12-23: text written when a town forecast passed as the mountain's is never carried.
    ...(r.townForecast ? ["town"] : []),
  ]));
  let h = 5381;
  for (let i = 0; i < src.length; i++) h = ((h * 33) ^ src.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

/**
 * When no new Claude read-out can be had (daily cap reached, API down, or
 * both drafts rejected), keep what still holds of the last one rather than
 * dropping to the bare template (2026-11-21: the 07:37Z blend run used the
 * day's last call; the 15:34Z and 21:18Z runs shipped "X is forecast for
 * about N". Y follows." for every region).
 *
 * A region's earlier text is kept only if its numbers are unchanged (same
 * basis) AND it passes today's validator. Others get the template sentence.
 * The overview and look-ahead are kept only if they still pass. Returns
 * null when nothing earlier is worth keeping; `complete` is true when every
 * region, the overview and the look-ahead all carried over.
 */
export function carryForward(prev, facts, now = new Date()) {
  if (!prev || prev.writer !== "claude" || facts.quiet || !Array.isArray(prev.regions)) return null;
  const writtenAt = Date.parse(prev.writtenAt ?? prev.generatedAt);
  if (!Number.isFinite(writtenAt) || now.getTime() - writtenAt > CARRY_HOURS * 3600e3) return null;

  const earlier = new Map(prev.regions.filter((r) => r.basis).map((r) => [r.key, r]));
  const template = new Map(templateReadout(facts).regions.map((r) => [r.key, r.text]));
  const keep = new Set(facts.regions.filter((g) => earlier.get(g.key)?.basis === regionBasis(g)).map((g) => g.key));
  const cut = new Set();
  const said = new Map(facts.regions.filter((g) => keep.has(g.key)).map((g) => {
    const old = earlier.get(g.key), less = trimRegion(old.text, g);
    if (less || old.trimmed) cut.add(g.key);
    return [g.key, less ?? old.text];
  }));
  const overview = trimOverview(prev.overview, facts) ?? prev.overview ?? null;
  const draft = () => ({
    regions: facts.regions.map((g) => (keep.has(g.key)
      ? { key: g.key, text: said.get(g.key), ...(cut.has(g.key) ? { trimmed: true } : {}) }
      : { key: g.key, text: template.get(g.key) })),
    overview,
    ahead: prev.ahead?.text ?? null,
  });

  let problems = validateReadout(draft(), facts);
  for (const k of [...keep]) if (problems.some((p) => p.startsWith("region ") && p.includes(`(${k})`))) keep.delete(k);
  if (!keep.size) return null;
  const out = draft();
  problems = validateReadout(out, facts);
  if (problems.some((p) => p.startsWith("overview"))) out.overview = null;
  if (problems.some((p) => p.startsWith("ahead"))) out.ahead = null;
  if (validateReadout(out, facts).length) return null;
  /* A trimmed piece is not the whole read-out: the writer still gets asked. */
  const overviewTrimmed = out.overview != null && (!!prev.overviewTrimmed || out.overview !== prev.overview);
  const trimmed = [...keep].some((k) => cut.has(k)) || overviewTrimmed;
  const complete = !trimmed && keep.size === facts.regions.length && prev.regions.length === facts.regions.length
    && out.overview === (prev.overview ?? null) && out.ahead === (prev.ahead?.text ?? null);
  return { ...out, ...(overviewTrimmed ? { overviewTrimmed: true } : {}), kept: [...keep], complete, writtenAt: new Date(writtenAt).toISOString() };
}

/* --------------------------------------------------------------- salvage */

/**
 * Accept a rejected draft piece by piece instead of all or nothing.
 *
 * 2026-11-26/29 logs: one region with a third inch figure, an overview of 308
 * characters, or a writer that dropped one of twelve regions threw away the
 * whole read-out, and every region fell to "X is forecast for about N".
 * Here each region takes the first of: the writer's text (latest draft first),
 * the last Claude text still carried for it (same numbers), the template
 * sentence; the overview and the look-ahead are dropped if they fail. Each
 * piece is judged by the same validator, so nothing ships that the check
 * would have rejected. Returns null when no piece of Claude's text survives.
 *
 * `drafts` are parsed replies; `carried` is carryForward()'s result, if any.
 */
export function salvageReadout(drafts, facts, carried = null) {
  const list = (drafts ?? []).filter((d) => d && Array.isArray(d.regions)).reverse();
  if (!list.length || facts.quiet) return null;
  const template = new Map(templateReadout(facts).regions.map((r) => [r.key, r.text]));
  const carriedText = new Map((carried?.kept ?? []).map((k) => [k, carried.regions.find((r) => r.key === k)?.text]).filter(([, t]) => t));

  const cands = new Map(facts.regions.map((g) => {
    const c = [];
    for (const d of list) {
      const r = d.regions.find((x) => x?.key === g.key);
      if (typeof r?.text === "string" && !c.some((x) => x.text === r.text)) c.push({ text: r.text, from: "claude" });
    }
    for (const x of [...c]) {
      const text = trimRegion(x.text, g);
      if (text && !c.some((y) => y.text === text)) c.push({ text, from: "claude", trimmed: true });
    }
    if (carriedText.has(g.key) && !c.some((x) => x.text === carriedText.get(g.key))) c.push({ text: carriedText.get(g.key), from: "carried", trimmed: carried.regions.find((r) => r.key === g.key)?.trimmed });
    c.push({ text: template.get(g.key), from: "template" });
    return [g.key, c];
  }));
  const overviewCuts = new Set();
  const pieces = (get, trim = () => null) => {
    const c = [];
    for (const d of list) { const v = get(d); if (v != null && !c.includes(v)) c.push(v); }
    for (const x of [...c]) { const t = trim(x); if (t && !c.includes(t)) { c.push(t); overviewCuts.add(t); } }
    const v = get(carried ?? {}); if (v != null && !c.includes(v)) c.push(v);
    return [...c, null];
  };
  const overviews = pieces((d) => d.overview, (t) => trimOverview(t, facts)), aheads = pieces((d) => (typeof d.ahead === "string" ? d.ahead : d.ahead?.text));

  const at = new Map(facts.regions.map((g) => [g.key, 0]));
  let oi = 0, ai = 0;
  const draft = () => ({
    regions: facts.regions.map((g) => {
      const c = cands.get(g.key)[at.get(g.key)];
      return { key: g.key, text: c.text, ...(c.trimmed ? { trimmed: true } : {}) };
    }),
    overview: overviews[oi], ahead: aheads[ai],
  });
  for (let round = 0; round < 40; round++) {
    const out = draft();
    const problems = validateReadout(out, facts);
    if (!problems.length) {
      const from = (k) => cands.get(k)[at.get(k)].from;
      const kept = facts.regions.map((g) => g.key).filter((k) => from(k) !== "template");
      if (!kept.length) return null;
      return {
        ...out, kept,
        ...(out.overview != null && (overviewCuts.has(out.overview) || (carried?.overviewTrimmed && out.overview === carried.overview)) ? { overviewTrimmed: true } : {}),
        fresh: kept.filter((k) => from(k) === "claude"),
        swapped: facts.regions.map((g) => g.key).filter((k) => from(k) === "template"),
        overviewDropped: out.overview == null && list.some((d) => d.overview != null),
        aheadDropped: out.ahead == null && list.some((d) => d.ahead != null),
        usedCarried: kept.some((k) => from(k) === "carried"),
      };
    }
    // One step per piece per round, however many problems it has.
    const badRegions = new Set(), bad = { overview: false, ahead: false };
    for (const p of problems) {
      const m = p.match(/^region (\d+) \(/);
      if (m) { const key = facts.regions[Number(m[1]) - 1]?.key; if (key) badRegions.add(key); }
      else if (p.startsWith("overview")) bad.overview = true;
      else if (p.startsWith("ahead")) bad.ahead = true;
    }
    let moved = false;
    for (const key of badRegions) if (at.get(key) < cands.get(key).length - 1) { at.set(key, at.get(key) + 1); moved = true; }
    if (bad.overview && oi < overviews.length - 1) { oi++; moved = true; }
    if (bad.ahead && ai < aheads.length - 1) { ai++; moved = true; }
    if (!moved) return null;
  }
  return null;
}

/**
 * Trim an overview or look-ahead that runs past its limit by dropping whole
 * trailing sentences (never rewording). 2026-11-26..12-01: overviews of
 * 308–380 chars against a limit of 300 were rejected in 6 of 26 runs and each
 * cost a retry. Mutates and returns `out`; `notes` lists what was cut.
 */
export function fitLengths(out, notes = []) {
  for (const [field, max] of [["overview", OVERVIEW_TEXT_MAX], ["ahead", AHEAD_TEXT_MAX]]) {
    const text = out?.[field];
    if (typeof text !== "string" || text.length <= max) continue;
    const sentences = text.match(/[^.!?]+[.!?]+(?:\s+|$)|[^.!?]+$/g) ?? [text];
    while (sentences.length > 1 && sentences.join("").trim().length > max) sentences.pop();
    const cut = sentences.join("").trim();
    if (cut.length <= max && cut.length > 0) { notes.push(`${field}: ${text.length} → ${cut.length} chars (trailing sentences dropped)`); out[field] = cut; }
  }
  return out;
}
