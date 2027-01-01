// First-run setup: choosing a provider, entering/saving the API key, and secret redaction.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { type CliDeps, run, type RunScan } from "../src/cli/run.ts";
import type { Finding, ProjectSandbox, ScanReport } from "../src/contracts.ts";
import { ScriptedModel } from "../src/model/scripted.ts";
import { openStore } from "../src/store/index.ts";
import { type ResultsSource, showResults, type UiStreams } from "../src/ui/index.ts";
import { createState, openSetup, openStart, press, resize, type State } from "../src/ui/results.ts";
import { width } from "../src/ui/screen.ts";
import { KEY } from "../src/ui/terminal.ts";
import { render } from "../src/ui/view.ts";

const root = mkdtempSync(join(tmpdir(), "plastic-setup-"));
after(() => rmSync(root, { recursive: true, force: true }));
const FAKE = "sk-fake-setup-0123456789";
const OTHER = "sk-fake-other-9876543210";
const DEEPSEEK = "https://api.deepseek.com";
const CONFIG = { baseUrl: "https://router.example/v1", model: "cfg-model", prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 }, contextTokens: 328_000, stream: false };
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

const open: Finding = {
  candidate: { id: "c1", unitId: "u1", title: "t", severity: "high", category: "logic", file: "a.ts", startLine: 1, endLine: 1, description: "d" },
  evidence: null,
  verdict: { status: "open", reason: "r", runs: [] },
};
type Options = Parameters<RunScan>[1];
const reportFor = (o: Pick<Options, "runId" | "target" | "budgetUsd">, extra: Partial<ScanReport> = {}): ScanReport => ({
  runId: o.runId, target: o.target, startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:01:00.000Z", complete: true, summary: "総括", overview: "", plan: null, units: [], findings: [],
  coverage: [], excluded: [], setup: { languages: [], ready: true, notes: [] }, cost: { limitUsd: o.budgetUsd, spentUsd: 0 }, models: [], ...extra,
});

let count = 0;
/** Run the real interactive UI against in-memory fake terminal streams. */
function setup(options: { env?: CliDeps["env"]; config?: object; runScan?: RunScan; show?: CliDeps["showResults"] } = {}) {
  const base = join(root, String(count++));
  const target = join(base, "target");
  const home = join(base, "home");
  mkdirSync(target, { recursive: true });
  const file = join(base, "xdg-data", "plastic-finder", "credentials.json");
  const config = (value: object) => writeFileSync(join(base, "plastic.config.json"), JSON.stringify(value));
  if (options.config) config(options.config);
  const state = { out: "", err: "", answer: "y\n", asked: 0, scans: 0, sent: [] as Array<Parameters<CliDeps["createModel"]>[0]> };
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 40 });
  stdout.on("data", (d) => (state.out += d));
  const stderr = new PassThrough().on("data", (d) => {
    state.err += d;
    if (!String(d).includes("(y/N)")) return;
    state.asked++;
    setImmediate(() => stdin.write(state.answer));
  });
  const env: CliDeps["env"] = { NO_COLOR: "1", PLASTIC_HOME: home, HOME: base, XDG_DATA_HOME: join(base, "xdg-data"), XDG_CONFIG_HOME: join(base, "xdg-config"), ...options.env };
  const deps: CliDeps = {
    env, cwd: base, projectRoot: base, stdin, stdout, stderr,
    createModel: (o) => (state.sent.push(o), new ScriptedModel(() => ({}))),
    loadScanParts: async () => ({
      openProject: async () => ({ files: [], excluded: [], setup: { languages: [], ready: true, notes: [] }, close: async () => {} }) as unknown as ProjectSandbox,
      judge: async () => open.verdict,
      collectProfile: async () => ({ files: [] }),
      runScan: async (parts, o) => (state.scans++, options.runScan ? options.runScan(parts, o) : reportFor(o)),
      downloadRepository: () => Promise.reject(new Error("取得しない")),
    }),
    showResults: options.show ?? ((source, opening) => showResults({ stdin, stdout, env } as unknown as UiStreams, source, opening)),
    openUrl: () => {},
    onInterrupt: () => () => {},
    exit: () => {},
  };
  const cli = (...argv: string[]) => {
    state.out = state.err = "";
    return run(argv, deps);
  };
  /** Reconstruct visible screen text by keeping the last update written to each row (diff rendering). */
  const screen = () => {
    const rows: string[] = [];
    for (const [, n, text] of state.out.slice(state.out.lastIndexOf("\x1b[?1049h")).matchAll(/\x1b\[(\d+);1H([^]*?)(?=\x1b\[\d+;\d+H|\x1b\[\?|$)/g)) rows[Number(n)] = text!.trimEnd();
    return rows.join("\n");
  };
  /** Wait until `want` matches the rendered screen, then feed each key sequence in order. */
  const when = async (want: RegExp, ...keys: string[]) => {
    for (const from = Date.now(); !want.test(screen()); await new Promise((r) => setTimeout(r, 5))) assert.ok(Date.now() - from < 5_000, `${want} が出ない:\n${screen()}\n${state.err}`);
    for (const key of keys) {
      stdin.write(key);
      await new Promise((r) => setTimeout(r, key === KEY.esc ? 50 : 2));
    }
  };
  /** Assert none of the given secrets appear in stdout, stderr, or any saved file except credentials.json. */
  const clean = (...secrets: string[]) => {
    const files = existsSync(home) ? readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile() && f.name !== "credentials.json") : [];
    const text = state.out + state.err + files.map((f) => readFileSync(join(f.parentPath, f.name), "latin1")).join("");
    for (const secret of secrets) assert.ok(!text.includes(secret), "キーが残っている");
  };
  const saved = () => JSON.parse(readFileSync(file, "utf8")) as { provider?: unknown; keys: Record<string, string> };
  const save = (value: unknown, mode = 0o600) => {
    mkdirSync(join(base, "xdg-data", "plastic-finder"), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode });
    chmodSync(file, mode);
  };
  return { base, target, home, file, state, deps, stdout, cli, screen, when, clean, saved, save, config };
}

