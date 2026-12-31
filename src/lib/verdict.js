/* The sentence at the top of a trip.
 *
 * Brian's design writes it with the computed parts in brackets:
 *
 *   Your best bet is looking like [resort name], with [snowfall inches] over
 *   [number of days]. Temps look [good, warm, cold etc], and winds are
 *   [calm, moderate, a little high]. Overall, this is the move right now.
 *
 * The bracketed words are no longer a fixed set. Brian, 2026-08-26: "I'd like
 * to add some flexible language that reflects the actual conditions … if the
 * weather is going to be much over 32º, the text should say Temps look pretty
 * damn warm, or almost too warm to ski if pushing 40 … If it's very cold,
 * some language like temps look frigid. A combination of low temps and wind
 * would read a Temps look fairly miserable. But if there's a ton of incoming
 * snow, you could add a caveat that says 'but if you can hack it, it's gonna
 * be a powderpalooza.'"
 *
 * So the words are chosen from the numbers, not from the severity buckets —
 * the markers answer "is this dicey", which is a coarser question than "what
 * would you say about it". The thresholds live in constants.js with the rest
 * of the authored numbers.
 *
 * Returned as segments rather than a string so the view can colour the
 * computed clauses without parsing its own prose back apart. `hot` marks the
 * ones his mock draws in coral — still exactly four. The closing line is not
 * one of them: his mock draws it grey, and it is a summary rather than a
 * reading.
 */

import { tempSeverity, windSeverity, rainRisk } from "./scoring.js";
import { snowWithUnit } from "./units.js";
import { dangerWord } from "./avalanche-safety.js";
import { rank, bestOf, vetoOf, inSpring, cornDay } from "./rank.js";
import { coldLow } from "./temps.js";
import {
  COLD_RED, COLD_DEEP, COLD_AMBER_HI,
  WARM_AMBER_LO, WARM_RED, TOO_WARM, WARM_SPRING, PLEASANT_LO,
  WIND_LIGHT, WIND_AMBER, WIND_HIGH, WIND_RED, WIND_HOWLING,
  DUMP_RATE, THIN_TOTAL,
} from "./constants.js";

/** Temperature, read off the window's extremes rather than day by day: `hi`
 *  is the warmest afternoon in the trip and `lo` the coldest night, which is
 *  what you would actually complain about.
 *
 *  Wind is an argument because cold and wind together are a different trip
 *  from cold alone — the wind is what makes it hurt, and Brian named that
 *  case specifically. It only bends the cold half of the ladder; a warm windy
 *  day is still a warm day, and the wind clause that follows says the rest.
 *
 *      hi > 40°F                      (see tempClause — its own sentence)
 *      hi ≥ 38°F                      almost too warm to ski
 *      hi > 34°F                      pretty damn warm
 *      hi ≥ 31°F                      a bit warm
 *      warm AND cold in one window    all over the place
 *      lo ≤ -16°F, wind ≥ 31mph       downright miserable
 *      lo ≤ -16°F                     frigid
 *      lo ≤ 10°F, wind ≥ 18mph        fairly miserable
 *      lo ≤ 0°F                       properly cold
 *      lo ≤ 10°F                      cold
 *      nothing flagged, hi ≥ 20°F     pleasant
 *      nothing flagged                good
 */
export function tempWord({ hi, lo, wind }) {
  const warm = hi != null && hi >= WARM_AMBER_LO;
  const cold = lo != null && lo <= COLD_AMBER_HI;
  const breezy = wind != null && wind >= WIND_AMBER;
  const gale = wind != null && wind >= WIND_RED;

  // Both ends misbehaving in one window is worth admitting rather than
  // picking a side — it is also a real forecast, not a contrived one:
  // a thaw on Tuesday and a clear -20°F night on Friday.
  if (warm && cold) return "all over the place";

  if (warm) {
    if (hi >= TOO_WARM) return "almost too warm to ski";
    if (hi > WARM_RED) return "pretty damn warm";
    return "a bit warm";
  }

  if (cold) {
    // Frigid is the headline at -16°F and below; adding wind to it earns the
    // stronger word rather than replacing the cold one.
    if (lo <= COLD_RED) return gale ? "downright miserable" : "frigid";
    if (breezy) return "fairly miserable";
    return lo <= COLD_DEEP ? "properly cold" : "cold";
  }

  // Nothing flagged. There is still a difference between a fine day and a
  // genuinely nice one, and the sentence is worth reading when the answer is
  // yes — "good" was doing both jobs and neither of them well.
  return hi != null && hi >= PLEASANT_LO ? "pleasant" : "good";
}

