/* PR #28 review helper for nbm_line_parity.py: runs the LIVE scripts/blend/nbm-line.js on the live reader's real-archive rows. */
import { readFileSync } from "node:fs";
import { nbmDays, nbmDecision } from "../blend/nbm-line.js";

const inp = JSON.parse(readFileSync(process.argv[2], "utf8"));
const H = 3600e3;
const fmt = new Map();
const localDate = (ms, tz) => {
  if (!fmt.has(tz)) fmt.set(tz, new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }));
  return fmt.get(tz).format(new Date(ms));
};
const A = { cases: 0, js_missing: 0, js_extra: 0, line_mismatch: 0, max_abs: 0, veto_mismatch: 0 };
const memoA = new Map();
const B = {};
const memoB = new Map();
const cycList = {};
for (const [r, cyc] of Object.entries(inp.resorts)) cycList[r] = Object.keys(cyc).map((iso) => [iso, Date.parse(iso)]).sort((a, b) => a[1] - b[1]);

for (const c of inp.cases) {
  const tz = inp.tz[c.r], mid = inp.mid[c.r];
  const blocks = inp.resorts[c.r]?.[c.cycle];
  // ---- A: same cycle
  if (c.py != null) {
    A.cases++;
    const k = `${c.r}|${c.cycle}`;
    if (!memoA.has(k)) memoA.set(k, blocks ? nbmDays({ [c.cycle]: blocks }, tz, Date.parse(c.cycle) + 3 * H).days : new Map());
    const info = memoA.get(k).get(c.d);
    const js = info?.line ?? null;
    if (js == null) A.js_missing++;
    else {
      const d = Math.abs(js - c.py);
      A.max_abs = Math.max(A.max_abs, d);
      if (d > 1e-6) A.line_mismatch++;
      const z = nbmDecision(info, mid, c.lead).zero;
      if (z !== !(mid >= c.py)) A.veto_mismatch++;
    }
  }
  // ---- B: live cycle choice
  if (c.py == null) continue;
  const issue = new Date(Date.parse(c.d) - c.lead * 864e5).toISOString().slice(0, 10);
  const C = Date.parse(c.cycle);
  for (const lag of [3, 6]) {
    const key = `${lag}|${c.lead}`;
    const s = (B[key] ??= { lag, lead: c.lead, n: 0, has: 0, same: 0, older12: 0, older: 0, newer: 0, cmp: 0, agree: 0, cmp_wet: 0, agree_wet: 0, dline_wet: 0 });
    for (let h = 0; h < 48; h += 3) {
      const T = Date.parse(`${issue}T00:30:00Z`) + h * H;
      if (localDate(T, tz) !== issue) continue;
      s.n++;
      const usable = cycList[c.r].filter(([, t]) => t <= T - lag * H && T - t <= 30 * H);
      const mk = `${c.r}|${usable.map(([i]) => i).join(",")}`;
      if (!memoB.has(mk)) memoB.set(mk, nbmDays(Object.fromEntries(usable.map(([i]) => [i, inp.resorts[c.r][i]])), tz, T).days);
      const info = memoB.get(mk).get(c.d);
      if (!info || info.line == null) continue;
      s.has++;
      const ct = Date.parse(info.cycle);
      if (ct === C) s.same++; else if (ct === C - 12 * H) s.older12++; else if (ct < C) s.older++; else s.newer++;
      const agree = (mid < info.line) === (mid < c.py);
      s.cmp++; if (agree) s.agree++;
      if (c.p >= 5) { s.cmp_wet++; if (agree) s.agree_wet++; s.dline_wet += Math.abs(info.line - c.py); }
    }
  }
}
console.log(JSON.stringify({ A, B }));
