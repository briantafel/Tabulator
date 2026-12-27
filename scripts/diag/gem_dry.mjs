// One-off dry run of om-gem-parts.js on 4 resorts: real requests, no secrets, no upload.
import { readFile } from "node:fs/promises";
import { run, FLAG } from "../archive/om-gem-parts.js";
const j = async (p) => JSON.parse(await readFile(p, "utf8"));
const ids = ["whistler", "palisades", "chamonix", "portillo"];
const resorts = (await j("src/data/resorts.json")).resorts.filter((r) => ids.includes(r.id));
console.log("resorts found:", resorts.map((r) => r.id).join(","));
const r = await run("out", { flags: { [FLAG]: "on" }, resorts, elevations: await j("src/data/sf-elevations.json"), hasMarker: () => false });
console.log(r.code, JSON.stringify(r.outputs));