/** Brian, mid-build: "Anything over 40 should be something like 'it's spring,
 *  baby!'"
 *
 *  That one does not fit the frame. Every other reading slots into "Temps look
 *  ___"; this is a whole sentence with its own exclamation mark, so it
 *  replaces the frame rather than filling it and the clause after it starts a
 *  new sentence instead of continuing this one. Hence a clause, not a word:
 *  the caller needs to know which of the two shapes it got back. */
export function tempClause(x) {
  /* Only in spring. Brian, 2026-10-31: in December it is just LIKE spring,
     so out of season the frame stays and the word says so. */
  if (x.hi != null && x.hi > WARM_SPRING) {
    return x.spring ? { t: "It's spring, baby!", bang: true } : { t: "Temps look springlike", bang: false };
  }
  return { t: `Temps look ${tempWord(x)}`, bang: false };
}

/** Brian's three words, with the range opened up at both ends.
 *
 *      ≥ 45mph    absolutely howling
 *      ≥ 31mph    howling
 *      ≥ 25mph    a little high
 *      ≥ 18mph    moderate
 *      ≥ 12mph    light
 *      else       calm
 *      no number  unknown (missing wind is never called calm)
 *
 *  The old version called the whole red band "a little high", which is what
 *  his mock says — but that left 31mph and 60mph sharing a phrase, and 60 is
 *  not a little anything. His phrase keeps the place it describes: the top of
 *  the dicey band, before the lifts start holding. */
export function windWord(wind) {
  if (!Number.isFinite(wind)) return "unknown";
  if (wind >= WIND_HOWLING) return "absolutely howling";
  if (wind >= WIND_RED) return "howling";
  if (wind >= WIND_HIGH) return "a little high";
  if (wind >= WIND_AMBER) return "moderate";
  if (wind >= WIND_LIGHT) return "light";
  return "calm";
}

/** The closing line, which used to be the fixed "Overall, this is the move
 *  right now" — a sentence that cheerfully recommended a trip with no snow in
 *  it and 45mph winds.
 *
 *  "Rough" is deliberately the app's own definition of bad rather than a new
 *  judgement: a red marker in either column, the same thing the table draws a
 *  circle for. "Storming" is the one word that needs both halves at once —
 *  heavy snow AND a gale is the only thing that honestly earns it.
 *
 *  Snow is judged as a rate, not a total. 18" is a storm cycle over three days
 *  and an ordinary week over six, and the sentence has already told you which
 *  it is. */
/** What a deal breaker reads as. Not "this is a non-starter" three times —
 *  the reason is the useful part, and each one is a different kind of no. */
const VETO_LINE = {
  wind: ". Overall, that is a non-starter — nothing will be running.",
  cold: ". Overall, that is a non-starter — too cold to be out in.",
  // Cheerful up top, honest down here: spring skiing is a fine day out, it is
  // just not the trip this app is for.
  warm: ". Overall, that is spring, not skiing — give it a miss.",
};

