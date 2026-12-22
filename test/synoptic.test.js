/* Synoptic capture (scripts/archive/synoptic.js) against a made-up API and an in-memory bucket. Nothing real is called. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { run, r2Store, plan, covered, blocks, readGz, PREFIX } from "../scripts/archive/synoptic.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const NOW = Date.parse("2026-12-23T12:00:00Z");
const RESORTS = [{ id: "us", region: "Utah", nws: [40.5, -111.6] }, { id: "ca", region: "Canada", latlon: [50.1, -122.9] }];
const SECRET_VALUE = "987.654", SECRET_STATION = "ZZSTN";

function bucket() {
  const m = new Map();
  return { m, list: (p) => [...m.keys()].filter((k) => k.startsWith(p)).sort(), get: (k) => m.get(k) ?? null, put: (k, b) => { m.set(k, Buffer.from(b)); } };
}
const keys = (b, p) => b.list(PREFIX + p);
const json = (b, k) => JSON.parse(b.m.get(PREFIX + k).toString());

/* reach: days of history the fake token gives. omit: stations the timeseries leaves out. */
function api({ reach = 6.9, omit = [], status = 200, body = null, code = null, n = 2 } = {}) {
  const calls = [];
  const f = async (url) => {
    calls.push(url);
    const u = new URL(url), q = u.searchParams;
    assert.equal(q.get("token"), TOKEN);
    const reply = (j, s = status) => ({ status: s, text: async () => body ?? JSON.stringify(j) });
    if (status !== 200) return reply({ error: `bad ${TOKEN}` });
    if (code) return reply({ SUMMARY: { RESPONSE_CODE: code, RESPONSE_MESSAGE: `refused ${TOKEN} ${SECRET_STATION}` } });
    if (u.pathname.endsWith("metadata")) {
      const p = q.get("radius").startsWith("50.1") ? "CA" : "US";
      const STATION = Array.from({ length: n }, (_, k) => k + 1).map((i) => ({ STID: `${SECRET_STATION}${p}${i}`, DISTANCE: i === 1 ? 2 : 20, RESTRICTED: false,
        SENSOR_VARIABLES: i === 1 ? { snow_depth: {} } : { air_temp: {} }, PERIOD_OF_RECORD: { start: "2015-01-01T00:00:00Z", end: "2026-12-23T11:00:00Z" } }));
      return reply({ SUMMARY: { RESPONSE_CODE: 1, NUMBER_OF_OBJECTS: STATION.length }, STATION });
    }
    const s = q.get("start"), from = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10));
    if (NOW - from > reach * 864e5 + 60e3) return reply({ SUMMARY: { RESPONSE_CODE: 2, RESPONSE_MESSAGE: "no access" } });
    const STATION = q.get("stid").split(",").filter((id) => !omit.includes(id)).map((STID) => ({ STID, OBSERVATIONS: { date_time: ["x"], snow_depth_set_1: [Number(SECRET_VALUE)] } }));
    return reply({ SUMMARY: { RESPONSE_CODE: 1, NUMBER_OF_OBJECTS: STATION.length }, STATION });
  };
  return Object.assign(f, { calls });
}

async function go(mode, { store = bucket(), fake = api(), env = {}, now = NOW, ...rest } = {}) {
  const lines = [];
  const code = await run({ mode, env: { SYNOPTIC_TOKEN: TOKEN, ...env }, store, resorts: RESORTS, fetchImpl: fake, sleep: async () => {}, now,
    log: (s) => lines.push(s), ...rest });
  const out = lines.join("\n");
  for (const secret of [TOKEN, SECRET_VALUE, SECRET_STATION, "token="]) assert.ok(!out.includes(secret), `${mode} printed ${secret}`);
  for (const [k, v] of store.m) assert.ok(!(k.endsWith(".gz") ? readGz(v) : v.toString()).includes(TOKEN), `the token was stored in ${k}`);
  return { code, out, store, fake };
}

test("no token: the schedule is green and says so, a manual run fails, neither calls anything", async () => {
  for (const [event, code] of [["schedule", 0], ["workflow_dispatch", 1]]) {
    const r = await go("daily", { env: { SYNOPTIC_TOKEN: "", GITHUB_EVENT_NAME: event } });
    assert.equal(r.code, code);
    assert.match(r.out, /No SYNOPTIC_TOKEN/);
    assert.equal(r.fake.calls.length + r.store.m.size, 0);
  }
});

