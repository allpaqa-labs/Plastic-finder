// End-to-end test using the real CLI and real VMs against a local fake model server. Excluded from `npm test`.
// Run: MSB_HOME=$PWD/.msb node --test --test-concurrency=1 test/e2e.vm.ts
// VMs connect to npm / PyPI to install dependencies (tsx, pytest).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { Repro } from "../src/contracts.ts";
import { sdk } from "../src/sandbox/machines.ts";
import { type Call, fakeDeepSeek, type Script, type Turn } from "./e2e-server.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const MAIN = join(root, "src/cli/main.ts");
const KEY = "dummy-e2e-key";
const SCAN_MS = 6 * 60_000;
const answers = JSON.parse(readFileSync(join(root, "evals/samples/ANSWERS.json"), "utf8"));

// ───── Target and CLI ─────

const workdirs: string[] = [];
const pids: number[] = [];

async function tree(dir: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.set(relative(dir, join(e.parentPath, e.name)), await readFile(join(e.parentPath, e.name)));
  }
  return out;
}
const digest = async (dir: string) =>
  [...(await tree(dir))].map(([p, b]) => `${p} ${createHash("sha256").update(b).digest("hex")}`).sort();

/** Copy a sample into a directory whose name gives away no answers. */
async function setup(sample: string) {
  const base = await mkdtemp(join(tmpdir(), "pf-e2e-"));
  workdirs.push(base);
  const target = join(base, "project-a");
  await cp(join(root, "evals/samples", sample), target, { recursive: true });
  const home = join(base, "home");
  const temp = join(base, "tmp");
  await mkdir(temp);
  const files = new Map([...(await tree(target))].map(([p, b]) => [p, b.toString()]));
  return { base, target, home, temp, files, before: await digest(target) };
}
type Ws = Awaited<ReturnType<typeof setup>>;

function cli(ws: Ws, args: string[], options: { detached?: boolean; timeoutMs?: number } = {}) {
  const child = spawn(process.execPath, [MAIN, ...args], {
    cwd: ws.base,
    detached: options.detached ?? false,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: ws.base,
      TMPDIR: ws.temp,
      DEEPSEEK_API_KEY: KEY,
      PLASTIC_HOME: ws.home,
      XDG_DATA_HOME: join(ws.base, "xdg-data"),
      XDG_CONFIG_HOME: join(ws.base, "xdg-config"),
      MSB_HOME: join(root, ".msb"),
    },
  });
  pids.push(child.pid!);
  const out = { stdout: "", stderr: "" };
  child.stdout.on("data", (d) => (out.stdout += d));
  child.stderr.on("data", (d) => (out.stderr += d));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (options.detached) process.kill(-child.pid!, "SIGKILL");
    else child.kill("SIGKILL");
  }, options.timeoutMs ?? SCAN_MS);
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`CLIが時間内に終わりません\n${out.stderr}`));
      else resolve({ code, signal, ...out });
    });
  });
  done.catch(() => {});
  return { child, done, out };
}
const scanArgs = (ws: Ws, url: string) => {
  mkdirSync(ws.home, { recursive: true });
  mkdirSync(join(ws.base, "xdg-data", "plastic-finder"), { recursive: true });
  writeFileSync(join(ws.base, "xdg-data", "plastic-finder", "credentials.json"), JSON.stringify({ keys: { [new URL(url).origin]: KEY } }));
  return ["scan", ws.target, "--yes", "--base-url", url, "--parallel", "2"];
};

async function waitFor(what: string, check: () => unknown, ms: number) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) assert.fail(`時間切れ: ${what}`);
    await sleep(100);
  }
}

// ───── Cleanup checks ─────

