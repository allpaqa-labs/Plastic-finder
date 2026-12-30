// Tests preparing and judging Rust and Go projects in real VMs. Excluded from `npm test`.
// Run: MSB_HOME=$PWD/.msb node --test --test-concurrency=1 test/native.vm.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ProjectSandbox, Repro, Verdict } from "../src/contracts.ts";
import { openProject } from "../src/sandbox/index.ts";
import { judgeRepro } from "../src/verify/index.ts";

const never = new AbortController().signal;
const samples = fileURLToPath(new URL("../evals/samples/", import.meta.url));
const answers = JSON.parse(readFileSync(join(samples, "ANSWERS.json"), "utf8")) as Record<string, { bugs: Array<{ file: string; repro: Repro }> }>;

/** Copy a sample and overlay extra fixture files before opening it in the sandbox. */
async function prepare(sample: string, extra: Record<string, string>): Promise<{ box: ProjectSandbox; close: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "pf-native-"));
  await cp(join(samples, sample), dir, { recursive: true });
  for (const [path, content] of Object.entries(extra)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const start = performance.now();
  const box = await openProject(dir, { signal: never, onProgress: (m) => console.log(`[進捗] ${m}`) });
  console.log(`[計測] ${sample} の準備: ${Math.round(performance.now() - start)}ms`, box.setup);
  return {
    box,
    async close() {
      await box.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function judge(box: ProjectSandbox, repro: Repro): Promise<Verdict> {
  const start = performance.now();
  const verdict = await judgeRepro(box, repro, never);
  console.log(`[計測] 判定 ${Math.round(performance.now() - start)}ms: ${verdict.status} ${verdict.reason.slice(0, 700)}`);
  return verdict;
}

const LIB = readFileSync(join(samples, "rs-buggy/src/lib.rs"), "utf8");
const rustExtra = {
  "Cargo.toml": '[package]\nname = "stock"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1"\n\n[dev-dependencies]\nfutures-executor = "0.3"\n\n[features]\nspecial = []\n\n[[bin]]\nname = "aaa"\npath = "src/bin/aaa.rs"\nrequired-features = ["special"]\n\n[workspace]\nmembers = ["macros"]\n',
  // Tools absent in the VM and settings targeting another platform.
  ".cargo/config.toml": '[build]\nrustc-wrapper = "sccache"\ntarget = "wasm32-unknown-unknown"\nrustflags = ["--cfg", "configured"]\n',
  "macros/Cargo.toml": '[package]\nname = "stock-macros"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\nproc-macro = true\n',
  "macros/src/lib.rs": "use proc_macro::TokenStream;\n\n#[proc_macro]\npub fn same(input: TokenStream) -> TokenStream {\n    input\n}\n\nfn words(s: &str) -> usize {\n    s.split(' ').count()\n}\n",
  "src/bin/aaa.rs": "fn main() {}\n",
  "src/gated.rs": "pub fn half(n: u32) -> u32 {\n    n / 3\n}\n",
  "Cargo.lock": "version = 4\n",
  "build.rs": 'fn main() { println!("cargo::rustc-env=BUILT=yes"); }\n',
  "src/lib.rs": `#![deny(warnings)]\n${LIB}pub mod extra;\n#[cfg(feature = "special")]\npub mod gated;\n`,
  // `.init_array` runs `boot(0)` before the test body so we can verify baseline tracing:
  // invoking only startup code must fail the check, while an explicit `boot(2)` call confirms.
  "src/extra.rs": 'pub fn digits(n: u32) -> String {\n    itoa::Buffer::new().format(n).to_string()\n}\n\npub fn built() -> &\'static str {\n    env!("BUILT")\n}\n\n/// 見つからなければ None。\npub fn find(v: &[u32], n: u32) -> Option<usize> {\n    v.iter().skip(1).position(|&x| x == n)\n}\n\npub async fn later(n: u32) -> u32 {\n    n / 2 * 2\n}\n\npub const LIMIT: u32 = 9;\n\npub fn depth(n: u32) -> u32 {\n    if n == 0 { 0 } else { 1 + depth(n - n % 2) }\n}\n\npub fn pick(v: &[u32], i: usize) -> u32 {\n    v[i]\n}\n\npub fn wait(times: f64) -> std::time::Duration {\n    std::time::Duration::from_secs(1).mul_f64(times)\n}\n\npub fn stop(n: u32) {\n    if n > 3 { eprintln!("stopped at {n} of 3"); std::process::abort() }\n}\n\npub fn boot(n: u32) -> u32 {\n    n + 1\n}\n\n#[cfg(all(test, target_os = "linux"))]\n#[used]\n#[link_section = ".init_array"]\nstatic BOOT: extern "C" fn() = {\n    extern "C" fn run() {\n        let _ = boot(0);\n    }\n    run\n};\n',
  "tools/other.rs": "fn nothing() {}\n",
};
const rs = (place: string, body: string, control: string, expectedOutput: string): Repro => {
  const wrap = (text: string) => `use super::*;\n\n#[test]\nfn plastic_repro() {\n    ${text}\n}\n`;
  return { language: "rust", place, code: wrap(body), control: wrap(control), expectedOutput };
};

describe("Rust", () => {
  let box: ProjectSandbox;
  let close: () => Promise<void>;
  before(async () => ({ box, close } = await prepare("rs-buggy", rustExtra)));
  after(async () => close?.());

  test("依存を含めて準備できる", () => {
    assert.deepEqual(box.setup, { languages: ["rust"], ready: true, notes: [] });
  });

  for (const { file, repro } of answers["rs-buggy"]!.bugs) {
    test(`仕込んだバグを確定する: ${file}`, async () => {
      const verdict = await judge(box, repro);
      assert.equal(verdict.status, "confirmed", verdict.reason);
      assert.match(verdict.reason, new RegExp(`${file}#\\w+ \\(\\d+\\)`));
      assert.equal(verdict.runs.length, 4);
    });
  }

  test("依存、ビルドスクリプト、async、実行ファイル側のファイルも使える", async () => {
    const later = await judge(box, rs("src/extra.rs",
      'let n = futures_executor::block_on(later(5)); assert!(n == 5, "BUG later(5) returned {} {}", digits(n), built());',
      'assert_eq!(futures_executor::block_on(later(4)), 4);', "BUG later(5) returned 4 yes"));
    assert.equal(later.status, "confirmed", later.reason);
    const main = await judge(box, rs("src/main.rs", 'let r = main(); assert!(r.is_err(), "BUG main returned {r:?}");', "main().unwrap();", "BUG main returned Ok(())"));
    assert.equal(main.status, "confirmed", main.reason);
    assert.match(main.reason, /src\/label\.rs#short_name/);
  });

  const odd: Array<[string, Repro, RegExp]> = [
    ["スタックを使い切る再帰", rs("src/extra.rs", "depth(2);", "depth(1);", "has overflowed its stack"), /extra\.rs#depth/],
    ["別のスレッドでの panic", rs("src/extra.rs", "std::thread::spawn(|| pick(&[1], 5)).join().unwrap();", "std::thread::spawn(|| pick(&[1], 0)).join().unwrap();", "the len is 1 but the index is 5"), /extra\.rs#pick/],
    ["対象が呼んだ標準ライブラリの panic", rs("src/extra.rs", "wait(1e30);", "wait(1.0);", "cannot convert float seconds to Duration"), /extra\.rs#wait/],
    ["feature で隠れたモジュール", rs("src/gated.rs", 'assert_eq!(half(4), 2, "BUG half of 4");', "assert_eq!(half(0), 0);", "BUG half of 4"), /gated\.rs#half/],
    ["手続きマクロのクレート", rs("macros/src/lib.rs", 'assert_eq!(words("a  b"), 2, "BUG words of a  b");', 'assert_eq!(words("a b"), 2);', "BUG words of a  b"), /macros\/src\/lib\.rs#words/],
    ["起動時にも動く関数を呼ぶ", rs("src/extra.rs", 'assert_eq!(boot(2), 4, "BUG boot(2) returned {}", boot(2));', "assert_eq!(boot(0), 1);", "BUG boot(2) returned 3"), /extra\.rs#boot/],
  ];
  for (const [name, repro, reason] of odd) {
    test(`確定する: ${name}`, async () => {
      const verdict = await judge(box, repro);
      assert.equal(verdict.status, "confirmed", verdict.reason);
      assert.match(verdict.reason, reason);
    });
  }

  const missing = (body: string): string => `use super::*;\n#[test]\nfn plastic_repro() -> Result<(), Box<dyn std::error::Error>> {\n    digits(3);\n    ${body}\n    Ok(())\n}\n`;
  const open: Array<[string, Repro, RegExp]> = [
    ["対象が自分で強制終了する(シグナル)", rs("src/extra.rs", "stop(4);", "stop(1);", "stopped at 4 of 3"), /Killed by a signal/],
    ["再現コードの ? で終わる", { language: "rust", place: "src/extra.rs", code: missing('std::fs::read_to_string("missing.json")?;'), control: missing(""), expectedOutput: "No such file or directory" }, /mistake in the repro code itself/],
    ["再現コードが呼んだ標準ライブラリの panic", rs("src/extra.rs", "digits(3); std::time::Duration::from_secs(1).mul_f64(1e30);", "digits(3);", "cannot convert float seconds to Duration"), /mistake in the repro code itself/],
    ["テストの仕組みの表示を目印にする", rs("src/extra.rs", 'assert!(digits(3) == "4", "BUG digits");', "digits(4);", "test result: FAILED. 0 passed; 1 failed"), /does not contain expectedOutput/],
    ["コンパイルできない", rs("src/extra.rs", 'assert!(missing() == 1, "BUG missing 12 34");', "", "BUG missing 12 34"), /Did not compile[^]*cannot find function `missing`/],
    ["対象の関数を呼ばない", rs("src/extra.rs", 'let v = vec![1]; assert!(v.len() == 2 && LIMIT == 9, "BUG LIMIT is 12 {}", v.len());', "assert_eq!(LIMIT, 9);", "BUG LIMIT is 12 1"), /calls no function of the target/],
    ["起動時に動く関数しか呼ばれない", rs("src/extra.rs", 'let v = vec![1, 2]; assert_eq!(v.len(), 3, "BUG startup only {}", v.len());', "assert_eq!(vec![1].len(), 1);", "BUG startup only 2"), /calls no function of the target/],
    ["再現コードの unwrap で止まる", rs("src/extra.rs", "find(&[1, 2], 1).unwrap();", "find(&[1, 2], 2).unwrap();", "called `Option::unwrap()` on a `None` value"), /mistake in the repro code itself/],
    ["対照と別の関数を呼ぶ", rs("src/extra.rs", 'assert!(find(&[1, 2], 1).is_some(), "BUG find returned None 1 2");', 'assert_eq!(digits(3), "3");', "BUG find returned None 1 2"), /did not go through the same target code/],
    ["無条件に失敗する", rs("src/extra.rs", 'digits(3); panic!("BUG digits returned 3 4");', "digits(3);", "BUG digits returned 3 4"), /no branch and fails no matter/],
    ["クレートに含まれないファイル", rs("tools/other.rs", 'assert!(1 + 1 == 3, "BUG other 12 34");', "let _ = 1;", "BUG other 12 34"), /not part of the crate stock/],
    ["対象にないファイル", rs("src/nope.rs", 'assert!(1 + 1 == 3, "BUG other 12 34");', "let _ = 1;", "BUG other 12 34"), /is not a file in the target/],
    ["正しい関数", rs("src/extra.rs", 'assert!(digits(3) == "3", "BUG digits returned 3 4");', "digits(4);", "BUG digits returned 3 4"), /Exited normally/],
  ];
  for (const [name, repro, reason] of open) {
    test(`確定しない: ${name}`, async () => {
      const verdict = await judge(box, repro);
      assert.equal(verdict.status, "open", verdict.reason);
      assert.match(verdict.reason, reason);
    });
  }
});

const goExtra = {
  "go.work": "go 1.24\n\nuse .\n",
  "outside/go.mod": "module example.com/outside\n\ngo 1.24\n",
  "outside/outside.go": "package outside\n\nfunc double(n int) int {\n\treturn n + 2\n}\n\nfunc depth(n int) int {\n\tif n == 0 {\n\t\treturn 0\n\t}\n\treturn 1 + depth(n-n%2)\n}\n",
  "go.mod": "module example.com/gradebook\n\ngo 1.24\n\nrequire github.com/google/uuid v1.6.0\n",
  "ids/ids.go": 'package ids\n\nimport "github.com/google/uuid"\n\nvar table = load()\n\nfunc load() []int {\n\treturn []int{1, 2}\n}\n\n// Limit は上限。\nvar Limit = 9\n\nfunc short() string {\n\treturn uuid.Nil.String()[:8]\n}\n\nfunc at(i int) int {\n\treturn table[i]\n}\n\nfunc find(m map[string][]int, k string) []int {\n\treturn m[k]\n}\n\nfunc background(i int) {\n\tdone := make(chan bool)\n\tgo func() {\n\t\tat(i)\n\t\tdone <- true\n\t}()\n\t<-done\n}\n',
  "ids/ids_test.go": 'package ids\n\nimport "testing"\n\nfunc TestMain(m *testing.M) {\n\tpanic("対象のテスト")\n}\n',
};
const goRepro = (place: string, body: string, control: string, expectedOutput: string): Repro => {
  const name = place.split("/").at(-2) ?? "main";
  const wrap = (text: string) => `package ${name}\n\nimport "testing"\n\nfunc TestPlastic(t *testing.T) {\n\t${text}\n}\n`;
  return { language: "go", place, code: wrap(body), control: wrap(control), expectedOutput };
};

describe("Go", () => {
  let box: ProjectSandbox;
  let close: () => Promise<void>;
  before(async () => {
    const imports = Object.fromEntries(["main.go"].map((p) => [p, readFileSync(join(samples, "go-buggy", p), "utf8").replaceAll('"gradebook/', '"example.com/gradebook/')]));
    ({ box, close } = await prepare("go-buggy", { ...goExtra, ...imports }));
  });
  after(async () => close?.());

  test("依存を含めて準備できる", () => {
    assert.deepEqual(box.setup, { languages: ["go"], ready: true, notes: [] });
  });

  for (const { file, repro } of answers["go-buggy"]!.bugs) {
    test(`仕込んだバグを確定する: ${file}`, async () => {
      const verdict = await judge(box, repro);
      assert.equal(verdict.status, "confirmed", verdict.reason);
      assert.match(verdict.reason, new RegExp(`${file}#\\w+ \\(\\d+\\)`));
      assert.equal(verdict.runs.length, 4);
    });
  }

  test("依存、main パッケージ、別のgoroutineでの panic も扱える", async () => {
    const short = await judge(box, goRepro("ids/ids.go", 'if s := short(); len(s) != 9 { t.Fatalf("BUG short returned %s", s) }', "short()", "BUG short returned 00000000"));
    assert.equal(short.status, "confirmed", short.reason);
    const main = await judge(box, goRepro("main.go", 'main(); if len(t.Name()) < 99 { t.Fatalf("BUG main ran in %s", t.Name()) }', "main()", "BUG main ran in TestPlasticMain"));
    assert.equal(main.status, "confirmed", main.reason);
    const crash = await judge(box, goRepro("ids/ids.go", "background(5)", "background(1)", "index out of range [5] with length 2"));
    assert.equal(crash.status, "confirmed", crash.reason);
    // Module outside go.work.
    const double = await judge(box, goRepro("outside/outside.go", 'if n := double(5); n != 10 { t.Fatalf("BUG double(5) returned %d", n) }', "double(2)", "BUG double(5) returned 7"));
    assert.equal(double.status, "confirmed", double.reason);
    const deep = await judge(box, goRepro("outside/outside.go", "depth(2)", "depth(1)", "goroutine stack exceeds 209715200-byte limit"));
    assert.equal(deep.status, "confirmed", deep.reason);
    assert.match(deep.reason, /outside\.go#depth/);
  });

  const open: Array<[string, Repro, RegExp]> = [
    ["コンパイルできない", goRepro("ids/ids.go", 'if missing() != 1 { t.Fatal("BUG missing 12 34") }', "", "BUG missing 12 34"), /Did not compile[^]*undefined: missing/],
    ["読み込みのときに動く関数しか呼ばれない", goRepro("ids/ids.go", 'if Limit != 10 { t.Fatalf("BUG Limit is %d 12", Limit) }', "_ = Limit", "BUG Limit is 9 12"), /calls no function of the target/],
    ["再現コードの添字で止まる", goRepro("ids/ids.go", 'println(find(nil, "a")[0])', 'println(len(find(nil, "a")))', "index out of range [0] with length 0"), /mistake in the repro code itself/],
    ["対照と別の関数を呼ぶ", goRepro("ids/ids.go", 'if v := at(0); v != 2 { t.Fatalf("BUG at returned %d 34", v) }', "short()", "BUG at returned 1 34"), /did not go through the same target code/],
    ["無条件に失敗する", goRepro("ids/ids.go", 'at(0); t.Fatal("BUG at returned 12 34")', "at(0)", "BUG at returned 12 34"), /no branch and fails no matter/],
    ["正しい関数", goRepro("ids/ids.go", 'if at(0) != 1 { t.Fatal("BUG at returned 12 34") }', "at(1)", "BUG at returned 12 34"), /Exited normally/],
  ];
  for (const [name, repro, reason] of open) {
    test(`確定しない: ${name}`, async () => {
      const verdict = await judge(box, repro);
      assert.equal(verdict.status, "open", verdict.reason);
      assert.match(verdict.reason, reason);
    });
  }
});
