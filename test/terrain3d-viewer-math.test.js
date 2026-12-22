/* The 3D viewer's temperature math, run from public/terrain3d/index.html itself (the COND block), so the page and the test cannot drift. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../public/terrain3d/index.html", import.meta.url), "utf8");
const src = html.match(/const COND=[\s\S]*?\n(?=window\.__cond=COND;)/)?.[0];
assert.ok(src, "the COND block moved: update this test");
const COND = new Function(`const rad=Math.PI/180;${src};return COND;`)();

const flat = (n) => ({ sl: new Float32Array(n), as: new Float32Array(n) });
const airAt = (heights, T, Hsrc) => [...COND.warming(flat(heights.length), heights, new Uint8Array(heights.length), -10, 0, 0, T, Hsrc).Tc];

test("the forecast temperature stands unchanged at the height it was made for", () => {
  const wx = { tempSourceElevationM: 2736, baseElevationM: 2077 };
  const [base, mid, summit] = airAt([2077, 2736, 3402], -5, COND.tempHeight(wx));
  assert.ok(Math.abs(mid - -5) < 1e-4, `mid ${mid}`);
  assert.ok(Math.abs(base - (-5 + 0.0065 * 659)) < 1e-4, `the base is warmer: ${base}`);
  assert.ok(Math.abs(summit - (-5 - 0.0065 * 666)) < 1e-4, `the summit is colder: ${summit}`);
});

test("freezing level is measured from the same height", () => {
  assert.equal(COND.freezing(0, 2736), 2736);
  assert.ok(Math.abs(COND.freezing(2, 2736) - 3043.7) < 0.1);
  assert.ok(COND.freezing(-2, 2736) > 2077, "-2 C at mid-mountain still means thaw at the base");
});

test("a weather file without a usable height is an error, not a guess", () => {
  for (const wx of [null, {}, { tempSourceElevationM: null }, { tempSourceElevationM: "2736" }, { tempSourceElevationM: 0 }, { tempSourceElevationM: NaN }])
    assert.throws(() => COND.tempHeight(wx), /height/);
});

test("the live weather file says its height, and the page has no base height left in the temperature math", () => {
  const wx = JSON.parse(readFileSync(new URL("../public/terrain3d/weather_today.json", import.meta.url), "utf8"));
  assert.equal(COND.tempHeight(wx), 2736);
  assert.match(html, /COND\.warming\([^)]*,Tb,Hsrc\)/);
  assert.doesNotMatch(html, /Tb,2077|2077\+Tb/);
});