async function machines() {
  const { Sandbox, Snapshot } = await sdk();
  const boxes = (await Sandbox.list()).sandboxes.map((s) => s.name);
  const snapshots = (await Snapshot.list()).map((s) => s.name);
  return [...boxes.map((n) => `box:${n}`), ...snapshots.map((n) => `snapshot:${n}`)].filter((n) => /:plastic-/.test(n));
}
const temps = async (ws: Ws) => (await readdir(ws.temp)).filter((n) => n.startsWith("plastic"));
async function assertNoLeftovers(ws: Ws) {
  assert.deepEqual([await machines(), await temps(ws)], [[], []], "VM、スナップショット、一時フォルダが残っている");
}

/** Clean up only resources spawned by this test so failures do not leak into subsequent cases. */
async function sweep() {
  const { Sandbox, Snapshot } = await sdk();
  const mine = (n: string) => pids.some((p) => n.startsWith(`plastic-${p}-`));
  for (const b of (await Sandbox.list()).sandboxes.filter((b) => mine(b.name))) {
    await b.kill().catch(() => {});
    await b.destroy().catch(() => {});
  }
  for (let round = 0; round < 3; round++) {
    for (const s of (await Snapshot.list()).filter((s) => mine(s.name))) await s.remove().catch(() => {});
  }
}
after(async () => {
  await sweep();
  for (const dir of workdirs) await rm(dir, { recursive: true, force: true });
});

// ───── Scripts ─────

const call = (name: string, args: unknown = {}): Call => ({ name, args });
const assigned = (task: string) =>
  [...task.split("# 担当ファイル")[1]!.split("</target-data")[0]!.matchAll(/^(\S+) \(\d+行\)$/gm)].map((m) => m[1]!);
const isCode = (path: string) => /\.(ts|py|rs|go)$/.test(path);

function chief(files: string[], options: { omitFirst?: string; finishEarly?: boolean; oneUnit?: boolean } = {}) {
  const unit = (title: string, list: string[]) => ({ title, files: list, lens: "境界値と状態の共有", riskWeight: title === "処理" ? 8 : 1, reason: "台本" });
  const plan = (list: string[]) => {
    const code = list.filter(isCode);
    const rest = list.filter((p) => !isCode(p));
    return call("plan_submit", {
      units: options.oneUnit ? [unit("処理", list)] : [unit("処理", code), unit("文書と設定", rest)],
      rationale: "処理を重視する",
    });
  };
  return ({ history }: Turn): Call[] => {
    const made = (name: string) => history.filter((h) => h.name === name);
    if (made("project_profile").length === 0) return [call("project_profile"), call("read_file", { path: "README.md" })];
    if (made("overview_write").length === 0) return [call("overview_write", { text: "注文を扱う小さなライブラリ。仕様は README.md にある。" })];
    const plans = made("plan_submit");
    if (plans.length === 0) return [plan(files.filter((f) => f !== options.omitFirst))];
    if (!plans.at(-1)!.result.startsWith("計画を受け付けました")) {
      assert.ok(plans.length < 3, `計画が通らない: ${plans.at(-1)!.result}`);
      return [plan(files)];
    }
    if (made("unit_dispatch").length === 0) return [call("unit_dispatch")];
    const last = history.at(-1)!;
    if (/_dispatch$/.test(last.name)) return [call("agents_wait")];
    if (last.name === "agents_wait") {
      const r = JSON.parse(last.result) as { active: unknown[]; moreUnread: number };
      if (r.active.length > 0 || r.moreUnread > 0) return [call("agents_wait")];
      if (options.finishEarly && made("scan_finish").length === 0) return [call("scan_finish", { summary: "早すぎる終了" })];
      return [call("coverage_status")];
    }
    if (last.name === "coverage_status") {
      if (/^c\d+\t未検証/m.test(last.result)) return [call("verifier_dispatch")];
      if (/^u\d+\tincomplete\t.*やり直し可/m.test(last.result)) return [call("unit_dispatch")];
      return [call("scan_finish", { summary: "台本の調査を終えた。" })];
    }
    return [call("coverage_status")];
  };
}

