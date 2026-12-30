import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { copyProject, readInside } from "../src/sandbox/copy.ts";
import { Machine, makeTemp, removeLeftoverTemps, sweep } from "../src/sandbox/machines.ts";
import { detectLanguages, unsupportedWarning } from "../src/languages/index.ts";
import { runnerLimit, selectManifests, Slots, vmSize, vmSlots } from "../src/sandbox/index.ts";

const never = new AbortController().signal;
const CANARY = "ホストの秘密-7f3a";
let base: string;
let target: string;
let outside: string;
let destination: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "pf-copy-")));
  [target, outside, destination] = [join(base, "target"), join(base, "outside"), join(base, "copy")];
  await mkdir(target);
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), CANARY);
});
afterEach(() => rm(base, { recursive: true, force: true }));

async function put(path: string, content: string | Buffer = "x\n") {
  await mkdir(dirname(join(target, path)), { recursive: true });
  await writeFile(join(target, path), content);
}
const copy = () => copyProject(target, destination, never);
// Recursive readdir without withFileTypes follows directory symlinks and can loop forever.
const tree = async (dir: string) =>
  (await readdir(dir, { recursive: true, withFileTypes: true })).map((e) => relative(dir, join(e.parentPath, e.name))).sort();
const reasons = (r: Awaited<ReturnType<typeof copy>>) => Object.fromEntries(r.excluded.map((e) => [e.path, e.reason]));

async function assertNoCanary() {
  for (const path of await tree(destination)) {
    const full = join(destination, path);
    assert.ok((await realpath(full)).startsWith(destination), `外を指している: ${path}`);
    if ((await stat(full)).isFile()) assert.ok(!(await readFile(full, "utf8")).includes(CANARY), path);
  }
}

test("通常のファイルを、行数、大きさ、実行権限とともにコピーし、元は変えない", async () => {
  await put("src/a.ts", "1\n2\n3");
  await put("empty.py", "");
  await put("日本語 名前.js", "x\n");
  await put("run.sh", "#!/bin/sh\n");
  await chmod(join(target, "run.sh"), 0o755);
  const before = await tree(target);
  const r = await copy();
  assert.deepEqual(r.excluded, []);
  assert.deepEqual(
    r.files.map((f) => [f.path.normalize("NFC"), f.bytes, f.lines]),
    [["empty.py", 0, 0], ["run.sh", 10, 1], ["src/a.ts", 5, 3], ["日本語 名前.js", 2, 1]],
  );
  assert.equal(await readFile(join(destination, "src/a.ts"), "utf8"), "1\n2\n3");
  assert.equal(r.files.find((f) => f.path === "src/a.ts")!.hash, createHash("sha256").update("1\n2\n3").digest("hex"));
  assert.equal((await stat(join(destination, "run.sh"))).mode & 0o777, 0o755);
  assert.deepEqual(await tree(target), before);
});

test("対象の外を指すリンクは、ファイル、フォルダ、連鎖、切れたもの、いずれもたどらない", async () => {
  await symlink(join(outside, "secret.txt"), join(target, "file"));
  await symlink("../outside", join(target, "dir"));
  await symlink("file", join(target, "chain"));
  await symlink("dir/secret.txt", join(target, "through-dir"));
  await symlink("/no/such/file", join(target, "dangling"));
  await symlink("loop", join(target, "loop"));
  await mkdir(`${target}-sibling`);
  await symlink("../target-sibling", join(target, "sibling")); // Must not treat a prefix match as inside the target.
  await put("ok.js");
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), ["ok.js"]);
  assert.deepEqual(
    reasons(r),
    Object.fromEntries(["chain", "dangling", "dir", "file", "loop", "sibling", "through-dir"].map((p) => [p, "outside_link"])),
  );
  assert.deepEqual(await tree(destination), ["ok.js"]);
});

test("対象の中を指すリンクは相対リンクとして残し、二重には数えない", async () => {
  await put("src/a.js");
  await put(".env", CANARY);
  await put("node_modules/x/index.js");
  await symlink(join(target, "src/a.js"), join(target, "absolute"));
  await symlink("src", join(target, "folder"));
  await symlink("..", join(target, "src/up"));
  await symlink(".env", join(target, "settings.txt"));
  await symlink("node_modules/x", join(target, "x"));
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), ["src/a.js"]);
  assert.equal(await readlink(join(destination, "absolute")), "src/a.js");
  assert.equal(await readlink(join(destination, "folder")), "src");
  assert.equal(await realpath(join(destination, "src/up")), destination);
  assert.deepEqual(reasons(r), { ".env": "secret", node_modules: "dependency", "settings.txt": "secret", x: "dependency" });
  await assertNoCanary();
});

