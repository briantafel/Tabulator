/* Synoptic capture (scripts/archive/synoptic.js) against a made-up API and an in-memory bucket. Nothing real is called. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { run, r2Store, plan, groups, covers, addSpan, blocks, readGz, PREFIX } from "../scripts/archive/synoptic.js";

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
      const p = q.get("radius").startsWith("50.1") ? "CA" : q.get("radius").startsWith("47") ? "AT" : "US";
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

test("backfill: stays within what the token reaches, stores per exact span and asks only for what is not stored", async () => {
  const r = await go("backfill");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /NOTHING LEFT to fetch/);
  const again = await go("backfill", { store: r.store, now: NOW + 3600e3 });
  assert.equal(again.code, 0, again.out);
  const asked = again.fake.calls.map((u) => new URL(u).searchParams);
  assert.ok(asked.length > 0 && asked.every((q) => q.get("end") === "202612231300"), "only the unfinished week, up to now");
});

test("the rest of a week and deeper history are fetched when they come into reach", async () => {
  const store = bucket();
  await go("backfill", { store, fake: api({ reach: 1 }) });
  const cov = () => json(store, "coverage.json")[`${SECRET_STATION}US1`];
  const first = cov()[0][0];
  await go("backfill", { store, fake: api({ reach: 13 }), now: NOW + 2 * 864e5 });
  assert.ok(Math.min(...cov().map((s) => s[0])) < first - 5 * 864e5, "deeper history of an already started week");
  assert.ok(covers(cov(), Date.parse("2026-12-21T00:00:00Z"), NOW + 2 * 864e5));
});

test("spans and groups", () => {
  assert.deepEqual(addSpan([[0, 100e3], [500e3, 600e3]], 100e3, 200e3), [[0, 200e3], [500e3, 600e3]]);
  assert.ok(covers([[0, 10]], 2, 10) && !covers([[0, 10]], 2, 11) && !covers(undefined, 0, 1));
  const st = (more) => ({ tier: 1, south: false, country: "US", ...more });
  assert.deepEqual(groups({ stations: { a: st({ restricted: true }), b: st(), c: st({ country: "CA" }) } }).map((g) => g.ids), [["c"], ["b"], ["a"]]);
});

test("backfill order: the last two weeks, then near and snow stations back in time, winter first, then the rest", () => {
  const st = (tier) => ({ tier, country: "US", south: false, restricted: false });
  const items = plan({ stations: { a: st(1), b: st(2) } }, { US: { days: 400 } }, NOW, Date.parse("2022-11-01"));
  const recent = items.filter((i) => NOW - i.start < 14 * 864e5);
  assert.deepEqual(items.slice(0, recent.length), recent);
  assert.equal(items[0].group.tier, 1);
  const rest = items.slice(recent.length), tiers = rest.map((i) => i.group.tier);
  assert.deepEqual(tiers, [...tiers].sort());
  const months = rest.filter((i) => i.group.tier === 1).map((i) => new Date(i.start).getUTCMonth());
  const firstSummer = months.findIndex((m) => m >= 4 && m <= 9);
  assert.ok(months.slice(firstSummer).every((m) => m >= 4 && m <= 9), "no winter block after the first summer one");
  assert.ok(items.every((i) => i.from >= NOW - 400 * 864e5 - 60e3));
  assert.equal(new Date(blocks(NOW, NOW - 864e5)[0]).getUTCDay(), 1);
});

test("a station left out: red once; asked again by every run and stored when it comes", async () => {
  const store = bucket(), fake = api({ omit: [`${SECRET_STATION}US2`] });
  const first = await go("backfill", { store, fake });
  assert.equal(first.code, 1);
  assert.match(first.out, /newly refused or left out/);
  assert.match(first.out, /NOTHING LEFT except [1-9]\d* station-weeks of gaps/);
  assert.equal(json(store, "coverage.json")[`${SECRET_STATION}US2`], undefined);
  const before = fake.calls.length;
  const second = await go("backfill", { store, fake, now: NOW + 3600e3 });
  assert.equal(second.code, 0, second.out);
  assert.ok(fake.calls.slice(before).some((u) => u.includes(`${SECRET_STATION}US2`)));
  const open = await go("backfill", { store, now: NOW + 2 * 3600e3 });
  assert.match(open.out, /NOTHING LEFT to fetch/);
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
  const checks = dead.calls.length - before;
  assert.ok(checks > 0 && checks <= 8, `a cheap check, one station each (${checks})`);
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
const stampOf = (ms) => new Date(ms).toISOString().slice(0, 16).replace(/[-T:]/g, "");
const stids = (u) => (u.searchParams.get("stid") ?? "").split(",").filter(Boolean);
const asksCA = (u) => stids(u).some((id) => id.startsWith(`${SECRET_STATION}CA`));
const caRadius = (u) => u.pathname.endsWith("metadata") && u.searchParams.get("radius").startsWith("50.1");
const stored = (store, p = "raw/live/") => {
  const out = new Set();
  for (const k of keys(store, p)) for (const s of JSON.parse(readGz(store.m.get(k))).STATION) out.add(s.STID);
  return out;
};
const rosterIds = (store) => Object.keys(json(store, "roster.json").stations);
const us = (ids) => [...ids].filter((id) => id.includes("US"));
const sched = { GITHUB_EVENT_NAME: "schedule" };

for (const [name, answer] of [["HTTP 403", [403, 403]], ["HTTP 400", [400, 2]], ["code 403 on HTTP 200", [200, 403]]]) {
  test(`Canadian data refused (${name}): US data is stored, the gap is recorded, the token is not called dead`, async () => {
    const fake = part((u) => asksCA(u) && answer), store = bucket();
    const r = await go("daily", { store, fake, env: sched });
    assert.equal(r.code, 1, r.out);
    assert.doesNotMatch(r.out, /trial|token refused/i);
    assert.equal(us(stored(store)).length, 2);
    assert.ok(keys(store, "gaps/").length > 0);
    assert.equal(json(store, "state.json").refused, undefined);
    for (const u of fake.calls) assert.ok(!(asksCA(new URL(u)) && us(stids(new URL(u))).length), "countries share a request");
    const next = await go("daily", { store, fake, env: sched, now: NOW + 864e5 });
    if (name !== "HTTP 400") assert.equal(next.code, 0, next.out);   // a known refusal is a warning; a rejected request stays red
  });
}

test("one refused station in every batch of 50: every other station is stored, live and history", async () => {
  // 200 US and 200 CA stations: several batches of 50 per country and tier; refuse the 7th station of each batch.
  const n = 200, store = bucket();
  await go("probe", { store, fake: api({ n }) });
  const bad = new Set(groups(json(store, "roster.json")).flatMap((g) => g.ids.filter((_, i) => i % 50 === 7 % Math.min(50, g.ids.length))));
  assert.ok(bad.size >= 8);
  const fake = part((u) => stids(u).some((id) => bad.has(id)) && [403, 403], { n });
  await go("backfill", { store, fake });
  const good = rosterIds(store).filter((id) => !bad.has(id)).sort();
  assert.deepEqual([...stored(store)].sort(), good);
  assert.deepEqual([...stored(store, "raw/history/")].sort(), good);
  assert.deepEqual(Object.keys(json(store, "coverage.json")).sort(), good);
});

test("restricted stations are asked for apart from the others", async () => {
  const good = api({ n: 60 });
  const restricted = new Set();
  const fake = async (u) => {
    if (stids(new URL(u)).some((id) => restricted.has(id))) return { status: 403, text: async () => "" };
    const r = await good(u);
    if (!u.includes("metadata")) return r;
    const j = JSON.parse(await r.text());
    j.STATION.forEach((s, i) => { if (i % 3 === 1) { s.RESTRICTED = true; restricted.add(s.STID); } });
    return { status: 200, text: async () => JSON.stringify(j) };
  };
  const r = await go("daily", { fake });
  assert.deepEqual([...stored(r.store)].sort(), rosterIds(r.store).filter((id) => !restricted.has(id)).sort());
});

test("a whole country refused: the others are stored first, and next time it is asked apart and last", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && [403, 403], { n: 200 });
  const r = await go("daily", { store, fake, env: sched });
  assert.equal(r.code, 1, r.out);
  assert.equal(us(stored(store)).length, 200);
  assert.equal(json(store, "state.json").refusedStations.length, 200);
  const before = fake.calls.length;
  const next = await go("daily", { store, fake, env: sched, now: NOW + 864e5 });
  assert.equal(next.code, 0, next.out);
  // (the single-station requests are the token check that follows a refusal)
  const later = fake.calls.slice(before).filter((u) => stids(new URL(u)).length !== 1).map((u) => asksCA(new URL(u)));
  assert.ok(later.lastIndexOf(false) < later.indexOf(true), "refused stations come after all the others");
});

test("refused stations that cluster in the alphabet do not take good ones with them", async () => {
  // every US station from 1 to 199 whose number starts with 1 (a solid block of over 100 in ID order) is refused
  const bad = (id) => new RegExp(`${SECRET_STATION}US1`).test(id);
  const fake = part((u) => stids(u).some(bad) && [403, 403], { n: 200 }), store = bucket();
  await go("backfill", { store, fake });
  const good = rosterIds(store).filter((id) => !bad(id)).sort();
  assert.deepEqual([...stored(store)].sort(), good);
  assert.deepEqual([...stored(store, "raw/history/")].sort(), good);
  const before = fake.calls.length;
  await go("backfill", { store, fake, now: NOW + 864e5 });
  for (const u of fake.calls.slice(before)) {
    const ids = stids(new URL(u)).filter((id) => id.includes("US"));
    if (ids.length > 1) assert.ok(ids.every(bad) || !ids.some(bad), "known-refused stations are batched apart");
  }
});

test("every US station answering code 2 after a good pull is red once, even while Canada still delivers", async () => {
  const store = bucket();
  await go("daily", { store, fake: api({ n: 4 }) });
  const quiet = part((u) => stids(u).length > 0 && stids(u).every((id) => id.includes("US")) && [200, 2], { n: 4 });
  const first = await go("daily", { store, fake: quiet, env: sched, now: NOW + 864e5 });
  assert.equal(first.code, 1, first.out);
  const next = await go("daily", { store, fake: quiet, env: sched, now: NOW + 2 * 864e5 });
  assert.equal(next.code, 0, next.out);
});

test("daily: an empty batch is split, so one station that empties a request does not hide the rest", async () => {
  const poison = `${SECRET_STATION}US2`;
  const r = await go("daily", { fake: part((u) => stids(u).includes(poison) && [200, 2], { n: 6 }) });
  assert.equal(us(stored(r.store)).length, 5);
  assert.equal(r.code, 0, r.out);                       // never delivered before and not a whole batch: a warning
  assert.match(r.out, /no data 1/);
});

test("probe: a failed depth question is not the limit; the run is red and the probe is not reused", async () => {
  const at3 = (u) => u.searchParams.has("start") && u.searchParams.get("start") === "202612201200" && [503, 2];
  const store = bucket();
  const r = await go("probe", { store, fake: part(at3) });
  assert.equal(r.code, 1, r.out);
  assert.equal(json(store, "probe.json").history.US.days, 6.9);
  assert.equal(json(store, "probe.json").incomplete, true);
  const good = api();
  const again = await go("backfill", { store, fake: good, now: NOW + 3600e3 });
  assert.equal(again.code, 0, again.out);
  assert.equal(json(store, "probe.json").incomplete, false);
});

test("short series are counted", async () => {
  const good = api();
  const fake = async (u) => {
    const r = await good(u);
    if (!u.includes("timeseries")) return r;
    const j = JSON.parse(await r.text());
    for (const s of j.STATION ?? []) s.OBSERVATIONS.date_time = ["2026-12-23T11:00:00Z"];
    return { status: 200, text: async () => JSON.stringify(j) };
  };
  assert.match((await go("daily", { fake })).out, /start late or end early/);
});

test("one remembered station that is refused does not make the token dead", async () => {
  const store = bucket();
  await go("daily", { store, fake: api({ n: 4 }) });
  const first = json(store, "state.json").canary[0];
  const fake = part((u) => stids(u).includes(first) && [403, 403], { n: 4 });
  const r = await go("daily", { store, fake, env: sched, now: NOW + 864e5 });
  assert.doesNotMatch(r.out, /trial|token/i);
  assert.equal(json(store, "state.json").refused, undefined);
  assert.equal(us(stored(store)).length, 4);
  assert.ok(fake.calls.every((u) => stids(new URL(u)).length !== 0 || u.includes("metadata")));
});

test("Canadian station list refused: the other resorts carry on; it is asked again and picked up when access appears", async () => {
  const store = bucket();
  const r = await go("daily", { store, fake: part((u) => caRadius(u) && [403, 403]) });
  assert.equal(r.code, 1);
  assert.deepEqual(json(store, "roster.json").missingResorts, ["ca"]);
  assert.ok(us(stored(store)).length > 0);
  const later = await go("daily", { store, now: NOW + 864e5 });
  assert.equal(later.code, 0, later.out);
  assert.deepEqual(json(store, "roster.json").missingResorts, []);
});

test("Canada refused in backfill: US history is stored, Canada is asked again every run and stored when access appears", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && [403, 403]);
  assert.equal((await go("backfill", { store, fake })).code, 1);
  const before = fake.calls.length;
  const again = await go("backfill", { store, fake, now: NOW + 3600e3 });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /NOTHING LEFT except/);
  assert.ok(fake.calls.slice(before).some((u) => asksCA(new URL(u))));
  const open = await go("backfill", { store, now: NOW + 2 * 3600e3 });
  assert.match(open.out, /NOTHING LEFT to fetch/);
});

for (const [name, answer] of [["400", [400, -1]], ["504", [504, 2]]]) {
  test(`one station that always gets ${name}: the rest of its batch is stored, the run is red, it is asked again`, async () => {
    const poison = `${SECRET_STATION}US2`;
    const fake = part((u) => stids(u).includes(poison) && answer, { n: 6 }), store = bucket();
    const r = await go("backfill", { store, fake });
    assert.equal(r.code, 1);
    assert.equal(us(stored(store, "raw/history/")).length, 5);
    const before = fake.calls.length;
    await go("backfill", { store, fake, now: NOW + 3600e3 });
    assert.ok(fake.calls.slice(before).some((u) => u.includes(poison)));
  });
}

test("time limit: stops asking, marks nothing it did not ask, and still writes coverage, manifest, gaps and state", async () => {
  for (const mode of ["backfill", "daily"]) {
    let t = 0;
    const slow = api({ n: 200 }), store = bucket();
    await go("probe", { store, fake: slow });
    const before = slow.calls.length;
    const fake = async (u) => { t += 60e3; return slow(u); };
    const r = await go(mode, { store, fake, clock: () => t, maxMinutes: 3, now: NOW + 3600e3 });
    assert.ok(slow.calls.length - before <= 4, "no request after the limit");
    assert.equal(keys(store, "manifest/").length, 2);
    assert.ok(json(store, "state.json").canary.length);
    assert.equal(json(store, "state.json").lastLive, undefined);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /cut short/);
  }
});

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
  assert.equal(us(stored(r.store)).length, 2);
});

test("empty answers are never settled: asked again by every run", async () => {
  const store = bucket(), fake = part((u) => asksCA(u) && u.searchParams.get("end") === "202612210000" && [200, 2]);
  await go("backfill", { store, fake });
  const before = fake.calls.length;
  const again = await go("backfill", { store, fake, now: NOW + 3600e3 });
  assert.match(again.out, /NOTHING LEFT except [1-9]/);
  assert.ok(fake.calls.slice(before).some((u) => asksCA(new URL(u)) && u.includes("end=202612210000")));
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

test("data refused for everything while the token still lists stations: every daily run stays red", async () => {
  const store = bucket(), fake = part((u) => u.searchParams.has("stid") && [403, 403]);
  for (const day of [0, 1, 2]) assert.equal((await go("daily", { store, fake, env: sched, now: NOW + day * 864e5 })).code, 1);
});

const WITH_AT = [...RESORTS, { id: "at", region: "Austria", latlon: [47, 11] }];
const abroad = (u) => stids(u).some((id) => !id.includes("US"));

/** Every US multi-station request comes before the first request for another country. */
const usFirst = (calls) => {
  const urls = calls.map((u) => new URL(u));
  const first = urls.findIndex((u) => abroad(u));
  const lastUS = urls.findLastIndex((u) => stids(u).length > 1 && !abroad(u));
  assert.ok(first > lastUS && lastUS >= 0, `first other-country request ${first}, last US batch ${lastUS}`);
};

