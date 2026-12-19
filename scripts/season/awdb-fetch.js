/* AWDB (USDA SNOTEL) request with bounded backoff, for the daily season build.
 *
 * AWDB has answered the runner with HTTP 403 (2026-12-12, 12-16): the same kind of address refusal as
 * Snow-Forecast. A 403/429/5xx is asked again after a pause (30 s, then 90 s), three tries in all; any other answer
 * is final. Every refusal is logged as a workflow warning, never swallowed, and the LAST answer is returned so the
 * caller fails loudly as before. Nothing here changes the address, the headers or the pace of the requests.
 * The season build keeps the last good public/season.json when it fails (it only writes at the very end). */
import { fetchText, sleep } from "../archive/common.js";

export const AWDB_WAITS_MS = [30_000, 90_000];
const RETRYABLE = (s) => s === 403 || s === 429 || s >= 500;

export async function awdbFetch(url, io = {}) {
  const get = io.fetchText || fetchText;
  const nap = io.sleep || sleep;
  const log = io.log || console.log;
  let res, err;
  for (let i = 0; i <= AWDB_WAITS_MS.length; i++) {
    const more = i < AWDB_WAITS_MS.length;
    const tail = `for ${url.split("?")[0]}${more ? `; asking again in ${AWDB_WAITS_MS[i] / 1000} s` : "; giving up"}`;
    try {
      res = await get(url); err = null;
      if (!RETRYABLE(res.status)) return res;
      log(`::warning::AWDB answered HTTP ${res.status}${res.status === 403 ? " (this runner's address may be refused)" : ""} ${tail}`);
    } catch (e) {
      // fetchText has already tried 3 times; a connect timeout here is the same kind of refusal from the network.
      err = e; res = undefined;
      log(`::warning::AWDB request failed (${e.message}) ${tail}`);
    }
    if (more) await nap(AWDB_WAITS_MS[i]);
  }
  if (err) throw err;
  return res;
}