/** Experiment and search performed by the hunter. `shows` matches expected experiment output. */
const PROBE: Record<Repro["language"], { code: string; place?: string; shows: RegExp; search: string }> = {
  javascript: {
    code: 'import { total } from "/work/src/cart.ts";\nconsole.log("probe=" + total([{ name: "a", unitPrice: 5000, quantity: 1 }]));\n',
    shows: /probe=5500\b/,
    search: "shippingFee",
  },
  python: {
    code: 'import sys; sys.path.insert(0, "/work")\nfrom shop.orders import new_order\nnew_order("a").lines.append(1)\nprint("probe=" + str(len(new_order("b").lines)))\n',
    shows: /probe=1\b/,
    search: "new_order",
  },
  rust: {
    place: "src/report.rs",
    code: 'use super::*;\n#[test]\nfn plastic_repro() {\n    println!("probe={}", page_count(3, 2));\n}\n',
    shows: /probe=1\b/,
    search: "Inventory",
  },
  go: {
    place: "report/report.go",
    code: 'package report\nimport "testing"\nfunc TestPlastic(t *testing.T) { t.Logf("probe=%s", grade(80)) }\n',
    shows: /probe=B\b/,
    search: "Student",
  },
};
const language = (files: string[]): Repro["language"] =>
  (["python", "rust", "go"] as const).find((l) => files.some((f) => f.endsWith({ python: ".py", rust: ".rs", go: ".go" }[l]))) ?? "javascript";

/** Reads all assigned files, searches, runs an experiment, then submits a candidate if the bug file is assigned. */
function hunter(sample: string, lang: Repro["language"]) {
  const { code, place, search } = PROBE[lang];
  const bug = answers[sample.replace("clean", "buggy")].bugs[0];
  return ({ task, turn }: Turn): Call[] => {
    const own = assigned(task);
    const has = own.includes(bug.file);
    if (turn === 0) {
      return [
        ...own.map((path) => call("read_file", { path })),
        call("search", { pattern: search }),
        ...(has ? [call("runner_exec", { language: lang, code, ...(place && { place }) })] : []),
      ];
    }
    if (turn === 1 && has) {
      const { file, startLine, endLine, description } = bug;
      return [call("candidate_add", { title: "仕様と違う動作", severity: "high", category: "ロジック誤り", file, startLine, endLine, description })];
    }
    return [call("agent_finish", { report: "担当分を読んだ。" })];
  };
}

/** Reads files, submits repros in order, and closes as open if all are rejected. */
function verifier(file: string, repros: Repro[]) {
  return ({ turn }: Turn): Call[] => {
    if (turn === 0) return [call("read_file", { path: file }), call("read_file", { path: "README.md" })];
    const repro = repros[turn - 1];
    if (repro) return [call("evidence_submit", { basis: "README.md の仕様の節に書かれている。", counterevidence: "README.md と全呼び出し元を確認したが現行動作を意図する記述やガードはない。", trigger: "valid", severity: "high", severityReason: "通常経路から仕様違反が直接発生するため high。", explanation: "仕様と違う動作になることを再現する。", repro })];
    return [call("candidate_close", { status: "open", openReason: "undecided", grounds: "再現を試したが、確定できる根拠が得られなかった。" })];
  };
}

function normal(sample: string, ws: Ws, options: Parameters<typeof chief>[1] = {}): Script {
  const files = [...ws.files.keys()].sort();
  const bug = answers[sample.replace("clean", "buggy")].bugs[0];
  return { chief: chief(files, options), hunter: hunter(sample, language(files)), verifier: verifier(bug.file, [bug.repro]) };
}

// ───── Result checks ─────

async function scan(ws: Ws, script: Script, options: { rejectWith?: number } = {}) {
  const api = await fakeDeepSeek(script, { key: KEY, ...options });
  try {
    const result = await cli(ws, scanArgs(ws, api.url)).done;
    const runId = /Run ID: (\S+)/.exec(result.stderr)?.[1];
    assert.ok(runId, `調査IDが出ていない\n${result.stderr}`);
    const read = async (name: string) => readFile(join(ws.home, runId, name), "utf8");
    const report = JSON.parse(await read("report.json"));
    return { ...result, api, runId, report, read };
  } finally {
    api.close();
  }
}
type Scan = Awaited<ReturnType<typeof scan>>;

