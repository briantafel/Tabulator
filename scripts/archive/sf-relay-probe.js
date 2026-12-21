#!/usr/bin/env node
/* ------------------------------------------------------------------ *
 * Relay probe (2026-12-21): ONE paid page direct, the SAME page through the relay, 2 s apart, and two checks that the
 * relay refuses what it must (no token; a host that is not allowlisted; neither reaches the paid site). Prints statuses
 * and the relay's Cloudflare colo; never a body, never a secret. Run by .github/workflows/sf-relay-probe.yml (dispatch).
 *
 *   SF_RELAY_URL=… SF_RELAY_TOKEN=… node scripts/archive/sf-relay-probe.js [slug] [tier]
 *
 * Exit 1 unless BOTH legs returned a real forecast page (the table is present) and the relay is locked (refuses no token and
 * an off-list host). A direct refusal also exits 1, with a line saying it is not the relay's fault (run again later).
 * ------------------------------------------------------------------ */
import { appendFileSync, readFileSync } from "node:fs";
import { fetchText } from "./common.js";
import { makeRelayFetch, resolveRoute, PAID_NAME_RE } from "./sf-route.js";

const BASE = "https://www.snow-forecast.com/resorts";

export async function probe({ env, slug, tier = "mid", io = {} }) {
  const out = { ok: true, lines: [] };
  const say = (s) => out.lines.push(s);
  const fail = (s) => { out.ok = false; say(`FAIL: ${s}`); };
  const route = resolveRoute({ value: "relay", env });
  if (route.problem) { fail(route.problem.replace(/; scraped direct$/, "")); return out; }
  const doFetch = io.fetch || fetch;
  const nap = io.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const target = `${BASE}/${slug}/6day/${tier}`;
  const looksLikePage = (t) => /forecast-table__table/.test(t ?? "");

  // 1. Direct, as the archive asks today (one attempt, no retries).
  try {
    const d = await (io.fetchText || fetchText)(target, { retries: 0 });
    say(`direct: HTTP ${d.status}, ${Buffer.byteLength(d.text ?? "")} bytes, forecast table ${looksLikePage(d.text) ? "present" : "ABSENT"}`);
    if (!looksLikePage(d.text)) fail("direct: no forecast table (a refusal or an error page). This says nothing about the relay; run the probe again later to get a direct reading.");
  } catch (e) { fail(`direct: network error (${String(e.message).replace(/https?:\/\/\S+/g, "<url>")})`); }
  await nap(2000);

  // 2. Through the relay (one attempt).
  const relayFetch = makeRelayFetch({ url: env.SF_RELAY_URL, token: env.SF_RELAY_TOKEN, fetch: doFetch });
  try {
    const r = await relayFetch(target);
    say(`relay: paid site answered HTTP ${r.status}, ${Buffer.byteLength(r.text ?? "")} bytes, forecast table ${looksLikePage(r.text) ? "present" : "ABSENT"}; Cloudflare colo ${r.relay.colo || "?"}; answered by "${r.relay.upstreamServer || "?"}"${r.relay.upstreamRay ? `, ray ${r.relay.upstreamRay}` : ""}`);
    if (!looksLikePage(r.text)) fail("relay: no forecast table through the relay (refused, a challenge page, or an error). Do not start the trial.");
  } catch (e) {
    fail(`relay: the relay itself failed (${e.relayError ?? "unknown"}). Check SF_RELAY_URL, SF_RELAY_TOKEN and the Worker's RELAY_TOKEN.`);
  }

  // 3. The relay must refuse a request without the token, and an off-list target even with it. Neither reaches the paid site.
  const endpoint = `${String(env.SF_RELAY_URL).replace(/\/$/, "")}/fetch`;
  const check = async (label, headers, wantStatus, wantCode) => {
    try {
      const res = await doFetch(endpoint, { method: "GET", redirect: "manual", headers });
      const code = res.headers.get("x-relay-error");
      try { await res.arrayBuffer(); } catch { /* drained */ }
      if (res.status === wantStatus && code === wantCode) say(`lock check (${label}): refused as it should be (HTTP ${res.status}, ${code})`);
      else fail(`lock check (${label}): expected HTTP ${wantStatus} ${wantCode}, got HTTP ${res.status} ${code ?? "(no relay error code)"}`);
    } catch { fail(`lock check (${label}): could not reach the relay`); }
  };
  await check("no token", { "X-Relay-Target": target }, 401, "unauthorized");
  await check("host not allowlisted", { "X-Relay-Token": env.SF_RELAY_TOKEN, "X-Relay-Target": "https://example.com/resorts/x/6day/mid" }, 400, "bad-target");
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  let slug = process.argv[2];
  const tier = process.argv[3] || "mid";
  if (!slug) {
    const { resorts } = JSON.parse(readFileSync(new URL("../../src/data/resorts.json", import.meta.url), "utf8"));
    slug = resorts.find((r) => r.slugs?.length)?.slugs[0];
  }
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(slug ?? "") || !["top", "mid", "bot"].includes(tier)) { console.error("bad slug or tier"); process.exit(2); }
  const { ok, lines } = await probe({ env: process.env, slug, tier });
  const text = [`Probe page: ${slug} / ${tier}`, ...lines].join("\n");
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### Relay probe\n\n```\n" + text.replace(PAID_NAME_RE, "paid site") + "\n```\n");
  if (!ok) { console.log("::error title=relay probe::the relay is not working or not locked; see the log"); process.exit(1); }
}
