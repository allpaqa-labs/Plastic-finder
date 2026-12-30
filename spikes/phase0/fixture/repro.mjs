import assert from "node:assert/strict";
import { clamp } from "./clamp.mjs";
const [n, expected] = process.argv.slice(2).map(Number);
assert.equal(clamp(n, 0, 10), expected);
