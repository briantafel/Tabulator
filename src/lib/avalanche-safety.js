/* A resort under Extreme avalanche danger is never recommended
   (Brian, 2026-12-31: "That's not a place to send people. They could die.").
   No switch. Ratings are public/season.json `avalanche`, by resort id. */
import { RANGES } from "./outlook.js";

export const UNSAFE_LEVEL = 5; // North American scale, 5 Extreme (Brian, 2027-01-01: "Extreme only")

/* Missing or old ratings are never read as safe (Brian, 2027-01-01: say "Avalanche ratings
   unavailable" and recommend no resort). Marked with UNKNOWN_LEVEL, which every surface that skips
   a dangerous resort also skips. */
export const UNKNOWN_LEVEL = -1;
export const FILE_MAX_HOURS = 36; // season.json is rebuilt daily
export const RATING_MAX_HOURS = 72; // one center that stopped issuing
export const UNAVAILABLE = "Avalanche ratings unavailable. No recommendation for now.";
const SOURCES = ["avalanche.org", "avalanche.ca"];

const olderThan = (stamp, hours, now) => !(now - Date.parse(stamp) <= hours * 3600e3); // unreadable counts as old
/* Regions with no US or Canadian avalanche rating to expect. Anywhere else is expected to have one. */
const NOT_COVERED = new Set(["Argentina", "Austria", "Chile", "France", "Georgia", "Italy", "Japan", "Norway", "Sweden", "Switzerland"]);
/* In these months a service with no rating at all is a fault, whatever its entries say about the season. */
const inSeason = (now) => [11, 0, 1, 2, 3].includes(new Date(now).getUTCMonth());

/** True when the ratings as a whole cannot be trusted: no file, an old file, or a service with nothing in it. */
export function ratingsDown(season, now = Date.now()) {
  const all = Object.values(season?.avalanche ?? {});
  if (!season?.generatedAt || !Number.isFinite(Date.parse(season.generatedAt))) return true;
  if (olderThan(season.generatedAt, FILE_MAX_HOURS, now)) return true;
  return SOURCES.some((s) => !all.some((a) => a?.source === s && (a.max != null || (a.offSeason && !inSeason(now)))));
}

const unitOf = (id) => RANGES[id]?.sub ?? RANGES[id]?.range;

export const dangerWord = (level) => (level >= 5 ? "extreme" : "high");

/** Resorts with `avyUnsafe` (the rating) on those not to recommend. A resort
 *  with no rating of its own (Northstar sits outside its center's outline)
 *  takes the worst rating of its neighbours in the same sub-range. */
export function markAvalanche(resorts, avalanche, { down = false, now = Date.now(), noZone } = {}) {
  if (resorts && down) return resorts.map((r) => ({ ...r, avyUnsafe: UNKNOWN_LEVEL }));
  if (!resorts || !avalanche) return resorts;
  /* `noZone` (season.json avalancheNoZone, {} when none) is passed by the app: then a blank, undated, old or
     absent rating is "unknown", never safe. Without it only an old dated rating is. */
  const strict = noZone !== undefined;
  const unrated = (a) => !a.offSeason && (strict
    ? a.max == null || olderThan(a.issued, RATING_MAX_HOURS, now)
    : a.max != null && a.issued != null && olderThan(a.issued, RATING_MAX_HOURS, now));
  const worst = {};
  const blind = new Set(); // sub-ranges with a resort we cannot rate
  for (const [id, a] of Object.entries(avalanche)) {
    const u = unitOf(id);
    if (!u) continue;
    if (a?.max >= UNSAFE_LEVEL) worst[u] = Math.max(worst[u] ?? 0, a.max);
    else if (a && unrated(a)) blind.add(u);
  }
  return resorts.map((r) => {
    const a = avalanche[r.id];
    const level = a?.max ?? worst[unitOf(r.id)];
    if (level >= UNSAFE_LEVEL) return { ...r, avyUnsafe: level }; // an old Extreme still rules it out
    // A resort in no forecast zone (Northstar) goes by its neighbours; one that should have an entry and has none does not.
    const unknown = a ? unrated(a) : strict && (noZone[r.id] ? blind.has(unitOf(r.id)) : !NOT_COVERED.has(r.region));
    return unknown ? { ...r, avyUnsafe: UNKNOWN_LEVEL } : r;
  });
}

/** "Avalanche danger is extreme at A, B and high at C. Don't plan to go there right now.", or null.
 *  With `all`, every resort is under it and they are not listed. */
export function dangerLine(resorts) {
  const risky = (resorts ?? []).filter((r) => r.avyUnsafe);
  if (!risky.length) return null;
  const unknown = risky.filter((r) => r.avyUnsafe === UNKNOWN_LEVEL);
  if (unknown.length === resorts.length) return UNAVAILABLE;
  const levels = [...new Set(risky.map((r) => r.avyUnsafe))].filter((l) => l !== UNKNOWN_LEVEL).sort((a, b) => b - a);
  const missing = unknown.length ? `Avalanche ratings unavailable for ${unknown.map((r) => r.name).join(", ")}.` : "";
  if (!levels.length) return missing;
  if (risky.length === resorts.length && levels.length === 1 && !unknown.length) return `Avalanche danger is ${dangerWord(levels[0])} here. Don't plan to go right now.`;
  const where = levels.map((l) => `${dangerWord(l)} at ${risky.filter((r) => r.avyUnsafe === l).map((r) => r.name).join(", ")}`);
  return [`Avalanche danger is ${where.join(" and ")}. Don't plan to go there right now.`, missing].filter(Boolean).join(" ");
}

/** The line that replaces a read-out region's written text when the whole
 *  region is ruled out, or the text names a resort that is. Else null. */
export function dangerIn(resorts, region) {
  const here = (resorts ?? []).filter((r) => unitOf(r.id) === region.key);
  const risky = here.filter((r) => r.avyUnsafe);
  if (!risky.length) return null;
  const all = risky.length === here.length;
  if (!all && !risky.some((r) => String(region.text).includes(r.name))) return null;
  return dangerLine(here);
}