test("order: all US work, daily then history, before any other country", async () => {
  for (const mode of ["daily", "backfill", "probe"]) {
    const fake = api({ n: 4 });
    const r = await go(mode, { fake, resorts: WITH_AT });
    assert.equal(r.code, 0, r.out);
    if (mode !== "probe") usFirst(fake.calls);
    const meta = fake.calls.map((u) => new URL(u));
    const lists = meta.filter((u) => u.pathname.endsWith("metadata")).map((u) => u.searchParams.get("radius").startsWith("40.5"));
    assert.deepEqual(lists, [true, false, false], "station lists: US resorts first");
    assert.ok(meta.findLastIndex((u) => u.pathname.endsWith("metadata")) < meta.findIndex((u) => u.searchParams.has("stid")), "all lists before any data");
  }
});

test("a request quota: US data is stored on both days although other countries are refused", async () => {
  const store = bucket();
  for (const day of [0, 1]) {
    let left = 40;
    const inner = part((u) => abroad(u) && [403, 403], { n: 200 });
    const fake = async (u) => (left-- > 0 ? inner(u) : { status: 429, text: async () => "" });
    await go("daily", { store, fake, resorts: WITH_AT, now: NOW + day * 864e5 });
    assert.equal(keys(store, "raw/live/").filter((k) => k.includes(stampOf(NOW + day * 864e5))).length > 0, true);
    assert.equal(us(stored(store, `raw/live/${stampOf(NOW + day * 864e5)}`)).length, 200);
  }
});