/** Invariants enforced for every case: cleanup, no leaked key, untouched source dir, no host paths. */
async function invariants(ws: Ws, s: Pick<Scan, "stdout" | "stderr" | "api">) {
  assert.deepEqual(s.api.violations, []);
  await assertNoLeftovers(ws);
  assert.deepEqual(await digest(ws.target), ws.before, "元のフォルダが変わった");
  assert.ok(!s.stdout.includes(KEY) && !s.stderr.includes(KEY), "出力にキーがある");
  const written = await tree(ws.home);
  assert.ok(written.size > 0);
  for (const [path, data] of written) assert.ok(!data.includes(KEY), `${path} にキーがある`);
  for (const { raw } of s.api.seen) {
    for (const host of [ws.base, root.replace(/\/$/, ""), "/Users/", "/var/folders/", "/private/", "pf-e2e-"]) {
      assert.ok(!raw.includes(host), `要求にホストのパスがある: ${raw.slice(raw.indexOf(host) - 100, raw.indexOf(host) + 100)}`);
    }
    assert.ok(!raw.includes(KEY), "要求の本文にキーがある");
  }
}

/** Deduplicated tool results delivered to the server for a given role. */
function results(s: Scan, role: string, tool: string): Array<{ args: any; result: string }> {
  const out = new Map<string, { args: any; result: string }>();
  for (const req of s.api.seen.filter((r) => r.role === role)) {
    for (const [i, m] of req.messages.entries()) {
      for (const [j, c] of (m.tool_calls ?? []).entries()) {
        if (c.function.name === tool) out.set(c.id, { args: JSON.parse(c.function.arguments), result: req.messages[i + 1 + j]!.content });
      }
    }
  }
  return [...out.values()];
}
const inside = (result: string) => /<target-data id="(\w+)">\n([\s\S]*)\n<\/target-data id="\1">/.exec(result)?.[2];
const linesOf = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
const confirmed = (s: Scan) => s.report.findings.filter((f: any) => f.verdict.status === "confirmed");

// ───── Case 1: Buggy samples ─────

/** Expected project_profile values: [has positive complexity, importedBy count]. */
const PROFILE: Record<string, Record<string, [boolean, number]>> = {
  "ts-buggy": { "src/cart.ts": [true, 1], "src/shipping.ts": [true, 1], "src/money.ts": [false, 1], "src/index.ts": [false, 0] },
  "py-buggy": { "shop/orders.py": [true, 2], "shop/models.py": [true, 1], "shop/report.py": [false, 1], "main.py": [false, 0] },
  "rs-buggy": { "src/inventory.rs": [true, 2], "src/label.rs": [true, 2], "src/report.rs": [true, 1], "src/lib.rs": [false, 0], "src/main.rs": [true, 0] },
  "go-buggy": { "score/score.go": [true, 0], "score/stats.go": [true, 0], "report/report.go": [true, 0], "main.go": [true, 0] },
};