/** Exercise state transitions directly without running the terminal UI loop. */
async function withSource(s: ReturnType<typeof setup>, argv: string[], use: (source: ResultsSource) => unknown) {
  const { showResults: before } = s.deps;
  // run() catches exceptions and turns them into exit codes, so rethrow assertion failures outside it
  let used: Promise<unknown> = Promise.reject(new Error("画面を開いていない"));
  used.catch(() => {});
  s.deps.showResults = async (source) => void (await (used = (async () => use(source))()));
  try {
    const code = await s.cli(...argv);
    await used;
    return code;
  } finally {
    s.deps.showResults = before;
  }
}
const starting = (source: ResultsSource, w = 100, h = 40) => openStart(resize(createState(source, { NO_COLOR: "1" }), w, h));
const send = (state: State, ...keys: string[]) => keys.reduce((s, key) => {
  const next = press(s, key);
  assert.ok(next, "終了してしまった");
  return next;
}, state);
/** Render state to plain text while asserting exact frame dimensions and cursor bounds. */
function show(state: State): string {
  const { lines, cursor } = render(state);
  assert.equal(lines.length, state.h);
  for (const line of lines) assert.equal(width(line), state.w, JSON.stringify(line));
  if (cursor) assert.ok(cursor[0] >= 0 && cursor[0] < state.h && cursor[1] >= 0 && cursor[1] < state.w);
  return lines.join("\n");
}

test("初めて開くと設定から始まり、接続先を選んで貼り付けたキーを保存する。次からは尋ねない", async () => {
  const s = setup();
  let done = s.cli();
  await s.when(/Which AI provider[^]*▌ DeepSeek[^]*deepseek-flash via api\.deepseek\.com[^]*OpenAI[^]*Anthropic[^]*Gemini[^]*Other/, "\r");
  await s.when(/API key for api\.deepseek\.com[^]*not checked now[^]*Saved in/, paste(`  ${FAKE}\r\n`));
  await s.when(new RegExp(`•{${FAKE.length}}  ${FAKE.length} characters`));
  assert.ok(!existsSync(s.file));
  await s.when(/characters/, "\r");
  await s.when(/provider and API key are set[^]*▌ Scan this folder/, "\x03", "\x03");
  assert.equal(await done, 0);
  assert.deepEqual(s.saved(), { provider: "deepseek", keys: { [DEEPSEEK]: FAKE } });
  assert.deepEqual([s.file, join(s.base, "xdg-data", "plastic-finder")].map((p) => statSync(p).mode & 0o777), [0o600, 0o700]);
  assert.ok(!existsSync(join(s.home, "consent.json")));
  s.clean(FAKE);
  done = s.cli();
  await s.when(/Scan this folder/, "\x03", "\x03");
  assert.doesNotMatch(s.state.out, /Which AI provider/);
  assert.equal(await done, 0);
  s.clean(FAKE);
});

