import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { runnerNotes } from "../src/agents/common.ts";
import { ReadLog } from "../src/agents/coverage.ts";
import { dispatchHunter } from "../src/agents/hunter.ts";
import { renderProfile, riskScore } from "../src/agents/profile.ts";
import { ScanState } from "../src/agents/state.ts";
import { verifierSpec } from "../src/agents/verifier.ts";
import { ProjectFiles, workspaceTools } from "../src/agents/workspace.ts";
import { extractOutline, formatOutline } from "../src/analysis/outline.ts";
import { parseClippyJson, parseGoVetOutput, parseOxlintUnix, parseRuffJsonLines, runStaticTriage, summarizeLint, TRIAGE_TIMEOUT_MS } from "../src/analysis/triage.ts";
import { loadConfig, resolveConnection } from "../src/cli/connection.ts";
import { type CliContext, UsageError } from "../src/cli/context.ts";
import { Credentials } from "../src/cli/credentials.ts";
import type { ExecResult, Repro, RunnerVm } from "../src/contracts.ts";
import { Coordinator } from "../src/engine/coordinator.ts";
import { compactMessages, runAgent } from "../src/engine/agent.ts";
import { Budget } from "../src/engine/budget.ts";
import { defineTool, runToolCall } from "../src/engine/tools.ts";
import { countTokens } from "../src/engine/tokenizer.ts";
import { cannotRunCandidate, fileLanguage } from "../src/languages/index.ts";
import { isWasmComponent, parsePackages } from "../src/languages/rust.ts";
import { AiSdkClient } from "../src/model/ai-sdk.ts";
import { ScriptedModel } from "../src/model/scripted.ts";
import { type Message, ModelError } from "../src/model/types.ts";
import { RunnerPool, Slots } from "../src/sandbox/index.ts";
import { restoreTarget } from "../src/sandbox/machines.ts";
import { cratePrefix, nativeCacheKeys, planNativeCacheEviction, warmCrate, wasmUnrunnablePaths } from "../src/sandbox/native.ts";
import { startVerify } from "../src/verify-run.ts";
import { judgeRepro } from "../src/verify/index.ts";
import type { Trace } from "../src/verify/trace.ts";
import { advance, beginScan, traceLines } from "../src/ui/live.ts";
import { createState, press, resumeScan, type State } from "../src/ui/results.ts";
import { viewOf } from "../src/ui/run.ts";
import { createLook } from "../src/ui/screen.ts";
import { runScan } from "../src/scan.ts";
import { openStore } from "../src/store/index.ts";
import { fakeProfile, fakeProject, fakeStore, judgeWith, linesOf, roleOf } from "./scan-fakes.ts";

const never = new AbortController().signal;

test("list_files は dir だけでなく path エイリアスも受け付ける", async () => {
  const { project } = fakeProject({ "src/a.ts": "export const a = 1;\n", "docs/readme.md": "# hi\n" });
  const tools = new Map(workspaceTools(project, new ProjectFiles(project.files), []).map((t) => [t.spec.name, t]));
  const res = await runToolCall(tools, { id: "1", name: "list_files", arguments: JSON.stringify({ path: "src" }) }, { agentId: "a", signal: never });
  assert.equal(res.ok, true, res.content);
  assert.match(res.content, /src\/a\.ts/);
  assert.doesNotMatch(res.content, /readme\.md/);
});

test("file_outline は tree-sitter AST で TS/JS/Python/Rust/Go のシンボルと行範囲を抽出し、読了行に数えない", async () => {
  const tsCode = [
    "export interface Config { port: number; }",
    "export class Server {",
    "  start(host: string) {",
    "    return host;",
    "  }",
    "}",
    "export const helper = (x: number) => x + 1;",
  ].join("\n") + "\n";
  const pyCode = "class Order:\n    def total(self):\n        return 0\n\ndef parse_line(s):\n    return s.strip()\n";
  const rsCode = "pub struct Session { id: u64 }\nimpl Session {\n    pub fn open(&self) -> bool { true }\n}\npub fn run() {}\n";
  const goCode = "package app\ntype Store struct { n int }\nfunc (s *Store) Get() int { return s.n }\nfunc Init() {}\n";

  for (const [path, code, expected] of [
    ["src/server.ts", tsCode, [/interface.*Config/, /class.*Server/, /method.*start/, /fn.*helper/]],
    ["app/order.py", pyCode, [/class.*Order/, /method.*total/, /def.*parse_line/]],
    ["core/src/session.rs", rsCode, [/struct.*Session/, /impl.*Session/, /method.*open/, /fn.*run/]],
    ["pkg/store.go", goCode, [/type.*Store/, /method.*Get/, /func.*Init/]],
  ] as const) {
    const entries = await extractOutline(path, code);
    const formatted = formatOutline(entries);
    for (const re of expected) assert.match(formatted, re, `${path}:\n${formatted}`);
  }

  const { project } = fakeProject({ "src/server.ts": tsCode });
  const reads = new ReadLog();
  const tools = new Map(workspaceTools(project, new ProjectFiles(project.files), [reads]).map((t) => [t.spec.name, t]));
  const res = await runToolCall(tools, { id: "1", name: "file_outline", arguments: JSON.stringify({ path: "src/server.ts" }) }, { agentId: "a", signal: never });
  assert.equal(res.ok, true, res.content);
  assert.match(res.content, /Server/);
  assert.equal(reads.readLines(project.files[0]!), 0, "file_outline は読了行に数えない");
});

test("plan_submit は一致しないワイルドカード除外を無視して計画を受け付け、短い除外理由(docs)も許す", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(10), "docs/a.md": "# doc\n" });
  const profile = await fakeProfile(project, never);
  const state = new ScanState({
    project,
    profile,
    model: new ScriptedModel(() => ({ text: "" })),
    judge: judgeWith("confirmed").judge,
    budget: new Budget(1),
    save: () => {},
    progress: () => {},
  });
  const units = state.submitPlan({
    units: [{ title: "core", files: ["src/a.ts"], lens: "bugs", riskWeight: 5, reason: "main" }],
    exclusions: [
      { path: "docs/", reason: "docs" },
      { path: "*.pyc", reason: "compiled" },
    ],
    rationale: "ok",
  });
  assert.equal(units.length, 1);
  assert.deepEqual(state.lastIgnoredExclusions, ["*.pyc"]);
});

test("実行不能な言語の候補は verifier を起動せず即座に open (could_not_run) で確定できる", async () => {
  const { project } = fakeProject({ "core/src/session.rs": "fn main() {}\n", "scripts/util.js": "export const x = 1;\n" });
  project.setup.languages = ["javascript"];
  assert.equal(fileLanguage("core/src/session.rs"), "rust");
  assert.ok(cannotRunCandidate("core/src/session.rs", project.setup));
  assert.equal(cannotRunCandidate("scripts/util.js", project.setup), undefined);

  const profile = await fakeProfile(project, never);
  const state = new ScanState({
    project,
    profile,
    model: new ScriptedModel(() => ({ text: "" })),
    judge: judgeWith("confirmed").judge,
    budget: new Budget(1),
    save: () => {},
    progress: () => {},
  });
  state.submitPlan({
    units: [{ title: "all", files: ["core/src/session.rs", "scripts/util.js"], lens: "bugs", riskWeight: 5, reason: "all" }],
    exclusions: [],
    rationale: "ok",
  });
  const rustId = state.addCandidate({
    unitId: "u1",
    title: "rust bug",
    severity: "high",
    category: "Logic",
    file: "core/src/session.rs",
    startLine: 1,
    endLine: 1,
    description: "Some rust bug description that is long enough",
  });
  const rustCand = state.candidate(rustId);
  assert.equal(state.verifiable(rustCand), false);
  const settled = state.settleUnrunnable([rustCand]);
  assert.equal(settled.length, 1);
  assert.equal(rustCand.finding?.verdict.status, "open");
  assert.equal(rustCand.finding?.openReason, "could_not_run");
});

