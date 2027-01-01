import assert from "node:assert/strict";
import { test } from "node:test";
import { lowerEffort, parseWorkerEffort, resolveWorkerEffort } from "../src/model/intensity.ts";

test("固定の選択は chief の指定を無視し、auto は指定か high を使う", () => {
  assert.equal(resolveWorkerEffort("medium", "max"), "medium");
  assert.equal(resolveWorkerEffort("high"), "high");
  assert.equal(resolveWorkerEffort("auto", "max"), "max");
  assert.equal(resolveWorkerEffort("auto"), "high");
});

test("打ち切り後は一段下げ、medium より下にはしない", () => {
  assert.equal(lowerEffort("max"), "high");
  assert.equal(lowerEffort("high"), "medium");
  assert.equal(lowerEffort("medium"), "medium");
});

test("effort は auto, medium, high, max だけを受け付ける", () => {
  assert.equal(parseWorkerEffort("AUTO"), "auto");
  assert.equal(parseWorkerEffort("max"), "max");
  assert.equal(parseWorkerEffort("low"), undefined);
  assert.equal(parseWorkerEffort("deep"), undefined);
});