test("the refused list is saved although the run stops early", async () => {
  const bad = `${SECRET_STATION}US2`;
  const fake = part((u) => (stids(u).includes(bad) && [403, 403]) || (abroad(u) && [503, 2]), { n: 200 }), store = bucket();
  const r = await go("daily", { store, fake });
  assert.match(r.out, /keeps failing/);
  assert.deepEqual(json(store, "state.json").refusedStations, [bad]);
});

test("a country whose probe is refused is only sampled, and is fetched in full when the sample delivers", async () => {
  const store = bucket(), closed = part((u) => asksCA(u) && [403, 403], { n: 100 });
  await go("backfill", { store, fake: closed });
  assert.equal(json(store, "probe.json").history.CA.refused, true);
  const before = closed.calls.length;
  await go("backfill", { store, fake: closed, now: NOW + 3600e3 });
  const askedCA = new Set(closed.calls.slice(before).flatMap((u) => stids(new URL(u))).filter((id) => id.includes("CA")));
  assert.ok(askedCA.size > 0 && askedCA.size <= 5, String(askedCA.size));
  const open = api({ n: 100 });
  await go("daily", { store, fake: open, now: NOW + 2 * 864e5 });
  assert.equal(open.calls.length > 0 && [...stored(store, `raw/live/${stampOf(NOW + 2 * 864e5)}`)].filter((id) => id.includes("CA")).length, 100);
  assert.equal(json(store, "probe.json").history.CA.refused, false);
});