test("countTokens と compactMessages が古い read_file を安全に圧縮し、直近履歴を保持する", () => {
  assert.ok(countTokens("function hello(name) { return 'hi ' + name; }") > 5);
  // Uses sampling to stay fast even above 200k characters
  const huge = "const x = 12345;\n".repeat(15_000);
  const est = countTokens(huge);
  assert.ok(est > 40_000 && est < 200_000, String(est));

  const bigBody = `${"1\tconst a = 1;\n".repeat(1_500)}\nsrc/big.ts の1-1500行 (全1500行)。`;
  const bigExec = `終了コード 1\n${"line\n".repeat(600)}tail-marker`;
  const oldReasoning = "thinking ".repeat(1_000);
  const recentReasoning = "recent thinking";
  const messages: Message[] = [
    { role: "system", content: "sys" },
    { role: "user", content: "task" },
    { role: "assistant", content: "", reasoning: oldReasoning, toolCalls: [{ id: "c1", name: "read_file", arguments: '{"path":"src/big.ts"}' }] },
    { role: "tool", toolCallId: "c1", content: bigBody },
    { role: "assistant", content: "", toolCalls: [{ id: "c1b", name: "runner_exec", arguments: '{"language":"rust"}' }] },
    { role: "tool", toolCallId: "c1b", content: bigExec },
    { role: "assistant", content: "", reasoning: recentReasoning, toolCalls: [{ id: "c2", name: "read_file", arguments: '{"path":"src/recent.ts"}' }] },
    { role: "tool", toolCallId: "c2", content: bigBody },
  ];
  const res = compactMessages(messages, 2, 10_000);
  assert.equal(res.compacted, 3);
  assert.ok(res.savedChars > 15_000 + oldReasoning.length);
  assert.equal((messages[2] as Extract<Message, { role: "assistant" }>).reasoning, undefined, "古い reasoning は削除する");
  assert.match(messages[3]!.content, /^\[省略済み: read_file/);
  assert.match(messages[3]!.content, /\nsrc\/big\.ts の1-1500行/);
  assert.match(messages[5]!.content, /^\[省略済み: runner_exec/);
  assert.match(messages[5]!.content, /\ntail-marker$/);
  assert.equal((messages[6] as Extract<Message, { role: "assistant" }>).reasoning, recentReasoning, "直近の reasoning は保持する");
  assert.equal(messages[7]!.content, bigBody, "直近メッセージは圧縮しない");
});

test("runAgent は動的 effort と roleModels を使い分ける", async () => {
  const mainModel = new ScriptedModel(() => ({ text: "", calls: [{ name: "done", input: { out: "main" } }] }));
  let chiefTurn = 0;
  const chiefModel = new ScriptedModel(() =>
    chiefTurn++ === 0
      ? { text: "", calls: [{ name: "ping", input: {} }] }
      : { text: "", calls: [{ name: "done", input: { out: "chief" } }] },
  );
  const outcome = await runAgent(
    {
      id: "chief",
      role: "chief",
      subject: "",
      system: "sys",
      task: "task",
      budget: new Budget(1),
      intensity: ({ turns }) => (turns === 1 ? "high" : "medium"),
      tools: [
        defineTool({ name: "ping", description: "ping", input: z.object({}), execute: () => "pong" }),
        defineTool({ name: "done", description: "done", input: z.object({ out: z.string() }), finishes: true, execute: ({ out }) => out }),
      ],
    },
    { model: mainModel, roleModels: { chief: chiefModel } },
    never,
  );
  assert.equal(outcome.status, "finished");
  assert.equal(outcome.report, "chief");
  assert.equal(mainModel.requests.length, 0);
  assert.deepEqual(
    chiefModel.requests.map((r) => r.intensity),
    ["high", "medium"],
  );
});

test("judgeRepro は Stage 2/3 の VM を並列実行し、隔離と結果順を維持する", async () => {
  const EXPECTED = "clamp returned 11, expected 10";
  const repro: Repro = {
    language: "javascript",
    code: `import { clamp } from "/work/src/clamp.mjs";\nif (clamp(11) !== 10) { console.error("${EXPECTED}"); process.exit(1); }`,
    control: `import { clamp } from "/work/src/clamp.mjs";\nif (clamp(5) !== 5) process.exit(1);`,
    expectedOutput: EXPECTED,
  };
  const usual: Trace = { loaded: ["src/clamp.mjs"], called: ["src/clamp.mjs#clamp (1行目)"], exports: {} };
  let active = 0;
  let peak = 0;
  let started = 0;
  let closed = 0;
  const newRunner = async (signal: AbortSignal): Promise<RunnerVm> => {
    signal.throwIfAborted();
    started++;
    active++;
    peak = Math.max(peak, active);
    return {
      async exec(command, args): Promise<ExecResult> {
        await sleep(15);
        if (command === "sh" || command === "rm") return { code: 1, stdout: "", stderr: `${EXPECTED}\n`, timedOut: false };
        if (command === "cat") return { code: 0, stdout: JSON.stringify(usual.exports), stderr: "", timedOut: false };
        if (args.some((a) => a.includes("/report."))) {
          const first = command === "node" && args.length === 2;
          return { code: 0, stdout: JSON.stringify(first ? [] : usual), stderr: "", timedOut: false };
        }
        const script = args.find((a) => a.startsWith("/repro/")) ?? "";
        return script.includes("control")
          ? { code: 0, stdout: "", stderr: "", timedOut: false }
          : { code: 1, stdout: "", stderr: `${EXPECTED}\n`, timedOut: false };
      },
      async writeFile() {},
      take: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      async close() {
        active--;
        closed++;
      },
    };
  };
  const verdict = await judgeRepro({ newRunner }, repro, never);
  assert.equal(verdict.status, "confirmed", verdict.reason);
  assert.equal(started, 6);
  assert.equal(closed, 6);
  assert.ok(peak >= 3, `並列実行されていない: peak=${peak}`);
  assert.deepEqual(verdict.runs.map((r) => r.kind), ["failure", "failure", "failure", "control"]);
});

test("RunnerPool と Slots.tryAcquire が先行起動VMを即座に払い出し、close で全VMを破棄する", async () => {
  const slots = new Slots(1000, 2, 2);
  let created = 0;
  let destroyed = 0;
  const pool = new RunnerPool<string, { id: number; release: () => void }>(
    1,
    (_key, signal) => {
      const release = slots.tryAcquire(500, 1, 1);
      if (!release) return undefined;
      return (async () => {
        await sleep(5);
        signal.throwIfAborted();
        return { id: ++created, release };
      })();
    },
    async (vm) => {
      destroyed++;
      vm.release();
    },
  );
  pool.warm("js");
  await sleep(25);
  const vm = pool.take("js");
  assert.ok(vm && vm.id === 1);
  // After returning and re-warming, close() must still destroy the pooled VM
  vm.release();
  pool.warm("js");
  await sleep(25);
  await pool.close();
  assert.equal(destroyed, 1);
});

test("静的解析パーサ(Oxlint / Ruff / go vet / Clippy)と riskScore への反映", () => {
  const known = new Set(["src/a.ts", "app/b.py", "pkg/c.go", "core/src/d.rs"]);
  const ox = parseOxlintUnix(
    "src/a.ts:4:5: Checking equality with NaN [always] false [Warning/eslint(use-isnan)]\nnode_modules/x.js:1:1: other [Warning/eslint(no-debugger)]\n\n2 problems\n",
    known,
  );
  assert.deepEqual(ox, [{ path: "src/a.ts", line: 4, tool: "oxlint", rule: "eslint(use-isnan)", message: "Checking equality with NaN [always] false" }]);
  const ruffLine = JSON.stringify({ filename: "/work/app/b.py", code: "F821", message: "Undefined name `y`", location: { row: 2, column: 1 } });
  // The output cap can drop the middle of the output, cutting lines in half.
  const rf = parseRuffJsonLines(`${ruffLine}\n${ruffLine.slice(0, 40)}\n... dropped ...\n${ruffLine.slice(40)}\n`, known);
  assert.deepEqual(rf, [{ path: "app/b.py", line: 2, tool: "ruff", rule: "F821", message: "Undefined name `y`" }]);
  const gv = parseGoVetOutput("pkg/c.go:12:5: unreachable code\n", known);
  const cl = parseClippyJson(
    `${JSON.stringify({ reason: "compiler-message", message: { level: "warning", code: { code: "clippy::unwrap_used" }, message: "used unwrap", spans: [{ file_name: "core/src/d.rs", line_start: 9, is_primary: true }] } })}\n`,
    known,
  );
  const summary = summarizeLint([...ox, ...rf, ...gv, ...cl]);
  assert.equal(summary.size, 4);
  const base = { path: "src/a.ts", lines: 50, complexity: 5, importedBy: 1, hasTest: true, isTest: false, signals: [] };
  assert.ok(riskScore({ ...base, lintCount: 3 }) > riskScore({ ...base }));
  const rendered = renderProfile([{ ...base, signals: [], lintCount: 3 }], { dir: "", sort: "risk", offset: 0, limit: 10 });
  assert.match(rendered, /lint:3/);
});

test("plastic.config.json の roles 設定を読み込める", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-roles-"));
  try {
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: {
          mapper: { model: "deepseek-flash" },
          chief: { model: "deepseek-flash" },
        },
      }),
    );
    const cfg = loadConfig({}, dir);
    assert.equal(cfg.roles?.mapper?.model, "deepseek-flash");
    assert.equal(cfg.roles?.chief?.model, "deepseek-flash");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("roles の別ホストでAPIキーや料金が未設定なら明示エラーにする", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-role-err-"));
  const makeContext = (env: Record<string, string | undefined>): CliContext => ({
    deps: { projectRoot: dir, cwd: dir, env } as CliContext["deps"],
    options: {},
    credentials: new Credentials({ XDG_DATA_HOME: dir, HOME: dir, ...env }),
    home: dir,
    dbPath: join(dir, "plastic.db"),
    redact: (v) => v,
    say: () => {},
    note: () => {},
  });
  try {
    // Missing API key for a secondary host must fail explicitly instead of falling back to the main model.
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: {
          hunter: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-mini", prices: { cacheHit: 0.075, cacheMiss: 0.75, output: 4.5 } },
        },
      }),
    );
    assert.throws(
      () => resolveConnection(makeContext({ DEEPSEEK_API_KEY: "sk-deepseek-test-12345" })),
      (err: unknown) => err instanceof UsageError && /roles\.hunter/.test(err.message) && /api\.openai\.com/.test(err.message),
    );

    // Missing prices for a non-default role model/host must also fail explicitly.
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: {
          hunter: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-mini" },
        },
      }),
    );
    assert.throws(
      () => resolveConnection(makeContext({ DEEPSEEK_API_KEY: "sk-deepseek-test-12345", OPENAI_API_KEY: "sk-openai-test-12345" })),
      (err: unknown) => err instanceof UsageError && /roles\.hunter\.prices/.test(err.message),
    );

    // Succeeds when both key and prices are provided.
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: {
          hunter: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-mini", prices: { cacheHit: 0.075, cacheMiss: 0.75, output: 4.5 } },
        },
      }),
    );
    const conn = resolveConnection(makeContext({ DEEPSEEK_API_KEY: "sk-deepseek-test-12345", OPENAI_API_KEY: "sk-openai-test-12345" }));
    assert.equal(conn.roleModels?.hunter?.apiKey, "sk-openai-test-12345");
    assert.equal(conn.roleModels?.hunter?.model, "gpt-5.4-mini");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AiSdkClient.ping は HTTP 400(ZDRポリシー等)を即座に失敗させ、一時的な 429 では開始を妨げない", async (t) => {
  let mode: "ok" | "zdr400" | "rate429" = "ok";
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "application/json");
    if (mode === "zdr400") {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { message: "No audited ZDR providers are available" } }));
      return;
    }
    if (mode === "rate429") {
      res.statusCode = 429;
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
      return;
    }
    res.end(
      JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        created: 1735500000,
        model: "deepseek-flash",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const client = new AiSdkClient({
    provider: "openai-compatible",
    apiKey: "test-key",
    model: "deepseek-flash",
    baseUrl,
    prices: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
  });

  mode = "ok";
  await client.ping(never);

  mode = "zdr400";
  await assert.rejects(() => client.ping(never), (e: unknown) => e instanceof ModelError && !e.retryable && /HTTP 400/.test(e.message));

  mode = "rate429";
  await client.ping(never);
});

