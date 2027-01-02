import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { SourceFile, Vm } from "../src/contracts.ts";
import { BYTES_PER_FILE, collectProfile, FILES_PER_BATCH } from "../src/analysis/index.ts";
import { complexity, imports, signals, strip, type Kind } from "../src/analysis/source.ts";

/** Fake workspace that executes real commands inside a temp dir. maxOutput simulates output truncation. */
function project(t: TestContext, contents: Record<string, string>, maxOutput = Infinity) {
  const dir = mkdtempSync(join(tmpdir(), "analysis-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files: SourceFile[] = Object.entries(contents).map(([path, text]) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    return { path, bytes: Buffer.byteLength(text), lines: text.split("\n").length - 1 };
  });
  const calls: string[][] = [];
  const workspace: Vm = {
    exec: (command, args, options) => {
      calls.push([command, ...args]);
      return new Promise((resolve) => {
        execFile(command, [...args], { cwd: dir, signal: options?.signal, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
          resolve({ code: error ? 1 : 0, stdout: stdout.slice(0, maxOutput), stderr, timedOut: false });
        });
      });
    },
    writeFile: async () => assert.fail("書き込まない"),
    close: async () => {},
  };
  return { files, workspace, calls };
}

async function profile(t: TestContext, contents: Record<string, string>, maxOutput?: number) {
  const target = project(t, contents, maxOutput);
  const result = await collectProfile(target, new AbortController().signal);
  const byPath = new Map(result.files.map((f) => [f.path, f]));
  return { result, calls: target.calls, file: (path: string) => byPath.get(path)! };
}

const branches = (text: string, kind: Kind) => complexity(strip(text, kind).code, kind);

test("すべてのファイルを項目にし、history は入れない", async (t) => {
  const { result, file } = await profile(t, { "a.js": "if (x) {}\n", "note.md": "password if\n", "empty.py": "" });
  assert.deepEqual(result.files.map((f) => f.path), ["a.js", "note.md", "empty.py"]);
  assert.equal("history" in result, false);
  assert.equal(file("a.js").lines, 1);
  assert.equal(file("a.js").complexity, 1);
  assert.deepEqual(file("note.md"), { path: "note.md", lines: 1, complexity: 0, importedBy: 0, hasTest: false, isTest: false, signals: [] });
});

test("変わったファイル名でも中身を読める", async (t) => {
  const names = ["a b.js", "new\nline.js", "quo\"te'.js", "-n.js", "-", "--help", "$(touch pwned).js", "`x`;.js", "日本語.js", "*.js", "d -r/-f.js"];
  const { file, calls } = await profile(t, Object.fromEntries(names.map((name) => [name, "if (a && b) {}\n"])));
  for (const name of names) assert.equal(file(name).complexity, name.endsWith(".js") ? 2 : 0, JSON.stringify(name));
  assert.equal(calls.length, 1);
});

test("JS の複雑さはコメント、文字列、正規表現を数えない", () => {
  assert.equal(branches("// if (a) && b\n/* for while */\nconst s = 'if ||' + \"case ?\";\n", "javascript"), 0);
  assert.equal(branches("const r = /if|\\/\\/ for/g; const u = 'http://x'; if (a) {}", "javascript"), 1);
  assert.equal(branches("const t = `if ${a ? `for ${b || c}` : {d: 1}.d} while`; if (e) {}", "javascript"), 3);
  assert.equal(branches("let x = a?.b ?? c; function f(y?: number, z?) {} x ||= 1; a ? b : c", "javascript"), 3);
  assert.equal(branches("<p>Don't {a && b}</p>\n<br />\nif (x) {}", "javascript"), 2);
});

test("Python の複雑さはコメントと文字列を数えない", () => {
  const text = '# if and or\n"""\nfor while if\n"""\ns = "if \\" or"\ncase = 1\nif a and b:\n    pass\nelif c:\n    pass\nmatch a:\n    case 1:\n        pass\n';
  assert.equal(branches(text, "python"), 4);
});

test("Rust の複雑さはコメント、文字列、ライフタイム、impl for を数えない", () => {
  const skipped = '// if a && b\n/* for /* while */ loop */\nlet s = "if \\" ||\nmatch =>"; let r = r#"a "quoted" if"#; let b = br"for";\nlet c = [\'"\', \'\\\'\', \'\\u{1F600}\', b\'"\'];\nimpl<\'a> Trait for Foo<\'a> where F: for<\'b> Fn(&\'b u8) {}\nlet x = f()?; g(|| 1); h(move || 2);\n';
  assert.equal(branches(skipped, "rust"), 0);
  const counted = "fn f<'a>(x: &'a str) { if a && b || c {} while d {} for i in 0..9 {} loop {} match e { 1 => 2, _ => 3 } }";
  assert.equal(branches(counted, "rust"), 8);
});

