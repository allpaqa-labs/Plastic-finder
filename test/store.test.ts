import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { ScanReport } from "../src/contracts.ts";
import { openStore } from "../src/store/index.ts";

const root = mkdtempSync(join(tmpdir(), "plastic-store-"));
after(() => rmSync(root, { recursive: true, force: true }));
const mode = (path: string) => statSync(path).mode & 0o777;
const run = (id: string, startedAt = "2026-01-01T00:00:00.000Z") => ({ id, target: "/t", startedAt, limitUsd: 1 });

test("保存した内容を開き直して読める", () => {
  const path = join(root, "a", "plastic.db");
  let store = openStore(path);
  const nasty = "x'); DROP TABLE runs; --";
  store.createRun(run(nasty));
  store.appendEvent(nasty, { type: "t" });
  store.saveState(nasty, "plan", { v: 1 });
  store.saveState(nasty, "plan", { v: 2 });
  store.saveState(nasty, "empty", undefined);
  assert.equal(store.loadReport(nasty), undefined);
  assert.equal(store.listRuns()[0]!.finishedAt, null);
  const report = { runId: nasty, finishedAt: "2026-01-01T01:00:00.000Z", summary: "総括" } as ScanReport;
  store.finishRun(nasty, report);
  store.close();

  store = openStore(path);
  assert.deepEqual(store.loadState(nasty, "plan"), { v: 2 });
  assert.equal(store.loadState(nasty, "empty"), null);
  assert.equal(store.loadState(nasty, "none"), undefined);
  assert.deepEqual(store.loadReport(nasty), report);
  assert.deepEqual(store.listRuns(), [{ id: nasty, target: "/t", startedAt: run(nasty).startedAt, finishedAt: report.finishedAt }]);
  store.close();
});

test("ファイルとフォルダは利用者だけが読める", () => {
  const path = join(root, "b", "plastic.db");
  const store = openStore(path);
  store.createRun(run("r"));
  assert.equal(mode(join(root, "b")), 0o700);
  for (const suffix of ["", "-wal", "-shm"]) assert.equal(mode(path + suffix), 0o600, suffix || "本体");
  store.close();
});

test("重複した調査や、記録のない調査の完了は失敗する", () => {
  const store = openStore(join(root, "c", "plastic.db"));
  store.createRun(run("r"));
  assert.throws(() => store.createRun(run("r")));
  assert.throws(() => store.finishRun("x", { finishedAt: "" } as ScanReport));
  store.close();
});

test("途中の報告は、終わるまでの間だけ上書きでき、中断した調査は1度だけ終えられる", () => {
  const path = join(root, "e", "plastic.db");
  const [a, b] = [openStore(path), openStore(path)];
  const report = (summary: string) => ({ finishedAt: `f-${summary}`, summary }) as ScanReport;
  const never = () => assert.fail("変えないはず");
  for (const id of ["r1", "r2", "r3"]) a.createRun(run(id));
  a.saveProgress("r1", report("途中"));
  a.saveProgress("r1", report("途中2"));
  assert.deepEqual([b.loadReport("r1")!.summary, b.listRuns().map((r) => r.finishedAt)], ["途中2", [null, null, null]]);
  a.finishRun("r1", report("最後"));
  a.saveProgress("r1", report("遅れた途中"));
  a.finishInterrupted("r1", never);
  assert.deepEqual([b.loadReport("r1"), b.listRuns().find((r) => r.id === "r1")!.finishedAt], [report("最後"), "f-最後"]);

  a.saveProgress("r2", report("途中"));
  assert.throws(() => a.finishInterrupted("r2", () => { throw new Error("失敗"); }), /失敗/);
  a.finishInterrupted("r2", (r) => ({ ...r, summary: `${r.summary}で中断` }));
  b.finishInterrupted("r2", never);
  assert.deepEqual([b.loadReport("r2")!.summary, b.listRuns().find((r) => r.id === "r2")!.finishedAt], ["途中で中断", "f-途中"]);
  // Cannot finalize an interrupted run if no progress snapshot was saved
  a.finishInterrupted("r3", never);
  assert.equal(b.listRuns().find((r) => r.id === "r3")!.finishedAt, null);
  a.close();
  b.close();
});

test("既にあるフォルダの権限は変えず、データベースだけを保護する", () => {
  const dir = mkdtempSync(join(tmpdir(), "plastic-"));
  try {
    chmodSync(dir, 0o755);
    openStore(join(dir, "a.db")).close();
    assert.equal(statSync(dir).mode & 0o777, 0o755);
    assert.equal(statSync(join(dir, "a.db")).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("報告の更新は、読んでから書くまでをまとめて行い、失敗したら何も残さない", () => {
  const path = join(root, "d", "plastic.db");
  const [a, b] = [openStore(path), openStore(path)];
  a.createRun(run("r"));
  assert.throws(() => a.updateReport("r", (r) => r), /no report/);
  a.finishRun("r", { finishedAt: "f", summary: "" } as ScanReport);
  const append = (text: string) => (r: ScanReport) => ({ ...r, summary: r.summary + text });
  a.updateReport("r", append("a"));
  assert.equal(b.updateReport("r", append("b")).summary, "ab");

  assert.throws(() => {
    a.updateReport("r", (r) => {
      a.saveState("r", "findings", ["書きかけ"]);
      // While inside updateReport's transaction, other connections cannot acquire a write lock
      const other = new DatabaseSync(path);
      other.exec("PRAGMA busy_timeout = 0");
      assert.throws(() => other.exec("BEGIN IMMEDIATE"), /locked/);
      other.close();
      throw new Error(`中止 ${r.summary}`);
    });
  }, /中止 ab/);
  assert.equal(b.loadReport("r")!.summary, "ab");
  assert.equal(b.loadState("r", "findings"), undefined);
  assert.equal(b.updateReport("r", append("c")).summary, "abc");
  assert.equal(a.listRuns()[0]!.finishedAt, "f");
  a.close();
  b.close();
});

test("events テーブルに run_id のインデックスを作成する", () => {
  const path = join(root, "idx", "plastic.db");
  openStore(path).close();
  const db = new DatabaseSync(path);
  try {
    const indexes = db.prepare("PRAGMA index_list(events)").all() as Array<{ name: string }>;
    assert.ok(indexes.some((i) => i.name === "events_run_id"));
  } finally {
    db.close();
  }
});