test("history: an empty batch holding stations that delivered is split", async () => {
  const poison = `${SECRET_STATION}US2`;
  const r = await go("backfill", { fake: part((u) => stids(u).includes(poison) && [200, 2], { n: 6 }) });
  assert.equal(us(stored(r.store, "raw/history/")).length, 5);
});

test("probe depth failures: backfill says depth unknown, not nothing left", async () => {
  const r = await go("backfill", { fake: part((u) => u.searchParams.get("start") === "202612201200" && [503, 2]) });
  assert.match(r.out, /DEPTH UNKNOWN/);
  assert.doesNotMatch(r.out, /NOTHING LEFT/);
});

test("a US station listed only near a Canadian resort is part of the US work", async () => {
  const good = api(), border = `${SECRET_STATION}US77`;
  const fake = async (u) => {
    const r = await good(u);
    if (!u.includes("metadata") || !new URL(u).searchParams.get("radius").startsWith("50.1")) return r;
    const j = JSON.parse(await r.text());
    j.STATION.push({ ...j.STATION[1], STID: border, COUNTRY: "US" });
    j.SUMMARY.NUMBER_OF_OBJECTS = j.STATION.length;
    return { status: 200, text: async () => JSON.stringify(j) };
  };
  const r = await go("backfill", { fake });
  assert.equal(r.code, 0, r.out);
  assert.ok(stored(r.store).has(border));
  assert.ok(stored(r.store, "raw/history/").has(border));
  assert.match(r.out, /NOTHING LEFT to fetch/);
});

