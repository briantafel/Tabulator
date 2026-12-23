import { depthText } from "./terrainLabels.js";

/* The numbers under the legend's five colour steps: the six step edges, lowest to highest. `range` is [lo, hi] in
   inches. One decimal while the steps are small, whole numbers once they are wide. null when edges would repeat (a
   nearly uniform map): the legend then shows just the two ends. */
export function legendEdges(range, metric) {
  const [lo, hi] = metric ? [range[0] * 2.54, range[1] * 2.54] : range;
  const step = (hi - lo) / 5;
  if (!(step > 0)) return null;
  const out = Array.from({ length: 6 }, (_, i) => (lo + i * step).toFixed(step < 2 ? 1 : 0));
  if (new Set(out).size !== 6) return null;
  const unit = metric ? "cm" : '"';
  // small steps: the ends keep the same decimal as the rest, or "17.9 ... 18cm" would repeat or run backwards
  if (step < 2) return out.map((v, i) => (i === 0 || i === 5 ? v + unit : v));
  return [depthText(range[0], metric), ...out.slice(1, 5), depthText(range[1], metric)];
}
