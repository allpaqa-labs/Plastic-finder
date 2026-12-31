import assert from "node:assert/strict";
import { test } from "node:test";
import { SCAN_MODES } from "../src/agents/mode.ts";
import { INTENSITIES, VENDOR_INTENSITY, vendorValue } from "../src/model/intensity.ts";

test("組み込みプロバイダーは intensity ごとに別の値を使う", () => {
  assert.deepEqual(VENDOR_INTENSITY.deepseek, { light: "high", normal: "high", high: "high", deep: "max" });
  assert.deepEqual(VENDOR_INTENSITY.openai, { light: "medium", normal: "high", high: "high", deep: "max" });
  assert.deepEqual(VENDOR_INTENSITY.anthropic, { light: "medium", normal: "high", high: "high", deep: "max" });
  for (const intensity of INTENSITIES) {
    assert.equal(vendorValue("deepseek", "deepseek-flash", intensity), VENDOR_INTENSITY.deepseek[intensity]);
    assert.equal(vendorValue("openai", "gpt-6.2-sol", intensity), VENDOR_INTENSITY.openai[intensity]);
    assert.equal(vendorValue("anthropic", "claude-haiku-5-5", intensity), VENDOR_INTENSITY.anthropic[intensity]);
  }
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-neon", intensity)),
    ["medium", "high", "high", "xhigh"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-hydrogen", intensity)),
    ["medium", "high", "high", "xhigh"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-4-carbon", intensity)),
    ["medium", "medium", "high", "high"],
  );
  assert.deepEqual(
    INTENSITIES.map((intensity) => vendorValue("google", "gemini-3.8-flash", intensity)),
    ["medium", "medium", "high", "high"],
  );
  assert.equal(vendorValue("google", "gemini-unknown", "deep"), "high");
  assert.equal(vendorValue("google", "gemini-4-carbon", "high"), "high");
  assert.equal(vendorValue("google", "gemini-unknown", "light"), "medium");
});

test("どの組み込みモデルにも low は送らない", () => {
  const models = [
    ["deepseek", "deepseek-flash"],
    ["deepseek", "deepseek-v4-pro"],
    ["openai", "gpt-6.3-astra"],
    ["openai", "gpt-6.2-sol"],
    ["openai", "gpt-6.1-terra"],
    ["anthropic", "claude-sonnet-5-6"],
    ["anthropic", "claude-opus-5-6"],
    ["anthropic", "claude-haiku-5-5"],
    ["google", "gemini-4-neon"],
    ["google", "gemini-4-carbon"],
    ["google", "gemini-4-hydrogen"],
    ["google", "gemini-3.8-flash"],
    ["google", "gemini-unknown"],
  ] as const;
  for (const [provider, model] of models) {
    for (const intensity of INTENSITIES) {
      assert.notEqual(vendorValue(provider, model, intensity), "low", `${provider} ${model} ${intensity}`);
    }
  }
});

test("chief はどのモードでも high を使う", () => {
  assert.equal(SCAN_MODES.quick.chiefIntensity, "high");
  assert.equal(SCAN_MODES.standard.chiefIntensity, "high");
  assert.equal(SCAN_MODES.deep.chiefIntensity, "high");
  assert.equal(SCAN_MODES.quick.workerCeiling, "normal");
  assert.equal(SCAN_MODES.deep.workerJudge, "deep");
});