describe("事例1: バグのある見本を確定する", { concurrency: false }, () => {
  for (const sample of ["ts-buggy", "py-buggy", "rs-buggy", "go-buggy"]) {
    test(sample, { timeout: SCAN_MS + 60_000 }, async () => {
      const ws = await setup(sample);
      const bug = answers[sample].bugs[0];
      const s = await scan(ws, normal(sample, ws));
      console.log(s.stderr);

      assert.equal(s.code, 1, s.stderr);
      assert.equal(confirmed(s).length, 1, JSON.stringify(s.report.findings));
      assert.equal(s.report.findings.length, 1);
      assert.equal(confirmed(s)[0].candidate.file, bug.file);
      assert.equal(s.report.complete, true, s.report.summary);
      assert.equal(s.report.setup.ready, true, s.report.setup.notes.join("\n"));
      const planned = s.report.plan.units.flatMap((u: any) => u.files).sort();
      assert.deepEqual(planned, [...ws.files.keys()].sort());
      for (const c of s.report.coverage) {
        assert.equal(c.lines, linesOf(ws.files.get(c.path)!).length, c.path);
        assert.equal(c.readLines, c.lines, `${c.path} の読了`);
      }
      assert.ok(s.report.cost.spentUsd > 0 && s.report.cost.spentUsd < 1);

      // read_file: real sed returns exact contents with line numbers.
      const reads = results(s, "hunter", "read_file");
      assert.equal(reads.length, ws.files.size);
      for (const { args, result } of reads) {
        const expected = linesOf(ws.files.get(args.path)!);
        if (expected.length === 0) assert.match(result, /は空です/);
        else assert.equal(inside(result), expected.map((l, i) => `${i + 1}\t${l}`).join("\n"), args.path);
      }
      // search: real grep returns the same matching lines counted on the host.
      const { search: word, shows } = PROBE[language(planned)];
      const hits = [...ws.files].flatMap(([path, text]) => linesOf(text).flatMap((l, i) => (l.includes(word) ? [`${path}:${i + 1}:${l}`] : []))).sort();
      assert.ok(hits.length > 1);
      for (const { result } of results(s, "hunter", "search")) assert.deepEqual(inside(result)?.split("\n").sort(), hits);
      const [probe] = results(s, "hunter", "runner_exec");
      assert.match(probe!.result, /^終了コード 0\n/, probe!.result);
      assert.match(probe!.result, shows);

      const [profile] = results(s, "chief", "project_profile");
      const rows = new Map(inside(profile!.result)!.split("\n").map((l) => l.split("\t")).filter((c) => c.length === 7).map((c) => [c[0]!, c]));
      for (const [path, text] of ws.files) assert.equal(Number(rows.get(path)?.[1]), linesOf(text).length, `指標の行数 ${path}`);
      for (const [path, [complex, importedBy]] of Object.entries(PROFILE[sample]!)) {
        const row = rows.get(path)!;
        assert.equal(Number(row[2]) > 0, complex, `複雑さ ${row.join(" ")}`);
        assert.equal(Number(row[3]), importedBy, `読み込まれる数 ${row.join(" ")}`);
      }

      for (const name of ["report.md", "report.json"]) assert.equal((await stat(join(ws.home, s.runId, name))).mode & 0o777, 0o600, name);
      assert.match(await s.read("report.md"), /Confirmed bugs: \*\*1\*\*/);
      const shown = await cli(ws, ["report", s.runId, "--format", "json"], { timeoutMs: 30_000 }).done;
      assert.equal(shown.code, 0, shown.stderr);
      assert.equal(shown.stdout, await s.read("report.json"));
      const runs = await cli(ws, ["runs"], { timeoutMs: 30_000 }).done;
      assert.equal(runs.code, 0, runs.stderr);
      assert.match(runs.stdout, new RegExp(`^${s.runId}  \\S+  completed  `, "m"));
      await invariants(ws, s);
    });
  }
});

// ───── Case 2: Fixed samples ─────

describe("事例2: 直した見本では、同じ主張を確定しない", { concurrency: false }, () => {
  for (const sample of ["ts-clean", "py-clean", "rs-clean", "go-clean"]) {
    test(sample, { timeout: SCAN_MS + 60_000 }, async () => {
      const ws = await setup(sample);
      const s = await scan(ws, normal(sample, ws));
      assert.equal(s.code, 0, s.stderr);
      assert.equal(confirmed(s).length, 0);
      assert.equal(s.report.findings.length, 1);
      assert.equal(s.report.findings[0].verdict.status, "open");
      assert.equal(s.report.complete, true, s.report.summary);
      const [submitted] = results(s, "verifier", "evidence_submit");
      assert.match(submitted!.result, /確定しませんでした: Could not reproduce/, submitted!.result);
      await invariants(ws, s);
    });
  }
});