test("isWasmComponent は cargo-component クレートを見分けて除外できる", () => {
  const pkgs = parsePackages(
    JSON.stringify({
      packages: [
        { name: "app-core", manifest_path: "/work/core/Cargo.toml", targets: [], metadata: null },
        {
          name: "apply_patch",
          manifest_path: "/work/std_modules/apply_patch/Cargo.toml",
          targets: [],
          metadata: { component: { package: "demo:apply-patch" } },
        },
      ],
    }),
  );
  assert.equal(isWasmComponent(pkgs[0]!), false);
  assert.equal(isWasmComponent(pkgs[1]!), true);
});

test("高速なツール終了後に Thinking へ戻っても Thinking を並べず実際のツール動作とファイル名末尾を表示する", () => {
  const report = {
    runId: "r1",
    target: "/t/app",
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:00:10Z",
    complete: false,
    summary: "",
    overview: "",
    plan: null,
    units: [],
    findings: [],
    coverage: [],
    excluded: [],
    setup: { languages: ["rust" as const], ready: true, notes: [] },
    cost: { limitUsd: 1, spentUsd: 0 },
    models: [],
  };
  const baseRun = viewOf("r1", report, "/runs/r1/report.md");
  const { live, run } = advance(beginScan("/t/app", 1), baseRun, [
    { type: "ready" },
    { type: "agent_started", agent: { id: "a1", role: "hunter", subject: "u1" } },
    { type: "activity", id: "a1", text: "Reading core/src/sandbox/linux/landlock.rs:140-300" },
    { type: "activity", id: "a1", text: "Thinking" },
  ]);
  const lines = traceLines(createLook({ NO_COLOR: "1" }), run, live, 46).join("\n");
  assert.doesNotMatch(lines, /Thinking/);
  assert.match(lines, /Reading .*landlock\.rs:140-300/);
});

test("停止したセッションを runScan(resumeFrom) で再開すると、完了済み単位・候補を保持したまま残りのみ調査して完了する", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(20), "src/b.ts": linesOf(20) });
  const { store } = fakeStore();
  const prior = {
    runId: "r-resume-1",
    target: "/t/app",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:05:00.000Z",
    complete: false,
    summary: "Stopped by user",
    overview: "Prior overview text",
    plan: {
      units: [
        { id: "u1", title: "unit a", files: ["src/a.ts"], lens: "bugs", riskWeight: 5, reason: "a" },
        { id: "u2", title: "unit b", files: ["src/b.ts"], lens: "bugs", riskWeight: 5, reason: "b" },
      ],
      exclusions: [],
      rationale: "split by file",
    },
    units: [
      { unit: { id: "u1", title: "unit a", files: ["src/a.ts"], lens: "bugs", riskWeight: 5, reason: "a" }, status: "done" as const, note: "done a" },
      { unit: { id: "u2", title: "unit b", files: ["src/b.ts"], lens: "bugs", riskWeight: 5, reason: "b" }, status: "incomplete" as const, note: "stopped early" },
    ],
    findings: [
      {
        candidate: { id: "c1", unitId: "u1", title: "bug in a", severity: "high" as const, category: "Logic", file: "src/a.ts", startLine: 1, endLine: 2, description: "desc" },
        evidence: null,
        verdict: { status: "confirmed" as const, reason: "confirmed earlier", runs: [] },
        settled: true,
      },
    ],
    coverage: [
      { path: "src/a.ts", lines: 20, readLines: 20 },
      { path: "src/b.ts", lines: 20, readLines: 0 },
    ],
    excluded: [],
    setup: { languages: ["javascript" as const], ready: true, notes: [] },
    cost: { limitUsd: 1, spentUsd: 0.2 },
    models: ["prev-model"],
  };

  let chiefTurn = 0;
  let hunterTurn = 0;
  const dispatchedUnits: string[] = [];
  const model = new ScriptedModel((req) => {
    const role = roleOf(req);
    if (role === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 2) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "resumed and completed" } }] };
    }
    // Only u2 should be dispatched to a hunter
    hunterTurn++;
    if (hunterTurn === 1) {
      const m = /作業単位 (u\d+)/.exec(req.messages[1]!.content);
      if (m) dispatchedUnits.push(m[1]!);
      return { text: "", calls: [{ name: "read_file", input: { path: "src/b.ts" } }] };
    }
    return { text: "", calls: [{ name: "agent_finish", input: { report: "u2 clean" } }] };
  });

  const report = await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store },
    { runId: prior.runId, target: prior.target, budgetUsd: 1, maxParallel: 2, signal: never, resumeFrom: prior },
  );

  assert.equal(report.complete, true, report.summary);
  assert.deepEqual(dispatchedUnits, ["u2"], "完了済みの u1 は再実行せず u2 だけ実行する");
  assert.equal(report.overview, "Prior overview text");
  assert.equal(report.startedAt, prior.startedAt);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0]!.verdict.status, "confirmed");
  assert.ok(report.cost.spentUsd >= prior.cost.spentUsd);
  assert.ok(report.models.includes("prev-model"));
});

