import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/inter/latin-400.css";
import "@fontsource/inter/latin-600.css";
import "@fontsource/inter/latin-700.css";
import "../src/styles.css";
import RegionalMap from "../src/components/RegionalMap.jsx";
import "./preview.css";

/* A mock Radar region block around the REAL regional map component. The sheet the component compares with is built from the
   dataset's own totals (what the app's resort sheets will supply when this is wired in), so the real checks run: blend stamp, cycle
   age, every resort, every day. URL switches, for looking at the failure behaviour:
     ?metric=1       centimetres        ?sheet=other   a sheet that does not match (the section must disappear)
     ?clock=real     use the real clock (the data is older than the 30 h terrain rule by the time you read this: section hidden)
   Without ?clock=real the clock is pinned to 6 h after the NBM cycle so the preview keeps working. */
const BASE = `${import.meta.env.BASE_URL}data/`;
const q = new URLSearchParams(location.search);
const metric = q.get("metric") === "1";

function Preview() {
  const [idx, setIdx] = React.useState(null);
  React.useEffect(() => { fetch(`${BASE}index.json`).then((r) => r.json()).then(setIdx).catch(() => setIdx(false)); }, []);
  const now = React.useMemo(() => (idx && q.get("clock") !== "real" ? new Date(idx.nbm_cycle).getTime() + 6 * 3.6e6 : Date.now()), [idx]);
  const sheets = React.useMemo(() => {
    if (!idx) return null;
    const mismatch = q.get("sheet") === "other";
    return {
      blendStamp: idx.blend.generatedAt,
      resorts: Object.fromEntries(idx.resorts.map((r, i) => [r.id, { snowfall: "tabulator",
        win: idx.dates.map((d, k) => ({ date: d, snow: r.totals_cm[k] - (k ? r.totals_cm[k - 1] : 0) + (mismatch && i === 1 && k === 3 ? 1.5 : 0) })) }])),
    };
  }, [idx]);
  return (
    <div className="pv" style={{ "--u": "min(1px, 100vw / 402)", "--line": "#e3e3e3", "--ink": "#111", "--red": "#EF4A38" }}>
      <header className="pv-bar"><b>Tabulator</b><span>Radar (mock)</span></header>
      <section className="pv-blk">
        <h2>Wasatch</h2>
        <p>Tabulator's blend has the Cottonwoods, Park City and the northern resorts all in line for a big Thursday into Friday. This is a mock Radar block; the map below is the real component.</p>
      </section>
      {idx === null && <p className="pv-note">Loading the dataset...</p>}
      {idx === false && <p className="pv-note">Could not fetch the dataset: the section stays hidden (never half drawn).</p>}
      {idx && <RegionalMap base={BASE} sheets={sheets} metric={metric} enabled now={now} />}
      <section className="pv-blk"><p className="pv-note">Preview only. Not wired into Radar. The terrain downscale is not scored against SNOTEL; no accuracy claim. Blend + public NOAA NBM only.</p></section>
    </div>
  );
}
createRoot(document.getElementById("root")).render(<Preview />);