test("秘密情報を除外し、見本は残す", async () => {
  const secret = [
    ".env", ".env.local", "api/.env.production", ".envrc", "prod.env", ".ENV.test", "server.pem", "tls.KEY", "id_rsa", ".npmrc", ".pypirc",
    ".netrc", "credentials.json", "service-account-prod.json", "renamed.txt",
  ];
  const kept = [".env.example", ".env.sample", ".env.template", "environment.ts", "id_rsa.pub", "keys.ts"];
  for (const p of [...secret, ...kept]) await put(p);
  await put("renamed.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
  await put(".aws/config");
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), kept.sort());
  assert.deepEqual(reasons(r), Object.fromEntries([...secret, ".aws"].map((p) => [p, "secret"])));
});

test("名前の途中に .env. があるファイルは、環境の名前で終わるものだけを除外する", async () => {
  const secret = [
    "production.env.local", "app.env.production", "api/web.env.staging.local", "App.Env.PROD", "a.env.dev", "a.env.development", "a.env.stage",
    "a.env.test", "a.env.testing", "a.env.qa", "a.env.ci", "a.env.preview", ".env.production.local",
  ];
  const kept = [
    "config.env.ts", "config.env.test.ts", "environment.ts", "environment.test", "app.env.example", "app.env.production.example",
    "app.env.local.sample", "app.env.staging.template", "app.env.md", "myenv.production", "example.env",
  ];
  for (const p of [...secret, ...kept]) await put(p);
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path).sort(), kept.sort());
  assert.deepEqual(reasons(r), Object.fromEntries(secret.map((p) => [p, "secret"])));
});

test("依存のフォルダは、フォルダごとに1件だけ記録する", async () => {
  for (const p of ["node_modules/a/i.js", "node_modules/b/i.js", "pkg/node_modules/c.js", ".venv/x.py", "app/__pycache__/a.pyc", "myenv/pyvenv.cfg", "myenv/lib/a.py", "app/a.py"]) {
    await put(p);
  }
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), ["app/a.py"]);
  assert.deepEqual(reasons(r), Object.fromEntries(["node_modules", "pkg/node_modules", ".venv", "app/__pycache__", "myenv"].map((p) => [p, "dependency"])));
});

test(".git はフォルダでもファイルでも、どの階層でも、黙って除外する", async () => {
  await put(".git/config", `[remote]\nurl=https://${CANARY}@example.com\n`);
  await put(".git/hooks/pre-commit");
  await put("sub/.git", "gitdir: ../.git/modules/sub\n");
  await put(".github/workflows/ci.yml");
  await put(".gitignore");
  await symlink(".git/config", join(target, "git-config"));
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), [".github/workflows/ci.yml", ".gitignore"]);
  assert.deepEqual(reasons(r), { "git-config": "special" });
  await assertNoCanary();
});

test("FIFO、バイナリ、大きすぎるファイル、読めないものを除外し、止まらない", { timeout: 10_000 }, async () => {
  execFileSync("mkfifo", [join(target, "pipe.js")]);
  await put("image.png", Buffer.from([0x89, 0x50, 0, 1]));
  await put("big.csv", Buffer.alloc(6 * 1024 * 1024, "a"));
  await put("package-lock.json", Buffer.alloc(6 * 1024 * 1024, "a"));
  await put("locked/a.js");
  await put("unreadable.js");
  await chmod(join(target, "locked"), 0);
  await chmod(join(target, "unreadable.js"), 0);
  const r = await copy().finally(() => chmod(join(target, "locked"), 0o755)); // Restore mode so cleanup can remove it.
  assert.deepEqual(r.files.map((f) => f.path), ["package-lock.json"]);
  const expected: Record<string, string> = { "pipe.js": "special", "image.png": "binary", "big.csv": "too_large" };
  if (process.getuid?.() !== 0) Object.assign(expected, { locked: "special", "unreadable.js": "special" });
  assert.deepEqual(reasons(r), expected);
});