export function closingWord({ total, days, hi, lo, loNight, wind, rain = false, spring = false }) {
  // Brian's deal breakers outrank everything, including the snow lines. That
  // is the whole point of a veto: no amount of powder argues with it.
  const veto = vetoOf({ hi, lo, loNight, wind, spring });
  // In spring the warm veto only fires without a refreeze, so say that.
  if (veto === "warm" && spring) return ". Overall, nothing refreezes overnight — that's slush, give it a miss.";
  if (veto) return VETO_LINE[veto];
  // Past March 20 with a refreeze, warm is corn, not a fight.
  if (hi != null && hi > WARM_SPRING && cornDay({ hi, lo, loNight, spring }) && !rain && windSeverity(wind) !== "red") {
    return ". Overall, that's spring skiing — let it soften, then go.";
  }
  /* There used to be a "soft snow and sunshine" line here for anything over
     40°F. VETO_WARM is that same 40, so the veto above always got there
     first and the line was unreachable. Its job moved into VETO_LINE.warm,
     which keeps the register and adds the verdict. */

  const gale = wind != null && wind >= WIND_RED;
  // Cold plus wind reads "miserable" up in the clause above, so the closing
  // cannot then call it the move — 20mph at 5°F is not a red marker but it is
  // not a good day either, and the two halves of the sentence have to agree.
  const miserable =
    lo != null && lo <= COLD_AMBER_HI && wind != null && wind >= WIND_AMBER;
  const rough =
    tempSeverity(hi, lo) === "red" || windSeverity(wind) === "red" || miserable;
  const dump = days > 0 && total / days >= DUMP_RATE;

  // The honest "unskiable" case is not a temperature at all — Snow-Forecast
  // publishes a freezing level, so rain can be read rather than guessed at.
  // Whatever is falling, if it lands as water there is nothing to ski.
  if (rain) return ". Overall, that is rain, not snow — sit this one out.";

  // Two cases continue the sentence instead of starting a new one — they are
  // caveats on the conditions just described, not summaries of them.
  if (dump && gale) return ", so it's going to be storming, but if you can hack it, it's gonna be a powderpalooza.";
  if (dump && rough) return ", but if you can hack it, it's gonna be a powderpalooza.";
  if (dump) return ". Overall, this is the move right now.";
  if (total < THIN_TOTAL) {
    return rough
      ? ". Overall, this one's a skip."
      : ". Overall, there is not much falling right now.";
  }
  if (rough) return ". Overall, it's a fight for a decent day.";
  return ". Overall, this is the move right now.";
}

/** The window's extremes, read off the days themselves.
 *
 *  `score()` already puts hi/lo/wind on a scored resort and these are the
 *  same numbers — but deriving them here means the verdict is correct for any
 *  row carrying a window, rather than silently reading "good and calm" off a
 *  row that happens not to have been scored. Wrong prose that looks right is
 *  the worst failure this file has available to it. */
/* Projected days (lib/projections.js) never speak in the verdict: it reads
   Snow-Forecast's days only, like the totals and markers. */
const forecastDays = (win) => (win ?? []).filter((d) => !d.projected);

function extremes(win) {
  const nums = (k) => forecastDays(win).map((d) => d[k]).filter((x) => typeof x === "number" && Number.isFinite(x));
  const hi = nums("tempMax");
  const night = nums("tempMin");
  // Lift-hours low where our temperature model supplied one (lib/temps.js).
  const lo = forecastDays(win).map(coldLow).filter((x) => typeof x === "number" && Number.isFinite(x));
  const w = nums("windMax");
  return {
    hi: hi.length ? Math.max(...hi) : null,
    lo: lo.length ? Math.min(...lo) : null,
    loNight: night.length ? Math.min(...night) : null,
    wind: w.length ? Math.max(...w) : null,
  };
}

/** `rows` are scored resorts, already narrowed to this trip.
 *  Returns null when there is nothing to have an opinion about. */
