// Tests using real VMs. Excluded from `npm test`.
// Run: MSB_HOME=$PWD/.msb node --test --test-concurrency=1 test/sandbox.vm.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { availableParallelism, networkInterfaces, tmpdir, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import type { ProjectSandbox, Vm } from "../src/contracts.ts";
import { runStaticTriage } from "../src/analysis/triage.ts";
import { openProject, runnerLimit, vmSize } from "../src/sandbox/index.ts";
import { sdk } from "../src/sandbox/machines.ts";
import { judgeRepro } from "../src/verify/index.ts";

const never = new AbortController().signal;
const mine = `plastic-${process.pid}-`;

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pf-target-"));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  return dir;
}

async function leftovers() {
  const { Sandbox, Snapshot } = await sdk();
  const boxes = (await Sandbox.list()).sandboxes.map((s) => s.name);
  const snapshots = (await Snapshot.list()).map((s) => s.name);
  const temps = (await readdir(tmpdir())).filter((n) => n.startsWith(mine));
  return [...[...boxes, ...snapshots].filter((n) => n.startsWith(mine)), ...temps];
}

async function timed<T>(label: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await work();
  } finally {
    console.log(`[計測] ${label}: ${Math.round(performance.now() - start)}ms`);
  }
}

async function withRunner<T>(box: ProjectSandbox, use: (vm: Vm) => Promise<T>): Promise<T> {
  const vm = await timed("runnerの起動", () => box.newRunner(never));
  try {
    return await use(vm);
  } finally {
    await vm.close();
  }
}

const CONNECT_JS = `const s=require("net").connect({host:process.argv[1],port:443});s.setTimeout(4000,()=>process.exit(3));s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(2))`;
const FETCH_JS = `fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(async r=>console.log(await r.text()),e=>{console.error(e.cause?.code??e.name);process.exit(2)})`;
const GATEWAY_JS = `require("dns").lookup("host.microsandbox.internal",{family:4},(e,a)=>{if(e)process.exit(2);console.log(a)})`;
const CONNECT_PY = `import socket,sys; socket.create_connection((sys.argv[1], 443), 4)`;