test("Go の複雑さはコメントと文字列を数えない", () => {
  const skipped = '// if for\n/* case && */\ns := "if \\" ||"; r := `for\ncase`; c := \'"\'\n';
  assert.equal(branches(skipped, "go"), 0);
  assert.equal(branches("if a && b || c {}\nfor {}\nswitch x { case 1: }\n", "go"), 5);
});

test("Rust の mod と use を解決して数える", async (t) => {
  const { file } = await profile(t, {
    "app/src/lib.rs": "pub mod a;\npub(crate) mod b;\n#[path = \"other/c_impl.rs\"]\nmod c;\n// mod no;\n",
    "app/src/a.rs": "mod inner;\nuse self::inner::X;\nuse super::b;\n",
    "app/src/a/inner.rs": "use crate::{b::deep::Y, a as z};\n",
    "app/src/b/mod.rs": "pub mod deep;\nuse my_util::helper;\n",
    "app/src/b/deep.rs": "#[cfg(test)]\nmod tests {\n    use super::*;\n}\n",
    "app/src/other/c_impl.rs": "",
    "app/src/no.rs": "",
    "my-util/src/lib.rs": "",
  });
  assert.equal(file("app/src/a.rs").importedBy, 2);
  assert.equal(file("app/src/a/inner.rs").importedBy, 1);
  assert.equal(file("app/src/b/mod.rs").importedBy, 2);
  assert.equal(file("app/src/b/deep.rs").importedBy, 2);
  assert.equal(file("app/src/other/c_impl.rs").importedBy, 1);
  assert.equal(file("my-util/src/lib.rs").importedBy, 1);
  assert.equal(file("app/src/no.rs").importedBy, 0);
});

test("Go の import はフォルダの中のファイルに解決する", async (t) => {
  const { file } = await profile(t, {
    "main.go": 'import (\n\t"fmt"\n\t"encoding/json"\n\tu "example.com/app/internal/util"\n\t// "example.com/app/no"\n)\nimport "example.com/app/store"\n',
    "internal/util/a.go": "", "internal/util/b.go": "", "internal/util/a_test.go": "",
    "store/s.go": "", "json/j.go": "", "no/n.go": "",
  });
  for (const path of ["internal/util/a.go", "internal/util/b.go", "store/s.go"]) assert.equal(file(path).importedBy, 1, path);
  for (const path of ["internal/util/a_test.go", "json/j.go", "no/n.go"]) assert.equal(file(path).importedBy, 0, path);
});

test("Rust と Go のテストの有無を判断する", async (t) => {
  const { file } = await profile(t, {
    "src/inline.rs": "#[cfg(test)]\nmod tests {\n    #[test]\n    fn t() {}\n}\n",
    "src/tokio.rs": "#[tokio::test]\nasync fn t() {}\n",
    "src/named.rs": "", "tests/named.rs": "",
    "src/plain.rs": "// #[test]\n", "src/lib.rs": "", "tests/lib.rs": "", "src/x_tests.rs": "",
    "pkg/foo.go": "", "pkg/foo_test.go": "", "pkg/bar.go": "", "pkg/testdata/in.go": "",
  });
  for (const path of ["src/inline.rs", "src/tokio.rs", "src/named.rs", "pkg/foo.go"]) assert.equal(file(path).hasTest, true, path);
  for (const path of ["src/plain.rs", "src/lib.rs", "pkg/bar.go"]) assert.equal(file(path).hasTest, false, path);
  for (const path of ["tests/named.rs", "src/x_tests.rs", "pkg/foo_test.go", "pkg/testdata/in.go"]) assert.equal(file(path).isTest, true, path);
});

test("Rust と Go の定番の書き方に目印を付ける", () => {
  for (const [name, text] of [
    ["input", "let a = std::env::args();"], ["input", 'v := r.FormValue("q")'],
    ["database", "use sqlx::PgPool;"], ["database", 'import "database/sql"'],
    ["filesystem", "let f = File::open(p)?;"], ["filesystem", "b, _ := os.ReadFile(p)"],
    ["process", 'Command::new("sh")'], ["process", 'exec.Command("sh")'],
    ["network", 'TcpListener::bind("0:0")'], ["network", "http.ListenAndServe(addr, nil)"],
  ] as const) assert.deepEqual(signals("x.rs", text), [name], text);
});