test("RunStore.reopenRun は停止した実行を再開可能にし、TUI の /resume が一時停止中・停止済みセッションの両方を再開できる", () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-reopen-"));
  try {
    const store = openStore(join(dir, "plastic.db"));
    store.createRun({ id: "r1", target: "/t/app", startedAt: "2026-01-01T00:00:00Z", limitUsd: 1 });
    const baseReport = {
      runId: "r1",
      target: "/t/app",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:01:00Z",
      complete: false,
      summary: "stopped",
      overview: "",
      plan: null,
      units: [{ unit: { id: "u1", title: "unit 1", files: ["a.ts"], lens: "l", riskWeight: 5, reason: "r" }, status: "incomplete" as const, note: "" }],
      findings: [],
      coverage: [],
      excluded: [],
      setup: { languages: ["javascript" as const], ready: true, notes: [] },
      cost: { limitUsd: 1, spentUsd: 0.2 },
      models: [],
    };
    store.finishRun("r1", baseReport);
    assert.ok(store.listRuns()[0]!.finishedAt !== null);
    store.reopenRun?.("r1", 1.2);
    assert.equal(store.listRuns()[0]!.finishedAt, null);
    store.close();

    // TUI /resume: opens the budget chooser for a stopped run and resumes immediately when given an amount
    const source = {
      runs: () => [{ id: "r1", target: "/t/app", startedAt: baseReport.startedAt, finishedAt: baseReport.finishedAt }],
      load: () => baseReport,
      reportPath: () => "/runs/r1/report.md",
      openReport: () => "/runs/r1/report.html",
      unverified: () => [],
      verify: () => { throw new Error("unused"); },
      scan: () => { throw new Error("unused"); },
      resume: () => { throw new Error("unused"); },
      folder: "/t/app",
      connection: "model",
      resolveFolder: (p: string) => p,
      consent: () => undefined,
      agree: () => {},
    };
    const opened = createState(source, { NO_COLOR: "1" }, "r1");
    // Without explicit budget, /resume starts immediately using the default budget (unlimited)
    const resumedDefault = resumeScan(opened);
    assert.equal(resumedDefault.live?.kind, "scan");
    assert.equal(resumedDefault.live?.limitUsd, Infinity);
    const started = resumeScan(opened, 1);
    assert.equal(started.live?.kind, "scan");
    assert.equal(started.live?.kind === "scan" ? started.live.resumeRunId : undefined, "r1");
    // Typing /resume during a live pause (/stop) resumes with order={addUsd:0}
    const paused: State = { ...started, live: { ...started.live!, paused: { units: 1, candidates: 0, row: 0, addUsd: 0, asked: "held" as const } } };
    let cur: State = paused;
    for (const ch of "/resume\r") cur = press(cur, ch)!;
    assert.equal(cur.live?.kind, "scan");
    assert.equal(cur.live?.kind === "scan" ? cur.live.paused : "x", undefined);
    assert.deepEqual(cur.live?.kind === "scan" ? cur.live.order : undefined, { addUsd: 0 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runnerNotes は Rust/Go で python VM にツールチェーンがないことを明記する", () => {
  const notes = runnerNotes({ languages: ["javascript", "python", "rust"], ready: true, notes: [] });
  assert.match(notes, /python や javascript のVMには cargo/);
  assert.match(notes, /\/work にはそのまま存在/);
});

test("list_files は除外フォルダの中身・近いファイル・親配下のフォルダを案内し、search は include の分割例を示す", async () => {
  const { project } = fakeProject({
    "core/src/constants.rs": "pub const X: usize = 1;\n",
    "core/wit/engine.wit": "package test;\n",
  });
  const withExcluded = {
    ...project,
    excluded: [{ path: "core/embedded_wasm/tool.wasm", reason: "binary" as const }],
  };
  const tools = new Map(workspaceTools(withExcluded, new ProjectFiles(withExcluded.files), []).map((t) => [t.spec.name, t]));
  // Folders containing only excluded files return a helpful /work listing and exclusion reason instead of an error
  const ex = await runToolCall(tools, { id: "1", name: "list_files", arguments: JSON.stringify({ dir: "core/embedded_wasm" }) }, { agentId: "a", signal: never });
  assert.equal(ex.ok, true, ex.content);
  assert.match(ex.content, /core\/embedded_wasm\/tool\.wasm/);
  assert.match(ex.content, /\/work/);
  // Missing paths suggest nearby filenames and existing sibling directories
  const missing = await runToolCall(tools, { id: "2", name: "list_files", arguments: JSON.stringify({ dir: "core/src/constants" }) }, { agentId: "a", signal: never });
  assert.equal(missing.ok, false);
  assert.match(missing.content, /core\/src\/constants\.rs/);
  const missingDir = await runToolCall(tools, { id: "3", name: "list_files", arguments: JSON.stringify({ dir: "core/testdata" }) }, { agentId: "a", signal: never });
  assert.equal(missingDir.ok, false);
  assert.match(missingDir.content, /core\/src/);
  assert.match(missingDir.content, /core\/wit/);
  // When search's `include` mixes in a directory path, show how to split into path/include
  const badInc = await runToolCall(tools, { id: "4", name: "search", arguments: JSON.stringify({ pattern: "X", include: "core/src/*.rs" }) }, { agentId: "a", signal: never });
  assert.equal(badInc.ok, false);
  assert.match(badInc.content, /path="core\/src", include="\*\.rs"/);
});

test("途中停止したユニットの既読範囲と停止理由が再開後の hunter へ引き継がれ、agent ID も衝突しない", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-resume-reads-"));
  try {
    const store = openStore(join(dir, "plastic.db"));
    const srcA = Array.from({ length: 40 }, (_, i) => `export const a${i} = ${i};`).join("\n") + "\n";
    const { project } = fakeProject({ "src/a.ts": srcA });
    const runId = "run-resume-reads";
    store.createRun({ id: runId, target: "/t/app", startedAt: "2026-01-01T00:00:00Z", limitUsd: 1 });

    // Verify ReadLog serialize/load round-trip
    const log = new ReadLog();
    log.add("src/a.ts", 1, 20);
    const saved = log.serialize();
    const restoredLog = new ReadLog();
    restoredLog.load(saved);
    assert.equal(restoredLog.includes("src/a.ts", 1, 20), true);
    assert.equal(restoredLog.includes("src/a.ts", 21, 25), false);

    // Simulate a stopped run that already reached agent-12 and read lines 1-20 of u1
    store.appendEvent(runId, { type: "agent_started", agentId: "agent-12", role: "hunter", subject: "u1" });
    store.saveState(runId, "unit_progress", {
      u1: { received: saved, stopped: { status: "stopped", report: "Stopped halfway" } },
    });
    assert.equal(store.nextAgentSeq?.(runId), 13);

    const prior = {
      runId,
      target: "/t/app",
      startedAt: "2026-01-01T00:00:00Z",
      finishedAt: "2026-01-01T00:05:00Z",
      complete: false,
      summary: "stopped",
      overview: "Prior overview",
      plan: {
        units: [{ id: "u1", title: "unit A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }],
        exclusions: [],
        rationale: "plan",
      },
      units: [{ unit: { id: "u1", title: "unit A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }, status: "incomplete" as const, note: "" }],
      findings: [],
      coverage: [{ path: "src/a.ts", lines: 40, readLines: 0 }],
      excluded: [],
      setup: { languages: ["javascript" as const], ready: true, notes: [] },
      cost: { limitUsd: 1, spentUsd: 0.1 },
      models: [],
    };
    store.finishRun(runId, prior);
    store.reopenRun?.(runId, 1);

    let hunterTask = "";
    const spawnedIds: string[] = [];
    let chiefTurn = 0;
    let hunterTurn = 0;
    const model = new ScriptedModel((req) => {
      if (roleOf(req) === "chief") {
        chiefTurn++;
        if (chiefTurn === 1) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
        if (chiefTurn === 2) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
        return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
      }
      hunterTurn++;
      if (hunterTurn === 1) {
        hunterTask = req.messages[1]!.content;
        return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
      }
      return { text: "", calls: [{ name: "agent_finish", input: { report: "finished u1" } }] };
    });

    const report = await runScan(
      { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store },
      {
        runId,
        target: prior.target,
        budgetUsd: 1,
        maxParallel: 1,
        signal: never,
        resumeFrom: prior,
        onEvent: (e) => {
          if (e.type === "agent_started" && e.agent.role === "hunter") spawnedIds.push(e.agent.id);
        },
      },
    );

    assert.equal(report.complete, true, report.summary);
    assert.match(hunterTask, /# やり直し/, "再開した hunter に前回の未読・既受領範囲が引き継がれる");
    assert.match(hunterTask, /1-20行/);
    assert.match(hunterTask, /21-40行/);
    assert.deepEqual(spawnedIds, ["agent-13"], "既存の agent-12 と衝突しない連番から採番される");
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nativeCacheKeys と planNativeCacheEviction が依存・ソース単位のキーと共有依存を壊さない LRU 削除を行う", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pf-ncache-"));
  try {
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "demo"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "Cargo.lock"), "# lock v1\n");
    const filesA = [
      { path: "Cargo.toml", lines: 3, bytes: 40, hash: "h-toml" },
      { path: "Cargo.lock", lines: 1, bytes: 10, hash: "h-lock-1" },
      { path: "src/lib.rs", lines: 10, bytes: 100, hash: "h-lib-1" },
    ];
    const filesSameDeps = [
      filesA[0]!,
      filesA[1]!,
      { path: "src/lib.rs", lines: 12, bytes: 120, hash: "h-lib-2" },
    ];
    const k1 = await nativeCacheKeys("rust", filesA, dir, null);
    const k2 = await nativeCacheKeys("rust", filesSameDeps, dir, null);
    assert.equal(k1.depsKey, k2.depsKey, "ソースだけ変わっても depsKey は一致して依存キャッシュを再利用できる");
    assert.notEqual(k1.readyKey, k2.readyKey, "ソースが変われば readyKey は別になる");

    const { kept, removeSnapshots } = planNativeCacheEviction([
      { kind: "rust", depsKey: "d1", depsName: "deps-1", readyKey: "r1", readyName: "ready-1", env: {}, ready: true, limits: [], lastUsedAt: 100 },
      { kind: "rust", depsKey: "d1", depsName: "deps-1", readyKey: "r2", readyName: "ready-2", env: {}, ready: true, limits: [], lastUsedAt: 300 },
      { kind: "rust", depsKey: "d2", depsName: "deps-2", readyKey: "r3", readyName: "ready-3", env: {}, ready: true, limits: [], lastUsedAt: 200 },
    ], 2);
    assert.deepEqual(kept.map((e) => e.readyName), ["ready-2", "ready-3"]);
    assert.deepEqual(removeSnapshots, ["ready-1"], "ready-2 が共有する deps-1 は消さない");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreTarget は checkpoint() メソッドを持つ Snapshot でも Snapshot 自体を復元対象として返す", () => {
  const spawn = async () => {
    throw new Error("unused");
  };
  // A microsandbox Snapshot instance has both a checkpoint() method and spawnSandboxWithProgressWith()
  const cachedSnapshot = {
    checkpoint: () => "method-not-checkpoint-object",
    spawnSandboxWithProgressWith: spawn,
  };
  assert.equal(restoreTarget(cachedSnapshot as never), cachedSnapshot);

  // A SnapshotCreateResult is { snapshot, checkpoint } where spawnSandboxWithProgressWith lives on checkpoint
  const createdCheckpoint = { spawnSandboxWithProgressWith: spawn };
  const createResult = { snapshot: {}, checkpoint: createdCheckpoint };
  assert.equal(restoreTarget(createResult as never), createdCheckpoint);
});

test("hunter は auto で effort を省略すると high を使い、作業中は変えない", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(40) });
  let hunterTurn = 0;
  let chiefTurn = 0;
  const hunterEfforts: string[] = [];
  const hunterMaxTokens: number[] = [];
  const model = new ScriptedModel((req) => {
    if (roleOf(req) === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) {
        return {
          text: "",
          calls: [{ name: "plan_submit", input: { units: [{ title: "A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }], rationale: "r" } }],
        };
      }
      if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
    }
    hunterTurn++;
    hunterEfforts.push(req.intensity);
    hunterMaxTokens.push(req.maxTokens);
    if (hunterTurn === 1) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
    return { text: "", calls: [{ name: "agent_finish", input: { report: "No candidates" } }] };
  });
  await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
    { runId: "r-hunter-effort", target: "/t/app", budgetUsd: 1, maxParallel: 1, signal: never },
  );
  assert.deepEqual(hunterEfforts, ["high", "high"]);
  assert.ok(hunterMaxTokens.every((n) => n <= 16_000));
  assert.ok(model.requests.filter((req) => roleOf(req) === "chief").every((req) => req.intensity === "high"));
});

test("auto では chief が渡した effort を hunter が使い、固定の選択はそれを無視する", async () => {
  const run = async (workerEffort: "auto" | "medium", assigned: "max" | undefined) => {
    const { project } = fakeProject({ "src/a.ts": linesOf(40) });
    let chiefTurn = 0;
    const hunterEfforts: string[] = [];
    const model = new ScriptedModel((req) => {
      if (roleOf(req) === "chief") {
        chiefTurn++;
        if (chiefTurn === 1) {
          return {
            text: "",
            calls: [{ name: "plan_submit", input: { units: [{ title: "A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }], rationale: "r" } }],
          };
        }
        if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: assigned ? { effort: assigned } : {} }] };
        if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
        return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
      }
      hunterEfforts.push(req.intensity);
      if (hunterEfforts.length === 1) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
      return { text: "", calls: [{ name: "agent_finish", input: { report: "No candidates" } }] };
    });
    await runScan(
      { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
      { runId: `r-effort-${workerEffort}`, target: "/t/app", budgetUsd: 1, maxParallel: 1, workerEffort, signal: never },
    );
    return hunterEfforts;
  };
  assert.deepEqual(await run("auto", "max"), ["max", "max"]);
  assert.deepEqual(await run("medium", "max"), ["medium", "medium"]);
});

test("chief は deep モードでも intensity=high を使う", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(40) });
  let chiefTurn = 0;
  const model = new ScriptedModel((req) => {
    if (roleOf(req) === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) {
        return {
          text: "",
          calls: [{ name: "plan_submit", input: { units: [{ title: "A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }], rationale: "r" } }],
        };
      }
      if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
    }
    if (roleOf(req) === "hunter") return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }, { name: "agent_finish", input: { report: "No candidates" } }] };
    return { text: "", calls: [{ name: "agent_finish", input: { report: "done" } }] };
  });
  await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
    { runId: "r-chief-deep", target: "/t/app", budgetUsd: 1, maxParallel: 1, mode: "deep", signal: never },
  );
  const chief = model.requests.filter((req) => roleOf(req) === "chief");
  assert.ok(chief.length >= 3);
  assert.ok(chief.every((req) => req.intensity === "high"));
});

test("verifier は auto で effort を省略すると high を使い、重大度では上げない", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(40) });
  let chiefTurn = 0;
  let hunterTurn = 0;
  let verifierTurn = 0;
  const verifierEfforts: string[] = [];
  const verifierMaxTokens: number[] = [];
  const model = new ScriptedModel((req) => {
    const role = roleOf(req);
    if (role === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) {
        return {
          text: "",
          calls: [{ name: "plan_submit", input: { units: [{ title: "A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }], rationale: "r" } }],
        };
      }
      if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      if (chiefTurn === 4) return { text: "", calls: [{ name: "verifier_dispatch", input: {} }] };
      if (chiefTurn === 5) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
    }
    if (role === "hunter") {
      hunterTurn++;
      if (hunterTurn === 1) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
      if (hunterTurn === 2) {
        return {
          text: "",
          calls: [
            {
              name: "candidate_add",
              input: { title: "bug", severity: "high", category: "logic", file: "src/a.ts", startLine: 1, endLine: 5, description: "detailed description of bug in a.ts" },
            },
            { name: "agent_finish", input: { report: "found 1" } },
          ],
        };
      }
      return { text: "", calls: [{ name: "agent_finish", input: { report: "done" } }] };
    }
    verifierTurn++;
    verifierEfforts.push(req.intensity);
    verifierMaxTokens.push(req.maxTokens);
    if (verifierTurn === 1) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
    return {
      text: "",
      calls: [{ name: "candidate_close", input: { status: "ruled_out", grounds: "Checked src/a.ts:1-5 and confirmed it is safe by design." } }],
    };
  });
  await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
    { runId: "r-verifier-effort", target: "/t/app", budgetUsd: 1, maxParallel: 1, signal: never },
  );
  assert.deepEqual(verifierEfforts, ["high", "high"]);
  assert.ok(verifierMaxTokens.every((n) => n <= 16_000));
});

test("focus モードは高リスク領域に絞った計画(最大90%除外)を許可し、report.mode と chief 指示に反映する", async () => {
  const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`src/f${i}.ts`, linesOf(100)]));
  const { project } = fakeProject(files);
  let chiefTask = "";
  let chiefTurn = 0;
  let hunterTurn = 0;
  const model = new ScriptedModel((req) => {
    if (roleOf(req) === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) {
        chiefTask = req.messages[1]!.content;
        // Exclude 8 of 10 files (80%) and scan only the 2 high-risk files
        return {
          text: "",
          calls: [
            {
              name: "plan_submit",
              input: {
                units: [{ title: "Core", files: ["src/f0.ts", "src/f1.ts"], lens: "auth", riskWeight: 10, reason: "trust boundary" }],
                exclusions: Array.from({ length: 8 }, (_, i) => ({ path: `src/f${i + 2}.ts`, reason: "low risk helper" })),
                rationale: "focus on trust boundary",
              },
            },
          ],
        };
      }
      if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "focused done" } }] };
    }
    hunterTurn++;
    if (hunterTurn === 1) {
      return { text: "", calls: [{ name: "read_file", input: { path: "src/f0.ts" } }, { name: "read_file", input: { path: "src/f1.ts" } }] };
    }
    return { text: "", calls: [{ name: "agent_finish", input: { report: "No candidates" } }] };
  });
  const report = await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
    { runId: "r-focus-mode", target: "/t/app", budgetUsd: 1, maxParallel: 1, mode: "quick", signal: never },
  );
  assert.match(chiefTask, /スキャン深度: quick/);
  assert.equal(report.mode, "quick");
  assert.equal(report.complete, true);
  assert.equal(report.units.length, 1);
});