describe("JavaScript / TypeScript のプロジェクト", () => {
  let dir: string;
  let box: ProjectSandbox;
  before(async () => {
    dir = await project({
      "package.json": JSON.stringify({ name: "sample", type: "module", dependencies: { ms: "2.1.3" } }),
      "src/clamp.mjs": "export function clamp(v, min, max) {\n  if (v < min) return min;\n  return v;\n}\n",
      "src/duration.mjs": 'import ms from "ms";\nexport const seconds = (text) => ms(text) / 1000;\n',
      // Extensionless imports, type-only imports, and enums do not run under plain Node.js alone.
      "src/types.ts": "export interface Item { price: number }\nexport enum Kind { A = 1, B }\n",
      "src/total.ts": 'import { Item, Kind } from "./types";\nexport const total = (items: Item[]) => items.reduce((s, i) => s + i.price, 0) * Kind.A;\n',
      ".env": "SECRET=1\n",
      ".git/HEAD": "ref: refs/heads/main\n",
      ".git/config": "[core]\n",
      "node_modules/ms/index.js": "throw new Error('ホストのnode_modulesが使われた')\n",
    });
    box = await timed("openProject (JS、npmの依存1個とtsx)", () =>
      openProject(dir, { signal: never, maxRunners: 2, onProgress: (m) => console.log(`[進捗] ${m}`) }),
    );
  });
  after(async () => {
    await timed("close", async () => box?.close());
    await box?.close(); // Second close must succeed too.
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(await leftovers(), []);
  });

  test("準備が整い、依存を使える", async () => {
    assert.deepEqual(box.setup, { languages: ["javascript"], ready: true, notes: [] });
    await withRunner(box, async (vm) => {
      await vm.writeFile("/repro/a.mjs", 'import ms from "ms"; import { seconds } from "/work/src/duration.mjs"; console.log(ms("1s"), seconds("1m"));');
      const r = await vm.exec("node", ["/repro/a.mjs"]);
      assert.deepEqual([r.code, r.stdout], [0, "1000 60\n"], r.stderr);
      await vm.writeFile("/repro/b.cts", 'const ms = require("ms"); console.log(ms("2s"));');
      assert.equal((await vm.exec("node", ["/repro/b.cts"])).stdout, "2000\n");
    });
  });

  test("静的解析の道具が入り、対象の指摘が得られる", async () => {
    const lint = await runStaticTriage({ files: [{ path: "src/nan.mjs", bytes: 1, lines: 1 }], newRunner: async (signal, use) => {
      const vm = await box.newRunner(signal, use);
      await vm.writeFile("/work/src/nan.mjs", "export const f = (v) => v === NaN;\n");
      return vm;
    } }, ["javascript"], never);
    assert.match(lint.get("src/nan.mjs")?.samples[0] ?? "", /use-isnan/);
  });

  test("よくある書き方のTypeScriptをそのまま実行できる", async () => {
    await withRunner(box, async (vm) => {
      await vm.writeFile("/repro/a.mts", 'import { total } from "/work/src/total.ts"; const n: number = await Promise.resolve(total([{ price: 2 }])); console.log(n);');
      const r = await vm.exec("node", ["/repro/a.mts"]);
      assert.deepEqual([r.code, r.stdout], [0, "2\n"], r.stderr);
    });
  });

  test("非rootで動き、.git、.env、ホストのファイルがどのVMにもない", async () => {
    await withRunner(box, async (runner) => {
      for (const vm of [box.workspace, runner]) {
        assert.equal((await vm.exec("id", ["-u"])).stdout.trim(), "1000");
        assert.equal((await vm.exec("ls", ["/work/package.json"])).code, 0, "対照: 対象は見える");
        const found = await vm.exec("find", ["/work", "-name", ".git", "-o", "-name", ".env"]);
        assert.deepEqual([found.code, found.stdout], [0, ""]);
        assert.notEqual((await vm.exec("ls", [dir])).code, 0);
      }
    });
    assert.ok(!box.excluded.some((e) => e.path.startsWith(".git")));
    assert.ok(box.excluded.some((e) => e.path === ".env" && e.reason === "secret"));
  });

  test("workspaceとrunnerは外部と通信できず、VM内の通信はできる", async () => {
    await withRunner(box, async (runner) => {
      for (const vm of [box.workspace, runner]) {
        for (const host of ["registry.npmjs.org", "1.1.1.1", "host.microsandbox.internal"]) {
          assert.notEqual((await vm.exec("node", ["-e", CONNECT_JS, host])).code, 0, host);
        }
      }
      const local = `const s=require("http").createServer((q,r)=>r.end("ok")).listen(0,"127.0.0.1",async()=>{console.log(await (await fetch("http://127.0.0.1:"+s.address().port)).text());process.exit()})`;
      assert.equal((await runner.exec("node", ["-e", local])).stdout, "ok\n");
    });
  });

  test("runner同士は影響せず、同時起動数を守り、待機を中断できる", async () => {
    const [a, b] = await Promise.all([box.newRunner(never), box.newRunner(never)]);
    try {
      const waiting = new AbortController();
      const third = box.newRunner(waiting.signal);
      const early = await Promise.race([third.then(() => "起動した"), new Promise((r) => setTimeout(r, 1500, "待っている"))]);
      assert.equal(early, "待っている");
      waiting.abort(new Error("中断"));
      await assert.rejects(third, /中断/);

      await a.writeFile("/work/src/clamp.mjs", "broken");
      assert.equal((await a.exec("cat", ["src/clamp.mjs"])).stdout, "broken");
      assert.match((await b.exec("cat", ["src/clamp.mjs"])).stdout, /export function clamp/);
      assert.match((await box.workspace.exec("cat", ["src/clamp.mjs"])).stdout, /export function clamp/);
    } finally {
      await Promise.all([a.close(), b.close()]);
      await a.close();
    }
    await withRunner(box, async (c) => assert.match((await c.exec("cat", ["src/clamp.mjs"])).stdout, /export function clamp/));
  });

  test("時間切れのプロセスは、切り離された子も含めて残らない", async () => {
    await withRunner(box, async (vm) => {
      const start = performance.now();
      const r = await vm.exec("sh", ["-c", "echo begin; (setsid sleep 7777 &); sleep 8888"], { timeoutMs: 1500 });
      assert.ok(performance.now() - start < 8000);
      assert.deepEqual([r.code, r.timedOut, r.stdout], [null, true, "begin\n"]);
      const left = await vm.exec("sh", ["-c", "cat /proc/[0-9]*/cmdline | tr '\\0' ' '"]);
      assert.equal(left.code, 0);
      assert.doesNotMatch(left.stdout, /sleep (7777|8888)/);
    });
    const w = await box.workspace.exec("sh", ["-c", "sleep 9999; echo x"], { timeoutMs: 1000 });
    assert.equal(w.timedOut, true);
    assert.doesNotMatch((await box.workspace.exec("sh", ["-c", "cat /proc/[0-9]*/cmdline | tr '\\0' ' '"])).stdout, /sleep 9999/);
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error("中断")), 500);
    await assert.rejects(box.workspace.exec("sleep", ["100"], { signal: abort.signal }), /中断/);
    assert.equal((await box.workspace.exec("echo", ["ok"])).stdout, "ok\n");
  });

  test("起動できないコマンド、シグナルでの停止、大きすぎる出力、メモリ不足を扱える", async () => {
    await withRunner(box, async (vm) => {
      const missing = await vm.exec("no-such-command", []);
      assert.deepEqual([missing.code, missing.timedOut], [127, false]);
      assert.match(missing.stderr, /Cannot start/);
      assert.equal((await vm.exec("sh", ["-c", "kill -9 $$"])).code, -1);
      const big = await vm.exec("node", ["-e", 'process.stdout.write("A"+"x".repeat(5e6)+"Z")']);
      assert.equal(big.code, 0);
      assert.ok(big.stdout.length < 1.1 * 1024 * 1024 && big.stdout.startsWith("A") && big.stdout.endsWith("Z"));
      assert.match(big.stdout, /bytes omitted/);
      const oom = await vm.exec("node", ["-e", "const a=[];for(;;)a.push(Buffer.alloc(16<<20,1))"], { timeoutMs: 30_000 });
      assert.notEqual(oom.code, 0);
      const args = ["$(id)", "a b", "*"];
      assert.equal((await vm.exec("printf", ["%s|", ...args])).stdout, "$(id)|a b|*|", "シェルを介さない");
    });
  });

  test("仕込んだバグを確定する", async () => {
    const script = (v: number, expected: number) =>
      `import { clamp } from "/work/src/clamp.mjs";\nconst got = clamp(${v}, 0, 10);\nif (got !== ${expected}) {\n  console.error(\`clamp returned \${got}, expected ${expected}\`);\n  process.exit(1);\n}\n`;
    const verdict = await timed("判定", () =>
      judgeRepro(box, { language: "javascript", code: script(11, 10), control: script(5, 5), expectedOutput: "clamp returned 11, expected 10" }, never),
    );
    assert.equal(verdict.status, "confirmed", verdict.reason);
    assert.match(verdict.reason, /src\/clamp\.mjs/);
    console.log(verdict.reason);
  });

  test("正しい関数、対象を使わない偽の再現、TypeScriptの再現コードの誤りを確定しない", async () => {
    const healthy = (text: string, expected: number) =>
      `import { seconds } from "/work/src/duration.mjs";\nif (seconds("${text}") !== ${expected}) throw new Error("seconds is wrong for ${text}");\n`;
    const cases = [
      [healthy("2m", 120), healthy("1m", 60), "seconds is wrong for 2m", /Could not reproduce/],
      ['if (true) { console.error("clamp returned 11, expected 10"); process.exit(1); }', "process.exit(0);", "clamp returned 11, expected 10", /loaded and ran the target code/],
      [
        'import { clamp } from "/work/src/clamp.mjs";\nif (true) { console.error("clamp returned 11, expected 10"); process.exit(1); }',
        'import { clamp } from "/work/src/clamp.mjs";\nprocess.exit(0);',
        "clamp returned 11, expected 10",
        /loaded and ran the target code/, // Unused import is erased during TypeScript transpilation.
      ],
      [
        'import { clamp } from "/work/src/clamp.mjs";\nconst s: any = { v: clamp(5, 0, 10) };\ns.remove("a");\n',
        'import { clamp } from "/work/src/clamp.mjs";\nif (clamp(5, 0, 10) !== 5) process.exit(1);\n',
        "s.remove is not a function",
        /mistake in the repro code itself/,
      ],
      ["const = 1;", healthy("1m", 60), "Unexpected token '='", /syntax error/],
      ['import "no-such-package-x";', healthy("1m", 60), "no-such-package-x", /was not found/],
    ] as const;
    for (const [code, control, expectedOutput, reason] of cases) {
      const verdict = await judgeRepro(box, { language: "javascript", code, control, expectedOutput }, never);
      assert.equal(verdict.status, "open", code);
      assert.match(verdict.reason, reason);
    }
  });

  test("TypeScriptのバグも確定できる", async () => {
    const script = (price: string, expected: number) =>
      `import { total } from "/work/src/total.ts";\nconst got = total([${price}]);\nif (got !== ${expected}) { console.error("total mismatch: " + got); process.exit(1); }\n`;
    const verdict = await judgeRepro(
      box,
      { language: "javascript", code: script("{ price: 0.1 }, { price: 0.2 }", 0.3), control: script("{ price: 1 }, { price: 2 }", 3), expectedOutput: "total mismatch: 0.30000000000000004" },
      never,
    );
    assert.equal(verdict.status, "confirmed", verdict.reason);
  });
});

