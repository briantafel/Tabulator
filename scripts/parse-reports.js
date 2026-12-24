/* ------------------------------------------------------------------ *
 * OnTheSnow first-hand reports, out of the page's Next.js payload.
 *
 * The site is Next.js and server-renders the whole reports list into a
 * <script id="__NEXT_DATA__"> JSON blob. That is a far better target than
 * the markup: no class names to chase when they restyle, and it carries
 * the three fields the rendered HTML makes hardest to get — the
 * reporter's name, a full ISO timestamp, and the photo URL.
 *
 * Shape, verified against a live Snowbird page on 2026-08-25:
 *   props.pageProps.resortReports = {
 *     pagination: { count, limit, page, orderBy, direction },
 *     reportsList: [{ uuid, title, image, largeImage, name, viewCount,
 *                     date, resortUuid, body, translated }]
 *   }
 *
 * `name` and `image` are BOTH nullable — anonymous and photo-less reports
 * are ordinary on the site, not an artefact of how we fetch. The card was
 * already built to degrade for both.
 * ------------------------------------------------------------------ */

/* 2026-10-28: OnTheSnow moved to the Next.js App Router. There is no
 * __NEXT_DATA__ blob any more; the same records now arrive in the React
 * Server Components stream — a series of
 *   self.__next_f.push([1, "<chunk>"])
 * scripts whose decoded chunks join into lines of `<hex id>:<json>`. Objects
 * point at each other with "$<hex id>" strings, so resortReports is
 *   21:{"pagination":"$22","reportsList":"$23"}
 * and has to be put back together before it reads like the old blob. The
 * record shape itself did not change.
 *
 * 2026-12-22: resortReports stopped being a row of its own and is now written
 * inline, deep inside the row of the React element that renders it. It is
 * searched for at any depth (findObject).
 *
 * Both forms are accepted, old first, so a rollback on their side cannot
 * break us either. */

const BLOB = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/;
const FLIGHT = /self\.__next_f\.push\(\[\d+,("(?:[^"\\]|\\.)*")\]\)/g;

/** The old Pages Router payload. Returns null when absent. */
export function nextData(html) {
  const m = BLOB.exec(String(html));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch (e) {
    throw new Error(`__NEXT_DATA__ is not valid JSON: ${e.message}`);
  }
}

/** Cut the decoded stream into its rows. Most rows are one line of JSON,
 *  `<hex id>:<json>\n`. A long string travels as its own TEXT row,
 *  `<hex id>:T<hex byte length>,<text>`, with no newline after it, so it has
 *  to be cut by length: splitting on newlines publishes the "$31" that points
 *  at it and swallows the row that follows. */
function splitRows(stream) {
  const buf = Buffer.from(stream, "utf8");
  const rows = new Map();
  let i = 0;
  while (i < buf.length) {
    const colon = buf.indexOf(":", i);
    const nl = buf.indexOf("\n", i);
    const id = colon === -1 ? "" : buf.toString("utf8", i, colon);
    if (!/^[0-9a-f]+$/.test(id) || (nl !== -1 && nl < colon)) {
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
    const head = /^T([0-9a-f]+),/.exec(buf.toString("latin1", colon + 1, colon + 20));
    if (head) {
      const from = colon + 1 + head[0].length;
      const to = from + parseInt(head[1], 16);
      if (to > buf.length) throw new Error(`RSC text row ${id} is cut short — the page arrived incomplete`);
      rows.set(id, new Text(buf.toString("utf8", from, to)));
      i = to;
      continue;
    }
    const end = nl === -1 ? buf.length : nl;
    try { rows.set(id, JSON.parse(buf.toString("utf8", colon + 1, end))); } catch { /* not a JSON row */ }
    i = end + 1;
  }
  return rows;
}

/** A TEXT row's content: used as it is, never read as a reference itself. */
class Text {
  constructor(value) { this.value = value; }
}

/** A "$<id>" pointing at something we did not get. Callers that need the value
 *  must throw: the pointer itself must never be published as data. */
export class Unresolved {
  constructor(ref) { this.ref = ref; }
}

/** The App Router payload: every row of the RSC stream, keyed by its hex id.
 *  Returns null when the page has no stream at all. */
export function flightRows(html) {
  let stream = "";
  let m;
  FLIGHT.lastIndex = 0;
  while ((m = FLIGHT.exec(String(html)))) stream += JSON.parse(m[1]);
  return stream ? splitRows(stream) : null;
}

/** Follow "$<id>" (and "$<id>:key:key") references back into real values.
 *  "$$…" is the stream's escape for a string that genuinely starts with "$". */
export function resolve(rows, v, depth = 0) {
  if (depth > 40) return v;
  if (v instanceof Text) return v.value;
  if (typeof v === "string") {
    if (v.startsWith("$$")) return v.slice(1);
    if (v === "$undefined") return null;
    const ref = /^\$([0-9a-f]+)((?::[^:\s]+)*)$/.exec(v);
    if (!ref) return v;
    let target = rows.get(ref[1]);
    for (const key of ref[2].split(":").slice(1)) {
      /* a React element travels as ["$", type, key, props] */
      if (Array.isArray(target) && target[0] === "$" && key === "props") target = target[3];
      else target = target?.[key];
    }
    return target === undefined ? new Unresolved(v) : resolve(rows, target, depth + 1);
  }
  if (Array.isArray(v)) return v.map((x) => resolve(rows, x, depth + 1));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(rows, x, depth + 1)]));
  }
  return v;
}

