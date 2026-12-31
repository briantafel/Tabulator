/* A resort under High or Extreme avalanche danger is never recommended
   (Brian, 2026-12-31: "That's not a place to send people. They could die.").
   No switch. Ratings are public/season.json `avalanche`, by resort id. */
import { RANGES } from "./outlook.js";

export const UNSAFE_LEVEL = 4; // North American scale: 4 High, 5 Extreme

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

/** The line that replaces a read-out region's written text when the whole
 *  region is ruled out, or the text names a resort that is. Else null. */
export function dangerIn(resorts, region) {
  const here = (resorts ?? []).filter((r) => unitOf(r.id) === region.key);
  const risky = here.filter((r) => r.avyUnsafe);
  if (!risky.length) return null;
  const all = risky.length === here.length;
  const named = risky.filter((r) => String(region.text).includes(r.name));
  if (!all && !named.length) return null;
  return `Avalanche danger is ${dangerWord(Math.max(...risky.map((r) => r.avyUnsafe)))} ${all ? "here" : `at ${risky.map((r) => r.name).join(", ")}`}. Don't plan to go ${all ? "" : "there "}right now, however much snow is forecast.`;
}
