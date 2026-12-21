/* The regional snowfall map's field, rebuilt on the phone (switch radar.regionalMap). Twin of scripts/maps/regional_app.py
   field_window(): the same arithmetic, step for step, held to it at 1e-6 in by test/regional-app.test.js.

   For the window of days j..k (the running total the player shows; j = the first day the phone's sheet shows):
     N      blur(max(0, up(sum A_d) + up(sum G_d) * H))          NBM's own terrain-adjusted field
     F_i    S_i(H) * clip((N + c) / (n_i(H) + c), 0, rho_max)    resort i: the blend's snow at height H x NBM's pattern
     a      solved so the field equals each resort's blend total at its chip (n x n, Gaussian elimination)
     F      cap(d) * sum_j w_j a_j F_j + (1 - cap(d)) * N        Shepard weights, distance ** -3; cap = 1 within 25 km

   Never a guess: a missing day, a NaN, a scale outside 0.5-2 once a chip reaches 2 in, or a chip more than 0.02 in off its
   blend total returns { hidden: reason }. The totals come from the phone's own sheet, so the map cannot disagree with it. */
import { CM_PER_IN, bilinearUp, gaussianBlur } from "./terrainField.js";

export const A_RANGE = [0.5, 2.0];
export const ZERO_CHIP_MAX_IN = 1.0;
export const RANGE_FLOOR_IN = 2.0;
const EPS_M = 1.0, POWER = 3;

/** Gaussian elimination with partial pivoting (regional_app.solve_exact). */
export function solveExact(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) throw new Error("the chip system is singular");
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

/** 1 up to `near` metres from the nearest chip, smoothstep to 0 at near + fade (regional_anchor.cap_weight). */
export function capWeight(d, near, fade) {
  const t = Math.min(1, Math.max(0, (d - near) / fade));
  return 1 - t * t * (3 - 2 * t);
}

/** numpy.interp: linear between nodes, clamped. */
function interp(zs, S, h) {
  const n = zs.length;
  if (h <= zs[0]) return S[0];
  if (h >= zs[n - 1]) return S[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (zs[m] <= h) lo = m; else hi = m; }
  return S[lo] + ((S[hi] - S[lo]) * (h - zs[lo])) / (zs[hi] - zs[lo]);
}

/** L = the scene's live json, g = readGrids(L, ...), window days j..k, totalsIn[i] = resort i's blend total over the window (in).
 *  cap (optional, default none = today's output; L.cap is used when the argument is null): F = min(F, cap x max(totalsIn)) after the solve,
 *  twin of regional_app.field_window. A resort whose prof.line_src is present and not "nbm" on any day of the window hides the window.
 *  Returns { F, N, a, res } or { hidden }. */
