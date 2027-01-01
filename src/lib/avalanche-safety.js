/* A resort under Extreme avalanche danger is never recommended
   (Brian, 2026-12-31: "That's not a place to send people. They could die.").
   No switch. Ratings are public/season.json `avalanche`, by resort id. */
import { RANGES } from "./outlook.js";

export const UNSAFE_LEVEL = 5; // North American scale, 5 Extreme (Brian, 2027-01-01: "Extreme only")

const unitOf = (id) => RANGES[id]?.sub ?? RANGES[id]?.range;

export const dangerWord = (level) => (level >= 5 ? "extreme" : "high");

/** Resorts with `avyUnsafe` (the rating) on those not to recommend. A resort
 *  with no rating of its own (Northstar sits outside its center's outline)
 *  takes the worst rating of its neighbours in the same sub-range. */
export function markAvalanche(resorts, avalanche) {
  if (!resorts || !avalanche) return resorts;
  const worst = {};
  for (const [id, a] of Object.entries(avalanche)) {
    const u = unitOf(id);
    if (u && a?.max >= UNSAFE_LEVEL) worst[u] = Math.max(worst[u] ?? 0, a.max);
  }
  return resorts.map((r) => {
    const own = avalanche[r.id]?.max;
    const level = own ?? worst[unitOf(r.id)];
    return level >= UNSAFE_LEVEL ? { ...r, avyUnsafe: level } : r;
  });
}

/** "Avalanche danger is extreme at A, B and high at C. Don't plan to go there right now.", or null.
 *  With `all`, every resort is under it and they are not listed. */
export function dangerLine(resorts) {
  const risky = (resorts ?? []).filter((r) => r.avyUnsafe);
  if (!risky.length) return null;
  const levels = [...new Set(risky.map((r) => r.avyUnsafe))].sort((a, b) => b - a);
  if (risky.length === resorts.length && levels.length === 1) return `Avalanche danger is ${dangerWord(levels[0])} here. Don't plan to go right now.`;
  const where = levels.map((l) => `${dangerWord(l)} at ${risky.filter((r) => r.avyUnsafe === l).map((r) => r.name).join(", ")}`);
  return `Avalanche danger is ${where.join(" and ")}. Don't plan to go there right now.`;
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
