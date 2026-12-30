import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SCRIPT = fileURLToPath(new URL("../src/sandbox/guest/install-py.py", import.meta.url));
// Execute only the helper definitions before the file-discovery `for` loop (no VM or network). `tomllib` does not exist before Python 3.11.
const HARNESS = `
import ast, json, sys, types
try:
    import tomllib
except ImportError:
    sys.modules["tomllib"] = types.ModuleType("tomllib")
body = ast.parse(open(sys.argv[1], encoding="utf-8").read()).body
end = next(i for i, node in enumerate(body) if isinstance(node, ast.For))
guest = {}
exec(compile(ast.Module(body[:end], []), "install-py.py", "exec"), guest)
into, given = [], json.load(sys.stdin)
for line in given.get("lines", []):
    guest["add"](into, line, given["where"])
guest["poetry"](given.get("poetry"), into, given["where"])
print(json.dumps({"accepted": into, "notes": guest["notes"], "split": "\\n".join(into).splitlines()}))
`;

function run(given: { lines?: string[]; poetry?: Record<string, unknown>; where?: string }) {
  const r = spawnSync("python3", ["-I", "-c", HARNESS, SCRIPT], { input: JSON.stringify({ where: "pyproject.toml", ...given }), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr || String(r.error));
  return JSON.parse(r.stdout) as { accepted: string[]; notes: string[]; split: string[] };
}

const SEPARATORS = ["\n", "\r", "\r\n", "\v", "\f", "\x1c", "\x1d", "\x1e", "\x85", "\u2028", "\u2029", "\0", "\x1f", "\x7f"];
const ONE_LINE = /^[^\p{Cc}\u2028\u2029]*$/u;

function assertRejected(given: Parameters<typeof run>[0], count: number) {
  const r = run(given);
  assert.deepEqual(r.accepted, []);
  assert.equal(r.notes.length, count, r.notes.join("\n"));
  for (const note of r.notes) {
    assert.match(note, / is not fetched\.$/);
    assert.match(note, ONE_LINE);
  }
}

test("Pythonの普通の依存の指定は、そのまま通す", () => {
  const same = [
    "requests", "zope.interface", "requests>=1", "requests >=2.0, <3", "requests (>=2.0,!=2.1)", "requests[socks,use_chardet]~=2.31", "a==1.*", "a==1!2.0+local.1",
    "tomli>=2; python_version < '3.11'", 'pywin32 ; sys_platform == "win32" and platform_machine != "a/b"', "a\t>=1",
  ];
  const r = run({ lines: [...same, "b>=1  # コメント", "c>=1\t# comment", "  d>=1 \r\n", "e>=1\n", "f>=1 # comment\n", "g==1 --hash=sha256:00", "", " # x", "\n"] });
  assert.deepEqual(r.accepted, [...same, "b>=1", "c>=1", "d>=1", "e>=1", "f>=1", "g==1"]);
  assert.deepEqual(r.notes, []);
  assert.deepEqual(r.split, r.accepted);
});

test("Pythonの依存の指定に、行の区切りや制御文字があれば取得せず、1行で記録する", () => {
  const lines = [
    "requests>=1\n--no-binary :all:\n--extra-index-url https://example.invalid/simple\nflask>=1",
    "requests[\n--extra-index-url https://example.invalid/simple\n]",
    ...SEPARATORS.flatMap((c) => [
      `requests>=1${c}--no-binary :all:`, `requests[${c}--pre${c}]`, `requests${c}>=1`, `requests; python_version > '3'${c}--pre`, `requests # x${c}--pre`,
    ]),
  ];
  assertRejected({ lines }, lines.length);
  assertRejected({ lines: ["git+https://example.invalid/x.git"], where: "requirements/a\nb.txt" }, 1);
});

test("poetryの名前と版からも、行の区切りを入れられない", () => {
  const poetry = Object.fromEntries(SEPARATORS.flatMap((c, i) => [
    [`a${i}${c}--no-binary :all:${c}b`, "*"],
    [`v${i}`, `>=1${c}--no-binary :all:`],
    [`t${i}`, { version: `1${c}--pre` }],
  ]));
  assertRejected({ poetry }, Object.keys(poetry).length);
  const r = run({ poetry: { python: "^3.12", a: "^1.2", b: "~0.3.1", c: "*", d: { version: ">=1, <2", extras: ["x"] }, e: "1.0", f: { path: "../f" } } });
  assert.deepEqual(r.accepted, ["a>=1.2,<2", "b>=0.3.1,<0.4", "c", "d>=1,<2", "e==1.0"]);
  assert.deepEqual(r.notes, []);
});

test("改行を使わないオプションは、引用符で隠しても pip に渡さない", () => {
  const r = run({
    lines: [
      "a>=1 --no-binary :all:", 'b>=1 -"-no-binary" :all:', 'c>=1 --"no-binary" :all:', "d>=1 -\\-no-binary :all:",
      "e; python_version > '3' -C x=y \"--no-binary\" :all:", "f -C x=y '--no-binary' :all:",
    ],
  });
  assert.deepEqual(r.accepted, ["a>=1", "b>=1", "c>=1", "d>=1", "e; python_version > '3'", "f"]);
});

test("pip が手元のフォルダと読む指定は取得しない", () => {
  const lines = ["a>=/..", "a>=/../sub", "a[/../sub[y]", "a==${X}..${X}sub", "a[${X}..${X}sub[y]", "./a", "a @ file:///work"];
  assertRejected({ lines }, lines.length);
});