test("dispatchable は全体の実残高(cashUsd)が足りない端数では false を返し 0ターン即死を防ぐ", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(100), "src/b.ts": linesOf(100) });
  const budget = new Budget(0.1);
  const model = new ScriptedModel(() => ({ text: "" }), {
    prices: { cost: () => 0, max: (i, o) => (i * 0.5 + o * 2) / 1_000_000 },
  });
  const state = new ScanState({
    project,
    profile: await fakeProfile(project, never),
    model,
    judge: judgeWith("confirmed").judge,
    budget,
    save: () => {},
    progress: () => {},
  });
  const [u1, u2] = state.submitPlan({
    units: [
      { title: "A", files: ["src/a.ts"], lens: "l", riskWeight: 5, reason: "r" },
      { title: "B", files: ["src/b.ts"], lens: "l", riskWeight: 5, reason: "r" },
    ],
    exclusions: [],
    rationale: "r",
  });
  // Make u1 spend up to the 90% subagent reserve so u2 cannot start
  const b1 = state.startUnit(u1!);
  const settle = await b1.reserve(0.03, never, { capFraction: state.budgetReserve });
  settle(0.09);
  assert.equal(state.dispatchable(u2!), false);
});

test("未検証候補の確認は candidateIds 指定時・待機キューを含め critical → high → medium → low 順で進む", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(40) });
  let chiefTurn = 0;
  let hunterTurn = 0;
  const verifiedOrder: string[] = [];
  const model = new ScriptedModel((req) => {
    const role = roleOf(req);
    if (role === "chief") {
      chiefTurn++;
      if (chiefTurn === 1) {
        return {
          text: "",
          calls: [{ name: "plan_submit", input: { units: [{ title: "A", files: ["src/a.ts"], lens: "all", riskWeight: 5, reason: "main" }], rationale: "r" } }],
        };
      }
      if (chiefTurn === 2) return { text: "", calls: [{ name: "unit_dispatch", input: {} }] };
      if (chiefTurn === 3) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      // Deliberately pass candidateIds in reverse priority order (low -> medium -> high -> critical)
      if (chiefTurn === 4) return { text: "", calls: [{ name: "verifier_dispatch", input: { candidateIds: ["c1", "c2", "c3", "c4"] } }] };
      if (chiefTurn === 5) return { text: "", calls: [{ name: "agents_wait", input: {} }] };
      return { text: "", calls: [{ name: "scan_finish", input: { summary: "done" } }] };
    }
    if (role === "hunter") {
      hunterTurn++;
      if (hunterTurn === 1) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
      return {
        text: "",
        calls: [
          { name: "candidate_add", input: { title: "low bug", severity: "low", category: "c1", file: "src/a.ts", startLine: 1, endLine: 2, description: "low bug description in src/a.ts" } },
          { name: "candidate_add", input: { title: "med bug", severity: "medium", category: "c2", file: "src/a.ts", startLine: 3, endLine: 4, description: "med bug description in src/a.ts" } },
          { name: "candidate_add", input: { title: "high bug", severity: "high", category: "c3", file: "src/a.ts", startLine: 5, endLine: 6, description: "high bug description in src/a.ts" } },
          { name: "candidate_add", input: { title: "crit bug", severity: "critical", category: "c4", file: "src/a.ts", startLine: 7, endLine: 8, description: "crit bug description in src/a.ts" } },
          { name: "agent_finish", input: { report: "found 4" } },
        ],
      };
    }
    // verifier (runs one at a time because maxParallel=1)
    const id = /確かめる候補 (c\d+)/.exec(req.messages[1]!.content)![1]!;
    if (!verifiedOrder.includes(id)) verifiedOrder.push(id);
    if (req.messages.length === 2) return { text: "", calls: [{ name: "read_file", input: { path: "src/a.ts" } }] };
    return { text: "", calls: [{ name: "candidate_close", input: { status: "ruled_out", grounds: "Checked src/a.ts and confirmed safe." } }] };
  });
  await runScan(
    { project, model, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, store: fakeStore().store },
    { runId: "r-verify-order", target: "/t/app", budgetUsd: 5, maxParallel: 1, signal: never },
  );
  // Verified in order: c4 (critical) -> c3 (high) -> c2 (medium) -> c1 (low)
  assert.deepEqual(verifiedOrder, ["c4", "c3", "c2", "c1"]);
});

