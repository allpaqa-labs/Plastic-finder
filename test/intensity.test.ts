import assert from "node:assert/strict";
import { test } from "node:test";
import { SCAN_MODES } from "../src/agents/mode.ts";
import { INTENSITIES, VENDOR_INTENSITY, vendorValue } from "../src/model/intensity.ts";

test("組み込みプロバイダーは intensity ごとに別の値を使う", () => {
  assert.deepEqual(VENDOR_INTENSITY.deepseek, { light: "low", normal: "high", high: "high", deep: "max" });
  assert.deepEqual(VENDOR_INTENSITY.openai, { light: "low", normal: "high", high: "high", deep: "max" });
  assert.deepEqual(VENDOR_INTENSITY.anthropic, { light: "low", normal: "high", high: "high", deep: "max" });
  for (const intensity of INTENSITIES) {
    assert.equal(vendorValue("deepseek", "deepseek-flash", intensity), VENDOR_INTENSITY.deepseek[intensity]);
    assert.equal(vendorValue("openai", "gpt-6.2-sol", intensity), VENDOR_INTENSITY.openai[intensity]);
    assert.equal(vendorValue("anthropic", "claude-haiku-5-5", intensity), VENDOR_INTENSITY.anthropic[intensity]);
  }
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-neon", intensity)),
    ["low", "high", "high", "xhigh"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-hydrogen", intensity)),
    ["low", "high", "high", "xhigh"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-carbon", intensity)),
    ["low", "medium", "high", "high"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-3.8-flash", intensity)),
    ["low", "medium", "high", "high"],
  );
  assert.equal(vendorValue("google", "gemini-unknown", "deep"), "high");
  assert.equal(vendorValue("google", "gemini-4-carbon", "high"), "high");
});

test("chief は quick と standard で high、deep でそのモデルの上限を使う", () => {
  assert.equal(SCAN_MODES.quick.chiefIntensity, "high");
  assert.equal(SCAN_MODES.standard.chiefIntensity, "high");
  assert.equal(SCAN_MODES.deep.chiefIntensity, "deep");
  assert.equal(SCAN_MODES.deep.hunterIntensity(false), "deep");
  assert.equal(SCAN_MODES.deep.verifierIntensity(false), "deep");
  assert.equal(SCAN_MODES.quick.hunterIntensity(true), "light");
  assert.equal(SCAN_MODES.standard.hunterIntensity(false), "light");
  assert.equal(SCAN_MODES.standard.hunterIntensity(true), "normal");
});