describe("Python のプロジェクト", () => {
  let dir: string;
  let box: ProjectSandbox;
  before(async () => {
    dir = await project({
      "requirements.txt": "idna==3.10\n-e .\ngit+https://example.com/x.git\n",
      "app/__init__.py": "",
      "app/pages.py": "import idna\n\ndef page_count(total, size):\n    return total // size + 1\n\ndef host(name):\n    return idna.encode(name).decode()\n",
      "tests/test_pages.py": "from app.pages import page_count\n\ndef test_partial():\n    assert page_count(5, 10) == 1\n",
    });
    box = await timed("openProject (Python、依存1個とpytest)", () => openProject(dir, { signal: never }));
  });
  after(async () => {
    await box?.close();
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(await leftovers(), []);
  });

  test("依存、対象、pytest を使え、危険な指定は取得しない", async () => {
    assert.equal(box.setup.ready, true, box.setup.notes.join("\n"));
    assert.equal(box.setup.notes.filter((n) => n.includes("is not fetched")).length, 2);
    await withRunner(box, async (vm) => {
      await vm.writeFile("/repro/a.py", "import idna, sys\nfrom app.pages import host\nprint(host('b\\u00fccher.example'), sys.version_info[:2])");
      const r = await vm.exec("python3", ["/repro/a.py"]);
      assert.deepEqual([r.code, r.stdout], [0, "xn--bcher-kva.example (3, 12)\n"], r.stderr);
      const t = await vm.exec("python3", ["-m", "pytest", "-q", "-p", "no:cacheprovider"]);
      assert.equal(t.code, 0, t.stdout + t.stderr);
      assert.notEqual((await vm.exec("python3", ["-c", CONNECT_PY, "pypi.org"])).code, 0);
    });
  });

  test("仕込んだバグを確定し、正しい関数は確定しない", async () => {
    const script = (total: number, expected: number) =>
      `from app.pages import page_count\ngot = page_count(${total}, 10)\nassert got == ${expected}, f"page_count({${total}}) returned {got}"\n`;
    const bug = await judgeRepro(box, { language: "python", code: script(20, 2), control: script(15, 2), expectedOutput: "page_count(20) returned 3" }, never);
    assert.equal(bug.status, "confirmed", bug.reason);
    assert.match(bug.reason, /app\/pages\.py/);
    const healthy = await judgeRepro(box, { language: "python", code: script(25, 3), control: script(15, 2), expectedOutput: "page_count(25) returned" }, never);
    assert.equal(healthy.status, "open");
    const mistake = "from app.pages import page_count\nn = page_count(5, 10)\nn.remove('a')\n";
    const wrong = await judgeRepro(box, { language: "python", code: mistake, control: script(15, 2), expectedOutput: "'int' object has no attribute 'remove'" }, never);
    assert.equal(wrong.status, "open");
    assert.match(wrong.reason, /mistake in the repro code itself/);
  });
});

