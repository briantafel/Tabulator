import { depthText } from "../lib/terrainLabels.js";
import { legendEdges } from "../lib/terrainLegend.js";
import { snowTxt, snowUnit, snowWithUnit } from "../lib/units.js";

/* Legend for the full-screen Snow by terrain map (Brian, 2026-11-20): a floating
   card, inset from the screen edges, that lives outside the pan/zoom layer so it
   never moves with the map. Five steps run lowest -> highest snow on this map; the
   two end values are this map's real minimum and maximum (public/terrain/index.json
   `range_in`), in the viewer's unit. */
export default function TerrainLegend({ range, label, day, metric, nosnow = false, low = false, anchored = false, midCm = null }) {
  /* Anchored maps (lib/terrainAnchor.js) cover the sheet's days, not a 5-day run: name the days. */
  const when = anchored ? day : `${day} run`;
  const what = anchored ? "Forecast snow" : "5-day snow";
  if (!range || range.length !== 2) return null;
  if (nosnow) {   // under an inch everywhere: no ramp to explain
    return (
      <div className="tmf-legend" role="group" aria-label="Snow by terrain legend">
        <div className="tmf-lg-h"><b>{low ? `Under ${snowWithUnit(2.54, metric)}` : anchored ? "No snow in the forecast" : "No snow in the 5-day forecast"}</b><span>{when}</span></div>
        <div className="tmf-lg-f"><span>{label}</span></div>
      </div>
    );
  }
  const edges = legendEdges(range, metric);
  return (
    <div className={`tmf-legend${midCm != null ? " has-mid" : ""}`} role="group" aria-label="Snow by terrain legend">
      <div className="tmf-lg-h"><b>{what}</b><span>{when}</span></div>
      {midCm != null && range[1] > range[0] && (() => {
        /* The header's number, at its place on the ramp (clamped so the label never leaves the card). */
        const t = Math.min(0.9, Math.max(0.1, (midCm / 2.54 - range[0]) / (range[1] - range[0])));
        return (
          <div className="tmf-lg-mid" style={{ left: `${t * 100}%` }}>
            <b>{snowTxt(midCm, metric)}<u>{snowUnit(metric)}</u></b><i aria-hidden="true" />
          </div>
        );
      })()}
      <div className="tmf-lg-bar" aria-hidden="true" />
      {edges ? (
        /* each number sits on its own step edge; the two ends stay inside the card */
        <><div className="tmf-lg-edges">{edges.map((e, i) => <b key={i} style={{ left: `${i * 20}%`, transform: `translateX(${i === 0 ? 0 : i === 5 ? -100 : -50}%)` }}>{e}</b>)}</div>
        <span className="tmf-lg-cap">{label}</span></>
      ) : (
        <div className="tmf-lg-f">
          <b>{depthText(range[0], metric)}</b>
          <span>{label}</span>
          <b>{depthText(range[1], metric)}</b>
        </div>
      )}
    </div>
  );
}
