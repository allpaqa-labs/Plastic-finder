// Phase 0 spike: verify that microsandbox satisfies the design assumptions on a real machine.
// Every "must be blocked" check is paired with a positive control confirming it succeeds when allowed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { MiB, NetworkPolicy, Sandbox, type SnapshotCreateResult } from "microsandbox";

const IMAGE = "node:22-slim";
const FIXTURE = join(import.meta.dirname, "fixture");
const CANARY = "host-canary-7f3a";
const prefix = `pf-${process.pid}`;
const boxes: Sandbox[] = [];
const track = (s: Sandbox) => (boxes.push(s), s);
const timed = async <T>(label: string, fn: () => Promise<T>) => {
  const t = performance.now();
  const result = await fn();
  console.log(`[計測] ${label}: ${Math.round(performance.now() - t)}ms`);
  return result;
};

const runner = (name: string) =>
  Sandbox.builder(`${prefix}-${name}`)
    .image(IMAGE)
    .cpus(1)
    .memory(MiB(256))
    .user("1000:1000")
    .security("restricted")
    .disableNetwork()
    .maxDurationSeconds(600)
    .patch((p) => p.copyDir(FIXTURE, "/work"));

let base: Sandbox;
let ready: SnapshotCreateResult;

// SDK 0.8.7's fork() rejects even unused TLS/secret settings as present.
// Rather than disabling safety checks, boot fresh sandboxes from a disk snapshot instead.
const spawn = async (name: string) =>
  track(
    await ready.checkpoint.spawnSandboxWith((d) =>
      d
        .name(`${prefix}-${name}`)
        .cpus(1)
        .memory(MiB(256))
        .user("1000:1000")
        .security("restricted")
        .disableNetwork()
        .maxDurationSeconds(600),
    ),
  );
const probe = (host: string, p: number) =>
  `node -e 'const s=require("net").connect({host:"${host}",port:${p}});s.setTimeout(4000,()=>process.exit(3));s.on("connect",()=>process.exit(0));s.on("error",()=>process.exit(2))'`;

before(async () => {
  process.env.PLASTIC_CANARY = CANARY;
  base = track(await timed("初回起動(イメージ取得を含む)", () => runner("base").create()));
  ready = await timed("スナップショット作成", () => base.snapshot(`${prefix}-ready`));
});

after(async () => {
  for (const s of boxes.reverse()) {
    await s.kill().catch(() => {});
    await s.destroy().catch((e) => console.error(`後片付け失敗 ${s.name}: ${e.message}`));
  }
  await ready?.snapshot.remove().catch((e) => console.error(`スナップショット削除失敗: ${e.message}`));
});

test("2回目以降の起動時間とメモリ", async () => {
  const s = track(await timed("2回目の起動", () => runner("second").create()));
  await new Promise((r) => setTimeout(r, 3000)); // Metrics are unavailable immediately after boot
  const m = await s.metrics();
  console.log(`[計測] 起動直後のメモリ: ${Math.round(m.memoryBytes / 1024 / 1024)}MiB`);
  await s.stop();
});

test("非rootで動く", async () => {
  assert.equal((await base.shell("id -u")).stdout().trim(), "1000");
});

