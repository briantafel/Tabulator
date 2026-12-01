/* Which regions get a regional snowfall map on the Radar screen (pilot, 2026-12-01).
 *
 * NOT wired into the app. Every number below is a JUDGMENT CALL by the person who wrote this, not evidence: nobody has
 * measured what threshold makes a regional map worth the screen space. Change them here, in this one file.
 *
 * The rule (Brian's brief):
 *   a region gets a map only if
 *     (a) it is in the read-out, and
 *     (b) its top resort total over the radar window is >= MAP_MIN_TOP_IN, or it is the read-out's best bet;
 *   hysteresis: a region that was shown stays until its top total drops below MAP_KEEP_TOP_IN;
 *   at most MAP_MAX_PER_SCREEN maps, ranked by top total (best bet first on ties);
 *   only regions we can map (NBM coverage and anchored resorts): the caller passes `mappable`.
 */

/** Enter: top resort total over the radar window, inches. Judgment call (12). */
export const MAP_MIN_TOP_IN = 12;
/** Stay: a region already shown keeps its map until its top total falls below this. Judgment call (9). */
export const MAP_KEEP_TOP_IN = 9;
/** Most maps on one screen. Judgment call (4). */
export const MAP_MAX_PER_SCREEN = 4;
/** Never draw a map whose best resort is under this: the fixed colour scale starts at 2 in, so the map would be blank
 *  relief. Applies even to the best bet. Added by the pilot, also a judgment call (2). */
export const MAP_FLOOR_IN = 2;

/**
 * @param regions  [{ key, topIn, bestBet?, mappable? }] one per read-out region, in read-out order.
 *                 topIn = the region's top resort total over the radar window, inches (the figure the paragraph quotes).
 * @param shown    keys whose map was on screen last time (the hysteresis state); [] on a first look.
 * @param opts     override any constant (tests, experiments): { minTopIn, keepTopIn, maxMaps, floorIn }
 * @returns {{ keys: string[], dropped: {key:string, reason:string}[] }} keys ranked by topIn; the caller stores `keys`
 *          as the next `shown`. Throws on a region with no usable topIn (missing is not zero).
 */
export function pickRegionalMaps(regions, shown = [], opts = {}) {
  const minTop = opts.minTopIn ?? MAP_MIN_TOP_IN;
  const keepTop = opts.keepTopIn ?? MAP_KEEP_TOP_IN;
  const maxMaps = opts.maxMaps ?? MAP_MAX_PER_SCREEN;
  const floor = opts.floorIn ?? MAP_FLOOR_IN;
  if (!Array.isArray(regions)) throw new Error("pickRegionalMaps: regions must be an array");
  const was = new Set(shown ?? []);
  const dropped = [];
  const cands = [];
  regions.forEach((g, order) => {
    if (!g || typeof g.key !== "string") throw new Error("pickRegionalMaps: a region has no key");
    if (typeof g.topIn !== "number" || !Number.isFinite(g.topIn) || g.topIn < 0) {
      throw new Error(`pickRegionalMaps: region "${g.key}" has no usable topIn (${g.topIn})`);
    }
    if (g.mappable === false) { dropped.push({ key: g.key, reason: "not mappable (no NBM coverage or no anchored resorts)" }); return; }
    if (g.topIn < floor) { dropped.push({ key: g.key, reason: `top total ${g.topIn} in is under the ${floor} in floor` }); return; }
    const enter = g.topIn >= minTop || g.bestBet === true;
    const stay = was.has(g.key) && g.topIn >= keepTop;
    if (!enter && !stay) {
      dropped.push({ key: g.key, reason: was.has(g.key)
        ? `was shown, top total ${g.topIn} in is under the ${keepTop} in keep line`
        : `top total ${g.topIn} in is under the ${minTop} in entry line and it is not the best bet` });
      return;
    }
    cands.push({ ...g, order });
  });
  cands.sort((a, b) => b.topIn - a.topIn || Number(b.bestBet === true) - Number(a.bestBet === true) || a.order - b.order);
  for (const g of cands.slice(maxMaps)) dropped.push({ key: g.key, reason: `over the ${maxMaps}-map cap (ranked ${cands.indexOf(g) + 1})` });
  return { keys: cands.slice(0, maxMaps).map((g) => g.key), dropped };
}