test("使えないキーは、中身を見せずに理由を出して入力し直してもらう", async () => {
  const s = setup();
  await withSource(s, [], (source) => {
    const at = send(openSetup(starting(source)), "\r");
    for (const [typed, reason] of [["", /Enter the API key/], ["   ", /Enter the API key/], ["sk-fake key-012345", /has a space/], ["sk-fake\n-0123456", /has a space/], ["sk-ｆａｋｅ-0123456", /another character/], ["sk-fake", /too short/], ["x".repeat(1500), /too long/]] as const) {
      const bad = send(at, ...(typed.includes("\n") ? typed : typed ? [typed] : []), "\r");
      assert.match(show(bad), reason, JSON.stringify(typed));
      assert.equal(bad.setup!.secret, "");
      assert.ok(!typed.trim() || !show(bad).includes(typed.trim()));
      assert.ok(!existsSync(s.file));
    }
    // Behaves the same on terminals that deliver one char at a time and send newline as Enter
    const last = send(at, ...`${FAKE}x`, KEY.erase, KEY.left, "\t", "\x1b[15~", "\r");
    assert.equal(last.setup, undefined);
    assert.equal(s.saved().keys[DEEPSEEK], FAKE);
    assert.ok(!JSON.stringify({ ...last, source: undefined }).includes(FAKE));
  });
  s.clean(FAKE);
});

test("どの大きさでも、キーは伏せ字と文字数だけを出し、説明も入る", async () => {
  const s = setup({ config: CONFIG });
  await withSource(s, [], (source) => {
    for (const [w, h] of [[60, 20], [80, 24], [100, 40], [200, 60]] as const) {
      const first = openSetup(starting(source, w, h));
      assert.match(show(first), /▌ From plastic\.config\.json[^]*cfg-model via router\.example[^]*DeepSeek[^]*Other[^]*esc cancel/);
      const at = send(first, "\r");
      for (const key of [FAKE, "k".repeat(300)]) {
        const text = show(send(at, key));
        assert.match(text, new RegExp(`•  ${key.length} characters`), `${w}`);
        assert.ok(!text.includes(key.slice(0, 4)), `${w}`);
        for (const want of [/not checked now/, /Sent only to https:\/\/router\.example/, /enter save/]) assert.match(text, want, `${w}`);
      }
      const server = send(first, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, "\r", "u".repeat(400), "\r");
      for (const want of [/Base URL/, /Model/, /Prices/, /is not a valid URL/, /enter next/]) assert.match(show(server), want, `${w}`);
    }
    show(resize(send(openSetup(starting(source)), "\r", FAKE), 59, 19));
    assert.equal(press(resize(send(openSetup(starting(source)), "\r", FAKE), 59, 19), "\r")!.setup!.secret, FAKE);
  });
  assert.ok(!existsSync(s.file));
});

test("ほかの接続先は、URL、モデル、料金を確かめ、誤りをその場で直せる", async () => {
  const s = setup();
  await withSource(s, [], (source) => {
    let at = send(openSetup(starting(source)), KEY.down, KEY.down, KEY.down, KEY.down, "\r");
    for (const [bad, reason] of [["", /The base URL is not a valid URL/], ["http://x.example", /The base URL must use https/], ["https://u:pw@x.example", /cannot contain a user name/]] as const) {
      at = send(at, KEY.ctrlU, ...(bad ? [bad] : []), "\r");
      assert.match(show(at), reason);
      assert.deepEqual([at.setup!.step, at.setup!.field], ["server", 0]);
    }
    at = send(at, KEY.ctrlU, "https://llm.example:8443/v1", "\r", "\r");
    assert.match(show(at), /Enter the model name/);
    at = send(at, "my-model", "\r", "1,2", "\r");
    assert.match(show(at), /Prices must be cacheHit=N,cacheMiss=N,output=N/);
    // Clearing an earlier field and advancing sends focus back to that invalid field
    at = send(at, KEY.ctrlU, "cacheHit=1,cacheMiss=2,output=3", KEY.up, KEY.ctrlU, KEY.down, "\r");
    assert.deepEqual([at.setup!.field, at.setup!.error], [1, "Enter the model name."]);
    at = send(at, "my-model", "\r", "\r");
    assert.match(show(at), /API key for llm\.example:8443/);
    at = send(at, FAKE, KEY.back);
    assert.deepEqual([at.setup!.step, at.setup!.secret], ["server", ""]);
    at = send(at, "\r", FAKE, "\r");
    assert.equal(source.connection, "my-model via llm.example:8443");
  });
  assert.deepEqual(s.saved(), { provider: { baseUrl: "https://llm.example:8443/v1", model: "my-model", prices: { cacheHit: 1, cacheMiss: 2, output: 3 } }, keys: { "https://llm.example:8443": FAKE } });
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("scan", s.target, "--yes"), 0);
  assert.deepEqual(s.state.sent, [{ apiKey: FAKE, baseUrl: "https://llm.example:8443/v1", model: "my-model", prices: { cacheHit: 1, cacheMiss: 2, output: 3 } }]);
});