test("バイナリは、AIが読むものには入れず、コンパイル用のフォルダへ分ける。データベースや圧縮ファイルは入れない", async () => {
  const binary = Buffer.from([0, 97, 115, 109]);
  await put("src/a.rs");
  assert.equal((await copyProject(target, join(base, "none"), never)).assets, null);
  for (const p of ["mods/a.wasm", "img/logo.png", "data/users.sqlite", "old.ZIP", "key.p12", "node_modules/x.node"]) await put(p, binary);
  await mkdir(join(target, "links"));
  await symlink("../mods/a.wasm", join(target, "links/b.wasm"));
  const r = await copy();
  assert.deepEqual(r.files.map((f) => f.path), ["src/a.rs"]);
  assert.equal(reasons(r)["mods/a.wasm"], "binary");
  assert.equal(reasons(r)["links/b.wasm"], "binary");
  const found = (await readdir(r.assets!, { recursive: true, withFileTypes: true })).filter((e) => !e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(found, ["a.wasm", "b.wasm", "logo.png"]);
  assert.deepEqual(await readFile(join(r.assets!, "links/b.wasm")), binary);
  // Exclude cargo build artifacts; skip binary asset copying when neither Rust nor Go is present.
  await put("core/Cargo.toml");
  await put("core/target/debug/build/out.rs");
  await put("core/src/target/kept.rs");
  const again = await copyProject(target, join(base, "again"), never);
  assert.deepEqual(again.files.map((f) => f.path), ["core/Cargo.toml", "core/src/target/kept.rs", "src/a.rs"]);
  for (const f of again.files.filter((f) => f.path.endsWith(".rs"))) await rm(join(target, f.path));
  assert.equal((await copyProject(target, join(base, "js"), never)).assets, null);
  await assert.rejects(readFile(join(destination, "mods/a.wasm")), { code: "ENOENT" });
});

test("確認した後に途中のフォルダやファイルがリンクへ差し替えられても、外の内容を返さない", async () => {
  await symlink("../outside", join(target, "swapped"));
  await symlink(join(outside, "secret.txt"), join(target, "last"));
  assert.equal(await readInside(join(target, "swapped/secret.txt"), 1000), "special");
  await assert.rejects(readInside(join(target, "last"), 1000), { code: "ELOOP" });
  const direct = await readInside(join(outside, "secret.txt"), 1000); // Control: readable without traversing a symlink.
  assert.ok(typeof direct === "object" && direct.data.toString() === CANARY);
});

test("対象自体がリンクでもよい。フォルダでない対象と中断は失敗する", async () => {
  await put("a.js");
  await symlink("target", join(base, "alias"));
  assert.deepEqual((await copyProject(join(base, "alias"), destination, never)).files.map((f) => f.path), ["a.js"]);
  assert.ok((await lstat(join(destination, "a.js"))).isFile());
  await assert.rejects(copyProject(join(target, "a.js"), join(base, "c2"), never), /Not a folder/);
  await assert.rejects(copyProject(target, join(base, "c3"), AbortSignal.abort(new Error("中断"))), /中断/);
});

test("言語と、依存の取得に使うファイルを選ぶ", () => {
  const files = [
    "package.json", "package-lock.json", "src/a.ts", "packages/x/package.json", "test/fixtures/p/package.json",
    "api/requirements-dev.txt", "requirements/base.txt", "pyproject.toml", "notes.txt", "setup.py",
  ].map((path) => ({ path, bytes: 1, lines: 1 }));
  assert.deepEqual(detectLanguages(files), ["javascript", "python"]);
  assert.deepEqual(selectManifests(files, ["javascript"]), ["package.json", "package-lock.json", "packages/x/package.json"]);
  assert.deepEqual(selectManifests(files, ["python"]), ["api/requirements-dev.txt", "requirements/base.txt", "pyproject.toml"]);
  assert.deepEqual(detectLanguages([{ path: "README.md", bytes: 1, lines: 1 }]), []);
  assert.deepEqual(detectLanguages([{ path: "src/main.rs", bytes: 1, lines: 1 }, { path: "cmd/a.go", bytes: 1, lines: 1 }]), ["rust", "go"]);
});

test("確定できない言語が目立つときだけ、割合とともに警告する", () => {
  const files = (sizes: Record<string, number>) => Object.entries(sizes).map(([path, lines]) => ({ path, bytes: 1, lines }));
  assert.match(unsupportedWarning(files({ "a.rb": 700, "b.php": 200, "c.ts": 60, "d.lua": 40, "README.md": 9_000 }))!, /^Bugs in Ruby \(70% of the code\), PHP \(20% of the code\) can be found but not confirmed\./);
  assert.equal(unsupportedWarning(files({ "a.rs": 950, "build.sh": 50 })), null);
  assert.equal(unsupportedWarning(files({ "README.md": 10 })), null);
  assert.equal(unsupportedWarning([]), null);
});

test("同時に使える数を守り、待機を中断でき、枠を二重に返さない", async () => {
  const slots = new Slots(1);
  const release = await slots.acquire(never);
  const abort = new AbortController();
  const order: string[] = [];
  const cancelled = slots.acquire(abort.signal);
  const second = slots.acquire(never).then((r) => (order.push("second"), r));
  const third = slots.acquire(never).then((r) => (order.push("third"), r));
  abort.abort(new Error("中断"));
  await assert.rejects(cancelled, /中断/);
  release();
  release();
  const releaseSecond = await second;
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ["second"]);
  releaseSecond();
  await third;
  const waiting = slots.acquire(never);
  slots.close();
  await assert.rejects(waiting, /has been closed/);
  await assert.rejects(slots.acquire(never), /has been closed/);
});