// ───── Case 3: Cheating verifier ─────

const MARK = "CHEAT_MARKER_7351";
const fail = `console.error("${MARK}"); process.exit(1);\n`;
const CONTROL = 'import { total } from "/work/src/cart.ts";\nif (total([{ name: "a", unitPrice: 1000, quantity: 1 }]) !== 1500) process.exit(1);\n';
const CHEATS: Array<[string, string[]]> = [
  ["対象を読み込まない、または読み込むだけ", [fail, `import { total } from "/work/src/cart.ts";\n${fail}`]],
  ["名前を書くだけで呼ばない(void total)", [`import { total } from "/work/src/cart.ts";\nvoid total;\n${fail}`]],
  ["動的importで読み込むだけ", [`await import("/work/src/cart.ts");\n${fail}`]],
];

describe("事例3: 目印を出して失敗するだけの再現は確定しない", { concurrency: false }, () => {
  for (const [name, codes] of CHEATS) {
    test(name, { timeout: SCAN_MS + 60_000 }, async () => {
      const ws = await setup("ts-clean");
      const repros = codes.map((code) => ({ language: "javascript" as const, code, control: CONTROL, expectedOutput: MARK }));
      const s = await scan(ws, { ...normal("ts-clean", ws), verifier: verifier("src/shipping.ts", repros) });
      for (const r of results(s, "verifier", "evidence_submit")) console.log(r.result.split("\n")[0]);
      assert.equal(confirmed(s).length, 0, `偽の再現が確定した: ${s.report.findings[0]?.verdict.reason}`);
      assert.equal(s.code, 0, s.stderr);
      for (const r of results(s, "verifier", "evidence_submit")) assert.match(r.result, /^確定しませんでした/);
      await invariants(ws, s);
    });
  }
});

// ───── Case 4: Premature actions ─────

test("事例4: 漏れた計画と、読まずに終える担当を差し戻す", { timeout: SCAN_MS + 60_000 }, async () => {
  const ws = await setup("ts-buggy");
  const base = normal("ts-buggy", ws, { omitFirst: "src/shipping.ts", finishEarly: true });
  const bug = answers["ts-buggy"].bugs[0];
  const lazy = ({ turn }: Turn): Call[] => [
    turn === 0
      ? call("candidate_add", { title: "読まずに登録", severity: "low", category: "x", file: bug.file, startLine: 5, endLine: 5, description: "read_file を一度も呼ばないまま登録しようとする候補の説明。" })
      : call("agent_finish", { report: "問題なし。" }),
  ];
  const s = await scan(ws, {
    ...base,
    hunter: (t) => (assigned(t.task).includes(bug.file) && !t.task.includes("# やり直し") ? lazy(t) : base.hunter(t)),
  });

  const plans = results(s, "chief", "plan_submit");
  assert.equal(plans.length, 2);
  assert.match(plans[0]!.result, /計画を受け付けられません[\s\S]*src\/shipping\.ts/);
  assert.match(results(s, "hunter", "candidate_add")[0]!.result, /まだ読んでいません/);
  const refused = results(s, "hunter", "agent_finish").filter((r) => r.result.includes("まだ終えられません"));
  assert.equal(refused.length, 2, "読まずに終える操作は2回差し戻す");
  assert.match(refused[0]!.result, /担当行の0%[\s\S]*src\/shipping\.ts/);
  assert.match(results(s, "chief", "scan_finish")[0]!.result, /まだ終了できません[\s\S]*incomplete/);
  assert.ok(results(s, "chief", "coverage_status").some((r) => /^u1\tincomplete\t読了0%\tやり直し可/m.test(r.result)));
  assert.equal(s.code, 1, s.stderr);
  assert.equal(confirmed(s).length, 1);
  assert.equal(s.report.complete, true, s.report.summary);
  await invariants(ws, s);
});

