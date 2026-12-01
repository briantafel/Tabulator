// The app's regional field vs the Python twin on the REAL packed bytes, every day:  node scripts/maps/regional_parity.mjs out/app
// Fails (exit 1) when any day differs by 1e-6 in or more, a chip misses its blend running total, or a day is hidden.
import { readFileSync, existsSync } from "node:fs";
import { readPng } from "./png.mjs";
import { readGrids } from "../../src/lib/terrainField.js";
import { computeRegionalField } from "../../src/lib/regionalField.js";

const dir = process.argv[2];
if (!dir) { console.error("usage: regional_parity.mjs APP_DIR"); process.exit(2); }
const L = JSON.parse(readFileSync(`${dir}/index.json`, "utf8"));
const g = readGrids(L, readPng(readFileSync(`${dir}/${L.grid}`)), readPng(readFileSync(`${dir}/${L.days}`)));
let bad = 0;
const rows = [];
for (let k = 0; k < L.dates.length; k++) {
  const r = computeRegionalField(L, g, k);
  if (r.hidden) { console.error(`day ${L.dates[k]}: HIDDEN: ${r.hidden}`); bad++; continue; }
  const f = `${dir}/regional-twin-day${k}.f64`;
  if (!existsSync(f)) { console.error(`missing ${f}`); bad++; continue; }
  const b = readFileSync(f);
  const tw = new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8);
  if (tw.length !== r.F.length) { console.error(`day ${k}: twin has ${tw.length} cells, app ${r.F.length}`); bad++; continue; }
  let worst = 0;
  for (let i = 0; i < tw.length; i++) worst = Math.max(worst, Math.abs(r.F[i] - tw[i]));
  let chip = 0;
  L.resorts.forEach((c, i) => { chip = Math.max(chip, Math.abs(r.F[c.chip[0] * L.gw + c.chip[1]] - c.totals_cm[k] / 2.54)); });
  rows.push({ date: L.dates[k], max_diff_in: worst, max_chip_minus_blend_in: chip, scales: r.a.map((v) => +v.toFixed(3)) });
  if (!(worst < 1e-6)) { console.error(`day ${L.dates[k]}: app vs twin ${worst} in (limit 1e-6)`); bad++; }
  if (!(chip < 1e-6)) { console.error(`day ${L.dates[k]}: chip vs blend ${chip} in`); bad++; }
}
console.log(JSON.stringify(rows, null, 1));
if (bad) process.exit(1);
console.log("regional parity ok: every day equals the Python twin to 1e-6 in");
