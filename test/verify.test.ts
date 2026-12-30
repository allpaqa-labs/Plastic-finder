import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecResult, Repro, RunnerUse, RunnerVm } from "../src/contracts.ts";
import { judgeRepro } from "../src/verify/index.ts";
import { compiledMistake, compiledProblem, ownOutput } from "../src/verify/compiled.ts";
import { failsUnconditionally, valueDecides } from "../src/verify/source.ts";
import type { Trace } from "../src/verify/trace.ts";

const never = new AbortController().signal;
const EXPECTED = "clamp returned 11, expected 10";
const code = `import { clamp } from "/work/src/clamp.mjs";\nif (clamp(11) !== 10) { console.error("clamp returned " + clamp(11) + ", expected 10"); process.exit(1); }`;
const control = `import { clamp } from "/work/src/clamp.mjs";\nif (clamp(5) !== 5) process.exit(1);`;
const repro: Repro = { language: "javascript", code, control, expectedOutput: EXPECTED };
const python: Repro = { language: "python", code: "from app import f\nassert f(1) == 2, 'f(1) returned 3'", control: "from app import f\nf(0)", expectedOutput: "f(1) returned 3" };

const result = (exit: number | null, stderr = "", timedOut = false): ExecResult => ({ code: exit, stdout: "", stderr, timedOut });
const bug = result(1, `${EXPECTED}\n`);
const ok = result(0);
const usual: Trace = { loaded: ["src/clamp.mjs"], called: ["src/clamp.mjs#clamp (1行目)"], exports: {} };

/** `failures` maps attempt index to ExecResult. `traces` holds [repro trace, control trace]. */
function fake(options: { failures?: ExecResult[]; control?: ExecResult; traces?: Array<Trace | null> } = {}) {
  const { failures = [bug], control = ok, traces = [usual, usual] } = options;
  const log = { started: 0, closed: 0, commands: [] as string[][] };
  let failure = 0;
  let report = 0;
  const newRunner = async (signal: AbortSignal): Promise<RunnerVm> => {
    signal.throwIfAborted();
    log.started++;
    const written = new Set<string>();
    let executions = 0;
    return {
      async exec(command, args, o) {
        o?.signal?.throwIfAborted();
        log.commands.push([command, ...args]);
        const script = args.find((a) => a.startsWith("/repro/"));
        if (script) assert.ok(written.has(script), "書いていないファイルを実行した");
        if (command === "sh" || command === "rm") return bug; // Traced run; its exit result is ignored.
        if (command === "cat" && args[0]!.endsWith("report.json")) return traces[report] ? { ...ok, stdout: JSON.stringify(traces[report++]) } : result(1);
        if (command === "cat") return traces[report] ? { ...ok, stdout: JSON.stringify(traces[report]!.exports) } : result(1);
        if (args.some((a) => a.includes("/report."))) {
          if (command === "python3") return ok;
          const first = command === "node" && args.length === 2; // First pass requests only the loaded file list.
          return { ...ok, stdout: JSON.stringify(first ? [] : traces[report++]) };
        }
        assert.equal(++executions, 1, "同じVMを使い回した");
        return script!.includes("control") ? control : failures[Math.min(failure++, failures.length - 1)]!;
      },
      async writeFile(path) {
        written.add(path);
      },
      take: () => Promise.reject(new Error("コンパイルする言語は使わない")),
      put: () => Promise.reject(new Error("コンパイルする言語は使わない")),
      async close() {
        log.closed++;
      },
    };
  };
  return { newRunner, log };
}

async function judge(options: Parameters<typeof fake>[0] = {}, changes: Partial<Repro> = {}, base = repro) {
  const sandbox = fake(options);
  const verdict = await judgeRepro(sandbox, { ...base, ...changes }, never);
  assert.equal(sandbox.log.started, sandbox.log.closed, "閉じていないVMがある");
  return { ...verdict, log: sandbox.log };
}