test("JS と TS の相対 import を解決して数える", async (t) => {
  const { file } = await profile(t, {
    "src/a.ts": "export const a = 1;\n",
    "src/b.tsx": "export const b = 1;\n",
    "src/c.mts": "export const c = 1;\n",
    "src/lib/index.js": "module.exports = 1;\n",
    "src/index.ts": "export {};\n",
    "src/no.ts": "export {};\n",
    "src/use.ts": [
      'import { a } from "./a.js";', 'import "./a";', "const b = require('./b.jsx');", 'export * from "./c.mjs";',
      'const l = await import("./lib");', '// import "./no";', "const s = 'import x from \"./no\"';",
      'import fs from "node:fs"; import p from "no"; import up from "../../../src/no";',
    ].join("\n"),
    "src/lib/deep.js": "import x from '..';\nimport y from '.';\n",
  });
  assert.equal(file("src/a.ts").importedBy, 1);
  assert.equal(file("src/b.tsx").importedBy, 1);
  assert.equal(file("src/c.mts").importedBy, 1);
  assert.equal(file("src/lib/index.js").importedBy, 2);
  assert.equal(file("src/index.ts").importedBy, 1);
  assert.equal(file("src/no.ts").importedBy, 0);
});

test("Python の絶対 import と相対 import を解決して数える", async (t) => {
  const { file } = await profile(t, {
    "src/pkg/__init__.py": "",
    "src/pkg/core.py": "",
    "src/pkg/util.py": "",
    "src/pkg/sub/__init__.py": "",
    "src/pkg/sub/mod.py": "from ..core import thing\nfrom .. import util\n",
    "src/pkg/a.py": "from . import (\n    core,  # コメント\n    VERSION,\n)\nfrom .sub.mod import x\n",
    "top.py": "",
    "main.py": 'import os, pkg.util as u\nfrom pkg import sub\nimport top\n# import pkg.core\ns = """\nimport pkg.core\n"""\n',
  });
  assert.equal(file("src/pkg/core.py").importedBy, 2);
  assert.equal(file("src/pkg/util.py").importedBy, 2);
  assert.equal(file("src/pkg/sub/mod.py").importedBy, 1);
  assert.equal(file("src/pkg/sub/__init__.py").importedBy, 1);
  assert.equal(file("src/pkg/__init__.py").importedBy, 1);
  assert.equal(file("top.py").importedBy, 1);
});

test("命名や import からテストの有無を判断する", async (t) => {
  const { file } = await profile(t, {
    "src/price.ts": "", "src/price.test.ts": "",
    "src/cart.js": "", "__tests__/cart.js": "",
    "src/tax.py": "", "test_tax.py": "",
    "src/ship.py": "", "ship_test.py": "",
    "src/byimport.ts": "", "test/all.ts": "import '../src/byimport.ts';",
    "src/alone.ts": "", "src/index.ts": "", "test/index.test.ts": "",
    "src/other.py": "", "other.test.ts": "",
    "tests/data.json": "{}", "conftest.py": "", "src/latest.ts": "",
  });
  for (const path of ["src/price.ts", "src/cart.js", "src/tax.py", "src/ship.py", "src/byimport.ts"]) assert.equal(file(path).hasTest, true, path);
  for (const path of ["src/alone.ts", "src/index.ts", "src/other.py", "src/latest.ts"]) assert.equal(file(path).hasTest, false, path);
  for (const path of ["src/price.test.ts", "__tests__/cart.js", "test_tax.py", "ship_test.py", "test/all.ts", "conftest.py"]) assert.equal(file(path).isTest, true, path);
  for (const path of ["src/price.ts", "tests/data.json", "src/latest.ts"]) assert.equal(file(path).isTest, false, path);
});

test("影響の大きい処理の目印を付け、コメントや文章は無視する", async (t) => {
  const { file } = await profile(t, {
    "in.js": "const q = req.query.id;\n",
    "auth.ts": "function checkAuth(user) {}\n",
    "db.py": 'cur.execute("select * from users")\n',
    "fs.ts": 'import { readFile } from "node:fs/promises";\n',
    "proc.py": "import subprocess\n",
    "net.js": "await fetch(url);\n",
    "none.js": "// password fetch( subprocess SELECT a FROM b\n/* req.body */\nconst author = window.open(x); re.exec(s);\n",
    "none.py": "# import subprocess open(\n",
    "README.md": "password fetch(url)\n",
  });
  assert.deepEqual(file("in.js").signals, ["input"]);
  assert.deepEqual(file("auth.ts").signals, ["auth"]);
  assert.deepEqual(file("db.py").signals, ["database"]);
  assert.deepEqual(file("fs.ts").signals, ["filesystem"]);
  assert.deepEqual(file("proc.py").signals, ["process"]);
  assert.deepEqual(file("net.js").signals, ["network"]);
  for (const path of ["none.js", "none.py", "README.md"]) assert.deepEqual(file(path).signals, [], path);
});