export function tripVerdict(rows, metric) {
  const usable = rows.filter((r) => r?.win?.length);
  if (!usable.length) return null;

  /* "Best bet" means the same thing here as the order of the table below it —
     the balanced rank, not the deepest number. Brian asked for the two to
     agree, and a sentence that recommends the second row would read as a bug.
     Ranked here rather than trusted, for the same reason extremes() exists. */
  const ranked = usable.map((r) => (r.rank != null ? r : { ...r, ...extremes(r.win), rank: rank({ ...r, ...extremes(r.win) }) }));
  /* bestOf() is shared with the results table, so the coral row and this
     sentence name the same resort by construction rather than by two files
     agreeing to. They did not, once. */
  const best = bestOf(ranked);
  const risky = ranked.filter((r) => r.avyUnsafe);
  const warn = risky.length
    ? `Avalanche danger is ${dangerWord(Math.max(...risky.map((r) => r.avyUnsafe)))} at ${risky.length === ranked.length ? "every resort here" : risky.map((r) => r.name).join(", ")}. Don't plan to go ${risky.length === ranked.length ? "" : "there "}right now.`
    : null;
  if (!best) return [{ t: warn, hot: true }];
  const days = forecastDays(best.win).length;
  const { hi, lo, loNight, wind } = extremes(best.win);
  const spring = inSpring(best);
  const temp = tempClause({ hi, lo, loNight, wind, spring });

  return [
    { t: "Your best bet is looking like " },
    { t: best.name, hot: true },
    { t: ", with " },
    { t: snowWithUnit(best.total, metric), hot: true },
    { t: ` over ${days} days. ` },
    { t: temp.t, hot: true },
    // "It's spring, baby!" has ended the sentence; the wind starts a new one.
    { t: temp.bang ? " " : ", and " },
    { t: `${temp.bang ? "W" : "w"}inds are ${windWord(wind)}`, hot: true },
    { t: closingWord({ total: best.total ?? 0, days, hi, lo, loNight, wind, rain: rainRisk(best), spring }) },
    ...(warn ? [{ t: ` ${warn}`, hot: true }] : []),
  ];
}

/** The same sentence, scoped to ONE resort — the summary Brian added under
 *  the snowfall bars in the maximized sheet.
 *
 *      Looking like [snowfall] of snow over [n days]. Temps look [x], and
 *      winds are [y]. [[wind, temps] could be a concern.]
 *
 *  Three differences from the trip verdict, all of them because you are
 *  already looking at the resort:
 *
 *  - No name. "Your best bet is looking like Alta" makes no sense on Alta's
 *    own sheet, so it opens "Looking like" and there are three highlighted
 *    clauses rather than four.
 *  - No "Overall" line. Nothing is being recommended over anything.
 *  - A concern clause instead, and only when there is one. His mock wraps the
 *    whole thing in a second pair of brackets — [[wind, temps] could be a
 *    concern.] — which is him writing "optional" twice: the subject varies AND
 *    the sentence may not appear at all.
 */
export function resortVerdict(r, metric) {
  if (!r?.win?.length) return null;
  const days = forecastDays(r.win).length;
  const { hi, lo, loNight, wind } = extremes(r.win);
  const spring = inSpring(r);
  const temp = tempClause({ hi, lo, loNight, wind, spring });

  const out = [
    { t: "Looking like " },
    { t: snowWithUnit(r.total, metric), hot: true },
    { t: ` of snow over ${days} days. ` },
    { t: temp.t, hot: true },
    { t: temp.bang ? " " : ", and " },
    { t: `${temp.bang ? "W" : "w"}inds are ${windWord(wind)}`, hot: true },
    { t: "." },
  ];
  const concern = concernClause({ hi, lo, loNight, wind, spring });
  if (concern) out.push({ t: ` ${concern}` });
  return out;
}

/** Which of the two is worth naming, and how loudly.
 *
 *  Amber deliberately says nothing: the clause above has already called the
 *  temps "a bit warm" or the winds "moderate", and a screen that flags every
 *  ordinary winter day teaches you to stop reading it. Red earns a mention,
 *  and one of Brian's deal breakers earns the stronger word. */
export function concernClause({ hi, lo, loNight, wind, spring = false }) {
  const veto = vetoOf({ hi, lo, loNight, wind, spring });
  if (veto === "wind") return "Wind is a deal breaker.";
  if (veto) return "Temps are a deal breaker.";

  const badWind = windSeverity(wind) === "red";
  const badTemp = tempSeverity(hi, lo) === "red";
  if (badWind && badTemp) return "Wind and temps could be a concern.";
  if (badWind) return "Wind could be a concern.";
  if (badTemp) return "Temps could be a concern.";
  return null;
}
