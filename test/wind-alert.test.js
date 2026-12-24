/* scripts/wind/alert.js: open, one comment a day, close, nothing on a count run. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LABEL, MARK, TITLE, alert } from "../scripts/wind/alert.js";

const NOW = Date.parse("2026-12-22T13:00:00Z");
const H = 3600e3;
const doc = (...winds) => ({ resorts: { alta: { days: winds.map((windMax, i) => ({ date: `2026-12-2${2 + i}`, windMax })) } } });
const iso = (h) => new Date(NOW - h * H).toISOString();

function fake({ issue = null, comments = [] } = {}) {
  const posts = [], closed = [];
  return {
    posts, closed,
    run: (d, extra = {}) => alert({
      doc: d, repo: "o/r", runUrl: "URL", now: NOW, log: () => {},
      gh: ([path]) => (path.includes("/comments") ? comments : issue ? [issue] : []),
      post: (path, fields) => posts.push({ path, ...fields }),
      close: (path) => closed.push(path),
      ...extra,
    }),
  };
}

test("opens on the first published run with a gap, listing resort and date", () => {
  const f = fake();
  assert.equal(f.run(doc(30, null)), "create");
  assert.equal(f.posts.length, 1);
  assert.deepEqual([f.posts[0].title, f.posts[0].labels], [TITLE, [LABEL]]);
  assert.match(f.posts[0].body, /- alta 2026-12-23/);
  assert.doesNotMatch(f.posts[0].body, /2026-12-22/);
});

test("at most one comment a day while gaps last", () => {
  const issue = { number: 7, created_at: iso(30) };
  const recent = fake({ issue, comments: [{ body: `x ${MARK}`, created_at: iso(3) }] });
  assert.equal(recent.run(doc(null)), "none");
  assert.equal(recent.posts.length, 0);
  assert.equal(fake({ issue: { number: 7, created_at: iso(3) } }).run(doc(null)), "none");
  const due = fake({ issue, comments: [{ body: `x ${MARK}`, created_at: iso(24) }, { body: "a person's note", created_at: iso(1) }] });
  assert.equal(due.run(doc(null)), "comment");
  assert.match(due.posts[0].path, /issues\/7\/comments$/);
});

test("closes with a comment on the first published run with no gaps", () => {
  const f = fake({ issue: { number: 7, created_at: iso(1) } });
  assert.equal(f.run(doc(30, 31)), "close");
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.closed, ["repos/o/r/issues/7"]);
  assert.equal(fake().run(doc(30)), "none");
});

test("a count run touches nothing, and a failing API call is thrown", () => {
  const f = fake({ issue: { number: 7, created_at: iso(99) } });
  assert.equal(f.run(doc(null), { count: true, gh: () => assert.fail("no read on a count run") }), "none");
  assert.equal(f.posts.length + f.closed.length, 0);
  assert.throws(() => fake().run(doc(null), { post: () => { throw new Error("403"); } }), /403/);
  assert.throws(() => fake().run({}), /no resorts/);
});