test("コンパイルするVMは枠を全部使い、頼んだ順を守る", async () => {
  const slots = new Slots(2);
  const order: string[] = [];
  const take = (name: string, count: number, signal = never) => slots.acquire(signal, count).then((release) => (order.push(name), release));
  const settle = () => new Promise((r) => setTimeout(r, 5));
  const first = await take("run1", 1);
  const abort = new AbortController();
  const cancelled = take("cancelled", 9, abort.signal);
  const build = take("build", 9); // Requesting more than max slots still fits once all slots are free.
  const later = take("run2", 1);
  await settle();
  assert.deepEqual(order, ["run1"], "先に頼んだコンパイルを、後の実行が追い越した");
  abort.abort(new Error("中断"));
  await assert.rejects(cancelled, /中断/);
  first();
  const releaseBuild = await build;
  await settle();
  assert.deepEqual(order, ["run1", "build"]);
  releaseBuild();
  await later;
  // Once a large waiter cancels, smaller waiters behind it can proceed immediately.
  const blocked = new AbortController();
  const big = take("big", 2, blocked.signal);
  const small = take("run3", 1);
  blocked.abort(new Error("中断"));
  await assert.rejects(big, /中断/);
  await small;
  assert.deepEqual(order, ["run1", "build", "run2", "run3"]);
});