test("ホストの環境変数とファイルが見えない", async () => {
  assert.equal(process.env.PLASTIC_CANARY, CANARY);
  const env = (await base.shell("env")).stdout();
  assert.ok(env.includes("PATH="));
  assert.ok(!env.includes(CANARY));
  const dir = await mkdtemp(join(tmpdir(), "pf-canary-"));
  try {
    await writeFile(join(dir, "secret"), CANARY);
    for (const path of [join(dir, "secret"), homedir()]) {
      assert.notEqual((await base.exec("ls", [path])).code, 0, path);
    }
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("通信が遮断される(対照: 許可した環境では通る)", async () => {
  // Listen on the host and count incoming connections from the host side as well
  let hits = 0;
  const server = createServer((c) => (hits++, c.destroy()));
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
  const { port } = server.address() as { port: number };
  try {
    assert.notEqual((await base.shell(probe("registry.npmjs.org", 443))).code, 0, "ドメイン");
    assert.notEqual((await base.shell(probe("1.1.1.1", 443))).code, 0, "IP直接");
    for (const host of ["host.microsandbox.internal", "192.168.127.1", "10.0.2.2"]) {
      assert.notEqual((await base.shell(probe(host, port))).code, 0, host);
    }
    assert.equal(hits, 0, "ホストに到達した");

    // For dependency installation: allow egress only to the npm registry
    const deps = track(
      await Sandbox.builder(`${prefix}-deps`)
        .image(IMAGE)
        .cpus(1)
        .memory(MiB(512))
        .network((n) =>
          n.policy(
            NetworkPolicy.builder()
              .defaultDeny()
              .egress((e) => e.udp().tcp().port(53).allowHost())
              .egress((e) => e.tcp().port(443).allowDomain("registry.npmjs.org")),
          ),
        )
        .interceptTls() // TLS interception is required for per-domain egress rules
        .create(),
    );
    const get = (url: string) =>
      `node -e 'fetch("${url}",{signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.ok?0:4),()=>process.exit(2))'`;
    assert.equal((await deps.shell(get("https://registry.npmjs.org/ms"))).code, 0, "許可先には届くはず");
    assert.notEqual((await deps.shell(get("https://example.com/"))).code, 0, "許可外");
    await deps.stop();
  } finally {
    server.close();
  }
});

test("コピーを書き換えても元のファイルは変わらない", async () => {
  const original = await readFile(join(FIXTURE, "clamp.mjs"), "utf8");
  const s = await spawn("write");
  const r = await s.execWith("sh", (e) => e.args(["-c", "echo broken > /work/clamp.mjs && cat /work/clamp.mjs"]).user("0:0"));
  assert.equal(r.stdout().trim(), "broken");
  assert.equal(await readFile(join(FIXTURE, "clamp.mjs"), "utf8"), original);
  // Writes in a spawned copy must not affect the source sandbox either
  assert.equal((await base.exec("cat", ["/work/clamp.mjs"])).stdout(), original);
  await s.stop();
});

test("複製した環境で3回とも同じ失敗を再現し、対照は成功する", async () => {
  for (let i = 1; i <= 3; i++) {
    const s = await timed(`スナップショットから起動 ${i}`, () => spawn(`repro${i}`));
    const bug = await s.exec("node", ["/work/repro.mjs", "11", "10"]);
    assert.equal(bug.code, 1);
    assert.match(bug.stderr(), /ERR_ASSERTION/);
    assert.equal((await s.exec("node", ["/work/repro.mjs", "5", "5"])).code, 0);
    await s.stop();
  }
});

test("スナップショットから起動した環境でも、非rootと通信遮断が効く", async () => {
  const s = await spawn("inherit");
  assert.equal((await s.shell("id -u")).stdout().trim(), "1000");
  assert.notEqual((await s.shell(probe("registry.npmjs.org", 443))).code, 0);
  assert.notEqual((await s.shell(probe("1.1.1.1", 443))).code, 0);
  await s.stop();
});

test("無限ループを時間制限で止め、その後も使える", async () => {
  const t = performance.now();
  const outcome = await base
    .execWith("node", (e) => e.args(["-e", "for(;;){}"]).timeoutMilliseconds(2000))
    .then((r) => r.code, (e) => e.constructor.name);
  assert.notEqual(outcome, 0);
  assert.ok(performance.now() - t < 10_000);
  assert.equal((await base.shell("echo ok")).stdout().trim(), "ok");
  console.log(`[計測] 時間制限の結果: ${outcome}`);
});

test("メモリを使い切ってもホスト側は無事で、上限を超えない", async () => {
  const s = await spawn("mem");
  const code = await s
    .execWith("node", (e) =>
      e.args(["-e", "const a=[];for(let i=0;i<64;i++)a.push(Buffer.alloc(16*1024*1024,1));console.log('allocated')"]).timeoutMilliseconds(20_000),
    )
    .then((r) => r.code, (e) => e.constructor.name);
  assert.notEqual(code, 0, "256MiBの環境で1GiBを確保できてしまった");
  assert.equal((await base.shell("echo ok")).stdout().trim(), "ok");
});
