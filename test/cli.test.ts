import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { progressSaver } from "../src/cli/progress.ts";
import { type CliDeps, run, type RunScan, type ScanParts } from "../src/cli/run.ts";
import { openReport } from "../src/cli/view.ts";
import { reportLang, rt } from "../src/i18n/index.ts";
import type { Finding, ProjectSandbox, ScanEvent, ScanJob, ScanReport, VerifyEvent } from "../src/contracts.ts";
import { ScriptedModel, type ScriptedReply } from "../src/model/scripted.ts";
import { openStore } from "../src/store/index.ts";
import type { Opening, ResultsSource } from "../src/ui/index.ts";
import { createState, openStart, press, resize, type State } from "../src/ui/results.ts";
import { KEY as KEYS } from "../src/ui/terminal.ts";
import { render } from "../src/ui/view.ts";
import { fakeProject, linesOf, turnOf } from "./scan-fakes.ts";

const root = mkdtempSync(join(tmpdir(), "plastic-cli-"));
after(() => rmSync(root, { recursive: true, force: true }));
const KEY = "sk-test-0123456789";

const confirmed: Finding = {
  candidate: {
    id: "c",
    unitId: "u",
    title: "境界\x1b[2J\nの誤り",
    severity: "high",
    category: "logic",
    file: "a.ts",
    startLine: 1,
    endLine: 1,
    description: "d",
  },
  evidence: null,
  verdict: { status: "confirmed", reason: "r", runs: [] },
};

type Options = Parameters<RunScan>[1];
const reportFor = (o: Options, extra: Partial<ScanReport> = {}): ScanReport => ({
  runId: o.runId,
  target: o.target,
  startedAt: new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  complete: true,
  summary: "総括",
  overview: "",
  plan: null,
  units: [],
  findings: [],
  coverage: [],
  excluded: [],
  setup: { languages: [], ready: true, notes: [] },
  cost: { limitUsd: o.budgetUsd !== undefined && Number.isFinite(o.budgetUsd) ? o.budgetUsd : null, spentUsd: 0 },
  models: [],
  ...extra,
});

interface Setup {
  env?: CliDeps["env"];
  tty?: boolean;
  answer?: string;
  runScan?: RunScan;
  openProject?: ScanParts["openProject"];
  show?: CliDeps["showResults"];
  download?: ScanParts["downloadRepository"];
  createModel?: CliDeps["createModel"];
}

let count = 0;
function setup(options: Setup = {}) {
  const base = join(root, String(count++));
  const target = join(base, "target");
  const home = join(base, "home");
  mkdirSync(target, { recursive: true });
  const state = { out: "", err: "", loaded: 0, opened: 0, closed: 0, exits: [] as number[], interrupt: () => {}, hangup: false, shown: [] as [Opening | undefined, ScanReport | undefined][], urls: [] as string[] };
  const stdin = Object.assign(new PassThrough(), { isTTY: options.tty ?? false });
  const stdout = Object.assign(new PassThrough(), { isTTY: options.tty ?? false }).on("data", (d) => (state.out += d));
  const stderr = new PassThrough().on("data", (d) => {
    state.err += d;
    if (String(d).includes("(y/N)")) setImmediate(() => stdin.end(options.answer ?? ""));
  });
  const project = {
    files: [],
    excluded: [],
    setup: { languages: [], ready: true, notes: [] },
    close: async () => void state.closed++,
  } as unknown as ProjectSandbox;
  const deps: CliDeps = {
    env: { DEEPSEEK_API_KEY: KEY, PLASTIC_HOME: home, HOME: base, XDG_DATA_HOME: join(base, "xdg-data"), XDG_CONFIG_HOME: join(base, "xdg-config"), ...options.env },
    cwd: base,
    projectRoot: base,
    stdin,
    stdout,
    stderr,
    createModel: options.createModel ?? (() => new ScriptedModel(() => ({ costUsd: 0.25 }))),
    async loadScanParts() {
      state.loaded++;
      return {
        openProject: options.openProject ?? (async () => (state.opened++, project)),
        judge: async () => confirmed.verdict,
        collectProfile: async () => ({ files: [] }),
        runScan: options.runScan ?? (async (_, o) => reportFor(o)),
        downloadRepository: options.download ?? (async () => assert.fail("取得しないはず")),
      };
    },
    async showResults(source, opening) {
      if (options.show) return options.show(source, opening);
      if (opening?.scan) await source.scan(opening.scan.target, opening.scan.budgetUsd, () => {}).done.catch(() => {});
      state.shown.push([opening, source.load(opening?.runId ?? source.runs()[0]!.id)]);
    },
    openUrl: (url) => void state.urls.push(url),
    onInterrupt(handler, o) {
      state.interrupt = handler;
      state.hangup = o?.hangup ?? false;
      return () => {};
    },
    exit: (code) => void state.exits.push(code),
  };
  const cli = (...argv: string[]) => {
    state.out = state.err = "";
    return run(argv, deps);
  };
  const runIds = () => readdirSync(home).filter((n) => /^\d{8}-/.test(n));
  const saved = () => JSON.parse(readFileSync(join(home, runIds()[0]!, "report.json"), "utf8")) as ScanReport;
  /** CLI-only --base-url has no config env list, so tests that need a custom origin save a key for it. */
  const saveOrigin = (origin: string) => {
    mkdirSync(join(base, "xdg-data", "plastic-finder"), { recursive: true });
    const path = join(base, "xdg-data", "plastic-finder", "credentials.json");
    const prev = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as { keys?: Record<string, string> }) : { keys: {} };
    writeFileSync(path, JSON.stringify({ ...prev, keys: { ...prev.keys, [origin]: KEY } }));
  };
  return { base, target, home, state, deps, cli, runIds, saved, saveOrigin };
}