test("probe: counts stations per resort, finds how far back each country goes, stores raw metadata", async () => {
  const r = await go("probe");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /US \(2 stations\): observations returned back to 6\.9 days; none at 8 days/);
  assert.match(r.out, /CA \(2 stations\): observations returned back to 6\.9 days/);
  assert.match(r.out, /us: 2 \/ 1 \/ 0/);
  assert.equal(keys(r.store, "raw/metadata/").length, 2);
  assert.equal(json(r.store, "probe.json").history.CA.days, 6.9);
  assert.ok(r.fake.calls.every((u) => u.startsWith("https://api.synopticdata.com/v2/")));
});

test("daily: raw as returned, paid prefix, QC flags asked for, then skipped while current", async () => {
  const r = await go("daily");
  assert.equal(r.code, 0, r.out);
  assert.ok(keys(r.store, "raw/live/").length >= 2 && [...r.store.m.keys()].every((k) => k.startsWith("paid/synoptic/")));
  assert.match(readGz(r.store.m.get(keys(r.store, "raw/live/")[0])), new RegExp(SECRET_VALUE));
  const q = new URL(r.fake.calls.at(-1)).searchParams;
  assert.deepEqual(["qc", "qc_flags", "qc_remove_data", "units", "showemptystations", "showemptyvars", "precip"].map((k) => q.get(k)), ["on", "on", "off", "metric", "1", "1", "1"]);
  assert.equal(json(r.store, `manifest/${keys(r.store, "manifest/")[0].split("manifest/")[1]}`).paid, true);
  const again = await go("daily", { store: r.store, now: NOW + 3600e3 });
  assert.equal(again.fake.calls.length, 0);
  assert.match(again.out, /skip:/);
});

test("backfill: stays within what the token reaches, is resumable and fetches nothing twice", async () => {
  const r = await go("backfill");
  assert.equal(r.code, 0, r.out);
  const stored = keys(r.store, "raw/history/");
  assert.ok(stored.length >= 4, String(stored));
  const again = await go("backfill", { store: r.store, now: NOW + 3600e3 });
  assert.equal(keys(again.store, "raw/history/").length, stored.length);
  assert.equal(again.fake.calls.length, 0, "everything was current");
});

test("backfill order: the last two weeks, then near and snow stations back in time, winter first, then the rest", () => {
  const st = (south) => ({ country: "US", since: "2015-01-01T00:00:00Z", south });
  const roster = { stations: { a: st(false), b: st(false) }, batches: [{ tier: 2, south: false, country: "US", stids: ["b"] }, { tier: 1, south: false, country: "US", stids: ["a"] }] };
  const items = plan(roster, { US: { days: 400 } }, NOW, Date.parse("2022-11-01"));
  const recent = items.filter((i) => NOW - i.start < 14 * 864e5);
  assert.deepEqual(items.slice(0, recent.length), recent);
  assert.equal(items[0].batch, 1);
  const rest = items.slice(recent.length);
  const tiers = rest.map((i) => roster.batches[i.batch].tier);
  assert.deepEqual(tiers, [...tiers].sort());
  const months = rest.filter((i) => i.batch === 1).map((i) => new Date(i.start).getUTCMonth());
  const firstSummer = months.findIndex((m) => m >= 4 && m <= 9);
  assert.ok(months.slice(firstSummer).every((m) => m >= 4 && m <= 9), "no winter block after the first summer one");
  assert.ok(items.every((i) => i.from >= NOW - 400 * 864e5));
  assert.equal(new Date(blocks(NOW, NOW - 864e5)[0]).getUTCDay(), 1);
  assert.ok(!covered(items[0], []));
});

