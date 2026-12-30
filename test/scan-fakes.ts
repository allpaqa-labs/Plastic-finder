// In-memory project sandbox, profiler, store, and model-inspection helpers for scan orchestration tests.
import { createHash } from "node:crypto";
import type {
  CollectProfile,
  ExecResult,
  JudgeRepro,
  ProjectSandbox,
  RunStore,
  ScanReport,
  Verdict,
  Vm,
} from "../src/contracts.ts";
import { costUsd } from "../src/model/deepseek.ts";
import type { ScriptedPrices } from "../src/model/scripted.ts";
import type { Message, ModelRequest } from "../src/model/types.ts";

/** DeepSeek pricing helper. Like production, `max` always estimates peak rate with no cache hits. */
export const deepseekPrices = (peak = true): ScriptedPrices => ({
  cost: (usage) => costUsd(usage, peak),
  max: (input, output) => costUsd({ cacheHitTokens: 0, cacheMissTokens: input, outputTokens: output }, true),
});

export const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const fail = (code: number, stderr = ""): ExecResult => ({ code, stdout: "", stderr, timedOut: false });

export const countLines = (text: string) => (text === "" ? 0 : text.replace(/\n$/, "").split("\n").length);
export const linesOf = (n: number, text = "const x = 1;") => Array.from({ length: n }, (_, i) => `${text} // ${i + 1}`).join("\n") + "\n";

export interface ExecCall {
  command: string;
  args: readonly string[];
}

/** In-memory Vm/ProjectSandbox double supporting `sed` line reads, `grep` search (with a synthetic node_modules entry to test exclusion), and scripted runner execution. */
export function fakeProject(contents: Record<string, string>, runner?: (code: string, signal?: AbortSignal) => Promise<ExecResult> | ExecResult) {
  const calls: ExecCall[] = [];
  const runners = { opened: 0, closed: 0 };
  const workspace: Vm = {
    async exec(command, args) {
      calls.push({ command, args });
      const at = args.indexOf("--");
      const target = args[at + 1]!;
      if (at < 0 || !target.startsWith(".") || args.length !== at + 2) return fail(2, "想定外の引数");
      if (command === "sed") {
        const [, from, to] = /^(\d+),(\d+)p$/.exec(args[2]!)!;
        const text = contents[target.slice(2)];
        if (text === undefined) return fail(2, "ファイルがない");
        const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        return ok(lines.slice(Number(from) - 1, Number(to)).join(""));
      }
      if (command === "grep") {
        const raw = args[args.indexOf("-e") + 1]!;
        const literal = args.some((a) => a.startsWith("-") && !a.startsWith("--") && a.includes("F"));
        const escaped = literal ? raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : raw;
        const pattern = new RegExp(escaped, args.includes("-i") ? "i" : "");
        const inc = args.find((a) => a.startsWith("--include="))?.slice("--include=".length);
        const incRe = inc ? new RegExp(`^${inc.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`) : undefined;
        const hits = Object.entries({ ...contents, "node_modules/x.js": "secret" }).flatMap(([path, text]) => {
          const name = `./${path}`;
          if (target !== "." && name !== target && !name.startsWith(`${target}/`)) return [];
          const base = path.includes("/") ? path.slice(path.lastIndexOf("/") + 1) : path;
          if (incRe && !incRe.test(base)) return [];
          return text.split("\n").flatMap((l, i) => (pattern.test(l) ? [`${name}\0${i + 1}:${l}\n`] : []));
        });
        return hits.length > 0 ? ok(hits.join("")) : fail(1);
      }
      return fail(127, "コマンドがない");
    },
    async writeFile() {
      throw new Error("workspace には書かない");
    },
    async close() {},
  };
  const project: ProjectSandbox = {
    files: Object.entries(contents).map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), lines: countLines(text), hash: createHash("sha256").update(text).digest("hex") })),
    excluded: [],
    setup: { languages: ["javascript"], ready: true, notes: [] },
    workspace,
    async newRunner(signal) {
      signal.throwIfAborted();
      runners.opened++;
      const written = new Map<string, string>();
      return {
        async exec(command, args, options) {
          calls.push({ command, args });
          return (await runner?.(written.get(args[0]!)!, options?.signal)) ?? ok("");
        },
        async writeFile(path, content) {
          written.set(path, content);
        },
        take: () => Promise.reject(new Error("コンパイルする言語は使わない")),
        put: () => Promise.reject(new Error("コンパイルする言語は使わない")),
        async close() {
          runners.closed++;
        },
      };
    },
    async close() {},
  };
  return { project, calls, runners };
}

export const fakeProfile: CollectProfile = async (project) => ({
  files: project.files.map((f) => ({
    path: f.path,
    lines: f.lines,
    complexity: /\.[jt]s$/.test(f.path) ? 5 : 0,
    importedBy: 0,
    hasTest: false,
    isTest: f.path.includes(".test."),
    signals: [],
  })),
});

export function fakeStore() {
  const events: Array<Record<string, unknown>> = [];
  const state = new Map<string, unknown>();
  const saved: { report: ScanReport | undefined } = { report: undefined };
  const store: RunStore = {
    createRun() {},
    appendEvent: (_, event) => void events.push(structuredClone(event) as Record<string, unknown>),
    saveState: (_, key, value) => void state.set(key, structuredClone(value)),
    loadState: <T>(_: string, key: string) => state.get(key) as T | undefined,
    saveProgress() {},
    finishInterrupted() {},
    finishRun: (_, report) => void (saved.report = structuredClone(report)),
    loadReport: () => structuredClone(saved.report),
    updateReport: (_, change) => structuredClone((saved.report = change(structuredClone(saved.report!)))),
    listRuns: () => [],
    close() {},
  };
  return { store, events, state, saved };
}

export const verdict = (status: Verdict["status"], reason = "判定の理由"): Verdict => ({
  status,
  reason,
  runs: [{ kind: "failure", result: { code: 1, stdout: "", stderr: "BUG_C1", timedOut: false } }],
});
export const judgeWith = (...statuses: Verdict["status"][]) => {
  const seen: string[] = [];
  const judge: JudgeRepro = async (_, repro) => {
    seen.push(repro.code);
    return verdict(statuses[Math.min(seen.length, statuses.length) - 1]!);
  };
  return { judge, seen };
};

export type Role = "chief" | "mapper" | "hunter" | "verifier";
export const roleOf = (r: ModelRequest) => /^あなたは (\w+)/.exec(r.messages[0]!.content)![1] as Role;
export const turnOf = (r: ModelRequest) => r.messages.filter((m) => m.role === "assistant").length;
export const taskOf = (r: ModelRequest) => r.messages[1]!.content;
export const toolTexts = (r: ModelRequest) => r.messages.filter((m) => m.role === "tool").map((m) => m.content);
/** Tool result strings returned immediately after the most recent assistant message. */
export function lastResults(r: ModelRequest): string[] {
  const at = r.messages.findLastIndex((m: Message) => m.role === "assistant");
  return r.messages.slice(at + 1).filter((m) => m.role === "tool").map((m) => m.content);
}
/** Extract assigned file paths from a hunter's task prompt. */
export const assigned = (r: ModelRequest) =>
  [...taskOf(r).split("# 担当ファイル")[1]!.split("</target-data")[0]!.matchAll(/^(\S+) \(\d+行\)$/gm)].map((m) => m[1]!);
