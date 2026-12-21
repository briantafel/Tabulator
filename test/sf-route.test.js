/* The paid source's route switch and the relay client (scripts/archive/sf-route.js, 2026-12-21). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSwitch, resolveRoute, makeRelayFetch, RelayError, ROUTE_KEY, SWITCH_FILE, routeAnnotations, routeFailure, scrubPaid, KNOWN_SWITCH_KEYS } from "../scripts/archive/sf-route.js";
import { routeSummary, refusalTable, routeOutcomes, mcnemarExact, formatTable } from "../scripts/archive/sf-route-report.js";
import { alertBody } from "../scripts/archive/alert-text.js";
import { probe } from "../scripts/archive/sf-relay-probe.js";
import { handle } from "../workers/sf-relay/index.js";

const URL_ = "https://tabulator-sf-relay.someone.workers.dev";
const TOKEN = "k".repeat(40);
const ENV = { SF_RELAY_URL: URL_, SF_RELAY_TOKEN: TOKEN };
const tmp = mkdtempSync(join(tmpdir(), "sf-route-"));
const file = (name, text) => { const p = join(tmp, name); writeFileSync(p, text); return p; };

test("the committed switch file says direct", async () => {
  const raw = JSON.parse(readFileSync(SWITCH_FILE, "utf8"));
  assert.equal(raw[ROUTE_KEY], "direct");
  const r = resolveRoute({ ...(await readSwitch()), env: ENV });
  assert.deepEqual(r, { requested: "direct", mode: "direct", order: ["direct"] });
});

test("missing file: direct with a ::warning (never silent); missing key: direct, quietly (that is the default)", async () => {
  const sw = await readSwitch(join(tmp, "nope.json"));
  assert.equal(sw.value, undefined);
  assert.match(sw.warning, /switches\.json is missing/);
  const r = resolveRoute({ ...sw, env: ENV });
  assert.equal(r.mode, "direct");
  assert.equal(r.problem, undefined);
  assert.equal(routeFailure({ route: r }), null, "a warning does not end the run red");
  assert.deepEqual(routeAnnotations({ route: r }).map((l) => l.split("::")[1]), ["warning title=archive route switch"]);
  const k = resolveRoute({ ...(await readSwitch(file("empty.json", "{}"))), env: ENV });
  assert.equal(k.mode, "direct");
  assert.equal(k.problem, undefined);
  assert.equal(k.warning, undefined);
});

test("a broken file, a non-object, or an unknown value: direct, with a loud problem", async () => {
  for (const text of ["{nope", "[]", "null", "\"relay\""]) {
    const r = resolveRoute({ ...(await readSwitch(file("bad.json", text))), env: ENV });
    assert.equal(r.mode, "direct", text);
    assert.match(r.problem, /archive\/switches\.json/, text);
  }
  for (const v of ["Relay", "proxy", "", 1, true, null, ["relay"]]) {
    const r = resolveRoute({ value: v, env: ENV });
    assert.equal(r.mode, "direct", JSON.stringify(v));
    assert.match(r.problem, /not one of direct \| relay \| trial/);
  }
});

test("relay or trial without the secrets: direct, loud, names only, never a value", () => {
  for (const mode of ["relay", "trial"]) {
    for (const [env, names] of [[{}, /SF_RELAY_URL and SF_RELAY_TOKEN/], [{ SF_RELAY_URL: URL_ }, /SF_RELAY_TOKEN/], [{ SF_RELAY_TOKEN: TOKEN }, /SF_RELAY_URL/]]) {
      const r = resolveRoute({ value: mode, env });
      assert.equal(r.mode, "direct");
      assert.match(r.problem, names);
      assert.ok(!r.problem.includes(TOKEN) && !r.problem.includes(URL_));
    }
    const short = resolveRoute({ value: mode, env: { SF_RELAY_URL: URL_, SF_RELAY_TOKEN: "abc" } });
    assert.equal(short.mode, "direct"); assert.match(short.problem, /shorter than 32/); assert.ok(!short.problem.includes("abc"));
    for (const bad of ["http://x.workers.dev", "https://x.workers.dev/path", "https://x.workers.dev?q=1", "x.workers.dev", "https://u:p@x.workers.dev"]) {
      const r = resolveRoute({ value: mode, env: { SF_RELAY_URL: bad, SF_RELAY_TOKEN: TOKEN } });
      assert.equal(r.mode, "direct", bad); assert.match(r.problem, /not an https origin/); assert.ok(!r.problem.includes(bad));
    }
  }
});

test("relay and trial with the secrets; trial alternates the first-page order by run number; nothing secret returned", () => {
  assert.deepEqual(resolveRoute({ value: "relay", env: ENV }), { requested: "relay", mode: "relay", order: ["relay"] });
  assert.deepEqual(resolveRoute({ value: "trial", env: ENV, runNumber: 10 }).order, ["relay", "direct"]);
  assert.deepEqual(resolveRoute({ value: "trial", env: ENV, runNumber: "11" }).order, ["direct", "relay"]);
  const s = JSON.stringify(resolveRoute({ value: "trial", env: ENV }));
  assert.ok(!s.includes(TOKEN) && !s.includes(URL_));
});

/* ---- relay client ---- */
const relayRes = (upstreamStatus, body = "<html/>", extra = {}) => new Response(body, { status: 200, headers: { "x-relay-upstream-status": String(upstreamStatus), "x-relay-colo": "EWR", "x-relay-upstream-server": "cloudflare", ...extra } });
const relayErr = (status, code) => new Response("relay: x", { status, headers: code ? { "x-relay-error": code } : {} });
const client = (answers) => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); const a = answers[Math.min(calls.length - 1, answers.length - 1)]; if (a instanceof Error) throw a; return a(); };
  const naps = [];
  return { calls, naps, get: makeRelayFetch({ url: URL_ + "/", token: TOKEN, fetch, sleep: async (ms) => { naps.push(ms); } }) };
};
const T = "https://www.snow-forecast.com/resorts/X/6day/mid";