test("Escでやめると開始画面になり、調べ始めると設定、同意の順に尋ねてから始める", async () => {
  const s = setup();
  const done = s.cli();
  await s.when(/Which AI provider/, KEY.esc);
  await s.when(/No API key yet[^]*Scan this folder/, "\x1b[200~target\x1b[201~", "\r");
  await s.when(/Which DeepSeek model/, "\r");
  await s.when(/How deeply should plastic scan/, "\r");
  await s.when(/How hard should workers think/, "\r");
  await s.when(/How much may this scan cost/, "1");
  await s.when(/Which AI provider/, "\r");
  await s.when(/API key for/, KEY.esc);
  await s.when(/The scan did not start[^]*needs an API key[^]*Scan this folder/, "\r");
  await s.when(/Which DeepSeek model/, "\r");
  await s.when(/How deeply should plastic scan/, "\r");
  await s.when(/How hard should workers think/, "\r");
  await s.when(/How much may this scan cost/, "1");
  await s.when(/Which AI provider/, "\r", paste(FAKE), "\r");
  await s.when(/Send the code to api\.deepseek\.com\?[^]*▌ Cancel/);
  assert.deepEqual([s.state.sent.length, s.state.scans, existsSync(join(s.home, "consent.json"))], [0, 0, false]);
  await s.when(/Cancel/, KEY.up, "\r");
  await s.when(/Scan finished/, "\x03", "\x03");
  assert.equal(await done, 0);
  assert.deepEqual([s.state.sent, s.state.scans], [[{ apiKey: FAKE }], 1]);
  s.clean(FAKE);
});

test("scan と verify は、設定してから同意を尋ね、頼まれたことを続ける。やめると何も送らずに2", async () => {
  for (const command of ["scan", "verify"]) {
    const s = setup();
    const id = "20260101-000000-abcdef";
    const store = openStore(join(s.home, "plastic.db"));
    store.createRun({ id, target: s.target, startedAt: "s", limitUsd: 1 });
    store.finishRun(id, reportFor({ runId: id, target: s.target, budgetUsd: 1 }, { findings: [open], complete: false }));
    store.saveState(id, "files", {});
    store.close();
    const argv = command === "scan" ? ["scan", "target"] : ["verify"];
    for (const leave of [KEY.esc, "\x03"]) {
      const done = s.cli(...argv);
      await s.when(/Which AI provider/, leave);
      assert.equal(await done, 2);
      assert.match(s.state.err, /No API key was set up\. Exiting without sending anything/);
      assert.deepEqual([s.state.asked, s.state.sent.length], [0, 0]);
    }
    // Without consent, do not start even after a key has been saved
    s.state.answer = "n\n";
    let done = s.cli(...argv);
    await s.when(/Which AI provider/, "\r", paste(FAKE), "\r");
    assert.equal(await done, 2);
    assert.match(s.state.err, /will be sent to api\.deepseek\.com[^]*No consent given/);
    assert.deepEqual([s.state.asked, s.state.sent.length], [1, 0]);
    s.clean(FAKE);
    s.state.answer = "y\n";
    done = s.cli(...argv);
    await s.when(command === "scan" ? /Scan finished/ : /Verification finished/, "\x03", "\x03");
    await done;
    assert.equal(s.state.asked, 2);
    assert.deepEqual(s.state.sent, [{ apiKey: FAKE }]);
    s.clean(FAKE);
  }
  // Argument errors are reported before triggering setup
  const s = setup();
  assert.equal(await s.cli("scan", "missing"), 2);
  assert.equal(await s.cli("scan", "target", "--model", "unknown"), 2);
  assert.equal(await s.cli("report"), 2);
  assert.equal(await s.cli("runs"), 0);
  assert.equal(await s.cli("--help"), 0);
  assert.match(s.state.out, /credentials\.json/);
  assert.ok(!s.state.out.includes("\x1b"));
});