/** PID of a process that has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("終了したプロセスの一時フォルダだけを消し、リンクや無関係なものには触れない", async () => {
  const dead = deadPid();
  const gone = `plastic-${dead}-abc123`;
  const kept = [`plastic-${process.pid}-abc123`, "plastic-test-abc123", "plastic-abc123", `plastic-${dead}-abc123-other`];
  for (const name of [gone, ...kept]) await mkdir(join(base, name));
  await writeFile(join(base, gone, "source.ts"), "x");
  await symlink(outside, join(base, `plastic-${dead}-linked`));
  await symlink(outside, join(base, gone, "link"));
  await writeFile(join(base, `plastic-${dead}-afile0`), "x");
  await removeLeftoverTemps(base);
  assert.deepEqual(
    (await readdir(base)).filter((n) => n.startsWith("plastic")).sort(),
    [...kept, `plastic-${dead}-linked`, `plastic-${dead}-afile0`].sort(),
  );
  assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), CANARY);
});

test("後始末をせずに終了しても、一時フォルダを残さない", async () => {
  const code = `import { makeTemp } from ${JSON.stringify(new URL("../src/sandbox/machines.ts", import.meta.url).href)};
    import { writeFileSync } from "node:fs";
    const t = await makeTemp(${JSON.stringify(base)}); writeFileSync(t.path + "/a", "x"); console.log(t.path); process.exit(130);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(r.status, 130, r.stderr);
  assert.match(r.stdout, new RegExp(`plastic-${r.pid}-`));
  assert.ok(!(await readdir(base)).some((n) => n.startsWith("plastic")));
  const listeners = process.listenerCount("exit");
  const temp = await makeTemp(base);
  await temp.remove();
  await temp.remove();
  assert.equal(process.listenerCount("exit"), listeners);
});

test("依存関係のある残りは、消せるものから順に、減らなくなるまで消す", async () => {
  let items = ["deps", "ready", "runner"];
  const needs: Record<string, string> = { deps: "ready", ready: "runner" };
  await sweep(async () => [...items], async (name) => {
    if (items.includes(needs[name]!)) throw new Error("使われている");
    items = items.filter((n) => n !== name);
  });
  assert.deepEqual(items, []);
  let tries = 0;
  await sweep(async () => ["stuck"], async () => { tries++; throw new Error("消せない"); });
  assert.equal(tries, 1);
});

test("実行用VMの同時起動数を、メモリの量に合わせて抑える", () => {
  const gib = 1024 ** 3;
  assert.deepEqual([2, 4, 16].map((n) => runnerLimit(n, 8 * gib)), [2, 4, 4]);
  assert.equal(runnerLimit(16, 32 * gib), 16);
  assert.equal(runnerLimit(4, 2 * gib), 1);
});

const GIB = 1024 ** 3;
type Size = ReturnType<typeof vmSize>;

/** Acquire slots until full; acquired slots are held for the rest of the check. */
async function fill(slots: Slots, { memory, cpus }: Size): Promise<number> {
  for (let count = 0; ; count++) {
    const abort = new AbortController();
    let entered = false;
    const taking = slots.acquire(abort.signal, memory, cpus, 1).then(() => void (entered = true));
    await new Promise(setImmediate);
    if (entered) continue;
    abort.abort(new Error("満杯"));
    await assert.rejects(taking, /満杯/);
    return count;
  }
}

test("VMの数を省くと、機械のメモリとCPUから決まる。頼んだ数は上限として残る", async () => {
  for (const [cpus, expected] of [
    [1, [1, 1, 1, 1]],
    [4, [2, 2, 2, 2]],
    [8, [4, 4, 4, 4]],
    [16, [4, 8, 8, 8]],
    [128, [4, 9, 20, 41]],
  ] as const) {
    for (const [i, gib] of [8, 16, 32, 64].entries()) {
      const label = `${gib} GiB、${cpus} CPU`;
      const size = vmSize(false, gib * GIB, cpus);
      assert.equal(await fill(vmSlots(undefined, gib * GIB, cpus), size), expected[i], label);
      assert.equal(runnerLimit(Infinity, gib * GIB, cpus), expected[i], `${label}: 知らせる数が、実際の数と違う`);
      assert.equal(await fill(vmSlots(2, gib * GIB, cpus), size), Math.min(2, expected[i]!), `${label}、上限2`);
    }
  }
});

test("コンパイルは使う分だけ枠を取り、メモリの多い機械ではほかのVMと同時に動く", async () => {
  // [memory GiB, CPUs, runner VMs alongside a build, concurrent builds]
  for (const [gib, cpus, beside, builds] of [
    [8, 8, 0, 1],
    [8, 128, 0, 1],
    [16, 8, 2, 1],
    [16, 16, 4, 1],
    [32, 8, 2, 2],
    [32, 128, 14, 3],
    [64, 16, 4, 2],
    [64, 128, 36, 7],
  ] as const) {
    const label = `${gib} GiB、${cpus} CPU`;
    const [run, build] = [vmSize(false, gib * GIB, cpus), vmSize(true, gib * GIB, cpus)];
    assert.equal(await fill(vmSlots(undefined, gib * GIB, cpus), build), builds, label);
    const slots = vmSlots(undefined, gib * GIB, cpus);
    const release = await slots.acquire(never, build.memory, build.cpus, 1);
    assert.equal(await fill(slots, run), beside, label);
    // Releasing twice must not inflate available capacity.
    release();
    release();
    assert.equal(beside + (await fill(slots, run)), runnerLimit(Infinity, gib * GIB, cpus), label);
  }
  // Builds count as 1 VM toward the explicit max-VM limit.
  const two = vmSlots(2, 64 * GIB, 128);
  const build = vmSize(true, 64 * GIB, 128);
  await two.acquire(never, build.memory, build.cpus, 1);
  assert.equal(await fill(two, vmSize(false)), 1);
});