test("relay client: sends the token and target in headers to /fetch, returns the upstream status and body", async () => {
  const c = client([() => relayRes(200, "PAGE")]);
  const r = await c.get(T, { delayMs: 2000 });
  assert.equal(c.calls[0].url, URL_ + "/fetch");
  assert.equal(c.calls[0].init.headers["X-Relay-Token"], TOKEN);
  assert.equal(c.calls[0].init.headers["X-Relay-Target"], T);
  assert.equal(c.calls[0].init.redirect, "manual");
  assert.deepEqual(r, { status: 200, text: "PAGE", relay: { colo: "EWR", upstreamServer: "cloudflare", upstreamRay: "" } });
});

test("relay client: an upstream 403 is returned at once, unretried (the collector judges it)", async () => {
  const c = client([() => relayRes(403, "no")]);
  const r = await c.get(T);
  assert.equal(r.status, 403);
  assert.equal(c.calls.length, 1);
});

test("M1: the relay client NEVER retries: one call for every kind of answer, relay errors thrown, every site answer returned", async () => {
  for (const [status, code] of [[401, "unauthorized"], [503, "not-configured"], [400, "bad-target"], [502, "upstream-unreachable"], [500, "relay-exception"], [522, undefined]]) {
    const c = client([() => relayErr(status, code)]);
    await assert.rejects(c.get(T), (e) => e instanceof RelayError && e.relayError === (code ?? `http-${status}`) && !e.message.includes(TOKEN) && !e.message.includes(URL_));
    assert.equal(c.calls.length, 1, String(code));
  }
  for (const a of [new TypeError(`fetch failed ${URL_}`), () => relayRes(200, "x", { "x-relay-upstream-status": "abc" }), () => new Response("ok", { status: 200 })]) {
    const c = client([a]);
    await assert.rejects(c.get(T), (e) => e instanceof RelayError && !e.message.includes(TOKEN) && !e.message.includes(URL_) && !e.message.includes("someone"));
    assert.equal(c.calls.length, 1);
    assert.deepEqual(c.naps, []);
  }
  for (const st of [500, 503, 429, 301, 302, 404]) {
    const c = client([() => relayRes(st, "b")]);
    const r = await c.get(T);
    assert.equal(r.status, st);
    assert.equal(c.calls.length, 1, String(st));
    assert.deepEqual(c.naps, []);
  }
});