test("--plain とパイプでは、尋ねずに2で終え、2つの設定方法を示す", async () => {
  const s = setup();
  assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 2);
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  for (const argv of [["scan", "target", "--yes"], ["scan", "target", "--yes", "--plain"]]) {
    assert.equal(await s.cli(...argv), 2);
    assert.match(s.state.err, /DEEPSEEK_API_KEY is not set[^]*Run plastic in a terminal[^]*export DEEPSEEK_API_KEY=/);
    assert.equal(s.state.out, "");
  }
});

test("緩い権限のファイルやリンクがあっても、本人だけが読めるファイルに置き換え、リンクの先と既にあるフォルダの権限は変えない", async () => {
  const enter = (source: ResultsSource) => send(openSetup(starting(source)), "\r", FAKE, "\r");
  const loose = setup();
  loose.save({ keys: { "https://old.example": OTHER } }, 0o666);
  const looseDir = join(loose.base, "xdg-data", "plastic-finder");
  chmodSync(looseDir, 0o755);
  await withSource(loose, [], enter);
  assert.deepEqual([loose.file, looseDir].map((p) => statSync(p).mode & 0o777), [0o600, 0o755]);
  assert.deepEqual(loose.saved().keys, { "https://old.example": OTHER, [DEEPSEEK]: FAKE });

  const linked = setup();
  const outside = join(linked.base, "outside.json");
  writeFileSync(outside, "{}");
  mkdirSync(join(linked.base, "xdg-data", "plastic-finder"), { recursive: true });
  symlinkSync(outside, linked.file);
  await withSource(linked, [], enter);
  assert.equal(readFileSync(outside, "utf8"), "{}");
  assert.equal(linked.saved().keys[DEEPSEEK], FAKE);
  for (const s of [loose, linked]) assert.deepEqual(readdirSync(join(s.base, "xdg-data", "plastic-finder")).filter((n) => n.includes("tmp")), []);
});

test("保存できなければ知らせ、このプロセスの間だけ使う", async () => {
  const s = setup();
  mkdirSync(join(s.file, "x"), { recursive: true });
  await withSource(s, [], (source) => {
    const at = send(openSetup(starting(source)), "\r", FAKE, "\r");
    assert.match(show(at), /could not be saved, so it is used until you quit/);
    assert.match(show(send(at, ..."/setting\r")), /Provider and API key\s+API key set/);
    assert.equal(source.consent()?.host, "api.deepseek.com");
  });
  assert.equal(statSync(s.file).isDirectory(), true);
  const done = s.cli("scan", "target");
  await s.when(/Which AI provider/, "\r", paste(FAKE), "\r");
  await s.when(/Scan finished/, "\x03", "\x03");
  assert.equal(await done, 0);
  assert.match(s.state.err, /Warning: could not save the API key, so it is used this time only/);
  assert.equal(s.state.sent[0]!.apiKey, FAKE);
  s.clean(FAKE);
});

test("壊れたファイルは、設定していないものとして扱い、中身を出さない", async () => {
  const keys = { [DEEPSEEK]: FAKE };
  const s = setup();
  for (const bad of ["", "{", `"${FAKE}"`, "[]", { keys: { [DEEPSEEK]: "short" } }, { keys: { [DEEPSEEK]: `${FAKE} x` } }, { keys, provider: "nope" }, { keys, provider: { baseUrl: "http://x.example", model: "m", prices: { cacheHit: 1, cacheMiss: 1, output: 1 } } },
    { keys, provider: { baseUrl: "https://x.example", model: "m", prices: { cacheHit: 0, cacheMiss: 0, output: 0 } } }, { provider: "deepseek" }]) {
    s.save(bad);
    let setupNeeded: boolean | undefined;
    assert.equal(await withSource(s, [], (source) => (setupNeeded = source.provider!.needed())), 0);
    assert.equal(setupNeeded, true, JSON.stringify(bad));
    assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 2);
    assert.match(s.state.err, /DEEPSEEK_API_KEY is not set/);
    s.clean(FAKE);
  }
  assert.equal(s.state.sent.length, 0);
});

