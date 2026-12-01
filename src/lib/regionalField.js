/* The regional snow map's field, rebuilt on the phone (pilot 2026-12-01; flag radar.regionalMap, off). Twin of
   scripts/maps/regional_live.py `field_day()`: the same arithmetic, step for step. Reuses terrainField.js for the grids,
   bilinear upsampling, blur and the blend's height profile; what is new is anchoring SEVERAL resorts at once:

     N      blur(max(0, up(sum A_d) + up(sum G_d) * H))          NBM's own terrain-adjusted field
     F_i    S_i(H) * clip((N + c) / (n_i(H) + c), 0, rho_max)    resort i's local field, S_i the blend's snow at height H
     a      solved so the field equals each resort's blend total at its chip (n x n, Gaussian elimination)
     Fanch  sum_j w_j a_j F_j                                    w_j Shepard weights, distance ** -3
     F      c * Fanch + (1 - c) * N                              c = 1 within 25 km of the nearest chip, 0 beyond 35 km

   Never a guess: a missing day, a total that is not the sheet's, a scale outside 0.5-2 on a day with colour, or a chip that
   misses its blend total by more than 0.02 in returns { hidden: reason }. */
import { CM_PER_IN, bilinearUp, gaussianBlur } from "./terrainField.js";

export const A_RANGE = [0.5, 2.0];
export const TOL_IN = 0.02;
export const ZERO_CHIP_MAX_IN = 1.0;
export const RANGE_FLOOR_IN = 2.0;
const EPS_M = 1.0, POWER = 3;

/** Gaussian elimination with partial pivoting (regional_live.solve_exact). */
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

export function capWeight(d, near, fade) {
  const t = Math.min(1, Math.max(0, (d - near) / fade));
  return 1 - t * t * (3 - 2 * t);
}

/** Sum of the profile's days (cm) -> inches at its nodes. */
function profileTable(prof, dates) {
  const zs = prof.z_kft, S = new Float64Array(zs.length);
  for (const d of dates) {
    const c = prof.cm?.[d];
    if (!Array.isArray(c) || c.length !== zs.length) return null;
    for (let i = 0; i < zs.length; i++) S[i] += c[i];
  }
  for (let i = 0; i < S.length; i++) S[i] /= CM_PER_IN;
  return { zs, S };
}

function interpAll(tab, H, out) {
  const { zs, S } = tab, n = zs.length;
  for (let p = 0; p < H.length; p++) {
    const h = H[p];
    if (h <= zs[0]) { out[p] = S[0]; continue; }
    if (h >= zs[n - 1]) { out[p] = S[n - 1]; continue; }
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (zs[m] <= h) lo = m; else hi = m; }
    out[p] = S[lo] + ((S[hi] - S[lo]) * (h - zs[lo])) / (zs[hi] - zs[lo]);
  }
  return out;
}

/** The field for the window days 0..k. `L` is the index (grid sizes, resorts, parameters), `g` = readGrids(...).
 *  Returns { F, N, a, res, totalsIn } or { hidden }. */