test("a station left out: kept, a gap, red; settled after a second ask; retry gaps asks again", async () => {
  const store = bucket(), fake = api({ omit: [`${SECRET_STATION}US2`] });
  const first = await go("backfill", { store, fake });
  assert.equal(first.code, 1);
  assert.match(first.out, /new gap\(s\)/);
  assert.ok(keys(store, "raw/history/").some((k) => k.endsWith(".partial.json.gz")));
  const second = await go("backfill", { store, fake, now: NOW + 3600e3 });
  assert.ok(keys(store, "raw/history/").some((k) => k.endsWith(".partial-final.json.gz")));
  assert.match(second.out, /NOTHING LEFT/);
  const asked = fake.calls.length;
  const third = await go("backfill", { store, fake, now: NOW + 2 * 3600e3 });
  assert.equal(third.code, 0, third.out);
  assert.equal(fake.calls.length, asked, "nothing is asked for again");
  const retry = await go("backfill", { store, fake: api(), now: NOW + 3 * 3600e3, retryGaps: true });
  assert.equal(retry.code, 0, retry.out);
  assert.match(retry.out, /NOTHING LEFT[\s\S]*0 settled with stations left out/);
});

test("a token that stops working: one red run that says the trial ended, then green scheduled runs; manual stays red", async () => {
  const store = bucket();
  assert.equal((await go("daily", { store })).code, 0);
  const dead = api({ status: 401 });
  const env = { GITHUB_EVENT_NAME: "schedule" };
  const first = await go("daily", { store, fake: dead, env, now: NOW + 864e5 });
  assert.equal(first.code, 1);
  assert.match(first.out, /trial has most likely ended.*Disable workflow/);
  const before = dead.calls.length;
  const next = await go("daily", { store, fake: dead, env, now: NOW + 2 * 864e5 });
  assert.equal(next.code, 0);
  assert.match(next.out, /refused since 2026-12-24.*disable the workflow/);
  assert.equal(dead.calls.length - before, 1, "one cheap check");
  assert.equal((await go("daily", { store, fake: dead, now: NOW + 3 * 864e5 })).code, 1);
  const back = await go("daily", { store, env, now: NOW + 4 * 864e5 });
  assert.equal(back.code, 0);
  assert.equal(json(store, "state.json").refused, undefined);
});

test("a trial that ends by returning nothing, or a limit the cheap check does not see: red once, then green with a warning", async () => {
  const store = bucket();
  await go("daily", { store });
  const nothing = api({ reach: -10 });   // every data request, whatever its window, answers code 2
  const env = { GITHUB_EVENT_NAME: "schedule" };
  const first = await go("daily", { store, fake: nothing, env, now: NOW + 864e5 });
  assert.equal(first.code, 1);
  assert.match(first.out, /trial has most likely ended/);
  const next = await go("daily", { store, fake: nothing, env, now: NOW + 2 * 864e5 });
  assert.equal(next.code, 0, next.out);
  assert.match(next.out, /still no data.*disable the workflow/);
});

test("probe: history refused outright for old ages is the limit, not a dead token; metadata only fails", async () => {
  const limited = api(), old = async (u) => {
    const q = new URL(u).searchParams, s = q.get("start");
    return s && NOW - Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) > 10 * 864e5 ? { status: 403, text: async () => "" } : limited(u);
  };
  const r = await go("probe", { fake: old });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /back to 6\.9 days/);
  const none = await go("probe", { fake: api({ reach: 0 }) });
  assert.equal(none.code, 1);
  assert.match(none.out, /metadata only/);
});

for (const [name, fake] of [["HTTP 401 with code 2", () => api({ status: 401 })], ["auth code 200", () => api({ code: 200 })], ["a rule or limit", () => api({ code: 400 })],
  ["a timeout the service reports", () => api({ status: 408 })], ["a cut body", () => api({ body: '{"SUMMARY":' })], ["rate limited", () => api({ status: 429 })], ["server error", () => api({ status: 503 })],
  ["network error naming the URL", () => async (u) => { throw new TypeError(`fetch failed for ${u}`); }]]) {
  test(`${name}: fails loudly, stores no data, leaks nothing`, async () => {
    const r = await go("probe", { fake: fake() });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /::error/);
    assert.equal(keys(r.store, "raw/live/").length + keys(r.store, "raw/history/").length, 0);
  });
}