test("調査して報告を保存し、report と runs で読める", async () => {
  const s = setup();
  assert.equal(await s.cli("scan", s.target, "--yes", "--out", "out"), 0);
  const [id] = s.runIds();
  assert.match(s.state.out, /0 confirmed bugs does not mean there are no bugs/);
  for (const name of ["report.md", "report.json", "report.html"]) assert.equal(statSync(join(s.home, id!, name)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(s.base, "out")).sort(), [`plastic-${id}.html`, `plastic-${id}.json`, `plastic-${id}.md`]);
  assert.deepEqual(readdirSync(s.target), []);
  assert.equal(s.state.closed, 1);

  assert.equal(await s.cli("runs"), 0);
  assert.ok(s.state.out.includes(id!));
  assert.equal(await s.cli("report", id!), 0);
  assert.match(s.state.out, /^# Scan report/);
  assert.equal(await s.cli("report", id!, "--format", "json"), 0);
  assert.equal(JSON.parse(s.state.out).runId, id);
});

test("同時に動かす数の既定は6。VMの数は指定せず、部品に任せる", async () => {
  const seen: number[] = [];
  let given: object | undefined;
  const s = setup({
    runScan: async (_, o) => (seen.push(o.maxParallel), reportFor(o)),
    openProject: async (_, o) => ((given = o), { files: [], excluded: [], setup: { languages: [], ready: true, notes: [] }, close: async () => {} } as unknown as ProjectSandbox),
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.equal(await s.cli("scan", s.target, "--yes", "--parallel", "3"), 0);
  assert.deepEqual(seen, [6, 3]);
  assert.ok(given && !("maxRunners" in given));
  assert.equal(await s.cli("--help"), 0);
  assert.match(s.state.out, /--parallel N .*\(1-16\)\. Default 6/);
});

test("端末では report と runs が画面を開き、文字だけの指定やパイプでは開かない", async () => {
  const s = setup({ tty: true });
  assert.equal(await s.cli("report"), 2);
  assert.match(s.state.err, /no runs with a report/);
  assert.equal(await s.cli("runs"), 0);
  assert.match(s.state.out, /No runs/);
  assert.equal(await s.cli("scan", s.target, "--yes", "--plain"), 0);
  const [id] = s.runIds();
  // Do not treat an unfinished run as the "latest report"
  const store = openStore(join(s.home, "plastic.db"));
  store.createRun({ id: "29990101-000000-abcdef", target: s.target, startedAt: "2999-01-01T00:00:00.000Z", limitUsd: 1 });
  store.close();
  assert.equal(s.state.shown.length, 0);

  for (const argv of [["report"], ["report", id!], ["runs"]]) assert.equal(await s.cli(...argv), 0);
  assert.deepEqual(s.state.shown.map(([opening, report]) => [opening, report?.runId]), [[{ runId: id }, id], [{ runId: id }, id], [undefined, undefined]]);
  assert.equal(s.state.out, "");

  for (const argv of [["report", "--plain"], ["report", id!, "--format", "md"]]) {
    assert.equal(await s.cli(...argv), 0);
    assert.match(s.state.out, /^# Scan report/);
  }
  assert.equal(await s.cli("runs", "--plain"), 0);
  assert.ok(s.state.out.includes(id!));
  s.deps.env.TERM = "dumb";
  assert.equal(await s.cli("report"), 0);
  assert.match(s.state.out, /^# Scan report/);
  delete s.deps.env.TERM;
  s.deps.stdout = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("report"), 0);
  assert.equal(s.state.shown.length, 3);
});

test("終了コード: 確定あり1、未完了3、端末の制御文字は出さない", async () => {
  const bug = setup({ runScan: async (_, o) => reportFor(o, { findings: [confirmed], complete: false }) });
  assert.equal(await bug.cli("scan", bug.target, "--yes"), 1);
  assert.match(bug.state.out, /境界 の誤り/);
  assert.doesNotMatch(bug.state.out, /\x1b/);
  const partial = setup({
    runScan: async (_, o) => {
      o.onProgress!("進捗\x1b[31m\n偽の行");
      return reportFor(o, { complete: false });
    },
  });
  assert.equal(await partial.cli("scan", partial.target, "--yes"), 3);
  assert.match(partial.state.err, /進捗 偽の行/);
  assert.doesNotMatch(partial.state.err, /\x1b/);
});

test("引数の誤りは2で、調査を始めない", async () => {
  const s = setup();
  for (const argv of [
    [],
    ["scan"],
    ["nope"],
    ["scan", s.target, "--budget", "0"],
    ["scan", s.target, "--budget", "abc"],
    ["scan", s.target, "--parallel", "1.5"],
    ["scan", join(s.base, "missing")],
    ["scan", s.target, "--api-key=sk-secret-value"],
    ["report", "../../etc/passwd"],
    ["report", "20260101-000000-abcdef"],
    ["report", "20260101-000000-abcdef", "--format", "xml"],
    ["report", "20260101-000000-abcdef", "--budget", "5"],
    ["runs", "--budget", "5"],
  ]) {
    assert.equal(await s.cli(...argv, ...(argv[0] === "scan" ? ["--yes"] : [])), 2, argv.join(" "));
    assert.doesNotMatch(s.state.err, /sk-secret-value/);
  }
  assert.equal(await s.cli("--help"), 0);
  assert.match(s.state.out, /Exit codes/);
  assert.equal(s.state.loaded, 0);
});

test("保存先が対象の中なら、リンク経由でも書かずに止める", async () => {
  const s = setup();
  symlinkSync(s.target, join(s.base, "link"));
  for (const argv of [
    ["--out", join(s.target, "r")],
    ["--out", "link/r"],
    ["--out", "target"],
  ]) {
    assert.equal(await s.cli("scan", s.target, "--yes", ...argv), 2);
  }
  s.deps.env.PLASTIC_HOME = join(s.target, "runs");
  assert.equal(await s.cli("scan", s.target, "--yes"), 2);
  assert.deepEqual(readdirSync(s.target), []);
});

test("キーがなければVMを開く前に止め、設定方法を示す", async () => {
  const s = setup({ env: { DEEPSEEK_API_KEY: "  " } });
  assert.equal(await s.cli("scan", s.target, "--yes"), 2);
  assert.match(s.state.err, /export DEEPSEEK_API_KEY/);
  assert.equal(s.state.loaded, 0);
});

test("同意: 端末でなければ --yes が必要で、--yes は記憶しない", async () => {
  const s = setup();
  assert.equal(await s.cli("scan", s.target), 2);
  assert.match(s.state.err, /will be sent to api\.deepseek\.com/);
  assert.doesNotMatch(s.state.err, /history/i);
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.equal(await s.cli("scan", s.target), 2);
  assert.equal(s.state.opened, 1);
});

test("同意: 端末では尋ね、送信先ごとに記憶する", async () => {
  for (const answer of ["n\n", "\n", ""]) {
    const no = setup({ tty: true, answer });
    assert.equal(await no.cli("scan", no.target), 2);
    assert.equal(no.state.loaded, 0);
    assert.ok(!existsSync(join(no.home, "consent.json")));
  }
  const s = setup({ tty: true, answer: "y\n" });
  assert.equal(await s.cli("scan", s.target), 0);
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("scan", s.target), 0);
  assert.match(s.state.err, /consent already given/);
  s.saveOrigin("https://other.example");
  assert.equal(await s.cli("scan", s.target, "--base-url", "https://other.example/v1", "--prices", "cacheHit=1,cacheMiss=1,output=1"), 2);
  assert.match(s.state.err, /API key is also sent to other\.example/);
});

test("--base-url は https かループバックだけ", async () => {
  const s = setup();
  for (const bad of ["http://example.com", "ftp://x", "nonsense", "https://u:pw-secret@h.example", "http://127.0.0.1.example.com"]) {
    assert.equal(await s.cli("scan", s.target, "--yes", "--base-url", bad), 2, bad);
    assert.doesNotMatch(s.state.err, /pw-secret/);
  }
  for (const good of ["http://localhost:8080", "http://127.0.0.1/v1", "http://[::1]:1"]) {
    s.saveOrigin(new URL(good).origin);
    assert.equal(await s.cli("scan", s.target, "--yes", "--base-url", good), 0, good);
  }
});

test("Ctrl-C は1回目で部分的な報告を書き、2回目ですぐ終える", async () => {
  const s = setup({
    runScan: async (deps, o) => {
      await deps.model.complete({ messages: [], tools: [], maxTokens: 1, intensity: "medium", signal: o.signal });
      s.state.interrupt();
      assert.ok(o.signal.aborted);
      s.state.interrupt();
      o.signal.throwIfAborted();
      return reportFor(o);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 3);
  assert.deepEqual(s.state.exits, [130]);
  assert.equal(s.state.hangup, true);
  assert.equal(s.saved().complete, false);
  assert.equal(s.saved().cost.spentUsd, 0.25);
  assert.match(s.saved().summary, /Interrupted/);
  assert.equal(s.state.closed, 1);
});

test("VMを開けなければ2。エラー文にキーがあっても出力しない", async () => {
  const s = setup({
    openProject: async () => {
      throw new Error(`起動失敗 ${KEY}`);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 2);
  assert.match(s.state.err, /起動失敗 \*\*\*/);
  const [id] = s.runIds();
  const written = readFileSync(join(s.home, id!, "report.md"), "utf8") + readFileSync(join(s.home, id!, "report.json"), "utf8");
  assert.ok(!(s.state.out + s.state.err + written).includes(KEY));
});

test("main.ts は直接実行できる", () => {
  const main = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));
  const env = { PATH: process.env.PATH, PLASTIC_HOME: join(root, "main"), HOME: root, XDG_DATA_HOME: join(root, "xdg-data"), XDG_CONFIG_HOME: join(root, "xdg-config") };
  const help = spawnSync(process.execPath, [main, "--help"], { env, encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /plastic scan/);
  assert.equal(help.stderr, "");
  const scan = spawnSync(process.execPath, [main, "scan", root, "--yes"], { env, encoding: "utf8" });
  assert.equal(scan.status, 2);
});

test("料金が分からないモデルや接続先には --prices が必要", async () => {
  const s = setup();
  const passed: unknown[] = [];
  const createModel = s.deps.createModel;
  s.deps.createModel = (o) => (passed.push(o.prices), createModel(o));
  const scan = (...argv: string[]) => s.cli("scan", s.target, "--yes", ...argv);

  for (const argv of [["--model", "other"], ["--base-url", "https://h.example"], ["--base-url", "https://api.deepseek.com.example"]]) {
    assert.equal(await scan(...argv), 2, argv.join(" "));
    assert.match(s.state.err, /--prices cacheHit=N,cacheMiss=N,output=N or/);
  }
  for (const bad of ["1,2,3", "cacheHit=1,cacheMiss=2", "cacheHit=0,cacheMiss=1,output=1", "cacheHit=1,cacheMiss=1,cacheMiss=1", "a=1,cacheMiss=1,output=1"]) {
    assert.equal(await scan(`--prices=${bad}`), 2, bad);
  }
  assert.equal(s.state.loaded, 0);

  s.saveOrigin("http://127.0.0.1:1");
  s.saveOrigin("https://h.example");
  for (const argv of [["--model", "deepseek-flash"], ["--base-url", "https://api.deepseek.com/v1"], ["--base-url", "http://127.0.0.1:1"]]) {
    assert.equal(await scan(...argv), 0, argv.join(" "));
    assert.match(s.state.err, /cached input 0\.003 \/ input 0\.15 \/ output 0\.6/);
  }
  assert.equal(await scan("--model", "other", "--base-url", "https://h.example", "--prices", "cacheHit=0.1,cacheMiss=1,output=2"), 0);
  assert.match(s.state.err, /cached input 0\.1 \/ input 1 \/ output 2/);
  assert.deepEqual(passed.at(-1), { cacheHit: 0.1, cacheMiss: 1, output: 2 });
  assert.equal(await s.cli("--help"), 0);
  assert.match(s.state.out, /--prices cacheHit=N,cacheMiss=N,output=N/);
});

/** Install a SQLite trigger that fails only the given operation (simulates a full disk or lock). */
function breakDb(home: string, operation: "INSERT" | "UPDATE") {
  openStore(join(home, "plastic.db")).close();
  const db = new DatabaseSync(join(home, "plastic.db"));
  db.exec(`CREATE TRIGGER broken BEFORE ${operation} ON runs BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
  db.close();
}

const found: RunScan = async (_, o) => reportFor(o, { findings: [confirmed] });

test("記録に失敗しても報告書は残り、終了コードは変わらない", async () => {
  const s = setup({ runScan: found });
  breakDb(s.home, "UPDATE");
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.match(s.state.err, /Warning: could not save the run record/);
  assert.match(s.state.out, /Confirmed bugs: 1\b/);
  assert.equal(s.saved().findings.length, 1);
  assert.equal(s.state.closed, 1);
});

test("報告書を書けなければ、画面に内容を出して伝える", async () => {
  for (const broken of [false, true]) {
    let home = "";
    const s = setup({
      runScan: async (deps, o) => {
        writeFileSync(join(home, o.runId), "フォルダを作れないようにする");
        return found(deps, o);
      },
    });
    home = s.home;
    if (broken) breakDb(home, "UPDATE");
    assert.equal(await s.cli("scan", s.target, "--yes"), 1);
    assert.match(s.state.err, /Warning: could not save the report:/);
    assert.match(s.state.out, /境界 の誤り/);
    assert.match(s.state.out, /# Scan report/);
    assert.doesNotMatch(s.state.out, /\x1b/);
  }
});

test("記録を始められなければ、VMを開かない", async () => {
  const s = setup();
  breakDb(s.home, "INSERT");
  assert.equal(await s.cli("scan", s.target, "--yes"), 2);
  assert.match(s.state.err, /database or disk is full/);
  assert.equal(s.state.opened, 0);
});

test("設定ファイルの接続先を使い、引数で変えたときは設定の料金を流用しない", async () => {
  const s = setup();
  const passed: unknown[] = [];
  const createModel = s.deps.createModel;
  s.deps.createModel = ({ apiKey: _, ...rest }) => (passed.push(rest), createModel({ apiKey: "", ...rest }));
  const file = join(s.deps.projectRoot, "plastic.config.json");
  const config = { baseUrl: "https://h.example/v1", model: "m", prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 }, contextTokens: 328_000, stream: false };
  writeFileSync(file, JSON.stringify(config));
  s.saveOrigin("https://h.example");
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.match(s.state.err, /sent to h\.example/);
  assert.deepEqual(passed.at(-1), { ...config, prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 } });
  assert.equal(await s.cli("scan", s.target, "--yes", "--model", "other"), 2);
  assert.equal(await s.cli("scan", s.target, "--yes", "--base-url", "https://api.deepseek.com"), 0);
  assert.deepEqual(passed.at(-1), { baseUrl: "https://api.deepseek.com" });

  for (const bad of ["{", JSON.stringify({ ...config, apiKey: "x" }), JSON.stringify({ modle: "m" }), JSON.stringify({ ...config, effort: "high" }), JSON.stringify({ roles: { mapper: { effort: "low" } } })]) {
    writeFileSync(file, bad);
    assert.equal(await s.cli("scan", s.target, "--yes"), 2, bad);
    assert.match(s.state.err, /Error in plastic\.config\.json/);
    if (bad.includes("effort")) assert.match(s.state.err, /effort/);
  }
  assert.equal(passed.length, 2);
});

// ───── Scanning in the TUI ─────

/** Instead of opening the interactive UI, start the scan and wait until it finishes. */
const untilDone = (events: ScanEvent[] = []): NonNullable<Setup["show"]> => async (source, opening) => {
  await source.scan(opening!.scan!.target, opening!.scan!.budgetUsd, (e) => events.push(e)).done.catch(() => {});
};
/** Fake scan that stays running until aborted. */
const untilStopped: RunScan = async (_, o) => {
  o.onReady!({ snapshot: () => reportFor(o, { complete: false, summary: "", overview: `途中 ${KEY}` }), resume() {}, finish() {} });
  o.onEvent!({ type: "ready" });
  await new Promise((resolve) => o.signal.addEventListener("abort", resolve, { once: true }));
  return reportFor(o, { complete: false, findings: [confirmed] });
};

test("端末では、同意を尋ねてから画面で調べ、終了コードは文字だけのときと同じ", async () => {
  const cases: Array<[number, Partial<ScanReport>]> = [[0, {}], [1, { complete: false, findings: [confirmed] }], [3, { complete: false }]];
  for (const [code, extra] of cases) {
    const events: ScanEvent[] = [];
    let opened: Opening | undefined;
    const s = setup({
      tty: true,
      answer: "y\n",
      runScan: async (_, o) => {
        o.onProgress!("文字だけの経過");
        o.onEvent!({ type: "note", message: `知らせ ${KEY}` });
        return reportFor(o, extra);
      },
      show: async (source, opening) => {
        opened = opening;
        assert.match(s.state.err, /\(y\/N\)/);
        const before = s.state.out + s.state.err;
        await untilDone(events)(source, opening);
        assert.equal(s.state.out + s.state.err, before);
      },
    });
    assert.equal(await s.cli("scan", "target", "--budget", "2", "--out", "out"), code);
    assert.deepEqual(opened, { scan: { target: s.target, budgetUsd: 2 } });
    assert.deepEqual(events, [{ type: "note", message: "知らせ ***" }]);
    assert.equal(s.state.out, "");
    assert.doesNotMatch(s.state.err, /文字だけの経過|Model:|Run ID/);
    assert.equal(readdirSync(join(s.base, "out")).length, 3);
    assert.equal(s.saved().complete, extra.complete ?? true);
    assert.deepEqual([s.state.closed, s.state.hangup], [1, true]);
  }
  const no = setup({ tty: true, answer: "n\n" });
  assert.equal(await no.cli("scan", no.target), 2);
  assert.equal(no.state.shown.length, 0);
});

test("--plain、TERM=dumb、パイプでは、画面を開かずに調べる", async () => {
  const s = setup({ tty: true });
  assert.equal(await s.cli("scan", s.target, "--yes", "--plain"), 0);
  assert.match(s.state.out, /Report: /);
  s.deps.env.TERM = "dumb";
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  delete s.deps.env.TERM;
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.equal(s.state.shown.length, 0);
});

test("画面で対象を開けなければ、仕事は失敗し、報告を残して2", async () => {
  let reason = "";
  const s = setup({
    tty: true,
    openProject: async (_, o) => {
      o.onProgress?.("準備中");
      throw new Error(`起動失敗 ${KEY}`);
    },
    show: async (source, opening) => {
      const events: ScanEvent[] = [];
      const job = source.scan(opening!.scan!.target, 1, (e) => events.push(e));
      await job.done.catch((e: Error) => (reason = e.message));
      assert.equal(job.snapshot(), undefined);
      assert.deepEqual(events.map((e) => e.type === "note" && e.message), ["準備中", "Stopped by an error: 起動失敗 ***"]);
      assert.equal(source.load(job.runId)!.complete, false);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 2);
  assert.equal(reason, "起動失敗 ***");
  assert.match(s.state.err, /Error: 起動失敗 \*\*\*\n$/);
  assert.match(s.saved().summary, /起動失敗/);
});

test("画面が閉じたときに動いている調査は、止めて後片付けを待つ。同時に動く仕事は1つだけ", async () => {
  const refused: string[] = [];
  let job: ScanJob | undefined;
  const s = setup({
    tty: true,
    runScan: untilStopped,
    show: async (source, opening) => {
      const ready = Promise.withResolvers<void>();
      job = source.scan(opening!.scan!.target, 1, (e) => e.type === "ready" && ready.resolve());
      assert.equal(job.snapshot(), undefined);
      await ready.promise;
      assert.equal(job.snapshot()!.overview, "途中 ***");
      for (const start of [() => source.scan(s.target, 1, () => {}), () => source.verify(job!.runId, 1, () => {})]) {
        assert.throws(start, (e: Error) => refused.push(e.message) > 0);
      }
      // The active scan appears in the list, though its stored report is still incomplete
      assert.deepEqual(source.runs().map((r) => [r.id, r.finishedAt, r.state]), [[job.runId, null, "running"]]);
      assert.deepEqual([source.load(job.runId)!.complete, source.load(job.runId)!.findings], [false, []]);
      assert.deepEqual(source.unverified(job.runId), []);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.deepEqual(refused, Array(2).fill("Another scan or verification is already running."));
  assert.match(s.state.err, /Stopping and cleaning up/);
  assert.equal(s.state.closed, 1);
  assert.equal(s.saved().findings.length, 1);
  assert.equal((await job!.done).complete, false);
});

test("画面からの再開と終了は調査に伝わり、文字だけのときは待たない。止まった報告の上限は足した後の額", async () => {
  const calls: unknown[] = [];
  let limitUsd = 1;
  const pausable: unknown[] = [];
  const s = setup({
    tty: true,
    runScan: async (_, o) => {
      pausable.push(o.pausable);
      if (!o.pausable) return reportFor(o);
      o.onReady!({
        snapshot: () => reportFor(o, { cost: { limitUsd, spentUsd: 0 } }),
        resume: (usd) => (calls.push(usd), (limitUsd += usd)),
        finish: () => calls.push("finish"),
      });
      o.onEvent!({ type: "paused", units: 1, candidates: 0 });
      throw new Error("途中で失敗");
    },
    show: async (source, opening) => {
      const job: ScanJob = source.scan(opening!.scan!.target, 1, (e) => {
        if (e.type === "paused") (job.resume(2), job.finish());
      });
      // No-op before onReady has fired
      job.resume(9);
      job.finish();
      await job.done.catch(() => {});
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 3);
  assert.deepEqual(calls, [2, "finish"]);
  assert.equal(s.saved().cost.limitUsd, 3);
  assert.equal(await s.cli("scan", s.target, "--yes", "--plain"), 0);
  assert.deepEqual(pausable, [true, false]);
});

test("一時停止は準備中でも頼め、止まったことを知らせ、再開か中断まで進まない", async () => {
  for (const how of ["resume", "stop"] as const) {
    const log: string[] = [];
    const s = setup({
      tty: true,
      runScan: async (_, o) => {
        await o.gate!.pass(o.signal);
        log.push("ran");
        return reportFor(o);
      },
      show: async (source, opening) => {
        const job: ScanJob = source.scan(opening!.scan!.target, 1, (e) => e.type === "held" && log.push("held"));
        job.pause();
        await new Promise((r) => setTimeout(r, 60));
        log.push(how);
        if (how === "resume") job.resume(0);
        else job.stop();
        await job.done;
      },
    });
    assert.equal(await s.cli("scan", s.target, "--yes"), how === "resume" ? 0 : 3);
    assert.deepEqual(log, how === "resume" ? ["held", "resume", "ran"] : ["held", "stop"]);
  }
});

test("画面を開いている間のシグナルは、1回目で止め、2回目ですぐ終える", async () => {
  const events: ScanEvent[] = [];
  const s = setup({
    tty: true,
    runScan: (deps, o) => {
      const scan = untilStopped(deps, o);
      s.state.interrupt();
      s.state.interrupt();
      return scan;
    },
    show: (source, opening) => untilDone(events)(source, opening),
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.deepEqual(s.state.exits, [130]);
  assert.ok(events.some((e) => e.type === "note" && /^Interrupting\./.test(e.message)));
  assert.doesNotMatch(s.state.err, /Interrupting/);
});

test("画面で報告書を書けなければ、閉じた後に内容を出す", async () => {
  const s = setup({
    tty: true,
    runScan: async (deps, o) => {
      writeFileSync(join(s.home, o.runId), "フォルダを作れないようにする");
      return found(deps, o);
    },
    show: async (source, opening) => {
      const events: ScanEvent[] = [];
      await untilDone(events)(source, opening);
      assert.ok(events.some((e) => e.type === "note" && /could not save the report:/.test(e.message)));
      assert.equal(s.state.out, "");
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.match(s.state.out, /could not be saved[\s\S]*# Scan report/);
  assert.match(s.state.err, /run record was saved/);
});

test("画面から始める調査も、コマンドと同じ条件を確かめ、だめなら例外で伝えて何も書かない", async () => {
  const messages: string[] = [];
  const s = setup({
    tty: true,
    show: async (source) => {
      const attempt = (dir: string, budgetUsd = 1) => {
        try {
          source.scan(dir, budgetUsd, () => {});
          messages.push("始まった");
        } catch (error) {
          messages.push((error as Error).message);
        }
      };
      attempt(join(s.base, "missing"));
      attempt(s.base);
      attempt(s.target);
      writeFileSync(join(s.home, "consent.json"), JSON.stringify({ hosts: ["api.deepseek.com"] }));
      attempt(s.target, 0);
      s.deps.env.DEEPSEEK_API_KEY = "";
    },
  });
  const store = openStore(join(s.home, "plastic.db"));
  store.createRun({ id: "20260101-000000-abcdef", target: s.target, startedAt: "s", limitUsd: 1 });
  store.close();
  assert.equal(await s.cli("runs"), 0);
  for (const [i, reason] of [/not found/, /save location is inside/, /not agreed to send code[\s\S]*plastic scan .* --plain/, /budget/].entries()) assert.match(messages[i]!, reason);
  assert.equal(messages.length, 4);
  assert.equal(s.state.loaded, 0);
  assert.deepEqual(readdirSync(s.target), []);
});

test("調査の後、記録に失敗していても、同じ画面で残りの候補を検証できる", async () => {
  const use = (name: string, input: unknown): ScriptedReply => ({ calls: [{ name, input }] });
  const evidence = { basis: "README の説明にある定義", counterevidence: "文書・テストと上流呼び出し元を確認し意図動作でないことを確かめた", trigger: "valid", severity: "high", severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high", explanation: "上限と同じ値で範囲外を読む", repro: { language: "javascript", code: "x", control: "y", expectedOutput: "BUG_C1 returned 7" } };
  const waiting: Finding = { candidate: { ...confirmed.candidate, id: "c1", unitId: "u1" }, evidence: null, verdict: { status: "open", reason: "Not verified.", runs: [] } };
  const events: VerifyEvent[] = [];
  const s = setup({
    tty: true,
    openProject: async () => fakeProject({ "a.ts": linesOf(20) }).project,
    createModel: () => new ScriptedModel((r) => (turnOf(r) === 0 ? use("read_file", { path: "a.ts" }) : use("evidence_submit", evidence))),
    runScan: async (parts, o) => {
      const files = fakeProject({ "a.ts": linesOf(20) }).project.files;
      parts.store.saveState(o.runId, "files", Object.fromEntries(files.map((f) => [f.path, f.hash!])));
      breakDb(s.home, "UPDATE");
      return reportFor(o, { complete: false, findings: [waiting] });
    },
    show: async (source, opening) => {
      const { runId, done } = source.scan(opening!.scan!.target, 1, () => {});
      await done;
      assert.equal(source.load(runId)!.findings.length, 1);
      assert.notEqual(source.runs()[0]!.finishedAt, null);
      assert.deepEqual(source.unverified(runId), ["c1"]);
      assert.throws(() => source.verify(runId, 1, () => {}), /disk is full/);
      const db = new DatabaseSync(join(s.home, "plastic.db"));
      db.exec("DROP TRIGGER broken");
      db.close();
      await source.verify(runId, 1, (e) => events.push(e)).done;
      assert.deepEqual(source.unverified(runId), []);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.ok(events.some((e) => e.type === "ended"));
  assert.equal(s.saved().findings[0]!.verdict.status, "confirmed");
  assert.equal(s.saved().verifications!.length, 1);
});

// ───── In-progress reports and interrupted scans ─────

const dbOf = (s: { home: string }) => join(s.home, "plastic.db");
function inStore<T>(s: { home: string }, use: (store: ReturnType<typeof openStore>) => T): T {
  const store = openStore(dbOf(s));
  try {
    return use(store);
  } finally {
    store.close();
  }
}
const start = (source: ResultsSource, w = 120): State => resize(openStart(createState(source, { NO_COLOR: "1" })), w, 40);
const text = (state: State) => render(state).lines.join("\n");
const send = (state: State, ...keys: string[]) => keys.reduce((s, key) => press(s, key)!, state);
/** Open the most recent run from the start screen. */
const openLatest = (source: ResultsSource) => send(start(source), KEYS.down, KEYS.down, "\r");

/** Spawn a child process that runs a scan, confirms one finding, adds a second candidate, and then hangs. */
function scanElsewhere(s: ReturnType<typeof setup>, prepare = ""): ChildProcess {
  const at = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const code = `
    import { PassThrough } from "node:stream";
    import { run } from ${at("../src/cli/run.ts")};
    import { runScan } from ${at("../src/scan.ts")};
    import { ScriptedModel } from ${at("../src/model/scripted.ts")};
    import { assigned, fakeProfile, fakeProject, judgeWith, linesOf, roleOf, turnOf } from ${at("./scan-fakes.ts")};
    const use = (name, input = {}) => ({ calls: [{ name, input }] });
    const forever = { delayMs: 2 ** 30 };
    const unit = (path) => ({ title: path, files: [path], lens: "l", riskWeight: 1, reason: "r" });
    const candidate = (file) => ({ title: "候補 " + file, severity: "high", category: "logic", file, startLine: 1, endLine: 2, description: "説明の文章がここに入る。${KEY}" });
    const evidence = { basis: "README の説明にある定義", counterevidence: "文書・テストと上流呼び出し元を確認し意図動作でないことを確かめた", trigger: "valid", severity: "high", severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high", explanation: "上限と同じ値で範囲外を読む", repro: { language: "javascript", code: "x", control: "y", expectedOutput: "BUG_C1 returned 7" } };
    const chief = [use("overview_write", { text: "概要 ${KEY}" }), use("plan_submit", { units: ["a.ts", "b.ts"].map(unit), exclusions: [], rationale: "r" }), use("unit_dispatch"), use("agents_wait"), use("verifier_dispatch", { candidateIds: ["c1"] }), use("agents_wait")];
    const model = new ScriptedModel((r) => {
      const turn = turnOf(r);
      if (roleOf(r) === "chief") return chief[turn] ?? forever;
      if (roleOf(r) === "verifier") return turn === 0 ? use("read_file", { path: "a.ts" }) : use("evidence_submit", evidence);
      const [file] = assigned(r);
      if (turn === 0) return use("read_file", { path: file });
      if (turn === 1) return use("candidate_add", candidate(file));
      return file === "a.ts" ? use("agent_finish", { report: "読み終えた" }) : forever;
    });
    const { project } = fakeProject({ "a.ts": linesOf(20), "b.ts": linesOf(20) });
    const quiet = () => new PassThrough().resume();
    ${prepare}
    await run(["scan", ${JSON.stringify(s.target)}, "--yes"], {
      env: { DEEPSEEK_API_KEY: "${KEY}", PLASTIC_HOME: ${JSON.stringify(s.home)} }, cwd: ${JSON.stringify(s.base)}, projectRoot: ${JSON.stringify(s.base)},
      stdin: quiet(), stdout: quiet(), stderr: quiet(), createModel: () => model, showResults: async () => {}, openUrl: () => {}, onInterrupt: () => () => {}, exit: () => {},
      loadScanParts: async () => ({ openProject: async () => project, judge: judgeWith("confirmed").judge, collectProfile: fakeProfile, runScan, downloadRepository: async () => {} }),
    });`;
  return spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "inherit"] });
}
async function until(ready: () => boolean) {
  for (const from = Date.now(); !ready(); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() - from < 20_000, "待っても始まらない");
}
const kill = async (child: ChildProcess) => {
  const gone = once(child, "exit");
  child.kill("SIGKILL");
  await gone;
};
const latest = (s: { home: string }) => existsSync(dbOf(s)) ? inStore(s, (store) => store.listRuns().map((r) => ({ ...r, report: store.loadReport(r.id) }))[0]) : undefined;

test("別のプロセスの調査は running と出て検証できず、強制終了されると、途中の件数のまま確定して検証できる", async () => {
  const seen: string[] = [];
  const use = (name: string, input: unknown): ScriptedReply => ({ calls: [{ name, input }] });
  const evidence = { basis: "README の説明にある定義", counterevidence: "文書・テストと上流呼び出し元を確認し意図動作でないことを確かめた", trigger: "valid", severity: "high", severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high", explanation: "上限と同じ値で範囲外を読む", repro: { language: "javascript", code: "x", control: "y", expectedOutput: "BUG_C1 returned 7" } };
  const s = setup({
    tty: true,
    openProject: async () => fakeProject({ "a.ts": linesOf(20), "b.ts": linesOf(20) }).project,
    createModel: () => new ScriptedModel((r) => (turnOf(r) === 0 ? use("read_file", { path: "b.ts" }) : use("evidence_submit", evidence))),
    show: async (source) => {
      const run = source.runs()[0]!;
      let refused = "";
      if (run.state) assert.throws(() => source.verify(run.id, 1, () => {}), (e: Error) => (refused = e.message) !== "");
      seen.push(text(start(source)), text(start(source, 64)), text(openLatest(source)), text(send(openLatest(source), ..."/verify\r")), refused);
    },
  });
  mkdirSync(s.home, { recursive: true });
  writeFileSync(join(s.home, "consent.json"), JSON.stringify({ hosts: ["api.deepseek.com"] }));
  const child = scanElsewhere(s);
  try {
    await until(() => latest(s)?.report?.findings.filter((f) => f.verdict.status === "confirmed").length === 1 && latest(s)!.report!.findings.length === 2);
    const { id } = latest(s)!;
    assert.equal(await s.cli(), 0);
    const [home, narrow, opened, verify, refused] = seen.splice(0);
    assert.match(home!, /target +\d{4}-\d\d-\d\d \d\d:\d\d +1 confirmed +1 unverified +\$0\.0\d +running/);
    assert.match(narrow!, /1 confirmed  running/);
    assert.match(opened!, /Still running in another process/);
    assert.match(opened!, /\[Running\]/);
    assert.doesNotMatch(opened!, /incomplete|Interrupted|stopped early|Check 1 candidate/i);
    assert.match(verify!, /This scan is still running/);
    assert.match(refused!, /is still running/);

    assert.equal(await s.cli("runs", "--plain"), 0);
    assert.match(s.state.out, /  running  /);
    assert.equal(await s.cli("verify", id, "--yes", "--plain"), 2);
    assert.match(s.state.err, /is still running\. Verify it after it ends/);
    // When run ID is omitted, only finished runs are eligible
    for (const argv of [["verify", "--yes", "--plain"], ["report", "--plain"]]) {
      assert.equal(await s.cli(...argv), 2);
      assert.match(s.state.err, /no runs with a report/);
    }
    assert.equal(await s.cli("report", id, "--plain"), 0);
    assert.match(s.state.out, /Confirmed bugs: \*\*1\*\*/);
    assert.match(s.state.err, /still running/);
    assert.equal(latest(s)!.finishedAt, null);
    assert.deepEqual(s.runIds(), []);

    await kill(child);
    const last = latest(s)!.report!;
    assert.equal(await s.cli(), 0);
    const [after, slim, page, ask] = seen;
    assert.match(after!, /target +\d{4}-\d\d-\d\d \d\d:\d\d +1 confirmed +1 unverified +\$0\.0\d +interrupted/);
    assert.match(slim!, /1 confirmed  interrupted/);
    assert.match(page!, /\/verify  Check 1 candidate/);
    assert.match(page!, /\[Findings 2\]/);
    assert.match(page!, /● High +候補 a\.ts/);
    assert.match(page!, /○ High +候補 b\.ts/);
    assert.match(ask!, /1 candidate/);
    const done = latest(s)!;
    assert.deepEqual([done.finishedAt, done.report], [last.finishedAt, s.saved()]);
    assert.deepEqual([done.report!.complete, done.report!.interrupted, done.report!.units.map((u) => u.status)], [false, true, ["done", "incomplete"]]);
    assert.match(readFileSync(join(s.home, id, "report.md"), "utf8"), /The scan ended early\. Interrupted: the process stopped/);
    for (const name of readdirSync(s.home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
      assert.ok(!readFileSync(join(name.parentPath, name.name)).includes(KEY), name.name);
    }

    assert.equal(await s.cli("verify", "--yes", "--plain"), 1);
    assert.match(s.state.out, /Newly confirmed: 1[^]*Remaining: 0/);
    assert.deepEqual([s.saved().findings.map((f) => f.verdict.status), s.saved().interrupted], [["confirmed", "confirmed"], true]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("準備中に強制終了された調査も、中身のない報告で確定する", async () => {
  const s = setup();
  const child = scanElsewhere(s, "project.then = () => setInterval(() => {}, 1000); // 対象を開き終わらない");
  try {
    await until(() => latest(s)?.report !== undefined);
    await kill(child);
    assert.equal(await s.cli("report", "--plain"), 0);
    assert.match(s.state.out, /Confirmed bugs: \*\*0\*\*[^]*No work units were created[^]*Interrupted: the process stopped/);
    assert.deepEqual([s.saved().interrupted, s.saved().units], [true, []]);
  } finally {
    child.kill("SIGKILL");
  }
});

test("プロセスの番号が同じでも、始まった時刻が違えば中断とみなす。確かめられなければ動いているとみなし、記録のない古い調査は変えない", async () => {
  const s = setup();
  const other = spawn("sleep", ["60"]);
  const path = process.env.PATH;
  try {
    const add = (id: string, mark?: object) =>
      inStore(s, (store) => {
        store.createRun({ id, target: s.target, startedAt: id, limitUsd: 1 });
        if (mark) store.saveState(id, "process", mark);
        if (mark) store.saveProgress(id, reportFor({ runId: id, target: s.target, budgetUsd: 1 } as Options, { complete: false, findings: [confirmed] }));
      });
    const [old, reused, unknown] = ["20260101-000000-aaaaaa", "20260102-000000-bbbbbb", "20260103-000000-cccccc"] as const;
    add(old);
    add(reused, { pid: other.pid, startedAt: "Thu Jan  1 00:00:00 2026" });
    add(unknown, { pid: other.pid });
    process.env.PATH = "/nonexistent";
    assert.equal(await s.cli("runs"), 0);
    assert.deepEqual(s.state.out.match(/ (running|completed|incomplete|interrupted|unfinished) /g), [" running ", " running ", " unfinished "]);
    process.env.PATH = path;
    assert.equal(await s.cli("runs"), 0);
    assert.deepEqual(s.state.out.match(/ (running|completed|incomplete|interrupted|unfinished) /g), [" running ", " interrupted ", " unfinished "]);
    assert.deepEqual(s.runIds(), [reused]);
    assert.equal(await s.cli("report", old), 2);
    assert.match(s.state.err, /There is no report/);
  } finally {
    process.env.PATH = path;
    other.kill();
  }
});

test("後始末に失敗しても一覧は開き、次に開いたときにやり直す", async () => {
  const shown: string[] = [];
  const s = setup({ tty: true, show: async (source) => void shown.push(text(start(source))) });
  const id = "20260101-000000-aaaaaa";
  const gone = spawn("true");
  await once(gone, "exit");
  inStore(s, (store) => {
    store.createRun({ id, target: s.target, startedAt: "2026-01-01T00:00:00.000Z", limitUsd: 1 });
    store.saveState(id, "process", { pid: gone.pid });
    store.saveProgress(id, reportFor({ runId: id, target: s.target, budgetUsd: 1 } as Options, { complete: false, findings: [confirmed] }));
  });
  breakDb(s.home, "UPDATE");
  assert.equal(await s.cli(), 0);
  assert.equal(latest(s)!.finishedAt, null);
  const db = new DatabaseSync(dbOf(s));
  db.exec("DROP TRIGGER broken");
  db.close();
  assert.equal(await s.cli(), 0);
  assert.notEqual(latest(s)!.finishedAt, null);
  for (const screen of shown) assert.match(screen, /1 confirmed +0 unverified +\$0\.00 +interrupted/);
  assert.equal(shown.length, 2);
});

test("途中の報告は、止めたときにすぐ保存し、終わった後の報告を上書きしない。最後の記録に失敗したら、書けた報告書の方を使う", async () => {
  for (const broken of [false, true]) {
    const s = setup({
      tty: true,
      runScan: async (_, o) => {
        const half = reportFor(o, { complete: false, overview: `途中 ${KEY}`, findings: [{ ...confirmed, verdict: { ...confirmed.verdict, status: "open" } }] });
        o.onReady!({ snapshot: () => half, resume() {}, finish() {} });
        o.onEvent!({ type: "ready" });
        await new Promise((resolve) => o.signal.addEventListener("abort", resolve, { once: true }));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(latest(s)!.report!.overview, "途中 ***");
        if (broken) breakDb(s.home, "UPDATE");
        // This progress update races with and loses to the final finishRun write
        o.onEvent!({ type: "changed" });
        return reportFor(o, { complete: false, findings: [confirmed], overview: "最後" });
      },
      show: async (source, opening) => {
        const ready = Promise.withResolvers<void>();
        const job = source.scan(opening!.scan!.target, 1, (e) => e.type === "ready" && ready.resolve());
        await ready.promise;
        assert.equal(latest(s)!.report!.overview, "");
        job.stop();
        await job.done;
        assert.equal(source.load(job.runId)!.overview, "最後");
        await new Promise((r) => setTimeout(r, 1_200));
        assert.equal(source.load(job.runId)!.overview, "最後");
      },
    });
    assert.equal(await s.cli("scan", s.target, "--yes"), 1);
    assert.equal(latest(s)!.report!.overview, broken ? "途中 ***" : "最後");
    if (broken) {
      const db = new DatabaseSync(dbOf(s));
      db.exec("DROP TRIGGER broken");
      db.close();
    }
    assert.equal(await s.cli("runs", "--plain"), 0);
    assert.match(s.state.out, /  incomplete  /);
    assert.deepEqual([latest(s)!.report!.overview, latest(s)!.report!.interrupted, s.saved().overview], ["最後", undefined, "最後"]);
  }
});

test("調査の途中でエラーになっても、そこまでに確定したバグを残す", async () => {
  const s = setup({
    runScan: async (_, o) => {
      o.onReady!({ snapshot: () => reportFor(o, { complete: false, findings: [confirmed] }), resume() {}, finish() {} });
      throw new Error("途中で失敗");
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  assert.deepEqual([s.saved().complete, s.saved().findings.length, latest(s)!.report!.findings.length], [false, 1, 1]);
  assert.match(s.saved().summary, /途中で失敗/);
});

test("途中の報告は、変化を1秒、費用だけなら10秒まとめて保存し、失敗しても続ける", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let saved = 0;
  const saver = progressSaver(() => {
    saved++;
    throw new Error("disk is full");
  });
  const after = (ms: number) => (t.mock.timers.tick(ms), saved);
  saver.see({ type: "activity", id: "a", text: "t" });
  assert.equal(after(20_000), 0);
  for (let i = 0; i < 9; i++) (saver.see({ type: "cost", spentUsd: i }), after(1_000));
  assert.deepEqual([saved, after(1_000)], [0, 1]);
  saver.see({ type: "cost", spentUsd: 1 });
  saver.see({ type: "changed" });
  saver.see({ type: "changed" });
  assert.deepEqual([after(999), after(1), after(20_000)], [1, 2, 2]);
  saver.see({ type: "changed" });
  saver.now();
  assert.deepEqual([saved, after(20_000)], [3, 3]);
  saver.see({ type: "changed" });
  saver.close();
  saver.now();
  saver.see({ type: "changed" });
  assert.equal(after(20_000), 3);
});

// ───── Start screen ─────

test("plastic だけなら、端末では開始画面を開き、それ以外では使い方を示して2", async () => {
  // Viewing past runs does not require an API key or valid config file
  const s = setup({ tty: true, env: { DEEPSEEK_API_KEY: "" }, show: async (_, opening) => void s.state.shown.push([opening, undefined]) });
  writeFileSync(join(s.base, "plastic.config.json"), "{");
  assert.equal(await s.cli(), 0);
  assert.equal(await s.cli("--parallel", "3", "--yes"), 0);
  assert.deepEqual(s.state.shown.map(([opening]) => opening), [{ start: true }, { start: true }]);
  assert.equal(s.state.out + s.state.err, "");

  assert.equal(await s.cli("--budget", "2"), 2);
  assert.match(s.state.err, /--budget needs a command/);
  assert.equal(await s.cli("--parallel", "0"), 2);
  assert.equal(await s.cli("--plain"), 2);
  assert.match(s.state.err, /^Usage:\n {2}plastic \[/);
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli(), 2);
  assert.match(s.state.err, /^Usage:/);
  assert.equal(s.state.shown.length, 2);
});

test("開始画面: 接続の誤りは、読める例外で伝える", async () => {
  const reasons: string[] = [];
  const s = setup({
    tty: true,
    show: async (source) => {
      for (const attempt of [() => source.consent(), () => source.scan(s.target, 1, () => {})]) assert.throws(attempt, (e: Error) => reasons.push(e.message) > 0);
    },
  });
  s.deps.env.DEEPSEEK_API_KEY = "";
  assert.equal(await s.cli(), 0);
  s.deps.env.DEEPSEEK_API_KEY = KEY;
  assert.equal(await s.cli("--model", "unknown"), 0);
  writeFileSync(join(s.base, "plastic.config.json"), "{");
  assert.equal(await s.cli("--yes"), 0);
  for (const [i, reason] of [/DEEPSEEK_API_KEY is not set/, /Prices for this model/, /Error in plastic\.config\.json/].entries()) {
    assert.match(reasons[i * 2]!, reason);
    assert.match(reasons[i * 2 + 1]!, reason);
  }
  assert.equal(s.state.opened, 0);
});

test("開始画面: 端末と同じ内容で同意を尋ね、記録する。--yes と、書けなかったときの同意は、そのプロセスの間だけ", async () => {
  let asked: ReturnType<Parameters<NonNullable<Setup["show"]>>[0]["consent"]>;
  let agree = true;
  const s = setup({
    tty: true,
    show: async (source) => {
      asked = source.consent();
      if (asked && agree) {
        assert.throws(() => source.scan(s.target, 1, () => {}), /not agreed/);
        source.agree(asked.host);
      }
      if (agree) {
        assert.equal(source.consent(), undefined);
        await source.scan(s.target, 1, () => {}).done;
      }
    },
  });
  assert.equal(await s.cli("--yes"), 0);
  assert.equal(asked, undefined);
  assert.equal(s.state.opened, 1);
  assert.ok(!existsSync(join(s.home, "consent.json")));

  // Do not throw even when consent.json cannot be written
  mkdirSync(join(s.home, "consent.json"));
  assert.equal(await s.cli(), 0);
  assert.equal(asked!.host, "api.deepseek.com");
  assert.equal(s.state.opened, 2);
  rmSync(join(s.home, "consent.json"), { recursive: true });

  assert.equal(await s.cli(), 0);
  assert.deepEqual(JSON.parse(readFileSync(join(s.home, "consent.json"), "utf8")), { hosts: ["api.deepseek.com"] });
  assert.equal(statSync(join(s.home, "consent.json")).mode & 0o777, 0o600);
  assert.equal(await s.cli(), 0);
  assert.equal(asked, undefined);

  agree = false;
  s.saveOrigin("https://other.example");
  const other = ["--base-url", "https://other.example/v1", "--prices", "cacheHit=1,cacheMiss=1,output=1"];
  assert.equal(await s.cli(...other), 0);
  const { host, details } = asked!;
  assert.equal(host, "other.example");
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("scan", s.target, ...other), 2);
  assert.ok(s.state.err.startsWith(`${details.join("\n")}\n`));
});

test("開始画面から続けて調べても、それぞれの結果と --out の写しが残り、終了コードは0", async () => {
  const s = setup({
    tty: true,
    runScan: async (_, o) => reportFor(o, { complete: false, findings: [confirmed] }),
    show: async (source) => {
      for (let i = 0; i < 3; i++) await source.scan(source.resolveFolder("target"), 1, () => {}).done;
      assert.equal(source.runs().filter((r) => source.load(r.id)).length, 3);
    },
  });
  assert.equal(await s.cli("--yes", "--out", "out"), 0);
  assert.equal(s.runIds().length, 3);
  assert.equal(readdirSync(join(s.base, "out")).length, 9);
  assert.deepEqual([s.state.closed, s.state.out + s.state.err], [3, ""]);
});

test("開始画面: 打つか、ドラッグして入った文字から、調べるフォルダを決める", async () => {
  const s = setup({
    tty: true,
    show: async (source) => {
      const at = (...names: string[]) => join(s.base, ...names);
      for (const name of ["my dir", "it's (1) & $x", 'say "hi"', "back\\slash", "'quoted'", "quoted", "a\\ b", "end "]) mkdirSync(at(name));
      writeFileSync(at("file"), "");
      s.deps.env.HOME = s.base;
      assert.equal(source.folder, s.base);
      const cases: Array<[string, string]> = [
        ["target", at("target")],
        ["./target/", at("target")],
        [` ${s.target} \n`, s.target],
        ["~/target", s.target],
        ["my dir", at("my dir")],
        ["my\\ dir ", at("my dir")],
        [`${s.base}/my\\ dir `, at("my dir")],
        ["'my dir'", at("my dir")],
        ['"my dir" ', at("my dir")],
        ["~/my\\ dir", at("my dir")],
        ["it's (1) & $x", at("it's (1) & $x")],
        ["it\\'s\\ \\(1\\)\\ \\&\\ \\$x ", at("it's (1) & $x")],
        [`'it'\\''s (1) & $x'`, at("it's (1) & $x")],
        ['"it\'s (1) & \\$x"', at("it's (1) & $x")],
        ['say "hi"', at('say "hi"')],
        ["back\\slash", at("back\\slash")],
        ["back\\\\slash", at("back\\slash")],
        // If an entry with that literal name exists on disk, do not shell-unescape it
        ["'quoted'", at("'quoted'")],
        ["a\\ b", at("a\\ b")],
        ["end\\  ", at("end ")],
      ];
      for (const [text, path] of cases) assert.equal(source.resolveFolder(text), path, JSON.stringify(text));
      for (const text of ["https://github.com/me/app.git", " github.com/me/app/ "]) assert.equal(source.resolveFolder(text), "https://github.com/me/app");
      mkdirSync(at("github.com/me/app"), { recursive: true });
      assert.equal(source.resolveFolder("github.com/me/app"), at("github.com/me/app"), "実在するフォルダを優先する");
      for (const [text, reason] of [["", /Enter a folder/], ["  ", /Enter a folder/], ["https://gitlab.com/a/b", /Only GitHub/], ["missing", /not found: .*missing/], ["file", /not found/], ["~", /save location is inside/], [".", /save location is inside/], ["a\0b", /./], ["x".repeat(5_000), /./]] as const) {
        assert.throws(() => source.resolveFolder(text), (e: Error) => reason.test(e.message), text.slice(0, 20));
      }
    },
  });
  assert.equal(await s.cli(), 0);
  assert.equal(s.state.err, "");
});

test("GitHubのURLなら、取得したコードを調べ、出どころを報告に残す。取得できなければ2", async () => {
  const origin = { url: "https://github.com/me/app", commit: "a".repeat(40), missing: "2 submodules" };
  const opened: string[] = [];
  const s = setup({
    download: async (repository, folder, { onProgress }) => {
      assert.equal(repository.name, "app");
      onProgress("Downloading me/app from GitHub");
      mkdirSync(folder, { recursive: true });
      return origin;
    },
    openProject: async (folder) => (opened.push(folder), { files: [], excluded: [], setup: { languages: [], ready: true, notes: [] }, close: async () => {} }) as unknown as ProjectSandbox,
  });
  assert.equal(await s.cli("scan", "github.com/me/app", "--yes"), 0);
  const folder = join(s.home, s.runIds()[0]!, "source", "app");
  assert.deepEqual(opened, [folder]);
  assert.deepEqual([s.saved().target, s.saved().origin], [folder, origin]);
  assert.match(s.state.err, /Downloading me\/app from GitHub[^]*Not downloaded, so not scanned: 2 submodules/);
  assert.match(s.saved().summary, /Note: Not downloaded, so not scanned: 2 submodules\./);
  assert.match(readFileSync(join(s.home, s.runIds()[0]!, "report.md"), "utf8"), new RegExp(`Repository: https://github\\.com/me/app at commit ${origin.commit}`));

  const failed = setup({ download: async () => Promise.reject(new Error("me/app was not found on GitHub")) });
  assert.equal(await failed.cli("scan", "https://github.com/me/app", "--yes"), 2);
  assert.match(failed.state.err, /me\/app was not found on GitHub/);
  assert.match(failed.saved().summary, /Repository: https:\/\/github\.com\/me\/app$/);
  assert.deepEqual([failed.state.opened, failed.saved().complete, failed.saved().origin], [0, false, undefined]);

  const token = setup();
  assert.equal(await token.cli("scan", "https://s3cret@github.com/me/app", "--yes"), 2);
  assert.match(token.state.err, /Remove the user name/);
  assert.doesNotMatch(token.state.err, /s3cret/);
  assert.equal(existsSync(token.home), false);
});

test("古い言語設定が残っていても案内と報告書は英語で出力する", async () => {
  let written = "";
  const s = setup({
    runScan: async (_, o) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      written = reportLang();
      return reportFor(o, { language: reportLang(), summary: rt("None.") });
    },
  });
  const settings = (value: object) => (mkdirSync(s.home, { recursive: true }), writeFileSync(join(s.home, "settings.json"), JSON.stringify(value)));
  settings({ displayLanguage: "ja", reportLanguage: "ja" });
  assert.equal(await s.cli("--help"), 0);
  assert.match(s.state.out, /^Usage:/);
  assert.equal(await s.cli("scan", s.target, "--yes", "--plain"), 0);
  assert.equal(written, "en");
  assert.match(s.state.out, /Confirmed bugs: 0[^]*does not mean there are no bugs/);
  assert.equal(s.saved().summary, "None.");
  assert.match(readFileSync(join(s.home, s.runIds()[0]!, "report.md"), "utf8"), /Scan report/);
  assert.equal(s.saved().language, "en");
  assert.equal(await s.cli("report"), 0);
  assert.match(s.state.out, /Scan report/);
  assert.equal(await s.cli("report", "nope"), 2);
  assert.match(s.state.err, /Invalid run ID format/);
});

test("runs --format json、report --format sarif/html、rm が動作する", async () => {
  const s = setup({ runScan: async (_, o) => reportFor(o, { complete: false, findings: [confirmed] }) });
  assert.equal(await s.cli("scan", s.target, "--yes"), 1);
  const id = s.runIds()[0]!;

  s.state.out = "";
  assert.equal(await s.cli("runs", "--format", "json"), 0);
  const runs = JSON.parse(s.state.out) as Array<{ id: string; status: string; confirmed: number }>;
  assert.equal(runs.length, 1);
  assert.deepEqual([runs[0]!.id, runs[0]!.status, runs[0]!.confirmed], [id, "incomplete", 1]);

  s.state.out = "";
  assert.equal(await s.cli("report", id, "--format", "sarif"), 0);
  assert.equal((JSON.parse(s.state.out) as { version: string }).version, "2.1.0");
  s.state.out = "";
  assert.equal(await s.cli("report", id, "--format", "html"), 0);
  assert.match(s.state.out, /<!doctype html>/i);

  s.state.out = "";
  assert.equal(await s.cli("rm", id), 0);
  assert.match(s.state.out, new RegExp(`Deleted run ${id}`));
  assert.equal(s.runIds().length, 0);
  assert.equal(await s.cli("rm", id), 2);
});

test("openReport ユーティリティはいまの結果で report.html を書き直し、選んだ場所へ移る", async () => {
  const s = setup({
    tty: true,
    runScan: async (_, o) => reportFor(o, { complete: false, findings: [confirmed] }),
    show: async (source) => {
      const [run] = source.runs();
      const report = source.load(run!.id)!;
      const dir = join(s.home, run!.id);
      rmSync(join(dir, "report.html"));
      assert.equal(source.reportPath(run!.id), join(dir, "report.html"));
      assert.equal(source.openReport, undefined);
      const ctx = {
        deps: { openUrl: (url: string) => void s.state.urls.push(url) },
        home: s.home,
        redact: <T>(x: T) => (typeof x === "string" ? x.replaceAll(KEY, "***") : JSON.parse(JSON.stringify(x).replaceAll(KEY, "***"))) as T,
      } as never;
      const path = openReport(ctx, run!.id, { ...report, summary: `new-summary ${KEY}` }, { running: false });
      assert.deepEqual([path, source.reportPath(run!.id)], [join(dir, "report.html"), path]);
      const html = readFileSync(path, "utf8");
      assert.match(html, /new-summary/);
      assert.ok(!html.includes(KEY));
      assert.equal(statSync(path).mode & 0o777, 0o600);
      openReport(ctx, run!.id, report, { anchor: "bug-c1", running: true });
      assert.match(readFileSync(join(dir, ".open.html"), "utf8"), /url=report\.html#bug-c1"/);
      assert.match(readFileSync(path, "utf8"), /The scan is still running/);
      assert.deepEqual(s.state.urls, [pathToFileURL(path).href, pathToFileURL(join(dir, ".open.html")).href]);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes", "--plain"), 1);
  assert.deepEqual(s.state.urls, []);
  assert.equal(await s.cli("report"), 0);
  assert.equal(s.state.urls.length, 2, s.state.err);
});

test("scan の --mode と設定既定(standard および保存済み値)が正しく反映される", async () => {
  const seen: Array<string | undefined> = [];
  const s = setup({
    runScan: async (_, o) => {
      seen.push(o.mode);
      return reportFor(o, { mode: o.mode });
    },
  });
  // Defaults to "standard" when unspecified
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  // Saved depth in settings.json becomes the default when flags are omitted
  writeFileSync(join(s.home, "settings.json"), '{"scanMode":"deep"}\n');
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  // --mode overrides settings. Old names focus and full are rejected.
  assert.equal(await s.cli("scan", s.target, "--yes", "--mode", "quick"), 0);
  assert.deepEqual(seen, ["standard", "deep", "quick"]);
  assert.equal(await s.cli("scan", s.target, "--yes", "--mode", "ultra"), 2);
  assert.match(s.state.err, /--mode must be quick, standard, or deep/);
  s.state.err = "";
  assert.equal(await s.cli("scan", s.target, "--yes", "--mode", "focus"), 2);
  assert.equal(await s.cli("scan", s.target, "--yes", "--mode", "full"), 2);
  assert.equal(await s.cli("scan", s.target, "--yes", "--scan-mode", "deep"), 2);
});

test("scan の --effort と設定既定(auto および保存済み値)が正しく反映される", async () => {
  const seen: Array<string | undefined> = [];
  const s = setup({
    runScan: async (_, o) => {
      seen.push(o.workerEffort);
      return reportFor(o, { workerEffort: o.workerEffort });
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  writeFileSync(join(s.home, "settings.json"), '{"workerEffort":"max"}\n');
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.equal(await s.cli("scan", s.target, "--yes", "--effort", "medium"), 0);
  assert.deepEqual(seen, ["auto", "max", "medium"]);
  assert.equal(await s.cli("scan", s.target, "--yes", "--effort", "low"), 2);
  assert.match(s.state.err, /--effort must be auto, medium, high, or max/);
});

test("scan と verify の --max-turns が正しく反映され、不正値は終了コード2で断る", async () => {
  const seenScan: Array<number | undefined> = [];
  const s = setup({
    runScan: async (_, o) => {
      seenScan.push(o.maxTurns);
      return reportFor(o);
    },
  });
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.equal(await s.cli("scan", s.target, "--yes", "--max-turns", "120"), 0);
  assert.deepEqual(seenScan, [undefined, 120]);
  const id = s.runIds()[0]!;
  for (const bad of ["0", "-3", "abc", "1.5"]) {
    s.state.err = "";
    assert.equal(await s.cli("scan", s.target, "--yes", `--max-turns=${bad}`), 2);
    assert.match(s.state.err, /--max-turns must be a positive integer/);
    s.state.err = "";
    assert.equal(await s.cli("verify", id, "--yes", `--max-turns=${bad}`), 2);
    assert.match(s.state.err, /--max-turns must be a positive integer/);
  }
});