/* ---- step summary, report, alert ---- */
test("the step summary never names the paid source and shows the route, first page and refusals", () => {
  const s = routeSummary({ route: { requested: "trial", mode: "trial", order: ["relay", "direct"] }, attempt: { status: "ok", pagesOk: 357, pagesTotal: 357, requests: 359, route: { mode: "trial", used: ["direct"], firstPage: { relay: 403, direct: 200 }, refusals: [{ route: "relay", status: 403, page: 1 }], perRoute: { relay: { requests: 1, pagesOk: 0, httpStatuses: { 403: 1 }, setAside: "refused (HTTP 403) before serving any page", colos: ["EWR"] }, direct: { requests: 358, pagesOk: 357, httpStatuses: { 200: 357, 404: 1 } } } } } });
  assert.match(s, /route used this run: \*\*trial\*\*/);
  assert.match(s, /first page: relay 403, direct 200/);
  assert.match(s, /relay 403 on page 1/);
  assert.doesNotMatch(s, /snow[\s_-]*forecast/i);
  const p = routeSummary({ route: { requested: "relay", mode: "direct", problem: "x is relay but SF_RELAY_TOKEN missing; scraped direct" }, attempt: undefined });
  assert.match(p, /PROBLEM/);
});

test("the report: per-route first-page refusal rate, paired counts, and older manifests inferred as direct", () => {
  const m = (route, extra = {}) => ({ fetchedAt: "2026-12-23T06:45:00Z", sources: { "snow-forecast": { attempt: { status: "ok", pagesTried: 357, route, ...extra } } } });
  const ms = [
    m({ mode: "trial", firstPage: { relay: 200, direct: 403 } }),
    m({ mode: "trial", firstPage: { relay: 200, direct: 200 } }),
    m({ mode: "trial", firstPage: { relay: 403, direct: 403 } }),
    m({ mode: "trial", firstPage: { relay: "relay-error:unauthorized", direct: 200 } }),
    m({ mode: "direct", firstPage: { direct: 200 } }),
    { fetchedAt: "2026-12-20T06:45:00Z", sources: { "snow-forecast": { attempt: { status: "refused", pagesTried: 5 } } } },
    { fetchedAt: "2026-12-20T06:45:00Z", sources: {} },
  ];
  const t = refusalTable(ms);
  assert.deepEqual(t.per.relay, { attempts: 3, refused: 1 });
  assert.deepEqual(t.per.direct, { attempts: 5, refused: 2 });
  assert.deepEqual(t.per["direct (older manifests, inferred)"], { attempts: 1, refused: 1 });
  assert.equal(t.paired.pairs, 3);
  assert.equal(t.paired.directOnlyRefused, 1);
  assert.equal(t.paired.bothRefused, 1);
  // round 3 (D2): a relay error on page 1 is a relay fault, said apart (not a refusal, not served)
  assert.deepEqual(t.notMeasured, {});
  assert.deepEqual(t.relayFaults, { "relay-error:unauthorized": 1 });
  assert.equal(t.droppedTrialRuns, 1);
  assert.deepEqual(refusalTable(ms, { since: "2026-12-22" }).per["direct (older manifests, inferred)"], undefined);
  assert.match(formatTable(t), /\| relay \| 3 \| 1 \| 33\.3% \|/);
  assert.deepEqual(routeOutcomes({}).outcomes, []);
});

test("exact McNemar", () => {
  assert.equal(mcnemarExact(0, 0), 1);
  assert.ok(Math.abs(mcnemarExact(0, 6) - 0.03125) < 1e-12);
  assert.ok(Math.abs(mcnemarExact(1, 9) - 0.021484375) < 1e-12);
  assert.equal(mcnemarExact(5, 5), 1);
});

test("the alert text reports a route switch problem without naming the paid source", () => {
  const body = alertBody({ runUrl: "u", manifest: { collect: { complete: true }, paidSourceRoute: { problem: "archive.paidSourceRoute is \"relay\" but the repository secret(s) SF_RELAY_TOKEN are not set; scraped direct" }, sources: { "snow-forecast": { ok: true, attempt: { status: "ok", pagesOk: 357, pagesTotal: 357 } } } } });
  assert.match(body, /network route switch has a problem: .*SF_RELAY_TOKEN/);
  assert.doesNotMatch(body, /snow[\s_-]*forecast/i);
});