test("US probe finds nothing but Canada works: US history is asked at that depth, and the depth is called unknown", async () => {
  const hours3 = (u) => { const q = u.searchParams; return q.get("end")?.slice(8) !== undefined && Date.parse(iso(q.get("end"))) - Date.parse(iso(q.get("start"))) === 3 * 3600e3; };
  const iso = (x) => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6, 8)}T${x.slice(8, 10)}:${x.slice(10)}:00Z`;
  const fake = part((u) => u.searchParams.has("start") && !abroad(u) && hours3(u) && [200, 2]);
  const r = await go("backfill", { fake });
  const spans = json(r.store, "coverage.json")[`${SECRET_STATION}US1`];
  assert.ok(Math.min(...spans.map((x) => x[0])) <= NOW - 6.8 * 864e5, "back to the depth Canada showed");
  assert.match(r.out, /US history DEPTH UNKNOWN/);
  assert.doesNotMatch(r.out, /NOTHING LEFT/);
});

test("an already refused country is not news again, though a different sample is asked each time", async () => {
  const store = bucket(), closed = part((u) => asksCA(u) && [403, 403], { n: 100 });
  assert.equal((await go("backfill", { store, fake: closed })).code, 1);
  for (const day of [1, 2, 3]) {
    const r = await go("daily", { store, fake: closed, env: sched, now: NOW + day * 864e5 });
    assert.equal(r.code, 0, r.out);
  }
  const again = await go("backfill", { store, fake: closed, now: NOW + 3 * 864e5 + 3600e3 });
  assert.equal(again.code, 0, again.out);
});

const usResorts = Array.from({ length: 8 }, (_, i) => ({ id: `u${i}`, region: "Utah", nws: [40 + i / 100, -111.6] }));
const listDown = (u) => u.pathname.endsWith("metadata") && [503, 2];
const listed = (calls) => calls.filter((u) => u.includes("metadata")).map((u) => new URL(u).searchParams.get("radius"));

test("station lists are asked in a different order each run, US first", async () => {
  const resorts = [...usResorts, RESORTS[1]];
  const a = await go("daily", { resorts }), b = await go("daily", { resorts, now: NOW + 864e5 });
  assert.equal(listed(a.fake.calls).length, 9);
  assert.notDeepEqual(listed(a.fake.calls), listed(b.fake.calls));
  for (const r of [a, b]) assert.ok(listed(r.fake.calls).at(-1).startsWith("50.1"), "Canada after all US resorts");
});

test("lists that keep failing: a saved roster still gets its data, skipped resorts count as newly missing, never NOTHING LEFT", async () => {
  const store = bucket();
  assert.equal((await go("daily", { store, resorts: usResorts })).code, 0);
  const have = stored(store).size;
  assert.ok(have > 0);
  const r = await go("backfill", { store, resorts: usResorts, fake: part(listDown), now: NOW + 8 * 864e5 });
  assert.equal(r.code, 1);
  assert.equal(json(store, "roster.json").missingResorts.length, 8);
  assert.ok(stored(store, "raw/history/").size > 0, "the data was still fetched");
  assert.match(r.out, /8 resort\(s\) newly without a station list/);
  assert.match(r.out, /8 US resort station list\(s\) MISSING/);
  assert.doesNotMatch(r.out, /NOTHING LEFT/);
});

test("lists that keep failing with no saved roster stop the run", async () => {
  const r = await go("backfill", { resorts: usResorts, fake: part(listDown) });
  assert.equal(r.code, 1);
  assert.match(r.out, /resorts in a row/);
});
