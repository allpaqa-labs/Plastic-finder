// Checks whether repro and control actually executed target code.
// Counts only functions triggered by the repro itself, excluding code run merely as a side effect of importing:
// - JavaScript: compares against a baseline run that only imports the same files, keeping functions whose call count increased.
//   Bundler/transpiler-synthesized helpers are excluded via source-map lookup.
// - Python: walks call stacks and ignores calls made while importing target modules.
// Because traces are generated inside the guest VM, this is not a hard boundary against intentionally adversarial code.
import { readFile } from "node:fs/promises";
import type { ExecResult, Language, Vm } from "../contracts.ts";

export interface Trace {
  /** Target files loaded (relative to `/work`). */
  loaded: string[];
  /** Target functions invoked by the repro: "<file>#<fn> (line <n>)" or "<file> (run as a script)". */
  called: string[];
  /** Export kinds of loaded files; used only when `called` is empty. */
  exports: Record<string, Record<string, "function" | "value">>;
}

const DIR = "/tmp/plastic-trace";
const guestCache = new Map<string, Promise<string>>();
const guest = (name: string) => {
  let cached = guestCache.get(name);
  if (!cached) {
    cached = readFile(new URL(`./guest/${name}`, import.meta.url), "utf8");
    guestCache.set(name, cached);
  }
  return cached;
};

/** Preloads guest tracer scripts into memory before running traces in parallel. */
export async function preloadTraceGuest(language: Language): Promise<void> {
  if (language !== "javascript" && language !== "python") return;
  const names = language === "javascript" ? ["hook.mjs", "baseline.mjs", "report.mjs"] : ["sitecustomize.py", "report.py"];
  await Promise.all(names.map(guest));
}

/** Executes an already-staged repro once with tracing enabled. Exit status is ignored; returns null if tracing fails. */
export async function traceRun(vm: Vm, language: Language, file: string, signal: AbortSignal, timeoutMs: number): Promise<Trace | null> {
  const names = language === "javascript" ? ["hook.mjs", "baseline.mjs", "report.mjs"] : ["sitecustomize.py", "report.py"];
  await vm.exec("rm", ["-rf", DIR], { signal });
  for (const name of names) await vm.writeFile(`${DIR}/${name}`, await guest(name));
  const options = { signal, timeoutMs };
  // Returns null if the target corrupted trace output or produced oversized/invalid JSON.
  const parse = <T>(r: ExecResult): T | null => {
    try {
      return r.code === 0 ? (JSON.parse(r.stdout) as T) : null;
    } catch {
      return null;
    }
  };

  if (language === "python") {
    const script = `PLASTIC_TRACE_OUT=${DIR}/out PYTHONPATH="${DIR}:$PYTHONPATH" exec python3 "$1"`;
    await vm.exec("sh", ["-c", script, "sh", file], options);
    await vm.exec("python3", [`${DIR}/report.py`, `${DIR}/out`, `${DIR}/report.json`], options);
    return parse<Trace>(await vm.exec("cat", [`${DIR}/report.json`], options));
  }
  const covered = (out: string, args: string[]) =>
    vm.exec("sh", ["-c", `NODE_V8_COVERAGE=${DIR}/${out} NODE_OPTIONS="$NODE_OPTIONS --import=${DIR}/hook.mjs" exec node "$@"`, "sh", ...args], {
      signal,
      timeoutMs: 2 * timeoutMs,
    });
  const start = performance.now();
  await covered("run", [file]);
  const elapsed = Math.min(Math.round(performance.now() - start), timeoutMs);
  const loaded = parse<string[]>(await vm.exec("node", [`${DIR}/report.mjs`, `${DIR}/run`], options));
  if (!loaded) return null;
  await covered("base", [`${DIR}/baseline.mjs`, `${DIR}/exports.json`, `${elapsed}`, JSON.stringify(loaded)]);
  const exports = parse<Trace["exports"]>(await vm.exec("cat", [`${DIR}/exports.json`], options));
  if (!exports) return null; // Without a baseline export map, we cannot prove any target code was called.
  const report = parse<Omit<Trace, "exports">>(await vm.exec("node", [`${DIR}/report.mjs`, `${DIR}/run`, `${DIR}/base`], options));
  return report && { ...report, exports };
}