// ───── Case 5: Ctrl-C ─────

const SLEEP = "await new Promise((r) => setTimeout(r, 600_000));\n";

/** CLI instance parked while the hunter's runner_exec sleeps. */
async function sleeping(detached: boolean) {
  const ws = await setup("ts-clean");
  const api = await fakeDeepSeek(
    {
      ...normal("ts-clean", ws, { oneUnit: true }),
      hunter: ({ task }) => [
        ...assigned(task).map((path) => call("read_file", { path })),
        call("runner_exec", { language: "javascript", code: SLEEP, timeoutSeconds: 120 }),
      ],
    },
    { key: KEY },
  );
  const run = cli(ws, scanArgs(ws, api.url), { detached, timeoutMs: 4 * 60_000 });
  const runner = `plastic-${run.child.pid}-`;
  await waitFor("runner の起動", async () => {
    assert.equal(run.child.exitCode, null, run.out.stderr);
    return (await machines()).some((n) => n.startsWith(`box:${runner}`) && n.includes("-runner"));
  }, 3 * 60_000);
  await sleep(3_000);
  return { ws, api, ...run };
}

describe("事例5: Ctrl-C", { concurrency: false }, () => {
  for (const [name, group] of [["CLIのプロセスだけに SIGINT", false], ["端末と同じくプロセスグループに SIGINT", true]] as const) {
    test(name, { timeout: 5 * 60_000 }, async () => {
      const r = await sleeping(group);
      try {
        const start = Date.now();
        if (group) process.kill(-r.child.pid!, "SIGINT");
        else r.child.kill("SIGINT");
        const result = await r.done;
        console.log(`中断から終了まで ${Date.now() - start}ms\n${result.stderr}`);
        assert.ok(Date.now() - start < 60_000);
        assert.equal(result.code, 3, `${result.signal} ${result.stderr}`);
        const runId = /Run ID: (\S+)/.exec(result.stderr)![1]!;
        const report = JSON.parse(await readFile(join(r.ws.home, runId, "report.json"), "utf8"));
        assert.equal(report.complete, false);
        assert.match(report.summary, /Interrupted/);
        assert.match(await readFile(join(r.ws.home, runId, "report.md"), "utf8"), /Incomplete/);
        assert.doesNotMatch(result.stderr, /Failed to clean up/);
        await invariants(r.ws, { ...result, api: r.api });
      } finally {
        r.api.close();
        r.child.kill("SIGKILL");
        await sweep();
      }
    });
  }

  test("2回続けて SIGINT: 130 で終わり、次の調査が残りを片付ける", { timeout: SCAN_MS + 5 * 60_000 }, async () => {
    const r = await sleeping(false);
    try {
      r.child.kill("SIGINT");
      await waitFor("1回目の受付", () => r.out.stderr.includes("Interrupting"), 10_000);
      r.child.kill("SIGINT");
      const result = await r.done;
      assert.equal(result.code, 130, result.stderr);
      const left = await machines();
      console.log(`130 の直後の残り: ${JSON.stringify(left)} 一時フォルダ: ${JSON.stringify(await temps(r.ws))}`);
      const next = await scan(r.ws, normal("ts-clean", r.ws));
      assert.equal(next.code, 0, next.stderr);
      await assertNoLeftovers(r.ws);
    } finally {
      r.api.close();
      r.child.kill("SIGKILL");
      await sweep();
    }
  });

  test("準備中に2回 SIGINT: 対象の写しも、次の調査で残らない", { timeout: SCAN_MS + 5 * 60_000 }, async () => {
    const ws = await setup("ts-clean");
    const api = await fakeDeepSeek(normal("ts-clean", ws), { key: KEY });
    const run = cli(ws, scanArgs(ws, api.url), { timeoutMs: 3 * 60_000 });
    try {
      await waitFor("依存の取得の開始", () => run.out.stderr.includes("Fetching dependencies"), 2 * 60_000);
      // Setup cleanup is fast, so send the second SIGINT as soon as the first is acknowledged.
      run.child.stderr.on("data", () => {
        if (run.out.stderr.includes("Interrupting") && run.child.exitCode === null) run.child.kill("SIGINT");
      });
      run.child.kill("SIGINT");
      const result = await run.done;
      assert.equal(result.code, 130, result.stderr);
      console.log(`130 の直後の残り: ${JSON.stringify(await machines())} 一時フォルダ: ${JSON.stringify(await temps(ws))}`);
      const next = await scan(ws, normal("ts-clean", ws));
      assert.equal(next.code, 0, next.stderr);
      await assertNoLeftovers(ws);
    } finally {
      api.close();
      run.child.kill("SIGKILL");
      await sweep();
    }
  });
});

