import { tripRegions, regionParagraph, surfaceChips, persistentLayerSegs, vsNormal, reported } from "../lib/season.js";
import { dangerLine, UNKNOWN_LEVEL, UNAVAILABLE } from "../lib/avalanche-safety.js";
import { snowpack } from "../lib/depths.js";
import { lookAhead, CONF } from "../lib/lookahead.js";
import { snowWithUnit } from "../lib/units.js";
import { shortDate } from "../lib/dates.js";

/** "Shaping up": the season so far for a trip the forecast has not reached
 *  (claude/calendar-shaping-up-plan.md; design on the canvas and in Figma,
 *  2026-11-17). Behind the `season` switch.
 *
 *  The regional paragraph, Looking ahead, the top mountains, every resort's
 *  numbers. Avalanche ratings live on the resort sheets; here only a
 *  persistent weak layer is named (it lasts; a rating does not). */
export default function ShapingUp({ trip, season, projections = null, resorts, metric, onOpenResort, staleReports = false, observed = false, now = Date.now() }) {
  /* staleReports (switch season.staleReports, default off): show a resort report the build carried forward, plainly marked "older",
     never in a ranking, a regional figure or a big-day count (lib/season.js). Off: such a report is a dash, as before carrying existed. */
  const { regions } = tripRegions(trip, resorts, season, { stale: staleReports, now });
  if (!regions.length) {
    return (
      <div className="su">
        <p className="su-small">{resorts?.some((r) => r.avyUnsafe === UNKNOWN_LEVEL) ? UNAVAILABLE : "No season data for these resorts yet. Shaping up covers US resorts with a SNOTEL station nearby; Canada, the Alps and Japan are coming."}</p>
      </div>
    );
  }
  const sw = (cm) => snowWithUnit(cm, metric);
  const asOf = season?.resorts && Object.values(season.resorts)[0]?.asOf;
  const byId = (id) => resorts.find((r) => r.id === id);

  return (
    <div className="su">
      {regions.map((g) => {
        /* Cards: the top three by distinct station. Resorts that share a
           SNOTEL site would show identical numbers side by side (Palisades,
           Sugar Bowl and Northstar all read the Palisades Tahoe pillow);
           the table below still lists every resort. */
        const seen = new Set();
        /* A leading region recommends, so it leaves dangerous resorts off its cards; nothing dangerous is ever coral. */
        const firstSafe = g.rows.find((x) => !x.r.avyUnsafe)?.r.id;
        const pool = g.leading ? g.rows.filter((x) => !x.r.avyUnsafe) : g.rows;
        const top = pool.filter(({ s }) => (seen.has(s.station.id) ? false : seen.add(s.station.id))).slice(0, 3);
        return (
          <section key={g.name} className="su-region">
            <p className="su-small su-dynamic">
              {g.leading
                ? (g.pinned
                  ? "Leading region right now, and in your trip."
                  : "Leading region right now. This changes as other regions pull ahead; add a resort or a region to the trip to keep one.")
                : "In your trip."}
            </p>
            <div className="su-h">
              <h3>{g.name.replace(/^the /, "The ")} so far</h3>
              {asOf && <span>as of {shortDate(asOf)}</span>}
            </div>
            {dangerLine(g.rows.map((x) => x.r)) && <p className="su-prose"><b>{dangerLine(g.rows.map((x) => x.r))}</b></p>}
            <p className="su-prose">
              {[...regionParagraph(g, metric), ...(persistentLayerSegs(g.rows, season) ?? [])].map((s, i) => (
                s.hot ? <b key={i}>{s.t}</b>
                  : s.href ? <a key={i} href={s.href} target="_blank" rel="noreferrer">{s.t}</a>
                    : <span key={i}>{s.t}</span>))}
            </p>

            {(() => {
              const rows = lookAhead(g, { resorts, season, metric, projections, start: trip?.start ?? null });
              if (!rows.length) return null;
              return (
                <div className="su-la">
                  <div className="su-h su-h2"><h3>Looking ahead</h3><span>nearest first</span></div>
                  {rows.map((x) => (
                    <div key={x.horizon} className="su-la-row">
                      <div className="su-la-when">
                        <span className="su-la-h">{x.horizon}{x.beta && <em className="su-beta">Beta</em>}</span>
                        {CONF[x.conf].dots && <span className={`su-la-dots${x.conf === "likely" ? " ink" : ""}`} aria-hidden="true">{CONF[x.conf].dots}</span>}
                        <span className={`su-la-conf${x.conf === "likely" ? " ink" : ""}`}>{CONF[x.conf].label}</span>
                      </div>
                      <p className="su-la-p">{x.segs.map((s, i) => (s.hot ? <b key={i}>{s.t}</b> : <span key={i}>{s.t}</span>))}</p>
                    </div>
                  ))}
                </div>
              );
            })()}

            <div className="su-h su-h2">
              {g.leading
                ? <><h3>Best of {g.name} so far</h3><span>top {top.length} of {g.rows.length}</span></>
                : <h3>Your resorts here</h3>}
            </div>
            {top.map(({ r, s }) => {
              const sf = snowpack(byId(r.id));
              const rep = reported(s, now, { stale: staleReports });
              /* Snow-Forecast prints 0 / 0 before a resort reports; that is
                 "not reported", not a bare mountain. */
              const sfKnown = (sf.base ?? 0) > 0 || (sf.top ?? 0) > 0;
              /* Switch season.observedDepth: the resort's own base and top, from a fresh report only. Never Snow-Forecast's. */
              const own = rep && !rep.stale && !rep.notReporting ? s.reported : null;
              const ownKnown = (own?.baseCm ?? 0) > 0 || (own?.summitCm ?? 0) > 0;
              const chips = surfaceChips(s);
              return (
                <button key={r.id} className="su-card" onClick={() => onOpenResort?.(byId(r.id))}>
                  <div className="su-card-h">
                    <span className={`su-name${r.id === firstSafe ? " hot" : ""}`}>{r.name}</span>
                    <span className="su-pct">{vsNormal(s)}</span>
                  </div>
                  <div className="su-stats">
                    {observed
                      ? <div><i>Base / top, reported</i><b>{ownKnown ? `${own.baseCm > 0 ? sw(own.baseCm) : "—"} / ${own.summitCm > 0 ? sw(own.summitCm) : "—"}` : "—"}</b></div>
                      : <div><i>Base / top</i><b>{sfKnown ? `${sf.base ? sw(sf.base) : "—"} / ${sf.top ? sw(sf.top) : "—"}` : "—"}</b></div>}
                    {/* Recent snow as the resort reported it, the same number
                        everywhere (2026-11-18). A dash: not reporting yet. */}
                    <div><i>Last 7 d, reported{rep?.stale ? ` (older, ${rep.ageH} h old)` : ""}</i><b>{rep?.last7Cm != null ? sw(rep.last7Cm) : "—"}</b></div>
                    <div><i>Since a big day</i><b>{rep?.last7Cm == null || rep.stale ? "—" : rep.lastBigDay ? (rep.daysSinceBig === 0 ? shortDate(rep.lastBigDay) : `${rep.daysSinceBig} ${rep.daysSinceBig === 1 ? "day" : "days"}`) : "Over a week"}</b></div>
                    <div><i>Station depth</i><b>{s.depthCm != null ? sw(s.depthCm) : "—"}</b></div>
                  </div>
                  {chips.length > 0 && <div className="su-chips">{chips.map((c) => <span key={c}>{c}</span>)}</div>}
                  <p className="su-small">
                    vs {s.station.name} station{s.station.elevationM ? ` (${Math.round(metric ? s.station.elevationM : s.station.elevationM * 3.28084).toLocaleString()} ${metric ? "m" : "ft"})` : ""}
                    {s.depthCm != null && s.depthPctMedian != null ? `: ${sw(s.depthCm)} deep, ${s.depthPctMedian}% of its normal depth for the date` : ""}
                  </p>
                </button>
              );
            })}

            {/* The table earns its place when it lists more than the cards. */}
            {g.rows.length > top.length && (<>
            <div className="su-h su-h2"><h3>Every resort</h3></div>
              <div className="su-table">
                <div className="su-tr su-th"><span>Resort</span><span>vs normal</span><span>7 days, reported</span><span>Last big day</span></div>
                {g.rows.map(({ r, s }) => {
                  const rp = reported(s, now, { stale: staleReports });
                  return (
                    <div key={r.id} className={`su-tr${r.id === firstSafe ? " hot" : ""}`}>
                      <span>{r.name}</span>
                      <span>{vsNormal(s, { short: true })}</span>
                      <span>{rp?.last7Cm != null ? `${sw(rp.last7Cm)}${rp.stale ? ` (older, ${rp.ageH} h old)` : ""}` : "—"}</span>
                      <span>{rp?.last7Cm == null || rp.stale ? "—" : rp.lastBigDay ? shortDate(rp.lastBigDay) : "Over a week"}</span>
                    </div>
                  );
                })}
              </div>
              <p className="su-small">A dash means no reading or too early to compare, never zero.
                {g.repStale > 0 && ` "Older" is a resort report we could not refresh; it is shown with its age and left out of the ranking and the regional figures (${g.repCount} of ${g.repCount + g.repStale} reports fresh).`}</p>
            </>)}
          </section>
        );
      })}

      <p className="su-small su-sources">
        Snowpack and surface: NRCS SNOTEL, against the 1991–2020 median. Recent snow: the resorts' own reports
        (OnTheSnow), last seven days. Base and top depths: {observed ? "resort reports (OnTheSnow)" : "Snow-Forecast"}. Avalanche: avalanche.org
        and Avalanche Canada. Looking ahead: our forecast, the ECMWF and GFS ensembles, NOAA CPC.
      </p>
    </div>
  );
}