/* ---- the probe, against the real Worker code with a fake Snow-Forecast behind it ---- */
function probeIo({ upstreamStatus = 200, workerToken = TOKEN, directStatus = 403, upstreamBody = "<table class='forecast-table__table'></table>" } = {}) {
  const upstreamCalls = [];
  const sfFetch = async (url) => { upstreamCalls.push(url); return new Response(upstreamBody, { status: upstreamStatus, headers: { server: "cloudflare" } }); };
  const fetch = async (url, init) => handle(new Request(url, init), { RELAY_TOKEN: workerToken }, { fetch: sfFetch });
  const directBody = (st) => (st === 200 ? "<table class='forecast-table__table'></table>" : "Forbidden");
  return { upstreamCalls, io: { fetch, sleep: async () => {}, fetchText: async () => ({ status: directStatus, text: directBody(directStatus) }) } };
}

test("probe: both legs return the forecast table, the lock checks pass: ok, and nothing secret printed", async () => {
  const p = probeIo({ directStatus: 200 });
  const out = await probe({ env: ENV, slug: "Whistler-Blackcomb", io: p.io });
  assert.equal(out.ok, true, out.lines.join("\n"));
  assert.equal(p.upstreamCalls.length, 1, "the lock checks never reach the paid site");
  assert.match(out.lines.join("\n"), /direct: HTTP 200, .*forecast table present/);
  assert.match(out.lines.join("\n"), /relay: paid site answered HTTP 200, .*forecast table present/);
  assert.match(out.lines.join("\n"), /lock check \(no token\): refused/);
  assert.match(out.lines.join("\n"), /lock check \(host not allowlisted\): refused/);
  const all = out.lines.join("\n");
  assert.ok(!all.includes(TOKEN) && !all.includes(URL_));
});

test("probe fails loudly when the Worker has a different token, or the secrets are missing", async () => {
  const p = probeIo({ workerToken: "z".repeat(40) });
  const out = await probe({ env: ENV, slug: "X", io: p.io });
  assert.equal(out.ok, false);
  assert.match(out.lines.join("\n"), /FAIL: relay: the relay itself failed \(unauthorized\)/);
  assert.equal(p.upstreamCalls.length, 0);
  const none = await probe({ env: {}, slug: "X", io: p.io });
  assert.equal(none.ok, false);
  assert.match(none.lines.join("\n"), /SF_RELAY_URL and SF_RELAY_TOKEN/);
});

test("probe fails loudly if the relay ever accepted an unauthenticated request", async () => {
  const p = probeIo();
  const open = async (url, init) => (init.headers["X-Relay-Token"] ? p.io.fetch(url, init) : new Response("x", { status: 200, headers: { "x-relay-upstream-status": "200" } }));
  const out = await probe({ env: ENV, slug: "X", io: { ...p.io, fetch: open } });
  assert.equal(out.ok, false);
  assert.match(out.lines.join("\n"), /FAIL: lock check \(no token\)/);
});

/* ---- verifier round 1 (2026-12-21) ---- */
test("D2: relay-mode runs never make pairs and their fallback direct legs are not a direct rate (verifier's demo)", () => {
  const m = (mode, firstPage) => ({ fetchedAt: "2026-12-25T06:45:00Z", sources: { "snow-forecast": { attempt: { status: "ok", pagesTried: 357, route: { mode, firstPage } } } } });
  const ms = [];
  for (let i = 0; i < 6; i++) ms.push(m("relay", { relay: 403, direct: 200 }));
  for (let i = 0; i < 14; i++) ms.push(m("relay", { relay: 200 }));
  const t = refusalTable(ms);
  assert.equal(t.paired.pairs, 0);
  assert.equal(t.paired.relayOnlyRefused, 0);
  assert.equal(t.paired.mcnemarP, 1);
  assert.deepEqual(t.per.relay, { attempts: 20, refused: 6 });
  assert.equal(t.per.direct, undefined, "a direct leg asked only after the relay failed is not a sample of direct");
  assert.deepEqual(t.conditional, { direct: 6 });
  assert.match(formatTable(t), /Fallback legs left out of the rates .*direct 6/);
  // a direct-mode run whose firstPage somehow carried a relay entry: the relay entry is not counted either
  assert.deepEqual(refusalTable([m("direct", { direct: 200, relay: 403 })]).per, { direct: { attempts: 1, refused: 0 } });
});