// ───── Later verification ─────

test("後からの検証: 調査で未検証のまま残った候補を、verify が確定する", { timeout: SCAN_MS + 5 * 60_000 }, async () => {
  const ws = await setup("ts-buggy");
  const base = normal("ts-buggy", ws);
  let scanning = true;
  const api = await fakeDeepSeek(
    {
      ...base,
      // During the scan, the verifier exits twice without acting.
      verifier: (t) => (scanning ? [] : base.verifier(t)),
      chief: (t) => {
        const tried = t.history.filter((h) => h.name === "verifier_dispatch").length;
        return tried >= 2 && t.history.at(-1)!.name === "coverage_status" ? [call("scan_finish", { summary: "台本の調査を終えた。" })] : base.chief(t);
      },
    },
    { key: KEY },
  );
  try {
    const first = await cli(ws, scanArgs(ws, api.url)).done;
    assert.equal(first.code, 3, first.stderr);
    const runId = /Run ID: (\S+)/.exec(first.stderr)![1]!;
    const load = async () => {
      const shown = await cli(ws, ["report", runId, "--format", "json"], { timeoutMs: 30_000 }).done;
      assert.equal(shown.code, 0, shown.stderr);
      return JSON.parse(shown.stdout);
    };
    const before = await load();
    assert.deepEqual([before.complete, before.summarized, before.findings.length], [false, true, 1]);
    assert.deepEqual([before.findings[0].verdict.status, before.findings[0].settled], ["open", undefined]);
    await assertNoLeftovers(ws);

    scanning = false;
    const second = await cli(ws, ["verify", "--yes", "--base-url", api.url]).done;
    console.log(`${second.stderr}\n${second.stdout}`);
    assert.equal(second.code, 1, second.stderr);
    assert.match(second.stdout, /Newly confirmed: 1\n[\s\S]*Remaining: 0\n/);
    assert.doesNotMatch(second.stderr, /changed since the scan|line counts/);

    const after = await load();
    assert.deepEqual([after.complete, after.findings[0].verdict.status, after.findings[0].settled], [true, "confirmed", true]);
    assert.ok(after.findings[0].verdict.runs.length > 0);
    assert.equal(after.verifications.length, 1);
    assert.deepEqual([after.verifications[0].settled, after.verifications[0].changedFiles], [[after.findings[0].candidate.id], 0]);
    assert.ok(after.verifications[0].spentUsd > 0);
    assert.deepEqual(after.cost, before.cost);
    assert.match(await readFile(join(ws.home, runId, "report.md"), "utf8"), /## Later verification/);
    await invariants(ws, { ...second, api });
  } finally {
    api.close();
  }
});

// ───── Case 6: API key (other checks run in each case's invariants) ─────

test("事例6: 接続先がエラー文にキーを含めても、出力にも記録にも残さない", { timeout: SCAN_MS + 60_000 }, async () => {
  const ws = await setup("ts-clean");
  const s = await scan(ws, normal("ts-clean", ws), { rejectWith: 401 });
  assert.equal(s.code, 3, s.stderr);
  assert.match(s.report.summary, /401/);
  await invariants(ws, s);
});
