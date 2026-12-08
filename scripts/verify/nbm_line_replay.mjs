/* Replay helper for nbm_line_check.py: runs the LIVE scripts/blend/nbm-line.js on archived cases and reports where it differs
 * from the python counterfactual (snow_level_check.nbm_days, sheet_warm_check cf_veto). Prints one JSON object. */
import { readFileSync } from "node:fs";
import { nbmDays, nbmDecision } from "../blend/nbm-line.js";

const inp = JSON.parse(readFileSync(process.argv[2], "utf8"));
const r = { line_cases: 0, line_mismatch: 0, line_max_abs: 0, js_missing: 0, js_extra: 0, veto_cases: 0, veto_mismatch: 0 };
for (const c of inp.cases) {
  const blocks = inp.cycles[c.resort_id]?.[c.cycle];
  if (!blocks) continue;
  r.line_cases++;
  const t = Date.parse(c.cycle) + 3 * 3600e3;
  const got = nbmDays({ [c.cycle]: blocks }, inp.tz[c.resort_id], t).days.get(c.date);
  const js = got?.line ?? null;
  if (c.py_line == null && js != null) r.js_extra++;
  else if (c.py_line != null && js == null) r.js_missing++;
  else if (js != null) {
    const d = Math.abs(js - c.py_line);
    r.line_max_abs = Math.max(r.line_max_abs, d);
    if (d > 1e-6) r.line_mismatch++;
  }
}
for (const v of inp.veto) {
  r.veto_cases++;
  const d = nbmDecision({ line: v.line, cycle: "x" }, v.mid, v.lead);
  const snow = d.zero ? 0 : v.sheet;
  if (Math.abs(snow - v.cf_veto) > 1e-9) r.veto_mismatch++;
}
console.log(JSON.stringify(r));