export function computeRegionalWindow(L, g, j, k, totalsIn, cap = null) {
  const { gw, gh, cw, ch, cell, ccell } = L;
  if (!(Number.isInteger(j) && Number.isInteger(k) && j >= 0 && j <= k && k < L.dates.length)) return { hidden: `no window ${j}-${k} in the map` };
  const R = L.resorts, m = R.length, n = gw * gh, H = g.H;
  const days = L.dates.slice(j, k + 1);
  const SA = new Float64Array(cw * ch), SG = new Float64Array(cw * ch);
  for (let i = j; i <= k; i++) for (let p = 0; p < cw * ch; p++) { SA[p] += g.A[i][p]; SG[p] += g.G[i][p]; }
  const a_ = bilinearUp(SA, cw, ch, gw, gh, cell, ccell), b_ = bilinearUp(SG, cw, ch, gw, gh, cell, ccell);
  const N = new Float64Array(n);
  for (let p = 0; p < n; p++) N[p] = Math.max(0, a_[p] + b_[p] * H[p]);
  gaussianBlur(N, gw, gh, L.sigma);
  const Fs = [];
  for (const r of R) {
    const zs = r.prof?.z_kft;
    const cms = days.map((d) => r.prof?.cm?.[d]);
    if (!Array.isArray(zs) || cms.some((c) => !Array.isArray(c) || c.length !== zs.length)) return { hidden: `the height profile of ${r.id} lacks a day` };
    const srcs = r.prof?.line_src;
    if (srcs != null) { const off = days.find((d) => srcs[d] !== "nbm"); if (off !== undefined) return { hidden: `NBM snow line missing for ${r.id} on ${off}` }; }
    let S = new Float64Array(zs.length);
    for (const c of cms) { const T = new Float64Array(zs.length); for (let i = 0; i < zs.length; i++) T[i] = S[i] + c[i]; S = T; }
    for (let i = 0; i < zs.length; i++) S[i] = S[i] / CM_PER_IN;
    let ra = 0, rg = 0;
    for (let i = j; i <= k; i++) { ra += r.ref_a[i]; rg += r.ref_g[i]; }
    const F = new Float64Array(n), c = L.rho_c, rmax = L.rho_max;
    for (let p = 0; p < n; p++) {
      const nl = Math.max(0, ra + rg * H[p]);
      F[p] = interp(zs, S, H[p]) * Math.min(rmax, Math.max(0, (N[p] + c) / (nl + c)));
    }
    Fs.push(F);
  }
  const cm = L.cell_m;
  const px = R.map((r) => (r.chip[1] + 0.5) * cm), py = R.map((r) => (r.chip[0] + 0.5) * cm);
  const at = R.map((r) => r.chip[0] * gw + r.chip[1]);
  if (!Array.isArray(totalsIn) || totalsIn.length !== m || totalsIn.some((t) => typeof t !== "number" || !Number.isFinite(t))) return { hidden: "a chip has no blend total" };
  const live = totalsIn.map((t) => t > 1e-9);
  const weights = (x, y) => {
    const w = new Array(m);
    let s = 0;
    for (let q = 0; q < m; q++) { w[q] = Math.max(Math.hypot(x - px[q], y - py[q]), EPS_M) ** -POWER; s += w[q]; }
    return w.map((v) => v / s);
  };
  const a = new Array(m).fill(1);
  if (live.some(Boolean)) {
    const sel = [...live.keys()].filter((i) => live[i]);
    const M = sel.map((i) => { const w = weights(px[i], py[i]); return sel.map((q) => w[q] * Fs[q][at[i]]); });
    let sol;
    try { sol = solveExact(M, sel.map((i) => totalsIn[i])); } catch (e) { return { hidden: e.message }; }
    sel.forEach((i, q) => { a[i] = sol[q]; });
    if (Math.max(...totalsIn) >= RANGE_FLOOR_IN && sel.some((i) => a[i] < A_RANGE[0] || a[i] > A_RANGE[1]))
      return { hidden: `scales ${a.map((v) => v.toFixed(2)).join(", ")} are outside 0.5-2: the blend and NBM's pattern disagree too much` };
  }
  const F = new Float64Array(n);
  const w = new Float64Array(m);
  for (let y = 0; y < gh; y++) {
    const Y = (y + 0.5) * cm;
    for (let x = 0; x < gw; x++) {
      const X = (x + 0.5) * cm, p = y * gw + x;
      let s = 0, dmin = Infinity;
      for (let q = 0; q < m; q++) {
        const d = Math.max(Math.hypot(X - px[q], Y - py[q]), EPS_M);
        if (d < dmin) dmin = d;
        w[q] = d ** -POWER; s += w[q];
      }
      let fa = 0;
      for (let q = 0; q < m; q++) fa = fa + (w[q] / s) * a[q] * Fs[q][p];
      const c = capWeight(dmin, L.near_m, L.fade_m);
      F[p] = c * fa + (1 - c) * N[p];
    }
  }
  const capV = cap ?? L.cap ?? null;
  if (capV !== null) {
    if (!(typeof capV === "number" && Number.isFinite(capV) && capV > 0)) return { hidden: `bad cap ${capV}` };
    const ceil = capV * Math.max(...totalsIn);
    for (let p = 0; p < n; p++) if (F[p] > ceil) F[p] = ceil;
  }
  const res = at.map((p, i) => F[p] - totalsIn[i]);
  for (let i = 0; i < m; i++) {
    if (!Number.isFinite(F[at[i]])) return { hidden: "the field has missing values" };
    if (live[i] && Math.abs(res[i]) > L.tol_in) return { hidden: `${R[i].id}: the map has ${F[at[i]].toFixed(2)} in, the blend ${totalsIn[i].toFixed(2)} in` };
    if (!live[i] && F[at[i]] > ZERO_CHIP_MAX_IN) return { hidden: `${R[i].id}: the blend has 0 in but the map ${F[at[i]].toFixed(2)} in` };
  }
  for (let p = 0; p < n; p++) if (!Number.isFinite(F[p])) return { hidden: "the field has missing values" };
  return { F, N, a, res };
}