test("環境変数のキーは、その接続先の保存キーより優先し、ほかの保存内容は残す", async () => {
  const s = setup({ env: { DEEPSEEK_API_KEY: OTHER }, config: CONFIG });
  s.save({ provider: "deepseek", keys: { [DEEPSEEK]: FAKE, "https://router.example": FAKE } });
  const before = readFileSync(s.file, "utf8");
  assert.equal(await withSource(s, [], (source) => {
    assert.equal(source.provider!.needed(), false);
    // Project config wins over a provider saved in the UI. The saved origin key wins over the env var.
    assert.equal(source.connection, "cfg-model via router.example");
    const at = send(starting(source), ..."/setting\r", KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down);
    assert.match(show(at), /▌ Provider and API key\s+API key set/);
    assert.ok(send(at, "\r").setup);
    assert.ok(!show(at).includes(OTHER));
  }), 0);
  assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 0);
  assert.equal(readFileSync(s.file, "utf8"), before);
  assert.equal(await s.cli("scan", "target", "--yes", "--plain", "--base-url", "https://any.example", "--prices", "cacheHit=1,cacheMiss=1,output=1"), 2);
  assert.match(s.state.err, /No API key is saved for any\.example/);
  s.save({ provider: "deepseek", keys: { [DEEPSEEK]: FAKE, "https://router.example": FAKE, "https://any.example": OTHER } });
  assert.equal(await s.cli("scan", "target", "--yes", "--plain", "--base-url", "https://any.example", "--prices", "cacheHit=1,cacheMiss=1,output=1"), 0);
  assert.deepEqual(s.state.sent.map((o) => [o.apiKey, o.baseUrl]), [[FAKE, CONFIG.baseUrl], [OTHER, "https://any.example"]]);
  s.deps.env.DEEPSEEK_API_KEY = "  ";
  assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 0);
  assert.equal(s.state.sent.at(-1)!.apiKey, FAKE);
});

test("キーは、入力した接続先のほかには送らない", async () => {
  const s = setup({ config: CONFIG });
  await withSource(s, [], (source) => send(openSetup(starting(source)), "\r", FAKE, "\r"));
  assert.deepEqual(s.saved(), { provider: "config", keys: { "https://router.example": FAKE } });
  assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 0);
  assert.deepEqual(s.state.sent.pop(), { ...CONFIG, apiKey: FAKE, prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 } });
  for (const url of ["https://evil.example/v1", "https://router.example:444/v1", "https://router.example.evil.example", "http://localhost:1"]) {
    assert.equal(await s.cli("scan", "target", "--yes", "--plain", "--base-url", url, "--prices", "cacheHit=1,cacheMiss=1,output=1"), 2, url);
    assert.match(s.state.err, /No API key is saved for/);
    s.config({ ...CONFIG, baseUrl: url });
    assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 2, url);
    s.config(CONFIG);
  }
  assert.equal(s.state.sent.length, 0);
  // With --base-url, skip provider selection and only ask for that endpoint's API key
  await withSource(s, ["--base-url", "https://second.example", "--model", "m2", "--prices", "cacheHit=1,cacheMiss=1,output=1"], (source) => {
    const at = openSetup(starting(source));
    assert.match(show(at), /API key for second\.example/);
    assert.doesNotMatch(show(at), /shift\+tab/);
    send(at, KEY.back, OTHER, "\r");
  });
  assert.deepEqual(s.saved(), { provider: "config", keys: { "https://router.example": FAKE, "https://second.example": OTHER } });
});