test("ファイル数が1回の上限を超えても全部読む", async (t) => {
  const count = FILES_PER_BATCH * 2 + 1;
  const contents = Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}.js`, `${"if(x){}".repeat(i % 5)}\nimport "./f0.js";`]));
  const { result, file, calls } = await profile(t, contents);
  assert.equal(calls.length, 3);
  assert.equal(result.files.length, count);
  for (let i = 0; i < count; i++) assert.equal(file(`f${i}.js`).complexity, i % 5);
  assert.equal(file("f0.js").importedBy, count - 1);
});

test("バイト数の上限で分け、大きいファイルは先頭だけ読む", async (t) => {
  const big = `if (a) {}\n${" ".repeat(BYTES_PER_FILE)}\nif (b) {}\n`;
  const { file, calls } = await profile(t, Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`big${i}.js`, big])));
  assert.equal(calls.length, 2);
  for (let i = 0; i < 5; i++) assert.equal(file(`big${i}.js`).complexity, 1);
});

test("出力が切り詰められたら分割して読み直す", async (t) => {
  const contents = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}.js`, `if (x) {}\n${"a;\n".repeat(1000)}`]));
  contents["huge.js"] = `if (y) {}\n${"b;\n".repeat(20_000)}`;
  const { file, calls } = await profile(t, contents, 10_000);
  assert.ok(calls.length > 1);
  for (const path of Object.keys(contents)) assert.equal(file(path).complexity, 1, path);
});

test("読めないときは、ファイル名を示して失敗する", async (t) => {
  const target = project(t, { "a.js": "" }, 0);
  await assert.rejects(collectProfile(target, new AbortController().signal), /Could not read the file: "a\.js"/);
});

