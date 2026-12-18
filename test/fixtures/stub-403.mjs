// Preload for scrape-abort.test.js: every fetch is a 403, every sleep is instant.
globalThis.fetch = async () => ({ ok: false, status: 403, headers: { get: () => null }, text: async () => "" });
const real = globalThis.setTimeout;
globalThis.setTimeout = (fn, _ms, ...a) => real(fn, 0, ...a);