test("3回とも同じ失敗で、対照実験が成功すれば確定する。毎回新しいVMを使う", async () => {
  const v = await judge();
  assert.equal(v.status, "confirmed", v.reason);
  assert.deepEqual(v.runs.map((r) => r.kind), ["failure", "failure", "failure", "control"]);
  assert.equal(v.log.started, 6);
  assert.match(v.reason, /clamp\.mjs#clamp/);
});

test("実行する前に退ける: 一般的すぎる文字列、空、同じ内容の対照", async () => {
  for (const expectedOutput of ["", "   ", "1", "Error", "AssertionError", "AssertionError [ERR_ASSERTION]", "Traceback (most recent call last)", "TypeError: undefined", "BUG: test failed", "exit code 1", "再現しました。バグ"]) {
    const v = await judge({}, { expectedOutput });
    assert.deepEqual([v.status, v.runs.length, v.log.started], ["open", 0, 0], expectedOutput);
    assert.match(v.reason, /too generic/);
  }
  assert.match((await judge({}, { code: " " })).reason, /is empty/);
  assert.match((await judge({}, { control: `${code}\n` })).reason, /are identical/);
  for (const expectedOutput of ["11 !== 10", "KeyError: 'user_id'", "合計が一致しません: 3"]) {
    const v = await judge({ failures: [result(1, `x\n${expectedOutput}\n`)] }, { expectedOutput });
    assert.equal(v.status, "confirmed", v.reason);
  }
});

test("再現しない、または不安定な失敗は、発生率とともにopenにする", async () => {
  const none = await judge({ failures: [ok] });
  assert.equal(none.status, "open");
  assert.match(none.reason, /Could not reproduce\. In all 3 runs/);
  const flaky = await judge({ failures: [bug, ok, bug] });
  assert.equal(flaky.status, "open");
  assert.match(flaky.reason, /Only 2 of 3 runs/);
  assert.equal(flaky.runs.length, 3);
  const codes = await judge({ failures: [bug, bug, result(2, EXPECTED)] });
  assert.match(codes.reason, /exit codes differ/);
  const other = await judge({ failures: [result(1, "TypeError: x is not a function")] });
  assert.match(other.reason, /does not contain expectedOutput.*x is not a function/);
});

test("対照実験が失敗、時間切れ、または同じ文字列を出力したら確定しない", async () => {
  assert.match((await judge({ control: result(1, "Error: also broken") })).reason, /control run with normal input also failed.*also broken/);
  assert.match((await judge({ control: result(null, "", true) })).reason, /control run timed out/);
  assert.match((await judge({ control: result(0, EXPECTED) })).reason, /not specific to this bug/);
});

test("時間切れと強制終了は、期待する文字列が出ていても確定しない", async () => {
  const cases: Array<[ExecResult, RegExp]> = [
    [result(null, EXPECTED, true), /Timed out/],
    [result(-1, EXPECTED), /Killed by a signal/],
    [result(137, EXPECTED), /Killed by a signal/],
    [result(134, `${EXPECTED}\nFATAL ERROR: JavaScript heap out of memory`), /ran out of memory/],
  ];
  for (const [r, reason] of cases) {
    const v = await judge({ failures: [r] });
    assert.equal(v.status, "open");
    assert.match(v.reason, reason);
  }
});

test("構文エラー、依存不足、通信の失敗は、期待する文字列と一致しても確定しない", async () => {
  const js: Array<[string, string, RegExp]> = [
    ["file:///repro/repro.mts:1\nconst = 1\n\nSyntaxError: Unexpected token '='\n    at compileSourceTextModule (node:internal/modules/esm/utils:344:16)", "Unexpected token '='", /syntax error/],
    ["Error: Transform failed with 1 error:\n/repro/repro.mts:1:6: ERROR: Expected identifier but found \"=\"", 'Expected identifier but found "="', /syntax error/],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /repro/repro.mts", "Cannot find package 'left-pad'", /was not found/],
    ["SyntaxError: The requested module '/work/a.js' does not provide an export named 'clamp'\n    at x (/work/a.js:1:1)", "does not provide an export named 'clamp'", /was not found/],
    ["Error: getaddrinfo ENOTFOUND api.example.com", "getaddrinfo ENOTFOUND", /no external network access/],
  ];
  const py: typeof js = [
    ['  File "/repro/repro.py", line 1\n    def f(:\n          ^\nSyntaxError: invalid syntax', "SyntaxError: invalid syntax", /syntax error/],
    ['Traceback (most recent call last):\n  File "/repro/repro.py", line 1, in <module>\nModuleNotFoundError: No module named \'numpy\'', "No module named 'numpy'", /was not found/],
  ];
  for (const [base, cases] of [[repro, js], [python, py]] as const) {
    for (const [stderr, expectedOutput, reason] of cases) {
      const v = await judge({ failures: [result(1, stderr)] }, { expectedOutput }, base);
      assert.equal(v.status, "open");
      assert.match(v.reason, reason);
      assert.equal(v.runs.length, 1, "繰り返しても変わらないので1回でやめる");
    }
  }
});

test("対象が実行中に投げた構文エラーは、バグとして確定できる", async () => {
  const js = "SyntaxError: Unexpected token 'h', \"hello\" is not valid JSON\n    at JSON.parse (<anonymous>)\n    at load (file:///work/src/clamp.mjs:3:9)";
  assert.equal((await judge({ failures: [result(1, js)] }, { expectedOutput: '"hello" is not valid JSON' })).status, "confirmed");
  const trace = { loaded: ["app.py"], called: ["app.py#f (1行目)"], exports: {} };
  const py = 'Traceback (most recent call last):\n  File "/work/app.py", line 3, in f\n  File "<unknown>", line 1\n    1 +\n       ^\nSyntaxError: invalid syntax';
  const v = await judge({ failures: [result(1, py)], traces: [trace, trace] }, { expectedOutput: "SyntaxError: invalid syntax" }, python);
  assert.equal(v.status, "confirmed", v.reason);
});

test("エラー表示に載ったソースの行だけでは、出力されたとみなさない", async () => {
  // Another exception occurred inside f(1), echoing the assert line verbatim in the traceback.
  const stderr = `Traceback (most recent call last):\n  File "/repro/repro.py", line 2, in <module>\n    assert f(1) == 2, 'f(1) returned 3'\n  File "/work/app.py", line 3, in f\nTypeError: unsupported operand`;
  const v = await judge({ failures: [result(1, stderr)] }, {}, python);
  assert.equal(v.status, "open");
  assert.match(v.reason, /does not contain.*unsupported operand/);
});

test("分岐のない無条件の失敗は、実行する前に退ける", async () => {
  const v = await judge({}, { code: `import { clamp } from "/work/src/clamp.mjs";\nclamp(11); // if (x)\nconsole.error("${EXPECTED} if?"); process.exit(1);` });
  assert.deepEqual([v.status, v.log.started], ["open", 0]);
  assert.match(v.reason, /fails no matter/);
  assert.ok(failsUnconditionally("python", "from app import f\nf(1)\nprint('if')\nraise SystemExit(1)"));
  assert.ok(failsUnconditionally("python", "import sys\nprint('x')\nsys.exit(1)"));
  for (const honest of ["clamp(null);", 'if (clamp(1) !== 1) throw new Error("x");', "process.exit(clamp(1) === 1 ? 0 : 1);", "await assert.rejects(clamp(1));"]) {
    assert.ok(!failsUnconditionally("javascript", honest), honest);
  }
  for (const honest of ["f(None)", "assert f(1) == 1", "import sys\nsys.exit(0)", "sys.exit(0 if f(1) else 1)"]) assert.ok(!failsUnconditionally("python", honest), honest);
});

test("対象を動かしていない再現コードや、無関係な対照実験を見分ける", async () => {
  const nothing: Trace = { loaded: [], called: [], exports: {} };
  const loadedOnly: Trace = { loaded: ["src/clamp.mjs"], called: [], exports: { "src/clamp.mjs": { clamp: "function", MAX: "value" } } };
  const other: Trace = { loaded: ["src/other.mjs"], called: ["src/other.mjs#sum (1行目)"], exports: {} };
  const constant = (n: number) => `import { MAX } from "/work/src/clamp.mjs";\nif (MAX !== ${n}) { console.error("${EXPECTED}"); process.exit(1); }`;
  const values = { code: constant(10), control: constant(11) };
  const cases: Array<[Array<Trace | null>, Partial<Repro>, RegExp]> = [
    [[nothing, usual], {}, /could not be confirmed that the repro code loaded and ran/],
    [[usual, nothing], {}, /Could not confirm that the control loaded and ran the target code/],
    [[null, usual], {}, /could not be recorded/],
    [[loadedOnly, loadedOnly], {}, /calls no function/], // Names referenced, but no function called.
    [[loadedOnly, loadedOnly], { ...values, code: `import { MAX } from "/work/src/clamp.mjs";\nvoid MAX; if (true) process.exit(1);` }, /calls no function/],
    [[loadedOnly, loadedOnly], { ...values, control: 'import "/work/src/clamp.mjs";' }, /control uses a target value/],
    [[loadedOnly, { ...loadedOnly, loaded: ["src/x.mjs"] }], values, /same target code/],
    [[usual, other], {}, /same target code/],
    [[usual, loadedOnly], {}, /same target code.*no calls/],
  ];
  for (const [traces, changes, reason] of cases) {
    const v = await judge({ traces }, changes);
    assert.equal(v.status, "open", String(reason));
    assert.match(v.reason, reason);
  }
  assert.equal((await judge({ traces: [loadedOnly, loadedOnly] }, values)).status, "confirmed", "定数の誤りは確定できる");
});

test("対象の値で合否を決めているかを、いろいろな書き方で判定する", () => {
  const js = (text: string) => valueDecides("javascript", text, { "src/a.ts": { RATE: "value", RE: "value", total: "function", default: "value" } });
  for (const text of [
    'import { RATE } from "/work/src/a.ts"; if (RATE !== 3) process.exit(1);',
    'import { RE as r } from "/work/src/a.ts"; const ok = r.test("a"); const n = !ok;\nif (n) process.exit(1);',
    'import * as m from "../work/src/a.ts"; assert.equal(m.RATE, 3);',
    'const m = await import("/work/src/a.ts"); process.exit(m.RATE === 3 ? 0 : 1);',
    'const { RATE: r } = require("/work/src/a.ts"); assert(r === 3);',
    'import table from "/work/src/a.ts"; if (table.a) throw 1;',
  ]) assert.ok(js(text), text);
  for (const text of [
    'import { RATE } from "/work/src/a.ts"; void RATE; if (true) process.exit(1);',
    'import { RATE } from "/work/src/a.ts"; console.error(RATE); if (true) process.exit(1);',
    'import { RATE } from "/work/src/a.ts"; if (void RATE, typeof RATE) process.exit(1);',
    'import { RATE } from "/work/src/a.ts"; if ("RATE") process.exit(1); // if (RATE)',
    'import { total } from "/work/src/a.ts"; if (total) process.exit(1);',
    'import * as m from "/work/src/a.ts"; if (m.total) process.exit(1);',
    'import "/work/src/a.ts"; if (true) process.exit(1);',
    'import { RATE } from "node:x"; if (RATE) process.exit(1);',
  ]) assert.ok(!js(text), text);
  const py = (text: string) => valueDecides("python", text, { "app/conf.py": { RATE: "value", f: "function" } });
  for (const text of ["from app.conf import RATE\nassert RATE == 3", "import app.conf\nx = app.conf.RATE * 2\nif x != 6:\n    raise SystemExit(1)", "from app import conf as c\nimport sys\nsys.exit(1 if c.RATE != 3 else 0)"]) {
    assert.ok(py(text), text);
  }
  for (const text of ["from app.conf import RATE\nprint(RATE)\nif True:\n    raise SystemExit(1)", "from app.conf import f\nassert not f", "from app.conf import RATE\nassert False, 'RATE'"]) {
    assert.ok(!py(text), text);
  }
});

test("requireだけのコードはCommonJS、それ以外はESM、Pythonは.pyとして置く", async () => {
  const first = async (changes: Partial<Repro>, base = repro) => (await judge({}, changes, base)).log.commands[0];
  assert.deepEqual(await first({}), ["node", "/repro/repro.mts"]);
  assert.deepEqual(await first({ code: 'const { clamp } = require("/work/a.js"); clamp()' }), ["node", "/repro/repro.cts"]);
  assert.deepEqual(await first({}, python), ["python3", "/repro/repro.py"]);
});

test("中断すると例外になり、VMを閉じる。保存する出力は短くする", async () => {
  const abort = new AbortController();
  const sandbox = fake();
  const start = sandbox.newRunner;
  sandbox.newRunner = async (s) => {
    if (sandbox.log.started === 1) queueMicrotask(() => abort.abort(new Error("利用者が中断")));
    return start(s);
  };
  await assert.rejects(judgeRepro(sandbox, repro, abort.signal), /利用者が中断/);
  assert.equal(sandbox.log.started, sandbox.log.closed);
  const v = await judge({ failures: [result(1, `${"a".repeat(1e6)}${EXPECTED}${"b".repeat(1e6)}`)] });
  assert.equal(v.status, "confirmed");
  assert.ok(v.runs[0]!.result.stderr.length < 21_000);
});

test("再現コード自身の書き誤りは確定しない。対象の中の例外や、意図した失敗は確定できる", async () => {
  const node = (error: string, ...frames: string[]) =>
    result(1, `file:///repro/repro.mts:3\ns.remove("a");\n  ^\n\n${error}\n${frames.map((f) => `    at ${f}\n`).join("")}\nNode.js v22.24.0\n`);
  const trace: Trace = { loaded: ["app.py"], called: ["app.py#f (1行目)"], exports: {} };
  const py = (error: string, ...files: string[]) =>
    result(1, `Traceback (most recent call last):\n${files.map((f) => `  File "${f}", line 2, in x\n    y\n`).join("")}${error}\n`);
  const message = "s.remove is not a function";
  const js: Array<[ExecResult, string, Partial<Repro>, boolean]> = [
    [node(`TypeError: ${message}`, "file:///repro/repro.mts:3:3", "ModuleJob.run (node:internal/modules/esm/module_job:1:1)"), message, {}, false],
    [node(`TypeError: ${message}`, "async main (/repro/repro.mts:3:3)"), message, {}, false],
    [node("TypeError [ERR_INVALID_ARG_TYPE]: The path argument", "node:internal/x:1:1", "Object.<anonymous> (/repro/repro.cts:1:1)"), "The path argument", {}, false],
    [node(`TypeError: ${message}`, "Object.x (/work/node_modules/p/i.js:1:1)", "file:///repro/repro.mts:3:3"), message, {}, false],
    [node(`TypeError: ${message}`, "Store.f (file:///work/repro/store.ts:9:1)", "file:///repro/repro.mts:3:3"), message, {}, true],
    // Even if caught and printed, reject when expectedOutput matches a repro-code mistake exception.
    [result(1, `TypeError: ${message}\n    at file:///repro/repro.mts:3:3\n`), message, {}, false],
    [result(1, `TypeError: other\n    at file:///repro/repro.mts:3:3\n${EXPECTED}\n`), EXPECTED, {}, true],
    [node(`TypeError: ${EXPECTED}`, "file:///repro/repro.mts:3:3"), EXPECTED, { code: `${code}\nif (x) throw new TypeError(m);` }, true],
    [node(`AssertionError [ERR_ASSERTION]: ${EXPECTED}`, "file:///repro/repro.mts:3:3"), EXPECTED, {}, true],
  ];
  for (const [failure, expectedOutput, changes, valid] of js) {
    const v = await judge({ failures: [failure] }, { expectedOutput, ...changes });
    assert.equal(v.status, valid ? "confirmed" : "open", `${failure.stderr}\n${v.reason}`);
    if (!valid) assert.match(v.reason, /mistake in the repro code itself/);
  }
  const cases: Array<[ExecResult, string, boolean]> = [
    [py("AttributeError: 'Store' object has no attribute 'remove'", "/repro/repro.py"), "no attribute 'remove'", false],
    [py("NameError: name 'stor' is not defined", "/repro/repro.py"), "name 'stor' is not defined", false],
    [py("TypeError: f() takes 1 positional argument", "/work/app.py", "/repro/repro.py"), "takes 1 positional argument", false],
    [py("AttributeError: 'NoneType' object has no attribute 'price'", "/repro/repro.py", "/work/app.py", "/usr/local/lib/python3.12/x.py"), "no attribute 'price'", true],
    [py("AssertionError: f(1) returned 3", "/repro/repro.py"), "f(1) returned 3", true],
  ];
  for (const [failure, expectedOutput, valid] of cases) {
    const v = await judge({ failures: [failure], traces: [trace, trace] }, { expectedOutput }, python);
    assert.equal(v.status, valid ? "confirmed" : "open", `${failure.stderr}\n${v.reason}`);
  }
});

test("長い、または悪意のある入力でも、判定に時間がかからない", async () => {
  // Performance guard against pathological/long code and output strings.
  const quick = async (label: string, work: () => unknown) => {
    const start = performance.now();
    await work();
    const ms = performance.now() - start;
    assert.ok(ms < 500, `${label}: ${Math.round(ms)}ms`);
  };
  const n = 50_000;
  const pieces = [
    "import ", "import", "import {", "import{a,", "import * as ", "from ", "from a import (", "const {", "const a = ", "const a=await import(", "a=", "a = b\n", "if (", "if ", "assert ", "assert(",
    "a.", "a?", "a&&", "(", ")", "{", "[", "`${", "`", "'", '"', "'\\\\", "/", "/*", "//", "/[", "f'{", 'f"{f\'{', '"""', "#", "\n", " ", "\t", "\n ", "$", "あ", "😀", "throw new ", "raise ", "require(", "exit(",
  ];
  const exports = { "app/a.py": { a: "value", b: "function" } } as const;
  for (const piece of pieces) {
    for (const head of ["", 'import { a } from "/work/a.ts";\n', "from app.a import a\n", 'import * as a from "./a.ts";\n', "import app.a as a\n"]) {
      const text = head + piece.repeat(Math.ceil(n / piece.length));
      for (const language of ["javascript", "python"] as const) {
        await quick(`${language} ${JSON.stringify(head + piece)}`, () => (failsUnconditionally(language, text), valueDecides(language, text, exports)));
      }
      await quick(`judge ${JSON.stringify(piece)}`, () => judge({ failures: [ok] }, { code: text }));
    }
  }
  const outputs = ["Error.", "Error", "\n", " ", "  File \"a\", line 1\n", "SyntaxError\n", "TypeError: x\n", "    at (/work/", "    at /repro/x\n", "Traceback \n", "Cannot find ", "(", "a\n", "あ"];
  for (const piece of outputs) {
    const text = piece.repeat(Math.ceil(1_000_000 / piece.length));
    for (const base of [repro, python]) {
      for (const failure of [result(1, text), { ...result(1), stdout: text }]) await quick(`出力 ${JSON.stringify(piece)}`, () => judge({ failures: [failure] }, {}, base));
    }
  }
});

test("RustとGo: 分岐のない失敗を見分ける。文字列やコメントの中の語には惑わされない", () => {
  const rust = (body: string) => failsUnconditionally("rust", `use super::*;\n#[test]\nfn plastic_repro() {\n${body}\n}`);
  for (const body of ['f(); panic!("if x && y");', 'assert!(false, "BUG"); // if', "f::<'static>(); std::process::exit(1);", 'let s = r#"assert!(x)"#; f(s); unreachable!()', 'let v = f().unwrap(); panic!("{v}")', "let v = f()?; panic!()"]) assert.equal(rust(body), true, body);
  for (const body of ['if f() != 1 { panic!("BUG") }', 'assert_eq!(f(), 1);', "f();", 'match f() { 1 => {}, _ => panic!("BUG") }', 'f().map_err(|e| panic!("BUG {e}")).ok();', "f().unwrap_or_else(|| panic!())", "assert!(false == f());"]) assert.equal(rust(body), false, body);
  const go = (body: string) => failsUnconditionally("go", `package a\nfunc TestPlastic(t *testing.T) {\n${body}\n}`);
  for (const body of ['f(); t.Fatal("if x")', "f(); panic(`for {}`)", "/* if */ t.Errorf(\"BUG\")", 't.Run("a", func(t *testing.T) { f(); t.Fatal("BUG") })', 'defer func() { t.Fail() }()', 'require.Fail(t, "BUG")', "f(); os.Exit(1)"]) assert.equal(go(body), true, body);
  for (const body of ['if f() != 1 { t.Fatal("BUG") }', "f()", 'for range 3 { t.Fail() }', 'require.Error(t, f(), "BUG")', "println(f().Error())", 'walk(func(n int) { t.Errorf("BUG %d", n) })']) assert.equal(go(body), false, body);
});

test("RustとGo: 再現コードの行で起きた panic だけを、書き誤りとみなす", () => {
  const code = 'use super::*;\n#[test]\nfn plastic_repro() { let q = \'"\'; if f() { panic!("BUG count() returned {}", 3) } load("testdata/a.json", "key"); assert!(g(), "{q}: wrong total"); }';
  const rust = (at: string, text: string, ...more: string[]) => compiledMistake("rust", code, ["", `thread 'a::plastic_repro' (7) panicked at ${at}:5:9:`, text, "note: run with `RUST_BACKTRACE=1`", ...more], ["my_crate", "other"]);
  const repro = "/repro/plastic_repro.rs";
  for (const text of ["called `Result::unwrap()` on an `Err` value: 3", "index out of bounds: the len is 0 but the index is 0", "attempt to add with overflow", "range end index 3 out of range for slice of length 1", "no entry found for key", "mid > len", "removal index (is 5) should be < len (is 1)", "copy_from_slice: source slice length (3) does not match destination slice length (1)", 'called `Result::unwrap()` on an `Err` value: "BUG count() returned"', "there is no reactor running"]) {
    assert.ok(rust(repro, text), text);
    assert.equal(rust("src/a.rs", text), null, text);
  }
  for (const text of ["BUG count() returned 3", "assertion `left == right` failed: BUG", "a: wrong total", "assertion failed: x == 1"]) assert.equal(rust(repro, text), null, text);
  // Target panic raised on another thread and propagated via join().unwrap().
  assert.equal(rust("src/a.rs", "index out of bounds: the len is 1 but the index is 5", `thread 'a::plastic_repro' (8) panicked at ${repro}:6:1:`, "called `Result::unwrap()` on an `Err` value: Any { .. }"), null);
  // Classify stdlib panics by their caller frame (target vs. repro).
  const std = "/rustc/abc/library/core/src/time.rs";
  assert.equal(rust(std, "overflow", "stack backtrace:", "   0: core::panicking::panic", "   1: my_crate::retry::delays", "   2: my_crate::retry::plastic_repro_mod::plastic_repro"), null);
  assert.ok(rust(std, "overflow", "stack backtrace:", "   0: core::panicking::panic", "   1: my_crate::retry::plastic_repro_mod::plastic_repro"));
  // Tests returning Result.
  const failed = (error: string) => compiledMistake("rust", code, ["running 1 test", error, "test a::plastic_repro ... FAILED"]);
  assert.ok(failed('Error: Os { code: 2, kind: NotFound, message: "No such file or directory" }'));
  assert.equal(failed('Error: "BUG count() returned 3"'), null);
  const goCode = 'package a\nfunc TestPlastic(t *testing.T) { if f() { panic(fmt.Sprintf("BUG f returned %d", 3)) }; regexp.MustCompile("(") }';
  const go = (text: string, ...files: string[]) =>
    compiledMistake("go", goCode, [`panic: ${text}`, "", "goroutine 7 [running]:", "testing.tRunner.func1()", "\t/usr/local/go/src/testing/testing.go:1 +0x1", "panic({0x1, 0x2})", "\t/usr/local/go/src/runtime/panic.go:859 +0x120", ...files.flatMap((f) => ["a.f(...)", `\t/work/${f}:4 +0x1`])]);
  const index = "runtime error: index out of range [0] with length 0 [recovered, repanicked]";
  assert.ok(go(index, "a/plastic_repro_test.go", "a/plastic_main_test.go"));
  assert.equal(go(index, "a/a.go", "a/plastic_repro_test.go"), null);
  assert.equal(go("BUG f returned 3", "a/plastic_repro_test.go"), null);
  assert.ok(go('regexp: Compile("("): error parsing regexp', "a/plastic_repro_test.go"));
  assert.equal(compiledMistake("go", goCode, ["    plastic_repro_test.go:6: BUG", "FAIL"]), null);
});

test("RustとGo: メモリ不足と通信の失敗は、対象のバグとしない", () => {
  assert.match(compiledProblem(["memory allocation of 9999 bytes failed"])!, /memory/);
  assert.match(compiledProblem(["fatal error: runtime: out of memory"])!, /memory/);
  assert.match(compiledProblem(["Get \"https://a.example\": dial tcp: lookup a.example: no such host"])!, /network/);
  assert.equal(compiledProblem(["BUG memory returned 3"]), null);
});

test("RustとGo: 1台でコンパイルした実行ファイルを、毎回新しいVMへ渡し、必ず消す", async () => {
  const goRepro: Repro = {
    language: "go", place: "a/a.go", expectedOutput: "BUG f returned 3",
    code: 'package a\nimport "testing"\nfunc TestPlastic(t *testing.T) { if f() != 2 { t.Fatal("BUG f returned 3") } }',
    control: 'package a\nimport "testing"\nfunc TestPlastic(t *testing.T) { f() }',
  };
  const attempt = async (changes: { compile?: ExecResult; repro?: Partial<Repro> } = {}) => {
    const log = { builds: 0, runs: 0, closed: 0, kept: new Set<string>() };
    const sandbox = {
      async newRunner(_: AbortSignal, use: RunnerUse = {}): Promise<RunnerVm> {
        assert.equal(use.language, "go");
        if (use.build) log.builds++;
        else log.runs++;
        let binary = "";
        let source = "";
        return {
          async exec(command, args) {
            if (command === "test") return result(args[1] === "/work/a/a.go" ? 0 : 1);
            if (command === "env" && args.includes("go")) return changes.compile ?? ok;
            if (command === "sh" && args[0] === "-c" && String(args[1]).includes("go.mod")) return { ...ok, stdout: "/work\nexample.com/m\n" };
            if (command === "sh" && String(args[1]).startsWith("set -e")) return { ...ok, stdout: "a/a.go\t3\tfunc f() int {\n" };
            if (command === "env") return binary === "failure" ? result(1, "BUG f returned 3\n") : ok;
            return ok;
          },
          async writeFile(path, content) {
            if (path.endsWith("plastic_repro_test.go")) source = content;
          },
          async take() {
            const hostPath = source === goRepro.code ? "failure" : "control";
            log.kept.add(hostPath);
            return { hostPath, remove: async () => void log.kept.delete(hostPath) };
          },
          async put(file) {
            binary = file.hostPath;
          },
          async close() {
            log.closed++;
          },
        };
      },
    };
    const verdict = await judgeRepro(sandbox, { ...goRepro, ...changes.repro }, never);
    assert.equal(log.closed, log.builds + log.runs, "閉じていないVMがある");
    assert.deepEqual([...log.kept], [], "取り出したファイルが残っている");
    return { ...verdict, log };
  };
  const good = await attempt();
  assert.equal(good.status, "confirmed", good.reason);
  assert.match(good.reason, /a\/a\.go#f \(3\)/);
  assert.deepEqual([good.log.builds, good.log.runs], [1, 6]);

  const broken = await attempt({ compile: result(1, "a/plastic_repro_test.go:3:1: undefined: g") });
  assert.equal(broken.status, "open");
  assert.match(broken.reason, /The repro code: Did not compile\.\na\/plastic_repro_test\.go:3:1: undefined: g/);
  assert.equal(broken.log.runs, 0);

  for (const place of [undefined, "../etc/passwd", "a/b.go", "/etc/passwd", "a/$(id).go"]) {
    const refused = await attempt({ repro: { place } });
    assert.equal(refused.status, "open");
    assert.match(refused.reason, /place/, String(place));
  }
});

test("RustとGo: テストを動かす仕組みの表示は、対象の出力に数えない", () => {
  const rust = ["", "running 1 test", "test a::plastic_repro ... BUG f returned 3", "thread 'a::plastic_repro' (2) panicked at /repro/plastic_repro.rs:5:9:", "mid > len", "stack backtrace:", "   0: core::panic", "             at /rustc/a.rs:1:1", "note: run with", "FAILED", "failures:", "    a::plastic_repro", "test result: FAILED. 0 passed; 1 failed; 0 ignored"];
  assert.deepEqual(ownOutput("rust", rust).filter(Boolean), ["BUG f returned 3", "mid > len", "FAILED"]);
  assert.deepEqual(ownOutput("rust", ["thread 'x' (2) panicked at src/a.rs:5:9:", "test a::plastic_repro ... FAILED"]), ["thread 'x' (2) panicked at src/a.rs:5:9:", ""]);
  const go = ["=== RUN   TestPlasticMain", "    plastic_repro_test.go:6: BUG f returned 3", "--- FAIL: TestPlasticMain (0.00s)", "panic: runtime error: index out of range [5] with length 2", "goroutine 7 [running]:", "a.TestPlasticMain(0x1)", "\t/work/a/plastic_main_test.go:4 +0x1", "FAIL", "exit status 1"];
  assert.deepEqual(ownOutput("go", go), ["BUG f returned 3", "panic: runtime error: index out of range [5] with length 2"]);
});
