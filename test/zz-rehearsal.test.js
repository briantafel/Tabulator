import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { answer } from "../src/lib/rehearsal.js";

// Scratch branch only: one check that bad code can fail, and one that bad data can fail.
test("rehearsal: the code is right", () => assert.equal(answer(), 42));
test("rehearsal: the data is right", () => assert.ok(!readFileSync(new URL("../public/forecast.json", import.meta.url), "utf8").includes("REHEARSAL_BAD_DATA")));