test("a failed bucket write fails the run, without printing what the tool said", async () => {
  const store = bucket();
  store.put = () => { throw Object.assign(new Error(`aws failed ${TOKEN}`), { status: 254 }); };
  await assert.rejects(go("daily", { store }), (e) => e.status === 254);   // the manifest cannot be written either
  const lines = [];
  await run({ mode: "daily", env: { SYNOPTIC_TOKEN: TOKEN }, store, resorts: RESORTS, fetchImpl: api(), now: NOW, log: (s) => lines.push(s) }).catch(() => {});
  assert.match(lines.join("\n"), /::error title=Synoptic daily failed::Error \(exit 254\)/);
});

test("the R2 store: a failed call throws, an absent key is null, uploads are tagged paid", () => {
  const seen = [];
  const exec = (cmd, args) => { seen.push(args); return args[1] === "list-objects-v2" ? "null\n" : ""; };
  const s = r2Store({ env: { R2_ACCOUNT_ID: "a", R2_BUCKET: "b" }, exec });
  assert.equal(s.get("paid/synoptic/state.json"), null);
  s.put("k", Buffer.from("x"));
  assert.ok(seen.at(-1).includes("paid=true"));
  const broken = r2Store({ env: {}, exec: () => { throw Object.assign(new Error("denied"), { status: 254 }); } });
  assert.throws(() => broken.get("k"));
});

test("workflow: manual and daily, main only, token from the secret, no artifact or commit", () => {
  const text = readFileSync(new URL("../.github/workflows/synoptic.yml", import.meta.url), "utf8");
  const w = parse(text);
  assert.deepEqual(Object.keys(w.on), ["schedule", "workflow_dispatch"]);
  assert.match(w.jobs.capture.steps[0].run, /refs\/heads\/main/);
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ""), /upload-artifact|git (add|commit|push)/);
  assert.equal(w.permissions.contents, "read");
  assert.match(text, /SYNOPTIC_TOKEN: \$\{\{ secrets\.SYNOPTIC_TOKEN \}\}/);
});

/* A fake that refuses only part of what is asked: `bad(url)` returns [status, code, message] for requests it dislikes. */
const part = (bad, opts) => {
  const good = api(opts), calls = [];
  const f = async (u) => {
    calls.push(u);
    const no = bad(new URL(u));
    return no ? { status: no[0], text: async () => JSON.stringify({ SUMMARY: { RESPONSE_CODE: no[1], RESPONSE_MESSAGE: no[2] ?? `no ${TOKEN}` } }) } : good(u);
  };
  return Object.assign(f, { calls });
};
const stids = (u) => (u.searchParams.get("stid") ?? "").split(",").filter(Boolean);
const asksCA = (u) => stids(u).some((id) => id.startsWith(`${SECRET_STATION}CA`));
const caRadius = (u) => u.pathname.endsWith("metadata") && u.searchParams.get("radius").startsWith("50.1");
const liveUS = (store) => keys(store, "raw/live/").filter((k) => readGz(store.m.get(k)).includes(`${SECRET_STATION}US`)).length;
const sched = { GITHUB_EVENT_NAME: "schedule" };

for (const [name, answer] of [["HTTP 403", [403, 403]], ["HTTP 400", [400, 2]], ["code 403 on HTTP 200", [200, 403]]]) {
  test(`Canadian data refused (${name}): US data is stored, the gap is recorded, the token is not called dead`, async () => {
    const fake = part((u) => asksCA(u) && answer), store = bucket();
    const r = await go("daily", { store, fake, env: sched });
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, /trial|token refused/i);
    const before = liveUS(store);
    assert.ok(before > 0);
    assert.ok(keys(store, "gaps/").length > 0);
    assert.equal(json(store, "state.json").refused, undefined);
    for (const u of fake.calls) assert.ok(!(asksCA(new URL(u)) && stids(new URL(u)).some((id) => id.includes("US"))), "countries share a request");
    const next = await go("daily", { store, fake, env: sched, now: NOW + 864e5 });
    assert.equal(liveUS(store), 2 * before, "the next day stores US data too");
    if (name !== "HTTP 400") assert.equal(next.code, 0, next.out);   // a known refusal is a warning; a rejected request stays red
  });
}