export function computeRegionalField(L, g, k) {
  const { gw, gh, cw, ch, cell, ccell } = L;
  if (!(k >= 0 && k < L.dates.length)) return { hidden: `no day ${k} in the map` };
  const days = L.dates.slice(0, k + 1);
  const R = L.resorts;
  const SA = new Float64Array(cw * ch), SG = new Float64Array(cw * ch);
  for (let i = 0; i <= k; i++) for (let p = 0; p < cw * ch; p++) { SA[p] += g.A[i][p]; SG[p] += g.G[i][p]; }
  const a_ = bilinearUp(SA, cw, ch, gw, gh, cell, ccell), b_ = bilinearUp(SG, cw, ch, gw, gh, cell, ccell);
  const n = gw * gh, H = g.H;
  const N = new Float64Array(n);
  for (let p = 0; p < n; p++) N[p] = Math.max(0, a_[p] + b_[p] * H[p]);
  gaussianBlur(N, gw, gh, L.sigma);
  const Fs = [], tmp = new Float64Array(n);
  for (const r of R) {
    const tab = profileTable(r.prof, days);
    if (!tab) return { hidden: `the height profile of ${r.id} lacks a day` };
    let ra = 0, rg = 0;
    for (let i = 0; i <= k; i++) { ra += r.ref_a[i]; rg += r.ref_g[i]; }
    interpAll(tab, H, tmp);
    const F = new Float64Array(n), c = L.rho_c, rmax = L.rho_max;
    for (let p = 0; p < n; p++) {
      const nl = Math.max(0, ra + rg * H[p]);
      F[p] = tmp[p] * Math.min(rmax, Math.max(0, (N[p] + c) / (nl + c)));
    }
    Fs.push(F);
  }
  const m = R.length, cellM = L.cell_m;
  const px = R.map((r) => (r.chip[1] + 0.5) * cellM), py = R.map((r) => (r.chip[0] + 0.5) * cellM);
  const at = R.map((r) => r.chip[0] * gw + r.chip[1]);
  const totalsIn = R.map((r) => r.totals_cm[k] / CM_PER_IN);
  const live = totalsIn.map((t) => t > 1e-9);
  const weights = (x, y, out) => {                  // Shepard weights at (x, y) in metres
    let s = 0;
    for (let j = 0; j < m; j++) { const d = Math.max(Math.hypot(x - px[j], y - py[j]), EPS_M); out[j] = d ** -POWER; s += out[j]; }
    for (let j = 0; j < m; j++) out[j] /= s;
  };
  const a = new Array(m).fill(1);
  const w = new Float64Array(m);
  if (live.some(Boolean)) {
    const sel = [...live.keys()].filter((i) => live[i]);
    const M = sel.map((i) => { weights(px[i], py[i], w); return sel.map((j) => w[j] * Fs[j][at[i]]); });
    let sol;
    try { sol = solveExact(M, sel.map((i) => totalsIn[i])); } catch (e) { return { hidden: e.message }; }
    sel.forEach((i, q) => { a[i] = sol[q]; });
    if (Math.max(...totalsIn) >= RANGE_FLOOR_IN && sel.some((i) => a[i] < A_RANGE[0] || a[i] > A_RANGE[1]))
      return { hidden: `scales ${a.map((v) => v.toFixed(2)).join(", ")} are outside ${A_RANGE.join("-")}: the blend and NBM's pattern disagree too much` };
  }
  const F = new Float64Array(n);
  for (let j = 0; j < gh; j++) {
    const y = (j + 0.5) * cellM;
    for (let i = 0; i < gw; i++) {
      const x = (i + 0.5) * cellM, p = j * gw + i;
      let s = 0, dmin = Infinity;
      for (let q = 0; q < m; q++) {
        const d = Math.max(Math.hypot(x - px[q], y - py[q]), EPS_M);
        if (d < dmin) dmin = d;
        w[q] = d ** -POWER; s += w[q];
      }
      let fa = 0;
      for (let q = 0; q < m; q++) fa += (w[q] / s) * a[q] * Fs[q][p];
      const c = capWeight(dmin, L.near_m, L.fade_m);
      F[p] = c * fa + (1 - c) * N[p];
    }
  }
  const res = at.map((p, i) => F[p] - totalsIn[i]);
  for (let i = 0; i < m; i++) {
    if (!Number.isFinite(F[at[i]])) return { hidden: "the field has missing values" };
    if (live[i] && Math.abs(res[i]) > TOL_IN) return { hidden: `${R[i].id}: the map has ${F[at[i]].toFixed(2)} in, the blend ${totalsIn[i].toFixed(2)} in` };
    if (!live[i] && F[at[i]] > ZERO_CHIP_MAX_IN) return { hidden: `${R[i].id}: the blend has 0 in but the map ${F[at[i]].toFixed(2)} in` };
  }
  for (let p = 0; p < n; p++) if (!Number.isFinite(F[p])) return { hidden: "the field has missing values" };
  return { F, N, a, res, totalsIn };
}