test("D5: summary, annotations and failure text never name the paid source, whatever the switch value or problem says", () => {
  const route = { requested: "Snow-Forecast please", mode: "direct", problem: "x is \"Snow_Forecast\"\nnot valid; scraped direct", warning: "snowforecast" };
  const attempt = { status: "ok", pagesOk: 1, pagesTotal: 1, route: { mode: "relay", firstPage: { relay: "relay-error:unauthorized", direct: 200 }, refusals: [], perRoute: {}, relayProblem: "relay misconfigured (unauthorized) SNOW FORECAST" } };
  const text = [routeSummary({ route, attempt }), ...routeAnnotations({ route, attempt }), routeFailure({ route, attempt }), routeFailure({ route: {}, attempt })].join("\n");
  assert.doesNotMatch(text, /snow[\s_-]*forecast/i);
  for (const line of routeAnnotations({ route, attempt })) assert.ok(!line.includes("\n"), "one line per annotation");
  assert.equal(scrubPaid("Snow - Forecast"), "Snow - Forecast".replace(/snow[\s_-]*forecast/gi, "paid source"));
});

test("D1: a relay set aside for its own fault is an ::error and a red run; a refused relay or one stray relay error is not", () => {
  const route = { requested: "trial", mode: "trial", order: ["relay", "direct"] };
  const broken = { status: "ok", route: { relayProblem: "3 relay errors in a row (last: upstream-unreachable)", perRoute: { relay: { httpStatuses: { "relay-error": 3 } } } } };
  assert.match(routeFailure({ route, attempt: broken }), /relay was set aside: 3 relay errors in a row/);
  assert.ok(routeAnnotations({ route, attempt: broken }).some((l) => l.startsWith("::error title=archive relay::")));
  const refused = { status: "ok", route: { perRoute: { relay: { httpStatuses: { 403: 1 }, setAside: "refused (HTTP 403) before serving any page" } } } };
  assert.equal(routeFailure({ route, attempt: refused }), null, "the relay being refused is the measurement, not a fault");
  assert.equal(routeAnnotations({ route, attempt: refused }).length, 1);
  assert.match(routeAnnotations({ route, attempt: refused })[0], /^::warning title=archive relay::the relay was set aside for the site's answers .*measurement, not a fault/);
  const stray = { status: "ok", route: { perRoute: { relay: { faults: 1, httpStatuses: { "relay-error": 1, 200: 356 } } } } };
  assert.equal(routeFailure({ route, attempt: stray }), null);
  assert.match(routeAnnotations({ route, attempt: stray })[0], /^::warning title=archive relay::1 relay fault/);
});

test("D1: the alert text names a relay problem and keeps it on one line, scrubbed", () => {
  const body = alertBody({ runUrl: "u", manifest: { collect: { complete: true }, paidSourceRoute: { problem: "line one\nSnow-Forecast line two" }, sources: { "snow-forecast": { ok: true, attempt: { status: "ok", pagesOk: 357, pagesTotal: 357, route: { relayProblem: "relay misconfigured (unauthorized)\nsnow_forecast" } } } } } });
  assert.match(body, /network route switch has a problem: line one the paid source line two\./);
  assert.match(body, /relay was set aside for its own fault \(relay misconfigured \(unauthorized\) the paid source\)/);
  assert.doesNotMatch(body, /snow[\s_-]*forecast/i);
});

test("R4: a relay answer that is not HTTP 200 is a relay error even if it carries an upstream status header", async () => {
  const c = client([() => new Response("x", { status: 502, headers: { "x-relay-upstream-status": "200" } })]);
  await assert.rejects(c.get(T, { delayMs: 1 }), (e) => e instanceof RelayError && e.relayError === "http-502");
});

/* ---- verifier round 2 (2026-12-21) ---- */
test("M2: the probe fails when either leg has no forecast table (a 200 challenge page through the relay, a direct 403)", async () => {
  const challenge = probeIo({ directStatus: 200, upstreamBody: "<html>Just a moment...</html>" });
  const a = await probe({ env: ENV, slug: "X", io: challenge.io });
  assert.equal(a.ok, false);
  assert.match(a.lines.join("\n"), /FAIL: relay: no forecast table through the relay/);
  const directRefused = probeIo({ directStatus: 403 });
  const b = await probe({ env: ENV, slug: "X", io: directRefused.io });
  assert.equal(b.ok, false);
  assert.match(b.lines.join("\n"), /FAIL: direct: no forecast table .*says nothing about the relay/);
  const relay503 = probeIo({ directStatus: 200, upstreamStatus: 503, upstreamBody: "busy" });
  const c = await probe({ env: ENV, slug: "X", io: relay503.io });
  assert.equal(c.ok, false);
});

test("L1: a key the code does not know in archive/switches.json is a ::warning, the route still direct", async () => {
  const sw = await readSwitch(file("typo.json", JSON.stringify({ "archive.paidSourceRoute ": "trial", _about: "x" })));
  assert.match(sw.warning, /does not know: "archive\.paidSourceRoute "/);
  const r = resolveRoute({ ...sw, env: ENV });
  assert.equal(r.mode, "direct");
  assert.equal(routeFailure({ route: r }), null);
  assert.match(routeAnnotations({ route: r })[0], /^::warning title=archive route switch::.*does not know/);
  const clean = await readSwitch(file("clean.json", JSON.stringify({ "archive.paidSourceRoute": "direct", _about: "x" })));
  assert.equal(clean.warning, undefined);
  assert.deepEqual(KNOWN_SWITCH_KEYS, [ROUTE_KEY, "_about"]);
});

test("L3: every spelling of the paid source's name is scrubbed (dots, no-break space, unicode hyphens and dashes, minus, soft hyphen)", () => {
  const names = ["Snow-Forecast", "snow_forecast", "snow.forecast", "SNOW FORECAST", "snowforecast", "Snow\u00a0Forecast", "Snow\u2011Forecast", "Snow\u2010Forecast", "Snow\u2013Forecast", "Snow\u2014Forecast", "Snow\u2212Forecast", "Snow\u00adForecast", "Snow\uff0dForecast", "snow-forecast.com", "snow . forecast"];
  for (const n of names) {
    assert.doesNotMatch(scrubPaid(`x ${n} y`), /snow|forecast/i, JSON.stringify(n));
    assert.doesNotMatch(alertBody({ runUrl: "u", manifest: { collect: { complete: true }, paidSourceRoute: { problem: n }, sources: {} } }), /snow[^a-z]{0,3}forecast/i, JSON.stringify(n));
    assert.doesNotMatch(routeSummary({ route: { requested: n, mode: "direct", problem: n } }), /snow[^a-z]{0,3}forecast/i, JSON.stringify(n));
  }
});

test("retry after a relay failure never goes relay-first: prev_relay_failed makes the route direct, with a notice", () => {
  for (const value of ["relay", "trial"]) {
    const r = resolveRoute({ value, env: ENV, prevRelayFailed: true });
    assert.equal(r.mode, "direct");
    assert.deepEqual(r.order, ["direct"]);
    assert.match(r.note, /relay skipped/);
    assert.equal(routeFailure({ route: r }), null);
    assert.ok(routeAnnotations({ route: r }).some((l) => l.startsWith("::notice title=archive relay::relay skipped")));
  }
  assert.equal(resolveRoute({ value: "trial", env: ENV, prevRelayFailed: false }).mode, "trial");
});

test("the report counts a relay challenge page (200-unparsed) on page 1 as refused", () => {
  const m = { sources: { "snow-forecast": { attempt: { status: "ok", pagesTried: 357, route: { mode: "trial", firstPage: { relay: "200-unparsed", direct: 200 } } } } } };
  const t = refusalTable([m]);
  assert.deepEqual(t.per.relay, { attempts: 1, refused: 1 });
  assert.equal(t.paired.relayOnlyRefused, 1);
});

test("a paid-budget stop is an ::error annotation", () => {
  const lines = routeAnnotations({ route: { requested: "relay", mode: "relay" }, attempt: { stopped: "paid request budget (377) reached", route: {} } });
  assert.ok(lines.some((l) => l.startsWith("::error title=archive paid budget::paid request budget (377) reached")));
});
