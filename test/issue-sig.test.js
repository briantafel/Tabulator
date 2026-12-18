import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { failureSignature, newSignatures, marker } = createRequire(import.meta.url)("../scripts/archive/issue-sig.cjs");

test("a resort's recoverable gap and its later loss have different signatures (escalation is posted)", () => {
  const a = failureSignature("eccc revelstoke: 5.0 h uncovered since 2026-12-18T05:08:00Z (network); still recoverable by the next successful run until 2026-12-19T05:08:00Z: x");
  const b = failureSignature("eccc revelstoke: LOST for good: nothing archived since 2026-12-17T05:08:00Z (30.0 h), the catch-up reaches only 24 h back");
  assert.equal(a, "revelstoke|unreachable"); assert.equal(b, "revelstoke|lost"); assert.notEqual(a, b);
  assert.equal(failureSignature("eccc cypress: truncated (not a network blip) for x"), "cypress|truncated");
  assert.equal(failureSignature("eccc fernie: network for w; no record of when fernie was last archived"), "fernie|no-baseline");
});

test("extra-models lines: cycle is the scope, severity the state", () => {
  assert.equal(failureSignature("✗ hrdps-2026121800: source unreachable (network) 17 h after the cycle"), "hrdps-2026121800|unreachable");
  assert.equal(failureSignature("✗ hrdps-2026121800: NOT AVAILABLE on msc-hrdps 23 h after the cycle"), "hrdps-2026121800|lost");
  assert.equal(failureSignature("✗ hrdps-2026121800: archived WITH 4 MISSING FILES (first: t@18h)"), "hrdps-2026121800|lost");
});

test("de-dup looks at every earlier post, not just the last: alternating failure sets stay quiet", () => {
  const A = "a|unreachable", B = "b|unreachable";
  const posts = [`x ${marker([A])}`, `y ${marker([B])}`, `z ${marker([A])}`];
  assert.deepEqual(newSignatures([A], posts), []);
  assert.deepEqual(newSignatures([B], posts), []);
  assert.deepEqual(newSignatures([A, B], posts), []);
  assert.deepEqual(newSignatures([A, "a|lost"], posts), ["a|lost"]);   // escalation is new
  assert.deepEqual(newSignatures([A], ["no markers at all"]), [A]);
});
