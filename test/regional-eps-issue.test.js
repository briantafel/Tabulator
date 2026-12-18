import { test } from "node:test";
import assert from "node:assert/strict";
import { mask, isLost, planIssue } from "../scripts/archive/regional-eps-issue.js";

const URL1 = "https://github.com/o/r/actions/runs/1";
const URL2 = "https://github.com/o/r/actions/runs/2";

test("mask keeps status codes, leads and levels apart; masks run keys and times", () => {
  assert.notEqual(mask("icon-eu-eps-2026121800: HTTP 403 x"), mask("icon-eu-eps-2026121800: HTTP 404 x"));
  assert.equal(mask("icon-eu-eps-2026121800: HTTP 404 x"), mask("icon-eu-eps-2026121812: HTTP 404 x"));
  assert.notEqual(mask("d2: levels [975] hPa absent"), mask("d2: levels [500] hPa absent"));
  assert.equal(mask("at 2026-12-18T12:00Z"), mask("at 2026-12-19T00:00Z"));
});

test("a repeated transient failure edits the body only; a new kind comments", () => {
  const first = planIssue(["icon-eu-eps-2026121800: HTTP 404 https://x"], null, URL1);
  assert.ok(first.create);
  const again = planIssue(["icon-eu-eps-2026121812: HTTP 404 https://x"], first.body, URL2);
  assert.equal(again.comment, null);
  assert.match(again.body, /Failing runs since this opened: 2/);
  const other = planIssue(["icon-eu-eps-2026121812: HTTP 403 https://x"], again.body, URL2);
  assert.match(other.comment, /HTTP 403/);
});

test("every LOST line comments, even for the same model again", () => {
  const lost = (k) => `icon-d2-eps-${k}: LOST — never archived, and now older than the 23 h the server keeps it`;
  assert.ok(isLost(lost("2026121803")));
  const a = planIssue([lost("2026121803")], null, URL1);
  const b = planIssue([lost("2026121815")], a.body, URL2);
  assert.match(b.comment, /2026121815: LOST/);
  const c = planIssue([lost("2026121903")], b.body, URL2);
  assert.match(c.comment, /2026121903: LOST/);
});

test("a cancelled job with no failures file still reports", () => {
  const p = planIssue([], "body without block", URL1);
  assert.match(p.comment, /cancelled or crashed/);
});