test("設定ファイルの接続先は、画面で保存したプロバイダーより優先し、引数には譲る", async () => {
  const s = setup({ config: CONFIG });
  s.save({ provider: "deepseek", keys: { [DEEPSEEK]: FAKE, "https://router.example": OTHER } });
  const scan = async (...argv: string[]) => (assert.equal(await s.cli("scan", "target", "--yes", "--plain", ...argv), 0), s.state.sent.pop());
  const fromFile = { ...CONFIG, apiKey: OTHER, prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 } };
  assert.deepEqual(await scan(), fromFile);
  assert.deepEqual(await scan("--base-url", CONFIG.baseUrl), fromFile);
  s.save({ provider: "config", keys: { "https://router.example": OTHER } });
  assert.deepEqual(await scan(), fromFile);
  s.config({ ...CONFIG, model: "newer" });
  assert.deepEqual(await scan(), { ...fromFile, model: "newer" });
  // When plastic.config.json points at DeepSeek, do not list the same endpoint twice
  s.config({ model: "deepseek-flash" });
  await withSource(s, [], (source) => {
    const { choices } = source.provider!.info();
    assert.deepEqual(choices.map((c) => c.provider), ["config", "openai", "anthropic", "google"]);
  });
});

test("画面で入れたキーは、前のキーも含めて、画面、報告、記録、エラー文から取り除く", async () => {
  let entered = () => {};
  let resume = () => {};
  const waiting = new Promise<void>((resolve) => (resume = resolve));
  const s = setup({
    runScan: async (_, o) => {
      o.onReady!({ snapshot: () => reportFor(o, { complete: false, overview: `途中 ${FAKE} ${OTHER}` }), resume() {}, finish() {} });
      o.onEvent!({ type: "ready" });
      entered();
      await waiting;
      o.onEvent!({ type: "note", message: `知らせ ${FAKE} ${OTHER}` });
      return reportFor(o, { summary: `総括 ${FAKE} ${OTHER} ${OTHER}-longer` });
    },
  });
  const started = new Promise<void>((resolve) => (entered = resolve));
  const done = s.cli("scan", "target");
  await s.when(/Which AI provider/, "\r", paste(FAKE), "\r");
  await started;
  // Changing the key mid-scan leaves the running scan alone, while redacting both keys
  await s.when(/Scanning|Planning/, ..."/setting", "\r", KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down);
  await s.when(/API key set[^]*running one/, "\r");
  await s.when(/▌ DeepSeek\s+● API key saved/, "\r");
  await s.when(/press Enter to keep the saved one/, paste(`${OTHER}-longer`), "\r");
  await s.when(/Settings[^]*API key set/, "\r", "\r", paste(OTHER), "\r");
  await s.when(/Settings[^]*API key set/, KEY.esc);
  resume();
  await s.when(/Scan finished/, "\x03", "\x03");
  assert.equal(await done, 0);
  assert.equal(s.state.sent.length, 1);
  assert.equal(s.saved().keys[DEEPSEEK], OTHER);
  const store = openStore(join(s.home, "plastic.db"));
  assert.equal(store.loadReport(store.listRuns()[0]!.id)!.summary, "総括 *** *** ***");
  store.close();
  s.clean(FAKE, OTHER);

  // Saved keys are also redacted from early CLI argument errors
  assert.equal(await s.cli("scan", "target", `--${OTHER}`), 2);
  assert.match(s.state.err, /\*\*\*/);
  s.clean(OTHER);
});

test("/setting から開き直してキーと接続先を変えられ、接続の表示がすぐに変わる", async () => {
  const s = setup({ config: CONFIG });
  await withSource(s, [], (source) => {
    let at = send(starting(source), ..."/setting\r");
    assert.match(show(at), /Sandbox[^]*▌ Allow internet[^]*‹ Disabled ›[^]*AI provider[^]*Provider and API key\s+no API key/);
    assert.doesNotMatch(show(at), /Prepare and runner VMs stay offline/);
    at = send(at, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, "\r", "\r", FAKE, "\r");
    assert.match(show(at), /▌ Provider and API key\s+API key set ↵/);
    // Edit a mistyped key; canceling leaves the saved key unchanged
    at = send(at, "\r", "\r", OTHER, KEY.esc);
    assert.equal(s.saved().keys["https://router.example"], FAKE);
    at = send(at, "\r", "\r", OTHER, "\r", "\r", KEY.down, "\r", FAKE, "\r");
    assert.deepEqual(s.saved(), { provider: "deepseek", keys: { "https://router.example": OTHER, [DEEPSEEK]: FAKE } });
    assert.equal(source.connection, "cfg-model via router.example");
    // Switching back to a provider with a saved key does not re-prompt; clicking also opens setup
    const row = show(at).split("\n").findIndex((l) => l.includes("Provider and API key"));
    at = send(at, `\x1b[<0;${Math.floor(at.w / 2)};${row + 1}M`);
    assert.match(show(at), /API key saved[^]*▌ DeepSeek/);
    at = send(at, KEY.up, "\r", "\r", KEY.esc);
    assert.equal(source.connection, "cfg-model via router.example");
    assert.deepEqual(s.saved().keys, { "https://router.example": OTHER, [DEEPSEEK]: FAKE });
    assert.equal(source.consent()?.host, "router.example");
  });
  // When plastic.config.json is broken, explain why the provider cannot be changed
  writeFileSync(join(s.base, "plastic.config.json"), "{");
  await withSource(s, [], (source) => {
    const at = send(starting(source), ..."/setting\r", KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, KEY.down, "\r");
    assert.equal(at.setup, undefined);
    assert.match(show(at), /Error in plastic\.config\.json/);
  });
});