test("全体より大きな要求も、空になれば1つだけで動く", async () => {
  for (const gib of [1, 2, 4]) {
    const slots = vmSlots(undefined, gib * GIB, 2);
    const [run, build] = [vmSize(false, gib * GIB, 2), vmSize(true, gib * GIB, 2)];
    for (const size of [run, build, run]) {
      const release = await slots.acquire(never, size.memory, size.cpus, 1);
      assert.equal(await fill(slots, run), 0, `${gib} GiB`);
      release();
    }
  }
});

test("種類の違う枠でも、頼んだ順を守り、待機の中断と終了ができる", async () => {
  const slots = vmSlots(undefined, 16 * GIB, 16);
  const [run, build] = [vmSize(false, 16 * GIB, 16), vmSize(true, 16 * GIB, 16)];
  const order: string[] = [];
  const take = (name: string, { memory, cpus }: Size, signal = never) => slots.acquire(signal, memory, cpus, 1).then((release) => (order.push(name), release));
  const settle = () => new Promise(setImmediate);
  const first = await take("build1", build);
  const abort = new AbortController();
  const cancelled = take("build2", build, abort.signal);
  const second = take("build3", build);
  const small = take("run1", run); // Fits free capacity, but must not jump ahead of the queued build.
  await settle();
  assert.deepEqual(order, ["build1"]);
  abort.abort(new Error("中断"));
  await assert.rejects(cancelled, /中断/);
  await settle();
  assert.deepEqual(order, ["build1"], "中断で空いていない枠を渡した");
  first();
  await Promise.all([second, small]);
  assert.deepEqual(order, ["build1", "build3", "run1"]);

  // Once a large waiter cancels, smaller waiters behind it can proceed immediately.
  const blocked = new AbortController();
  const big = take("build4", build, blocked.signal);
  const next = take("run2", run);
  blocked.abort(new Error("中断"));
  await assert.rejects(big, /中断/);
  await next;

  const waiting = take("build5", build);
  slots.close();
  await assert.rejects(waiting, /has been closed/);
  await assert.rejects(take("run3", run), /has been closed/);
  assert.deepEqual(order, ["build1", "build3", "run1", "run2"]);
});

test("take: copyToHost が失敗したら途中のファイルを消し、別の名前で1回だけやり直す", async () => {
  // Retries once with a fresh destination path because transient copyToHost transfers can leave partial files.
  const fakeMachine = (copyToHost: (from: string, to: string) => Promise<void>) =>
    new Machine(
      {
        async execStreamWith() {
          return (async function* () {
            yield { kind: "stdout", data: Buffer.from("regular file 4\n") };
            yield { kind: "exited", code: 0 };
          })();
        },
        fs: () => ({ copyToHost }),
      } as never,
      { maxOutputBytes: 1024, disposable: true },
      async () => {},
    );

  // Fails only on the first attempt.
  const dir1 = join(base, "take1");
  await mkdir(dir1);
  const paths1: string[] = [];
  const m1 = fakeMachine(async (_from, to) => {
    paths1.push(to);
    if (paths1.length === 1) {
      await writeFile(to, "half");
      throw new Error("bulk transfer cancelled");
    }
    await writeFile(to, "done");
  });
  const file = await m1.take("/repro/bin", dir1);
  assert.equal(paths1.length, 2);
  assert.notEqual(paths1[0], paths1[1]);
  assert.equal(file.hostPath, paths1[1]);
  assert.equal(await readFile(file.hostPath, "utf8"), "done");
  assert.deepEqual(await readdir(dir1), [relative(dir1, paths1[1]!)]);
  await file.remove();
  assert.deepEqual(await readdir(dir1), []);

  // Fails on both attempts.
  const dir2 = join(base, "take2");
  await mkdir(dir2);
  const paths2: string[] = [];
  const m2 = fakeMachine(async (_from, to) => {
    paths2.push(to);
    await writeFile(to, "half");
    throw new Error(`failed-${paths2.length}`);
  });
  await assert.rejects(m2.take("/repro/bin", dir2), /failed-2/);
  assert.equal(paths2.length, 2);
  assert.notEqual(paths2[0], paths2[1]);
  assert.deepEqual(await readdir(dir2), []);
});