/** The first object anywhere in the stream that has all of `keys`, with its
 *  references followed. It may be a row of its own or (seen 2026-12-22) sit
 *  deep inside a row, as a prop of a React element. Null when there is none. */
export function findObject(rows, keys) {
  const search = (v, depth) => {
    if (!v || typeof v !== "object" || v instanceof Text || depth > 60) return null;
    if (!Array.isArray(v) && keys.every((k) => k in v)) return v;
    for (const x of Object.values(v)) {
      const hit = search(x, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  for (const v of rows.values()) {
    const hit = search(v, 0);
    if (hit) return resolve(rows, hit);
  }
  return null;
}

/** resortReports from whichever form the page is in. Throws loudly: a
 *  reports page we cannot read must never look like a resort with no
 *  reports. */
export function resortReports(html) {
  const data = nextData(html);
  if (data) return data?.props?.pageProps?.resortReports;
  const rows = flightRows(html);
  if (!rows) throw new Error("neither __NEXT_DATA__ nor an RSC stream — the page is not the one we think it is");
  return findObject(rows, ["reportsList"]);
}

const clean = (s) => (typeof s === "string" ? s.trim() : "");

/** One resort's reports, newest first, in Tabulator's own shape.
 *
 *  Anything without a body is dropped: a photo with no words is not a
 *  report, and the card has nothing to say. Anything without a usable date
 *  is dropped too — it could not be windowed, and an undateable report in
 *  a "last 7 days" section is a lie. */
export function parseReportsPage(html, { resortId } = {}) {
  const rr = resortReports(html);
  if (!rr || !Array.isArray(rr.reportsList)) {
    throw new Error("no resortReports.reportsList — wrong page, or the shape moved");
  }

  const out = [];
  for (const r of rr.reportsList) {
    for (const [field, v] of Object.entries(r ?? {})) {
      if (v instanceof Unresolved) throw new Error(`report ${field} points at ${v.ref}, which is not in the page — the shape moved`);
    }
    const body = clean(r.body) || clean(r.translated);
    const at = new Date(r.date);
    if (!body || Number.isNaN(+at)) continue;

    const rec = {
      id: r.uuid ? `ots-${r.uuid}` : `${resortId ?? "r"}-${at.toISOString().slice(0, 10)}`,
      at: at.toISOString(),
      text: body,
    };
    // Both optional on the source. Omit rather than carry null, so the
    // fixture says what it has instead of what it lacks.
    const name = clean(r.name);
    if (name) rec.author = name;
    const src = clean(r.image) || clean(r.largeImage);
    if (src) rec.photo = { src };
    out.push(rec);
  }

  out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  return { total: rr.pagination?.count ?? out.length, reports: out };
}