test("設定でプロバイダーのみを選び、開始時にモデルを選択できる", async () => {
  const s = setup();
  await withSource(s, [], (source) => {
    // Setup selects DeepSeek(0) -> OpenAI(1) -> Anthropic(2) and prompts only for the key (not the model)
    let at = send(openSetup(starting(source)), KEY.down, KEY.down, "\r");
    assert.match(show(at), /API key for api\.anthropic\.com/);
    at = send(at, FAKE, "\r");
    assert.equal(at.setup, undefined);
    assert.equal(source.connection, "claude-sonnet-5-6 via api.anthropic.com");

    // Pressing "Scan this folder" opens the model picker where the 2nd option (Claude Opus 5.6) is selectable
    at = send(at, "\r");
    assert.match(show(at), /\[1 Model\]\s+2 Depth\s+3 Effort\s+4 Budget\s+5 Consent\s+\[1\/5\][^]*Which Anthropic model[^]*Claude Sonnet 5\.6[^]*Claude Opus 5\.6/);
    assert.doesNotMatch(show(at), /Past runs|Scan this folder/);
    at = send(at, KEY.down, "\r");
    assert.match(show(at), /✓ Model\s+\[2 Depth\]\s+3 Effort\s+4 Budget\s+5 Consent\s+\[2\/5\][^]*How deeply should plastic scan\?[^]*1  Quick[^]*▌ 2  Standard[^]*3  Deep/);
    assert.equal(source.connection, "claude-opus-5-6 via api.anthropic.com");
    // Choosing Deep (3) saves it to settings, then Auto keeps the default and the budget selector is $10.00
    at = send(at, "3", "\r");
    assert.match(show(at), /✓ Model\s+✓ Depth\s+✓ Effort\s+\[4 Budget\]\s+5 Consent\s+\[4\/5\][^]*How much may this scan cost\?[^]*Deep[^]*▌ 3  \$10\.00/);
    assert.equal(source.settings?.().scanMode, "deep");
  });
  assert.deepEqual(s.saved(), {
    provider: { provider: "anthropic", model: "claude-opus-5-6" },
    keys: { "https://api.anthropic.com": FAKE },
  });
  s.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s.cli("scan", "target", "--yes", "--plain"), 0);
  assert.deepEqual(s.state.sent.pop(), {
    provider: "anthropic",
    apiKey: FAKE,
    model: "claude-opus-5-6",
    baseUrl: "https://api.anthropic.com/v1",
    prices: { cacheHit: 0.2, cacheMiss: 4, output: 20 },
  });

  // OpenAI and Gemini also work directly via env vars + --provider
  const s2 = setup({ env: { OPENAI_API_KEY: OTHER, GEMINI_API_KEY: FAKE } });
  s2.deps.stdin = Object.assign(new PassThrough(), { isTTY: false });
  assert.equal(await s2.cli("scan", "target", "--yes", "--plain", "--provider", "openai", "--model", "gpt-6.2-sol"), 0);
  assert.deepEqual(s2.state.sent.pop(), {
    provider: "openai",
    apiKey: OTHER,
    model: "gpt-6.2-sol",
    baseUrl: "https://api.openai.com/v1",
    prices: { cacheHit: 0.1, cacheMiss: 2, output: 10 },
  });
  assert.equal(await s2.cli("scan", "target", "--yes", "--plain", "--provider", "google", "--model", "gemini-4-carbon"), 0);
  assert.deepEqual(s2.state.sent.pop(), {
    provider: "google",
    apiKey: FAKE,
    model: "gemini-4-carbon",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    prices: { cacheHit: 0.2, cacheMiss: 4, output: 20 },
  });
});
