import assert from "node:assert/strict";
import { test } from "node:test";
import { STUCK_TURNS, workerIntensity } from "../src/agents/effort.ts";

const ctx = { turns: 1, lastTools: [] as string[] };

test("読了前は light、判断の段階で normal に上げる", () => {
  let ready = false;
  let progress = 0;
  const intensity = workerIntensity({ mode: "standard", riskWeight: 5, readyToJudge: () => ready, progress: () => progress });
  assert.equal(intensity(ctx), "light");
  progress = 10;
  ready = true;
  assert.equal(intensity(ctx), "normal");
});

test("riskWeight が高い単位は一段上げ、低い単位は一段下げる", () => {
  const high = workerIntensity({ mode: "standard", riskWeight: 8, readyToJudge: () => false, progress: () => 0 });
  const low = workerIntensity({ mode: "deep", riskWeight: 2, readyToJudge: () => true, progress: () => 1 });
  assert.equal(high(ctx), "normal");
  assert.equal(low(ctx), "normal");
});

test("進捗のないターンが続くと一度だけ一段上げる", () => {
  const intensity = workerIntensity({ mode: "standard", riskWeight: 5, readyToJudge: () => false, progress: () => 0 });
  const seen = Array.from({ length: STUCK_TURNS + 2 }, () => intensity(ctx));
  assert.deepEqual(seen.slice(0, STUCK_TURNS - 1), Array(STUCK_TURNS - 1).fill("light"));
  assert.equal(seen[STUCK_TURNS - 1], "normal");
  assert.equal(seen[STUCK_TURNS], "normal");
});

test("重大な候補と再試行は deep から始める", () => {
  const intensity = workerIntensity({ mode: "quick", riskWeight: 5, readyToJudge: () => false, progress: () => 0, forceDeep: true });
  assert.equal(intensity(ctx), "deep");
});

test("quick の上限は normal で、deep モードの判断は deep まで上げられる", () => {
  const quick = workerIntensity({ mode: "quick", riskWeight: 9, readyToJudge: () => true, progress: () => 1 });
  const deep = workerIntensity({ mode: "deep", riskWeight: 5, readyToJudge: () => true, progress: () => 1 });
  assert.equal(quick(ctx), "normal");
  assert.equal(deep(ctx), "deep");
});