test("Canadian station list refused: the other resorts carry on; it is asked again and picked up when access appears", async () => {
  const store = bucket();
  const r = await go("daily", { store, fake: part((u) => caRadius(u) && [403, 403]) });
  assert.equal(r.code, 1);
  assert.deepEqual(json(store, "roster.json").missingResorts, ["ca"]);
  assert.ok(liveUS(store) > 0);
  const later = await go("daily", { store, now: NOW + 864e5 });
  assert.equal(later.code, 0, later.out);
  assert.deepEqual(json(store, "roster.json").missingResorts, []);
  assert.ok(json(store, "roster.json").batches.some((b) => b.country === "CA"));
});

test("Canada refused in backfill: US history is stored and finishes; Canada is fetched once a probe gets data", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && [403, 403]);
  assert.equal((await go("backfill", { store, fake })).code, 1);
  const again = await go("backfill", { store, fake, now: NOW + 3600e3 });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /NOTHING LEFT/);
  assert.match(again.out, /CA history not asked/);
  const canadaStored = () => keys(store, "raw/history/").filter((k) => readGz(store.m.get(k)).includes(`${SECRET_STATION}CA`)).length;
  assert.equal(canadaStored(), 0);
  await go("backfill", { store, now: NOW + 2 * 864e5 });
  assert.ok(canadaStored() > 0);
});

for (const [name, answer, settles] of [["400", [400, -1], true], ["504", [504, 2], false]]) {
  test(`one station that always gets ${name}: the rest is stored, the run is red`, async () => {
    const poison = `${SECRET_STATION}US2`;
    // six stations: five share the poisoned one's batch
    const fake = part((u) => stids(u).includes(poison) && answer, { n: 6 }), store = bucket();
    const r = await go("backfill", { store, fake });
    assert.equal(r.code, 1);
    assert.ok(keys(store, "raw/history/").some((k) => k.includes(".split")), "the good part of the batch was kept");
    assert.ok(keys(store, "raw/history/").some((k) => /b\d+\.json\.gz$/.test(k)), "other batches were stored");
    assert.ok(keys(store, "raw/history/").every((k) => !k.includes("-final")));
    await go("backfill", { store, fake, now: NOW + 3600e3 });
    assert.equal(keys(store, "raw/history/").some((k) => k.includes("partial-final")), settles);
  });
}

test("every data request fails but the token works: red, and not reported as a dead token", async () => {
  const r = await go("daily", { fake: part((u) => u.searchParams.has("stid") && [400, -1]), env: sched });
  assert.equal(r.code, 1);
  assert.match(r.out, /stored nothing/);
  assert.doesNotMatch(r.out, /trial/);
});

test("no derived precipitation on the account: asked again without it, and said", async () => {
  const r = await go("daily", { fake: part((u) => u.searchParams.has("precip") && [200, 403, "Account does not have access to derived precipitation"]) });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /no derived precipitation/);
  assert.ok(liveUS(r.store) > 0);
});

test("empty chunks are stored as such, settled after two asks, and counted", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && u.searchParams.get("end") === "202612210000" && [200, 2]);
  await go("backfill", { store, fake });
  await go("backfill", { store, fake, now: NOW + 3600e3 });
  const done = await go("backfill", { store, fake, now: NOW + 2 * 3600e3 });
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /NOTHING LEFT[\s\S]*[1-9]\d* settled with no data/);
});

test("probe: stations with no or a stale period of record are still sampled", async () => {
  const good = api();
  const fake = async (u) => {
    const r = await good(u);
    if (!u.includes("metadata")) return r;
    const j = JSON.parse(await r.text());
    j.STATION.forEach((s, i) => { s.PERIOD_OF_RECORD = i ? null : { start: null, end: "2020-01-01T00:00:00Z" }; });
    return { status: 200, text: async () => JSON.stringify(j) };
  };
  const r = await go("backfill", { fake });
  assert.equal(r.code, 0, r.out);
  assert.ok(keys(r.store, "raw/history/").length > 0);
});

test("a whole country refused across many batches: set aside after a few, recorded, not counted as failures", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && [403, 403], { n: 400 });
  const r = await go("daily", { store, fake, env: sched });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /refused [1-9]\d*, stations left out 0/);
  assert.doesNotMatch(r.out, /kept failing/);
  assert.ok(liveUS(store) >= 8);
  const next = await go("daily", { store, fake, env: sched, now: NOW + 864e5 });
  assert.equal(next.code, 0, next.out);
});