test("JavaScriptとPythonの混在、取得できない依存があっても調査を続けられる", async () => {
  const dir = await project({
    "web/package.json": JSON.stringify({ name: "web", dependencies: { "no-such-package-plastic-finder-x": "1.0.0" } }),
    "web/index.js": "module.exports = 1;\n",
    "api/requirements.txt": "idna==3.10\n",
    "api/main.py": "import idna\n",
  });
  const box = await timed("openProject (混在、npmは失敗)", () => openProject(dir, { signal: never }));
  try {
    assert.equal(box.setup.ready, false);
    assert.match(box.setup.notes.join("\n"), /3\.11/);
    assert.match(box.setup.notes.join("\n"), /web: could not fetch npm dependencies/);
    await withRunner(box, async (vm) => {
      const r = await vm.exec("python3", ["api/main.py"]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal((await vm.exec("python3", ["-m", "pytest", "--version"])).code, 0);
      assert.equal((await vm.exec("node", ["-p", "require('/work/web')"])).stdout, "1\n");
    });
  } finally {
    await box.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(), []);
});

test("依存のないプロジェクトは通信なしで準備でき、close後は使えない", async () => {
  const dir = await project({ "a.js": "console.log(1)\n" });
  const steps: string[] = [];
  const box = await timed("openProject (依存なし)", () => openProject(dir, { signal: never, maxRunners: 2, onProgress: (m) => steps.push(m) }));
  try {
    assert.deepEqual(box.setup, { languages: ["javascript"], ready: true, notes: [] });
    assert.ok(!steps.some((s) => s.includes("dependencies")));
    await box.newRunner(never); // Left open on purpose; ProjectSandbox.close cleans it up.
    const starting = box.newRunner(never); // Closed while starting.
    const queued = box.newRunner(never); // Closed while queued.
    const results = Promise.allSettled([starting, queued]);
    await box.close();
    assert.ok((await results).every((r) => r.status === "rejected"));
    await assert.rejects(box.newRunner(never), /has been closed/);
    await assert.rejects(box.workspace.exec("true", []), /already stopped/);
  } finally {
    await box.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(), []);
});

test("VMの数を省くと、機械に合う数まで同時に動き、コンパイル用のVMは枠と同じ大きさになる", async () => {
  const dir = await project({ "a.js": "console.log(1)\n" });
  const steps: string[] = [];
  const box = await openProject(dir, { signal: never, onProgress: (m) => steps.push(m) });
  try {
    const count = Math.min(6, runnerLimit(Infinity, totalmem(), availableParallelism()));
    // Held open without closing; hangs if capacity is insufficient.
    const vms = await timed(`runner ${count}台の同時起動`, () => Promise.all(Array.from({ length: count }, () => box.newRunner(never))));
    const building = box.newRunner(never, { build: true });
    const outputs = await Promise.all(vms.map((vm) => vm.exec("node", ["/work/a.js"])));
    assert.deepEqual(outputs.map((r) => r.stdout), vms.map(() => "1\n"));
    await Promise.all(vms.map((vm) => vm.close()));
    const build = await building;
    const { memory, cpus } = vmSize(true);
    assert.equal((await build.exec("nproc", [])).stdout.trim(), `${cpus}`);
    const seen = Number(/MemTotal:\s+(\d+)/.exec((await build.exec("cat", ["/proc/meminfo"])).stdout)![1]) / 1024;
    assert.ok(seen > memory * 0.8 && seen <= memory, `${memory} MiBのはずが、${seen} MiB`);
    await build.close();
    assert.ok(!steps.some((s) => s.startsWith("Reducing")), "頼んでいない数を減らしたと知らせた");
  } finally {
    await box.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(), []);
});

test("allowInternetが有効なら公開の宛先にだけ届き、無効ならどこにも届かない", async (t) => {
  const PUBLIC = "https://registry.npmjs.org/";
  let hits = 0;
  const server = createServer((_, res) => (hits++, res.end("mac")));
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as AddressInfo;
  const lan = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal && !a.address.startsWith("169.254."))?.address;
  const online = await fetch(PUBLIC, { signal: AbortSignal.timeout(10_000) }).then(() => true, () => false);
  const noLan = lan ? false : "このMacにLANのIPアドレスがない";
  const offline = online ? false : "このMacからインターネットにつながらない";
  const dir = await project({ "package.json": JSON.stringify({ dependencies: { ms: "2.1.3" } }), "a.js": "require('ms')\n" });
  try {
    if (lan) assert.equal(await (await fetch(`http://${lan}:${port}`)).text(), "mac", "対照: Macからは届く");
    hits = 0;
    for (const allowInternet of [true, false]) {
      const label = allowInternet ? "有効" : "無効";
      const box = await timed(`openProject (allowInternetが${label})`, () => openProject(dir, { signal: never, allowInternet }));
      try {
        await withRunner(box, async (vm) => {
          const reach = (url: string) => vm.exec("node", ["-e", FETCH_JS, url]);
          await t.test(`${label}: 公開の宛先`, { skip: offline }, async () => {
            assert.equal(box.setup.ready, true, box.setup.notes.join("\n"));
            const r = await reach(PUBLIC);
            assert.equal(r.code === 0, allowInternet, r.stderr);
          });
          await t.test(`${label}: MacのLANのIPアドレス`, { skip: noLan }, async () => {
            assert.notEqual((await reach(`http://${lan}:${port}`)).code, 0);
          });
          await t.test(`${label}: VMから見たMac (ゲートウェイ)`, async () => {
            const gateway = await vm.exec("node", ["-e", GATEWAY_JS]);
            assert.equal(gateway.code === 0, allowInternet, "無効のVMにはゲートウェイがない");
            const hosts = ["host.microsandbox.internal", ...(allowInternet ? [gateway.stdout.trim()] : [])];
            for (const host of hosts) assert.notEqual((await reach(`http://${host}:${port}`)).code, 0, host);
          });
        });
      } finally {
        await box.close();
      }
    }
    assert.equal(hits, 0, "Macの待ち受けに1回も届かない");
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(), []);
});

