// Import-only baseline run for target files. Functions executed here are side effects of loading, not evidence of a repro call.
// Args: output JSON path, wait duration (ms), JSON array of target file paths to import.
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const [, , out, wait, files] = process.argv;
process.on("uncaughtException", () => {});
process.on("unhandledRejection", () => {});

const isPlain = (v) => [Object.prototype, null].includes(Object.getPrototypeOf(v));
const kind = (v) =>
  typeof v === "function" || (v && typeof v === "object" && isPlain(v) && Object.values(v).some((x) => typeof x === "function"))
    ? "function"
    : "value";
const exports = {};
for (const file of JSON.parse(files)) {
  try {
    const module = await import(pathToFileURL(`/work/${file}`).href);
    // CommonJS modules expose named properties on `default` as well.
    const all = { ...(module.default && typeof module.default === "object" ? module.default : {}), ...module };
    exports[file] = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, kind(v)]));
  } catch {} // The repro likely encounters the same error while importing.
  // Loading via `require` can emit a different transpiled shape; record import-time calls for that path too.
  try {
    createRequire(import.meta.url)(`/work/${file}`);
  } catch {}
}
// Wait as long as the repro ran so import-time timers/callbacks are captured in the baseline.
await new Promise((r) => setTimeout(r, Number(wait)));
writeFileSync(out, JSON.stringify(exports)); // Also acts as a completion sentinel for trace.ts.
process.exit();