test("中断されたら exec に signal を渡して止める", async (t) => {
  const target = project(t, { "a.js": "" });
  await assert.rejects(collectProfile(target, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(target.calls.length, 0);

  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  const workspace: Vm = {
    ...target.workspace,
    exec: (command, args, options) => {
      seen = options?.signal;
      controller.abort();
      return target.workspace.exec(command, args, options);
    },
  };
  await assert.rejects(collectProfile({ files: target.files, workspace }, controller.signal), { name: "AbortError" });
  assert.equal(seen, controller.signal);
});

test("閉じない引用符や正規表現が大量に並んでも、短時間で終わる", () => {
  for (const [piece, kind] of [["'\\", "javascript"], ["'\\", "python"], ["=/[a ", "javascript"], ["'\\", "go"], ["'\\", "rust"], ['r#"', "rust"], ["/*", "rust"]] as const) {
    const startedAt = performance.now();
    strip(piece.repeat(256_000 / piece.length), kind);
    assert.ok(performance.now() - startedAt < 2000, `${JSON.stringify(piece)} (${kind})`);
  }
});

test("SIGNALS の誤爆を防ぎ、パス解決やファイル存在確認を filesystem として拾う", () => {
  assert.deepEqual(signals("tokenizer.ts", "export class PropertyAccessToken {}"), []);
  assert.deepEqual(signals("render.ts", "const child = ctx.spawn(scope); this.context.spawn();"), []);
  assert.deepEqual(signals("auth.ts", "const t = req.access_token; const k = apiKey;"), ["auth"]);
  assert.deepEqual(signals("proc.ts", 'spawn("ls", ["-la"]);'), ["process"]);
  assert.deepEqual(signals("loader.ts", "if (fs.existsSync(p)) return path.resolve(root, p);"), ["filesystem"]);
  assert.deepEqual(signals("fs.rs", "let p = path.canonicalize()?;"), ["filesystem"]);
  assert.deepEqual(signals("fs.go", "real, err := filepath.EvalSymlinks(p)"), ["filesystem"]);
});

test("敵対的な256KBの入力でも、どの処理も短時間で終わる", () => {
  // Performance / backtracking guard against pathological 256KB inputs across all language scanners.
  const SIZE = 256_000;
  const fill = (head: string, piece: string, tail = "") =>
    head + piece.repeat(Math.ceil((SIZE - head.length - tail.length) / piece.length)) + tail;
  const pieces = [
    " ", "\t", ".", "\r", "\n", "\\", '"', "'", "`", "(", ")", "[", "{", "}", "?", "#", "/", "/*", "//", "${", "`${", ",", ";", ":", "=",
    "é", "あ", "𠮷", "a", "a.", "a,", " .", ". ", "if ", "case ", "case x\r", "case x\u2028", "\r ", "SELECT ", "SELECT", "select x ", "'select ",
    "UPDATE a ", "INSERT ", "from ", "from .", "from . ", "from a import (\n", "from a import (", "import ", "import a\r", "import(", "require ", "require(",
    "r#", 'r#"', 'br##"', "r", "'a ", "'\\", "/* /*", "`\n", "impl ", "for ", "for<", "|| ", "||", "move ", "#[", "#[path", "#[test", "mod ", "mod a ", "use ", "use a::", "use crate::{a,", "import (\n", 'import "', "import (\"a/b\"\n", "http.", "\\(",
    "from '\n", "from '?\n", 'from "', "from `", "os.exec", "req.", "\\\n", "=/a\\\n", "=/[\\\n", "=/[a ", '\\"\\\n', "\\'\\\n", "'\\", '"""', '\\"""',
  ];
  const inputs: Array<[string, string]> = pieces.map((piece) => [JSON.stringify(piece), fill("", piece)]);
  for (const [head, piece, tail] of [
    ["r", "#", '"'], ['r##"', '"#', ""], ["impl", " ", "x"], ["move", " ", "||"], ["mod a", " ", "x"], ["use ", " ", "x"], ["use ", "a::", ";"], ["use crate::{", "a,", "};"],
    ["use a", " ", "as;"], ["import", " ", "x"], ["#[path", " ", "x"], ['#[path="a"]', " ", "x"],
    ["from ", ".", ""], ["from ", " ", ""], ["from . ", " ", ""], ["from .", "a.", ""], ["from a", " ", "x"], ["from a import ", " ", ";"],
    ["from a import (", "(", ""], ["import ", " ", ";"], ["case ", " ", ""], ["require", " ", "x"], ["from", " ", "x"], ["UPDATE ", " ", "x"],
    ["INSERT", " ", "x"], ["'", " ", "x"], ["from '", "?", "\nx'"], ["from '", "#", "\n'"], ["from './", "../", "'"],
    [`from ${"a".repeat(SIZE / 2)} import `, "b,", ""], ["from a import ", "b,", ""], ["import ", "a.", ""],
  ] as const) {
    inputs.push([JSON.stringify([head.slice(0, 20), piece, tail]), fill(head, piece, tail)]);
  }

  const all = new Set(["a.py", "a.js", "d/src/lib.rs", "d/a.rs", "a/a.go"]);
  let worst = { ms: 0, name: "" };
  const slow: string[] = [];
  for (const [label, text] of inputs) {
    for (const kind of ["javascript", "python", "rust", "go", "other"] as const) {
      const startedAt = performance.now();
      const source = strip(text, kind);
      complexity(source.code, kind);
      imports("d/x", source, kind, all);
      signals("x.ts", source.noComment);
      const ms = performance.now() - startedAt;
      const name = `${label} (${kind})`;
      if (ms > worst.ms) worst = { ms, name };
      if (ms > 1000) slow.push(`${name}: ${Math.round(ms)}ms`);
    }
  }
  if (process.env.PLASTIC_TIMING) console.log(`最も遅い入力: ${worst.name} ${Math.round(worst.ms)}ms / ${inputs.length}種類`);
  assert.deepEqual(slow, []);
});

test("collectProfile は主な呼び出し元(importedByFiles)と対応テスト(testFiles)を件数上限付きで記録する", async (t) => {
  const callers = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/caller_${String(i).padStart(2, "0")}.ts`, 'import { core } from "./core.ts";\n']));
  const { file } = await profile(t, {
    "src/core.ts": "export const core = 1;\n",
    ...callers,
    "test/core.test.ts": 'import { core } from "../src/core.ts";\n',
    "tests/core.spec.ts": "// stem match only\n",
    "src/orphan.ts": "export const x = 2;\n",
  });
  const core = file("src/core.ts");
  assert.equal(core.importedBy, 13);
  assert.equal(core.importedByFiles?.length, 10);
  assert.equal(core.importedByFiles?.[0], "src/caller_00.ts");
  assert.ok(!core.importedByFiles?.includes("test/core.test.ts"), "テストファイルは importedByFiles に混ぜず testFiles へ分ける");
  assert.deepEqual(core.testFiles, ["test/core.test.ts", "tests/core.spec.ts"]);
  const orphan = file("src/orphan.ts");
  assert.equal(orphan.importedByFiles, undefined);
  assert.equal(orphan.testFiles, undefined);
});