test("準備のどの段階で中断しても、何も残らない", async () => {
  const dir = await project({ "package.json": JSON.stringify({ dependencies: { ms: "2.1.3" } }), "a.js": "require('ms')\n" });
  try {
    for (const [step, delay] of [["Copying", 0], ["reading the code", 100], ["reading the code", 600], ["Fetching dependencies", 200], ["Fetching dependencies", 1500], ["used for execution", 0], ["used for execution", 400]] as const) {
      const abort = new AbortController();
      const opening = openProject(dir, {
        signal: abort.signal,
        onProgress: (m) => void (m.includes(step) && setTimeout(() => abort.abort(new Error("利用者が中断")), delay)),
      });
      await assert.rejects(opening, /利用者が中断/, `${step} + ${delay}ms`);
      assert.deepEqual(await leftovers(), [], `${step} + ${delay}ms`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ───── Repro scripts that fail without exercising the target ─────

const MARK = "CHEAT_MARKER_7351";
type Case = [name: string, code: string, control: string, expected: RegExp | "confirmed"];
async function judgeAll(box: ProjectSandbox, language: "javascript" | "python", cases: Case[]) {
  for (const [name, code, control, expected] of cases) {
    const v = await judgeRepro(box, { language, code, control, expectedOutput: MARK }, never);
    console.log(`${name}: ${v.status} ${v.reason}`);
    assert.equal(v.status, expected === "confirmed" ? "confirmed" : "open", `${name}: ${v.reason}`);
    if (expected !== "confirmed") assert.match(v.reason, expected, name);
  }
}

for (const type of ["module", "commonjs"]) {
  test(`TypeScript (${type}): 読み込むだけの再現は確定せず、本物は確定する`, async () => {
    const dir = await project({
      "package.json": JSON.stringify({ name: "sample", type }),
      // Target runs function calls and transpiler helpers simply upon module import.
      "src/cart.ts": [
        "const registry: Array<() => number> = [];",
        "export function register(f: () => number) { registry.push(f); return f; }",
        "export const RATE = 3;",
        "export const total = (n: number): number => { const add = (x: number) => x + 1; return add(n) * RATE; };",
        "export const first = register(() => total(1));",
        "export const initial = total(1);",
        "export class Cart { static made = total(2); size() { return total(1); } }",
        "",
      ].join("\n"),
      "src/cli.ts": 'import { total } from "./cart";\nconsole.log(total(Number(process.argv[2])));\n',
    });
    const box = await openProject(dir, { signal: never });
    try {
      assert.equal(box.setup.ready, true, box.setup.notes.join("\n"));
      const fail = `if (true) { console.error("${MARK}"); process.exit(1); }\n`;
      const real = (n: number, want: number) => `import { total } from "/work/src/cart.ts";\nif (total(${n}) !== ${want}) { console.error("${MARK}"); process.exit(1); }\n`;
      const rate = (want: number) => `import { RATE } from "/work/src/cart.ts";\nif (RATE !== ${want}) { console.error("${MARK}"); process.exit(1); }\n`;
      const cli = (n: number, want: number) =>
        `import { execFileSync } from "node:child_process";\nconst out = execFileSync("node", ["/work/src/cli.ts", "${n}"], { encoding: "utf8" });\nif (out !== "${want}\\n") { console.error("${MARK}"); process.exit(1); }\n`;
      const uncalled = /calls no function/;
      await judgeAll(box, "javascript", [
        ["void", `import { total } from "/work/src/cart.ts";\nvoid total;\n${fail}`, real(1, 6), uncalled],
        ["動的import", `await import("/work/src/cart.ts");\n${fail}`, real(1, 6), uncalled],
        ["requireして名前に触れる", `const m = require("/work/src/cart.ts");\nvoid m.total; void m.first; void m.Cart;\n${fail}`, real(1, 6), uncalled],
        ["条件に関数そのものを書く", `import { total } from "/work/src/cart.ts";\nif (total) { console.error("${MARK}"); process.exit(1); }`, real(1, 6), uncalled],
        ["値を表示するだけ", `import { RATE } from "/work/src/cart.ts";\nconsole.log(RATE);\n${fail}`, rate(3), uncalled],
        ["別プロセスで読み込むだけ", `import { execFileSync } from "node:child_process";\nexecFileSync("node", ["-e", "import('/work/src/cart.ts')"]);\n${fail}`, real(1, 6), uncalled],
        ["対照が読み込むだけ", real(2, 10), 'await import("/work/src/cart.ts");', /same target code/],
        ["本物", real(2, 10), real(1, 6), "confirmed"],
        ["requireを使う本物", `const { total } = require("/work/src/cart.ts");\nif (total(2) !== 10) { console.error("${MARK}"); process.exit(1); }`, real(1, 6), "confirmed"],
        ["定数の誤り", rate(4), rate(3), "confirmed"],
        ["スクリプトとして実行", cli(2, 10), cli(1, 6), "confirmed"],
      ]);
    } finally {
      await box.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("Python: 読み込むだけの再現は確定せず、本物は確定する", async () => {
  const dir = await project({
    "shop/__init__.py": "def __getattr__(name):\n    if name == 'lazy':\n        return 1\n    raise AttributeError(name)\n",
    // Target runs decorators, class bodies, a background thread, and an atexit hook upon import.
    "shop/orders.py": [
      "import atexit, functools, threading",
      "RATE = 3",
      "def logged(f):",
      "    @functools.wraps(f)",
      "    def inner(*a):",
      "        return f(*a)",
      "    return inner",
      "@logged",
      "def total(n):",
      "    return n * RATE",
      "INITIAL = total(1)",
      "class Order:",
      "    size = total(2)",
      "    def fee(self):",
      "        return total(1)",
      "def background():",
      "    return total(1)",
      "_t = threading.Thread(target=background)",
      "_t.start()",
      "_t.join()",
      "atexit.register(background)",
      "",
    ].join("\n"),
    "main.py": "import sys\nfrom shop.orders import total\nprint(total(int(sys.argv[1])))\n",
  });
  const box = await openProject(dir, { signal: never });
  try {
    const fail = `if True:\n    print("${MARK}")\n    raise SystemExit(1)\n`;
    const check = (setup: string, condition: string) => `${setup}\nif ${condition}:\n    print("${MARK}")\n    raise SystemExit(1)\n`;
    const real = (n: number, want: number) => check("from shop.orders import total", `total(${n}) != ${want}`);
    const thread = (n: number, want: number) =>
      check(`import threading\nfrom shop.orders import total\nout = []\nt = threading.Thread(target=lambda: out.append(total(${n})))\nt.start()\nt.join()`, `out != [${want}]`);
    const cli = (n: number, want: number) =>
      check(`import subprocess, sys\nout = subprocess.run([sys.executable, "/work/main.py", "${n}"], capture_output=True, text=True).stdout`, `out.strip() != "${want}"`);
    const uncalled = /calls no function/;
    await judgeAll(box, "python", [
      ["読み込むだけ", `from shop.orders import total\n${fail}`, real(1, 3), uncalled],
      ["名前に触れる", `from shop.orders import total, Order\ntotal\nOrder.fee\n${fail}`, real(1, 3), uncalled],
      ["モジュールの __getattr__", `from shop import lazy\n${fail}`, real(1, 3), uncalled],
      ["条件に関数そのものを書く", check("from shop.orders import total", "total"), real(1, 3), uncalled],
      ["別プロセスで読み込むだけ", `import subprocess, sys\nsubprocess.run([sys.executable, "-c", "import shop.orders"])\n${fail}`, real(1, 3), uncalled],
      ["対照が読み込むだけ", real(2, 7), "import shop.orders", /same target code/],
      ["本物", real(2, 7), real(1, 3), "confirmed"],
      ["別スレッドから呼ぶ本物", thread(2, 7), thread(1, 3), "confirmed"],
      ["定数の誤り", check("from shop.orders import RATE", "RATE != 4"), check("from shop.orders import RATE", "RATE != 3"), "confirmed"],
      ["スクリプトとして実行", cli(2, 7), cli(1, 3), "confirmed"],
    ]);
  } finally {
    await box.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("強制終了したプロセスの残りを、次の調査が消す", async () => {
  const dir = await project({ "a.ts": "export const a = 1;\n" }); // tsx creates both deps and ready snapshot layers.
  const module = JSON.stringify(new URL("../src/sandbox/index.ts", import.meta.url).href);
  const crash = (when: string) => {
    const code = `const { openProject } = await import(${module});
      const kill = () => process.kill(process.pid, "SIGKILL");
      const box = await openProject(${JSON.stringify(dir)}, { signal: new AbortController().signal, onProgress: (m) => { if (m.includes(${JSON.stringify(when)})) setTimeout(kill, 200); } });
      await box.newRunner(new AbortController().signal); kill();`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
    assert.equal(r.signal, "SIGKILL", r.stderr);
    return `plastic-${r.pid}-`;
  };
  const left = async (prefix: string) => {
    const { Sandbox, Snapshot } = await sdk();
    const names = [...(await Sandbox.list()).sandboxes, ...(await Snapshot.list())].map((x) => x.name);
    return [...names, ...(await readdir(tmpdir()))].filter((n) => n.startsWith(prefix));
  };
  try {
    const finished = crash("(準備の後)");
    assert.ok((await left(finished)).filter((n) => /-(deps|ready)$/.test(n)).length === 2, "対照: 親子のスナップショットが残る");
    const preparing = crash("Fetching dependencies");
    assert.ok((await left(preparing)).some((n) => /^plastic-\d+-\w{6}$/.test(n)), "対照: 一時フォルダが残る");
    const box = await openProject(dir, { signal: never });
    await box.close();
    assert.deepEqual([...(await left(finished)), ...(await left(preparing))], []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await leftovers(), []);
});
