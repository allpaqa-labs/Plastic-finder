import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { HELP } from "../src/cli/help.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../src/cli/settings.ts";
import type { ScanReport } from "../src/contracts.ts";
import { LANGS, many, maybe, reportLang, rt, setDisplayLang, t, toLang, writingIn } from "../src/i18n/index.ts";
import { COUNTS, TEXTS } from "../src/i18n/keys.ts";
import { renderJson, renderMarkdown } from "../src/report/index.ts";

afterEach(() => setDisplayLang("en"));

test("i18nキーは重複せず、制御文字を含まない", () => {
  assert.deepEqual(Object.keys(LANGS), ["en"]);
  assert.equal(new Set(TEXTS).size, TEXTS.length);
  assert.equal(new Set(COUNTS).size, COUNTS.length);
  for (const key of TEXTS) assert.doesNotMatch(key, /[\x00-\x1f\x7f]/, key);
  for (const noun of COUNTS) assert.doesNotMatch(noun, /[\x00-\x1f\x7f]/, noun);
  assert.match(HELP.en, /^Usage:/);
  assert.doesNotMatch(HELP.en, /--lang|--report-lang/);
  assert.match(HELP.en, /effort \(low, high, or max\)/);
  assert.match(HELP.en, /\broles\b/);
  assert.doesNotMatch(HELP.en, /effort \(low, medium, high\)/);
});

test("i18nキーの展開と複数形が正しく動き、値の中の番号は置き換えない", async () => {
  assert.equal(t("{0} to verify (limit {1})", many(1, "candidate"), "$1"), "1 candidate to verify (limit $1)");
  assert.equal(t("{0} to verify (limit {1})", many(2, "candidate"), "$1"), "2 candidates to verify (limit $1)");
  assert.equal(t("Error: {0}", "{0} {1}"), "Error: {0} {1}");
  assert.equal(maybe("None."), "None.");
  assert.equal(maybe("unknown-custom-value"), "unknown-custom-value");
  assert.equal(toLang("ja"), "en");
  assert.equal(toLang("fr"), "en");
  await writingIn("en", async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    assert.deepEqual([rt("None."), t("None."), reportLang()], ["None.", "None.", "en"]);
  });
});

test("設定は保存した内容で読め、古い言語キーや壊れたJSONも安全に扱う", () => {
  const home = mkdtempSync(join(tmpdir(), "plastic-i18n-"));
  try {
    assert.deepEqual(loadSettings(home), DEFAULT_SETTINGS);
    const custom = { allowInternet: true, animations: false, mouse: false, scrollSpeed: 7, shortcutHints: false, scanMode: "quick" as const };
    saveSettings(home, custom);
    assert.deepEqual(loadSettings(home), custom);
    const file = join(home, "settings.json");
    // Legacy scanMode values ("focus" / "full") remain loadable as "quick" / "deep"
    writeFileSync(file, '{"scanMode":"focus"}');
    assert.equal(loadSettings(home).scanMode, "quick");
    writeFileSync(file, '{"scanMode":"full"}');
    assert.equal(loadSettings(home).scanMode, "deep");
    // Legacy language keys and partial objects are filled in with defaults
    writeFileSync(file, '{"allowInternet":true,"displayLanguage":"ja","reportLanguage":"ja"}');
    assert.deepEqual(loadSettings(home), { ...DEFAULT_SETTINGS, allowInternet: true });
    // Out-of-range scrollSpeed values are clamped to 1..10
    writeFileSync(file, '{"scrollSpeed":99}');
    assert.equal(loadSettings(home).scrollSpeed, 10);
    writeFileSync(file, '{"scrollSpeed":-2}');
    assert.equal(loadSettings(home).scrollSpeed, 1);
    for (const bad of ["{", "null", "[]", "3", '{"allowInternet":"yes","animations":1,"mouse":"no","scrollSpeed":"fast","shortcutHints":0}', '{"__proto__":{"allowInternet":true}}']) {
      writeFileSync(file, bad);
      assert.deepEqual(loadSettings(home), DEFAULT_SETTINGS, bad);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("報告書の見出しは英語で出力され、古い記録の言語値も安全に扱う", () => {
  const report: ScanReport = {
    runId: "r", target: "/t", startedAt: "s", finishedAt: "f", complete: true, summary: "Summary text", overview: "", plan: null, units: [], findings: [], coverage: [],
    excluded: [], setup: { languages: [], ready: true, notes: [] }, cost: { limitUsd: 1, spentUsd: 0 }, models: [],
  };
  const old = renderMarkdown(report);
  assert.match(old, /Scan report[^]*does not mean there are no bugs[^]*Summary text/);
  assert.equal(renderMarkdown({ ...report, language: "en" }), old);
  assert.equal(renderMarkdown({ ...report, language: "ja" as "en" }), old);
  assert.equal(renderMarkdown({ ...report, language: "xx" as "en" }), old);
  assert.equal(JSON.parse(renderJson({ ...report, language: "en" })).language, "en");
});