test("queueVerify は待機中の検証で予算をロックせず、実行中の検証が借り入れられる・再開時は検証枠が厚めに配分される", async () => {
  const { project } = fakeProject({ "src/a.ts": linesOf(100), "src/b.ts": linesOf(100) });
  const model = new ScriptedModel(() => ({ text: "" }), {
    prices: { cost: () => 0, max: (i, o) => (i * 0.1 + o * 0.25) / 1_000_000 },
  });
  const state = new ScanState({
    project,
    profile: await fakeProfile(project, never),
    model,
    judge: judgeWith("confirmed").judge,
    budget: new Budget(1),
    save: () => {},
    progress: () => {},
  });
  // Resume state containing both incomplete units and unverified candidates
  state.restore({
    runId: "r-vshare",
    target: "/t/app",
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:01:00Z",
    complete: false,
    summary: "",
    overview: "ov",
    plan: {
      units: [
        { id: "u1", title: "A", files: ["src/a.ts"], lens: "l", riskWeight: 5, reason: "r" },
        { id: "u2", title: "B", files: ["src/b.ts"], lens: "l", riskWeight: 5, reason: "r" },
      ],
      exclusions: [],
      rationale: "r",
    },
    units: [
      { unit: { id: "u1", title: "A", files: ["src/a.ts"], lens: "l", riskWeight: 5, reason: "r" }, status: "incomplete", note: "" },
      { unit: { id: "u2", title: "B", files: ["src/b.ts"], lens: "l", riskWeight: 5, reason: "r" }, status: "pending", note: "" },
    ],
    findings: [
      {
        candidate: { id: "c1", unitId: "u1", title: "crit", severity: "critical", category: "sec", file: "src/a.ts", startLine: 1, endLine: 2, description: "desc 1" },
        evidence: null,
        verdict: { status: "open", reason: "Not verified.", runs: [] },
      },
      {
        candidate: { id: "c2", unitId: "u1", title: "high", severity: "high", category: "sec", file: "src/a.ts", startLine: 3, endLine: 4, description: "desc 2" },
        evidence: null,
        verdict: { status: "open", reason: "Not verified.", runs: [] },
      },
    ],
    coverage: [],
    excluded: [],
    setup: { languages: ["javascript"], ready: true, notes: [] },
    cost: { limitUsd: 1, spentUsd: 0.2 },
    models: [],
  });
  // Under Strix-style global budget, verifiers share the full 90% subagent reserve without small per-candidate slices
  assert.ok(state.verifyCapacity().fundsUsd >= 0.89, String(state.verifyCapacity().fundsUsd));

  const c1 = state.candidate("c1");
  const c2 = state.candidate("c2");
  state.queueVerify(c1);
  state.queueVerify(c2);
  const b1 = state.startVerify(c1);
  assert.equal(b1, state.deps.budget);
  assert.ok(b1.remainingUsd(state.budgetReserve) >= 0.89);
});

