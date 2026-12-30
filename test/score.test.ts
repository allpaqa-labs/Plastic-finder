import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadTruth, score } from "../evals/score.ts";
import type { Finding, Verdict } from "../src/contracts.ts";

const finding = (id: string, file: string, status: Verdict["status"]): Finding => ({
  candidate: { id, unitId: "u1", title: "t", severity: "high", category: "c", file, startLine: 1, endLine: 1, description: "d" },
  evidence: null,
  verdict: { status, reason: "r", runs: [] },
});

test("修正すると直る確定だけを正解に数え、同じバグは1回だけ数える", () => {
  const truth = { fixed: "x", bugs: ["a", "b", "c", "d", "e"].map((file) => ({ file })) };
  const findings = [
    finding("1", "a", "confirmed"),
    finding("2", "a", "confirmed"),
    finding("3", "b", "confirmed"), // Still fails on the fixed code
    finding("4", "ok", "confirmed"), // File with no injected bug
    finding("5", "c", "open"),
    finding("6", "d", "ruled_out"),
    finding("7", "ok", "open"),
  ];
  const result = score(findings, truth, new Set(["1", "2", "4"]));
  assert.deepEqual(result.found, ["a"]);
  assert.deepEqual(result.wrong.map((w) => w.id), ["3", "4"]);
  assert.deepEqual(result.missed.map((m) => [m.file, m.reason]), [
    ["b", "別の理由で確定"],
    ["c", "候補にしたが未確定"],
    ["d", "候補にしたが否定"],
    ["e", "候補にならず"],
  ]);
});

test("正解の一覧は、バグ入りと修正済みで中身が違うファイルと一致する", () => {
  const evals = fileURLToPath(new URL("../evals/", import.meta.url));
  const truth = loadTruth(evals);
  assert.equal(truth.size, 10);
  for (const [target, { fixed, bugs }] of truth) {
    for (const { file } of bugs) {
      assert.ok(existsSync(join(evals, target, file)), `${target}/${file}`);
      assert.notEqual(readFileSync(join(evals, target, file), "utf8"), readFileSync(join(evals, fixed, file), "utf8"), file);
    }
  }
});