test("依存グラフと lintSamples が project_profile・hunter・verifier へ注入され、言語別トリアージ上限が使われる", async () => {
  assert.equal(TRIAGE_TIMEOUT_MS.javascript, 15_000);
  assert.equal(TRIAGE_TIMEOUT_MS.python, 15_000);
  assert.ok(TRIAGE_TIMEOUT_MS.go >= 45_000);
  assert.ok(TRIAGE_TIMEOUT_MS.rust >= 60_000);

  const { project } = fakeProject({
    "src/auth.ts": "export function check() { return true; }\n",
    "src/api.ts": 'import { check } from "./auth.ts";\nexport const ok = check();\n',
    "test/auth.test.ts": 'import { check } from "../src/auth.ts";\n',
  });
  const profile = await fakeProfile(project, never);
  const authMetrics = profile.files.find((f) => f.path === "src/auth.ts")!;
  authMetrics.importedByFiles = ["src/api.ts"];
  authMetrics.testFiles = ["test/auth.test.ts"];
  authMetrics.lintCount = 2;
  authMetrics.lintSamples = ["oxlint:no-unsafe L1 unchecked token"];

  // Chief's project_profile includes concrete lint samples at offset 0.
  const rendered = renderProfile(profile.files, { dir: "", sort: "risk", offset: 0, limit: 20 });
  assert.match(rendered, /静的解析の主な指摘/);
  assert.match(rendered, /oxlint:no-unsafe L1 unchecked token/);

  let capturedHunterTask = "";
  const model = new ScriptedModel(() => ({ text: "ok" }));
  const state = new ScanState({
    project,
    profile,
    model,
    judge: judgeWith("confirmed").judge,
    budget: new Budget(1),
    save: () => {},
    progress: () => {},
  });
  const [u1] = state.submitPlan({
    units: [{ title: "auth", files: ["src/auth.ts", "src/api.ts", "test/auth.test.ts"], lens: "auth", riskWeight: 8, reason: "core" }],
    exclusions: [],
    rationale: "ok",
  });
  const fakeCoord = {
    spawn: (_name: string, spec: (() => { task: string }) | { task: string }) => {
      capturedHunterTask = (typeof spec === "function" ? spec() : spec).task;
      return "h1";
    },
  } as unknown as Coordinator;
  dispatchHunter(state, fakeCoord, u1!);
  assert.match(capturedHunterTask, /静的解析の指摘[^]*oxlint:no-unsafe L1 unchecked token/);
  assert.match(capturedHunterTask, /担当ファイルの関連ファイル[^]*呼び出し元: src\/api\.ts[^]*テスト: test\/auth\.test\.ts/);

  const cid = state.addCandidate({
    unitId: u1!.unit.id,
    title: "auth bypass",
    severity: "high",
    category: "Auth",
    file: "src/auth.ts",
    startLine: 1,
    endLine: 1,
    description: "Detailed description of the suspected auth bypass bug.",
  });
  const vSpec = verifierSpec(state, state.candidate(cid), state.deps.budget);
  assert.match(vSpec.task, /関連ファイル[^]*主な呼び出し元: src\/api\.ts[^]*対応するテスト: test\/auth\.test\.ts/);
});

test("Wasm component 等の実行不能クレートは unrunnablePaths で verifier を起動せず即座に could_not_run に倒す", async () => {
  const packages = parsePackages(
    JSON.stringify({
      packages: [
        { name: "app-core", manifest_path: "/work/crates/app-core/Cargo.toml", targets: [], metadata: null },
        { name: "wasm-tool", manifest_path: "/work/crates/wasm-tool/Cargo.toml", targets: [], metadata: { component: { package: "ns:tool" } } },
        { name: "root-wasm", manifest_path: "/work/Cargo.toml", targets: [], metadata: { component: {} } },
      ],
    }),
  );
  assert.equal(cratePrefix("/work/crates/wasm-tool/Cargo.toml"), "crates/wasm-tool/");
  assert.equal(cratePrefix("/work/Cargo.toml"), "");
  const files = ["Cargo.toml", "src/lib.rs", "crates/app-core/Cargo.toml", "crates/app-core/src/lib.rs", "crates/wasm-tool/Cargo.toml", "crates/wasm-tool/src/lib.rs"]
    .map((path) => ({ path, bytes: 1, lines: 1 }));
  const entries = wasmUnrunnablePaths(packages, files);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.prefix, "crates/wasm-tool/");
  assert.equal(entries[0]!.language, "rust");
  assert.match(entries[0]!.reason, /wasm-tool/);

  const setup = {
    languages: ["rust", "javascript"] as ("rust" | "javascript")[],
    ready: true,
    notes: [],
    unrunnablePaths: [entries[0]!],
  };
  // Matching crate Rust file is rejected; sibling prefix, runnable crate, and JS file in same dir are not.
  assert.match(cannotRunCandidate("crates/wasm-tool/src/lib.rs", setup) ?? "", /wasm-tool/);
  assert.equal(cannotRunCandidate("crates/wasm-tool-extra/src/lib.rs", setup), undefined);
  assert.equal(cannotRunCandidate("crates/app-core/src/lib.rs", setup), undefined);
  assert.equal(cannotRunCandidate("crates/wasm-tool/build.js", setup), undefined);

  // An unrunnable root crate covers only its own files, not the workspace members below it.
  const root = { ...setup, unrunnablePaths: [entries[1]!] };
  assert.match(cannotRunCandidate("src/lib.rs", root) ?? "", /root-wasm/);
  assert.equal(cannotRunCandidate("crates/app-core/src/lib.rs", root), undefined);
  assert.match(cannotRunCandidate("crates/wasm-tool/src/lib.rs", { ...setup, unrunnablePaths: entries.toReversed() }) ?? "", /wasm-tool/);

  // ScanState settles candidates under unrunnablePaths immediately without spawning a verifier.
  const { project } = fakeProject({
    "crates/wasm-tool/src/lib.rs": "pub fn f() {}\n",
    "crates/app-core/src/lib.rs": "pub fn g() {}\n",
  });
  project.setup.languages = ["rust"];
  project.setup.unrunnablePaths = [entries[0]!];
  const state = new ScanState({
    project,
    profile: await fakeProfile(project, never),
    model: new ScriptedModel(() => ({ text: "" })),
    judge: judgeWith("confirmed").judge,
    budget: new Budget(1),
    save: () => {},
    progress: () => {},
  });
  state.submitPlan({
    units: [{ title: "crates", files: ["crates/wasm-tool/src/lib.rs", "crates/app-core/src/lib.rs"], lens: "rust", riskWeight: 5, reason: "all" }],
    exclusions: [],
    rationale: "ok",
  });
  const wasmId = state.addCandidate({
    unitId: "u1",
    title: "wasm bug",
    severity: "high",
    category: "Logic",
    file: "crates/wasm-tool/src/lib.rs",
    startLine: 1,
    endLine: 1,
    description: "Candidate inside a Wasm component crate.",
  });
  const coreId = state.addCandidate({
    unitId: "u1",
    title: "core bug",
    severity: "high",
    category: "Logic",
    file: "crates/app-core/src/lib.rs",
    startLine: 1,
    endLine: 1,
    description: "Candidate inside a normal runnable crate.",
  });
  assert.equal(state.verifiable(state.candidate(wasmId)), false);
  assert.equal(state.verifiable(state.candidate(coreId)), true);
  const settled = state.settleUnrunnable([state.candidate(wasmId), state.candidate(coreId)]);
  assert.equal(settled.length, 1);
  assert.match(settled[0]!, /c1: open \(could_not_run\).*wasm-tool/);
  assert.equal(state.candidate(wasmId).finding?.openReason, "could_not_run");

  // Standalone verify also skips unrunnablePaths without invoking the model.
  const { store } = fakeStore();
  let modelCalls = 0;
  const runId = "r-unrunnable";
  store.createRun({ id: runId, target: "/t", startedAt: "2026-01-01T00:00:00Z", limitUsd: 1 });
  store.saveState(runId, "files", { "crates/wasm-tool/src/lib.rs": "h1" });
  store.finishRun(runId, {
    runId,
    target: "/t",
    startedAt: "2026-01-01T00:00:00Z",
    finishedAt: "2026-01-01T00:01:00Z",
    complete: false,
    summary: "",
    overview: "",
    plan: null,
    units: [],
    findings: [
      {
        candidate: { id: "c1", unitId: "u1", title: "wasm bug", severity: "high", category: "Logic", file: "crates/wasm-tool/src/lib.rs", startLine: 1, endLine: 1, description: "desc" },
        evidence: null,
        verdict: { status: "open", reason: "Not verified.", runs: [] },
      },
    ],
    coverage: [],
    excluded: [],
    setup: project.setup,
    cost: { limitUsd: null, spentUsd: 0 },
    models: [],
  });
  const job = startVerify(
    {
      openProject: async () => project,
      judge: judgeWith("confirmed").judge,
      model: new ScriptedModel(() => {
        modelCalls++;
        return { text: "" };
      }),
      store,
    },
    { runId, maxParallel: 1, onEvent: () => {} },
  );
  const updated = await job.done;
  assert.equal(modelCalls, 0);
  assert.equal(updated.findings[0]?.openReason, "could_not_run");
  assert.match(updated.findings[0]?.verdict.reason ?? "", /wasm-tool/);
});

test("クレートは、どのターゲットもコンパイルできないときだけ実行不能とする", async () => {
  const lib = { name: "app", kind: ["lib"], src_path: "/work/src/lib.rs" };
  const bin = (name: string) => ({ name, kind: ["bin"], src_path: `/work/src/bin/${name}.rs` });
  const attempt = async (results: Record<string, "ok" | "error" | "timeout">, features?: Record<string, unknown>) => {
    const tried: string[] = [];
    const vm = {
      exec: async (_: string, args: readonly string[]): Promise<ExecResult> => {
        const target = args.includes("--lib") ? "lib" : args[args.indexOf("--bin") + 1]!;
        tried.push(target);
        const result = results[target]!;
        return { code: result === "ok" ? 0 : result === "error" ? 101 : null, stdout: "", stderr: result === "error" ? `error: ${target} is broken` : "", timedOut: result === "timeout" };
      },
      writeFile: async () => {},
      close: async () => {},
    };
    const targets = Object.keys(results).map((name) => (name === "lib" ? lib : bin(name)));
    return { tried, ...(await warmCrate(vm, { name: "app", manifest_path: "/work/Cargo.toml", targets, ...(features && { features }) }, Date.now() + 60_000, never)) };
  };
  assert.deepEqual(await attempt({ lib: "ok", a: "ok" }), { tried: ["lib", "a"] });
  // A failing library must not hide binaries that still compile.
  assert.deepEqual(await attempt({ lib: "error", a: "ok" }), { tried: ["lib", "a"], problem: "error: lib is broken", partial: true });
  assert.deepEqual(await attempt({ lib: "error", a: "error" }), { tried: ["lib", "a"], problem: "error: lib is broken", broken: "error: lib is broken" });
  // Optional features may still make it compile, and a timeout proves nothing.
  assert.equal((await attempt({ lib: "error" }, { extra: [] })).broken, undefined);
  assert.equal((await attempt({ lib: "error", a: "timeout", b: "ok" })).broken, undefined);
});

test("静的解析は、道具と依存のある使い捨てのVMで動かし、必ず閉じる", async () => {
  const files = ["a.ts", "b.py", "c.go", "go.mod", "src/d.rs"].map((path) => ({ path, bytes: 1, lines: 1 }));
  const booted: unknown[] = [];
  let open = 0;
  const lint = (answer: (cmd: string) => Partial<ExecResult>) =>
    runStaticTriage(
      {
        files,
        newRunner: async (_, use): Promise<RunnerVm> => {
          booted.push(use);
          open++;
          return {
            exec: async (_command, args, options) => {
              assert.equal(options?.cwd, "/work");
              return { code: 1, stdout: "", stderr: "", timedOut: false, ...answer(args[1]!) };
            },
            writeFile: async () => {},
            take: () => Promise.reject(new Error("unused")),
            put: () => Promise.reject(new Error("unused")),
            close: async () => void open--,
          };
        },
      },
      ["javascript", "python", "go", "rust"],
      never,
    );
  const found = await lint((cmd) => {
    if (cmd.includes("oxlint")) return { stdout: "a.ts:1:1: bad [Error/eslint(no-debugger)]\n" };
    if (cmd.includes("ruff")) throw new Error("the VM died");
    return { stderr: "# ex\nvet: c.go:2:3: undefined: x\n", timedOut: true, code: null }; // Printed before the timeout.
  });
  assert.deepEqual([...found], [
    ["a.ts", { count: 1, samples: ["oxlint:eslint(no-debugger) L1 bad"] }],
    ["c.go", { count: 1, samples: ["govet:govet L2 undefined: x"] }],
  ]);
  // No root Cargo.toml, so a large Rust build VM is not booted for nothing.
  assert.deepEqual(booted, [{ language: "javascript", build: false }, { language: "python", build: false }, { language: "go", build: true }]);
  assert.equal((await lint(() => ({ code: 127, stdout: "a.ts:1:1: bad [Error/x]\n" }))).size, 0);
  assert.equal(open, 0);
});
