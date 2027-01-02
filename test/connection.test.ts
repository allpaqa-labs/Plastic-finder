// API key and endpoint resolution: provider-scoped keys, openai-compatible base URLs, and merged settings.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { choose, loadConfig, parseJsonc, resolveConnection } from "../src/cli/connection.ts";
import { type CliContext, type CliOptions, UsageError } from "../src/cli/context.ts";
import { Credentials } from "../src/cli/credentials.ts";
import { AiSdkClient } from "../src/model/ai-sdk.ts";

const DEEPSEEK = "sk-deepseek-test-12345";
const OPENAI = "sk-openai-test-12345";
const ANTHROPIC = "sk-anthropic-test-12345";
const GEMINI = "sk-gemini-test-12345";
const SAVED = "sk-saved-origin-12345";
const COMPAT = "sk-compatible-test-12345";

function withDir(use: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pf-conn-"));
  try {
    use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeContext(dir: string, env: Record<string, string | undefined>, options: CliOptions = {}): CliContext {
  return {
    deps: { projectRoot: dir, cwd: dir, env } as CliContext["deps"],
    options,
    credentials: new Credentials({ XDG_DATA_HOME: dir, HOME: dir, ...env }),
    home: dir,
    dbPath: join(dir, "plastic.db"),
    redact: (v) => v,
    say: () => {},
    note: () => {},
  };
}

function saveCredentials(dir: string, value: unknown) {
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, "plastic-finder"), { recursive: true });
  writeFileSync(join(dir, "plastic-finder", "credentials.json"), JSON.stringify(value));
}

test("公式ホストには、そのプロバイダーのキーだけを送り、DEEPSEEK_API_KEY は送らない", () => {
  withDir((dir) => {
    const creds = new Credentials({ XDG_DATA_HOME: dir, HOME: dir, DEEPSEEK_API_KEY: DEEPSEEK, OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC, GEMINI_API_KEY: GEMINI });
    assert.equal(creds.keyFor(new URL("https://api.deepseek.com")), DEEPSEEK);
    assert.equal(creds.keyFor(new URL("https://api.openai.com/v1")), OPENAI);
    assert.equal(creds.keyFor(new URL("https://api.anthropic.com/v1")), ANTHROPIC);
    assert.equal(creds.keyFor(new URL("https://generativelanguage.googleapis.com/v1beta")), GEMINI);

    const onlyDeepSeek = new Credentials({ XDG_DATA_HOME: dir, HOME: dir, DEEPSEEK_API_KEY: DEEPSEEK });
    assert.equal(onlyDeepSeek.keyFor(new URL("https://api.openai.com/v1")), "");
    assert.equal(onlyDeepSeek.keyFor(new URL("https://api.anthropic.com/v1")), "");
    assert.equal(onlyDeepSeek.keyFor(new URL("https://generativelanguage.googleapis.com/v1beta")), "");
    assert.equal(onlyDeepSeek.keyFor(new URL("https://router.example/v1")), "");
    assert.equal(onlyDeepSeek.keyFor(new URL("https://api.deepseek.com.example/v1")), "");
  });
});

test("DEEPSEEK_API_KEY があっても credentials.json を読み、保存した接続先と他オリジンのキーを使う", () => {
  withDir((dir) => {
    saveCredentials(dir, {
      provider: "openai",
      keys: { "https://api.openai.com": SAVED, "https://api.deepseek.com": SAVED },
    });
    const ctx = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK }, { prices: "cacheHit=0.1,cacheMiss=1,output=2" });
    assert.equal(ctx.credentials.provider, "openai");
    const conn = resolveConnection(ctx);
    assert.equal(conn.destination.hostname, "api.openai.com");
    assert.equal(conn.model.apiKey, SAVED);
    assert.equal(conn.model.provider, "openai");
  });
});

test("--provider openai は OPENAI_API_KEY か保存キーを要求し、DeepSeek のキーでは始めない", () => {
  withDir((dir) => {
    const missing = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK }, { provider: "openai", prices: "cacheHit=0.1,cacheMiss=1,output=2" });
    assert.throws(() => resolveConnection(missing), (err: unknown) => err instanceof UsageError && /OPENAI_API_KEY/.test(err.message));

    const ok = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, OPENAI_API_KEY: OPENAI }, { provider: "openai", model: "gpt-6.2-sol" });
    const conn = resolveConnection(ok);
    assert.equal(conn.model.apiKey, OPENAI);
    assert.equal(conn.destination.hostname, "api.openai.com");
  });
});

test("保存キーは、同じ接続先の環境変数より優先する", () => {
  withDir((dir) => {
    saveCredentials(dir, { provider: "deepseek", keys: { "https://api.deepseek.com": SAVED } });
    const creds = new Credentials({ XDG_DATA_HOME: dir, HOME: dir, DEEPSEEK_API_KEY: DEEPSEEK });
    assert.equal(creds.keyFor(new URL("https://api.deepseek.com")), SAVED);
    assert.equal(creds.envNameFor(new URL("https://api.deepseek.com")), "");
  });
});

test("openai-compatible は base URL がなければ拒否し、--provider 指定でも設定ファイルの baseUrl を残す", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ provider: "openai-compatible" }));
    const missing = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK });
    assert.throws(() => resolveConnection(missing), /openai-compatible requires a base URL/);

    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({ provider: "openai-compatible", baseUrl: "https://router.example/v1", model: "cfg-model", prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 } }),
    );
    const missingKey = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK }, { provider: "openai-compatible" });
    assert.throws(() => resolveConnection(missingKey), /No API key is saved for router\.example/);

    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({ provider: "openai-compatible", baseUrl: "https://router.example/v1", model: "cfg-model", prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 }, env: ["ACME_API_KEY", "ACME_API_KEY_BACKUP"] }),
    );
    const merged = makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, ACME_API_KEY_BACKUP: COMPAT }, { provider: "openai-compatible" });
    const chosen = choose(merged);
    assert.equal(chosen.baseUrl, "https://router.example/v1");
    assert.equal(chosen.modelName, "cfg-model");
    const conn = resolveConnection(merged);
    assert.equal(conn.destination.host, "router.example");
    assert.equal(conn.model.apiKey, COMPAT);
    assert.equal(conn.model.baseUrl, "https://router.example/v1");
  });
});

test("設定ファイルの named provider は、公式の接続先を使う", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ provider: "openai", model: "gpt-6.2-sol", prices: { cacheHit: 0.1, cacheMiss: 2, output: 10 } }));
    const conn = resolveConnection(makeContext(dir, { OPENAI_API_KEY: OPENAI }));
    assert.equal(conn.destination.hostname, "api.openai.com");
    assert.equal(conn.model.apiKey, OPENAI);
    assert.equal(conn.model.baseUrl, "https://api.openai.com/v1");
  });
});

test("role の別公式ホストには、メインの DeepSeek キーを流用しない", () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: { hunter: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-5.4-mini", prices: { cacheHit: 0.075, cacheMiss: 0.75, output: 4.5 } } },
      }),
    );
    assert.throws(
      () => resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK })),
      (err: unknown) => err instanceof UsageError && /roles\.hunter/.test(err.message) && /api\.openai\.com/.test(err.message),
    );
    const conn = resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, OPENAI_API_KEY: OPENAI }));
    assert.equal(conn.model.apiKey, DEEPSEEK);
    assert.equal(conn.roleModels?.hunter?.apiKey, OPENAI);
  });
});

test("カスタム接続先は設定の env と保存キーを使い、平文の apiKey は拒否する", () => {
  withDir((dir) => {
    saveCredentials(dir, { keys: { "https://router.example": SAVED } });
    const creds = new Credentials({ XDG_DATA_HOME: dir, HOME: dir, DEEPSEEK_API_KEY: DEEPSEEK, ACME_API_KEY: COMPAT });
    assert.equal(creds.keyFor(new URL("https://router.example/v1"), { envNames: ["ACME_API_KEY"] }), SAVED);
    assert.equal(creds.keyFor(new URL("https://router.example/v1")), SAVED);
    assert.equal(creds.keyFor(new URL("http://127.0.0.1:8080")), "");
    assert.equal(creds.keyFor(new URL("https://api.deepseek.com")), DEEPSEEK);

    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ baseUrl: "https://router.example/v1", model: "m", prices: { cacheHit: 1, cacheMiss: 1, output: 1 }, apiKey: "{env:ACME_API_KEY}" }));
    const fromRef = resolveConnection(makeContext(dir, { ACME_API_KEY: COMPAT }));
    assert.equal(fromRef.model.apiKey, SAVED);

    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ baseUrl: "https://router.example/v1", model: "m", prices: { cacheHit: 1, cacheMiss: 1, output: 1 }, apiKey: COMPAT }));
    assert.throws(() => resolveConnection(makeContext(dir, {})), /apiKey must be an environment reference/);
  });
});

test("組み込みプロバイダーの base URL だけを変えても、そのプロバイダーのキーを使う", () => {
  withDir((dir) => {
    const conn = resolveConnection(makeContext(dir, { OPENAI_API_KEY: OPENAI, DEEPSEEK_API_KEY: DEEPSEEK }, { provider: "openai", "base-url": "https://llm-proxy.example/v1", prices: "cacheHit=0.1,cacheMiss=1,output=2" }));
    assert.equal(conn.model.apiKey, OPENAI);
    assert.equal(conn.destination.host, "llm-proxy.example");
  });
});

test("role のカスタム接続先は、その role の env を使う", () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: { hunter: { baseUrl: "https://hunter.example/v1", model: "hunter-model", prices: { cacheHit: 0.1, cacheMiss: 1, output: 2 }, env: ["HUNTER_API_KEY"] } },
      }),
    );
    assert.throws(() => resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK })), /HUNTER_API_KEY/);
    const conn = resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, HUNTER_API_KEY: COMPAT }));
    assert.equal(conn.roleModels?.hunter?.apiKey, COMPAT);
  });
});

test("設定はグローバルよりプロジェクトが優先され、JSONC と provider/model を読める", () => {
  withDir((dir) => {
    const configHome = join(dir, "xdg-config");
    mkdirSync(join(configHome, "plastic-finder"), { recursive: true });
    writeFileSync(join(configHome, "plastic-finder", "plastic.config.json"), JSON.stringify({ model: "deepseek/deepseek-flash", stream: false }));
    mkdirSync(join(dir, "repo", "pkg"), { recursive: true });
    writeFileSync(join(dir, "repo", "plastic.config.jsonc"), '{\n  // project override\n  "model": "openai/gpt-6.2-sol",\n  "prices": { "cacheHit": 0.1, "cacheMiss": 2, "output": 10 },\n}\n');
    const merged = loadConfig({ HOME: dir, XDG_CONFIG_HOME: configHome }, join(dir, "repo", "pkg"));
    assert.equal(merged.model, "openai/gpt-6.2-sol");
    assert.equal(merged.stream, false);
    assert.deepEqual(merged.prices, { cacheHit: 0.1, cacheMiss: 2, output: 10 });
    const conn = resolveConnection(makeContext(join(dir, "repo", "pkg"), { OPENAI_API_KEY: OPENAI, HOME: dir, XDG_CONFIG_HOME: configHome, XDG_DATA_HOME: dir }));
    assert.equal(conn.model.provider, "openai");
    assert.equal(conn.model.model, "gpt-6.2-sol");
  });
});

test("GOOGLE_API_KEY でも Gemini のキーとして使える", () => {
  withDir((dir) => {
    const creds = new Credentials({ XDG_DATA_HOME: dir, HOME: dir, GOOGLE_API_KEY: GEMINI });
    assert.equal(creds.keyFor(new URL("https://generativelanguage.googleapis.com/v1beta")), GEMINI);
  });
});

test("末尾のスラッシュだけが違う base URL は同じ接続先として比べる", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ baseUrl: "https://router.example/v1/", model: "m", prices: { cacheHit: 1, cacheMiss: 1, output: 1 }, env: ["ACME_API_KEY"] }));
    const conn = resolveConnection(makeContext(dir, { ACME_API_KEY: COMPAT }, { "base-url": "https://router.example/v1" }));
    assert.equal(conn.model.apiKey, COMPAT);
    assert.equal(conn.model.baseUrl, "https://router.example/v1");
  });
});

test("effort は設定キーとして受け付けず、読み込みエラーにする", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ model: "deepseek-flash", effort: "high" }));
    assert.throws(() => loadConfig({ HOME: dir, XDG_CONFIG_HOME: join(dir, "xdg") }, dir), (error: unknown) => error instanceof UsageError && /effort/.test(error.message));
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ roles: { hunter: { model: "deepseek-flash", effort: "low" } } }));
    assert.throws(() => loadConfig({ HOME: dir, XDG_CONFIG_HOME: join(dir, "xdg") }, dir), (error: unknown) => error instanceof UsageError && /effort/.test(error.message));
  });
});

test("料金のカンマ形式と runs/credentials.json は読まない", () => {
  withDir((dir) => {
    writeFileSync(join(dir, "plastic.config.json"), JSON.stringify({ provider: "openai", model: "gpt-6.2-sol", prices: "0.1,2,10" }));
    assert.throws(() => resolveConnection(makeContext(dir, { OPENAI_API_KEY: OPENAI })), /plastic\.config\.json/);
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ keys: { "https://api.openai.com": SAVED } }));
    const creds = new Credentials({ XDG_DATA_HOME: dir, HOME: dir });
    assert.equal(creds.keyFor(new URL("https://api.openai.com/v1")), "");
  });
});

test("openai-compatible の AiSdkClient は base URL なしでは作らない", () => {
  assert.throws(() => new AiSdkClient({ provider: "openai-compatible", apiKey: DEEPSEEK, model: "x" }), /base URL/);
  assert.throws(() => new AiSdkClient({ provider: "openai-compatible", apiKey: "", baseUrl: "https://router.example/v1" }), /plastic\.config\.json/);
});

test("parseJsonc は文字列内の ,} や ,] を壊さず、閉じていないブロックコメントを拒否する", () => {
  const parsed = parseJsonc('{\n  // trailing comma and string values\n  "headers": { "X-Obj": "a,}", "X-Arr": "b, ]", /* ok */ },\n}\n') as {
    headers: Record<string, string>;
  };
  assert.deepEqual(parsed.headers, { "X-Obj": "a,}", "X-Arr": "b, ]" });
  assert.throws(() => parseJsonc('{"a": 1} /* unterminated'), SyntaxError);
});

test("role で別の組み込みプロバイダーや provider/model を指定すると、その公式 URL・料金・キーを使う", () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "deepseek",
        model: "deepseek-flash",
        roles: {
          chief: { provider: "openai", model: "gpt-6.2-sol" },
          verifier: { model: "anthropic/claude-sonnet-5-6" },
        },
      }),
    );
    assert.throws(
      () => resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK })),
      (err: unknown) => err instanceof UsageError && /roles\.chief/.test(err.message) && /OPENAI_API_KEY/.test(err.message),
    );
    const conn = resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC }));
    assert.equal(conn.roleModels?.chief?.provider, "openai");
    assert.equal(conn.roleModels?.chief?.baseUrl, "https://api.openai.com/v1");
    assert.equal(conn.roleModels?.chief?.apiKey, OPENAI);
    assert.deepEqual(conn.roleModels?.chief?.prices, { cacheHit: 0.1, cacheMiss: 2, output: 10 });
    assert.equal(conn.roleModels?.verifier?.provider, "anthropic");
    assert.equal(conn.roleModels?.verifier?.model, "claude-sonnet-5-6");
    assert.equal(conn.roleModels?.verifier?.baseUrl, "https://api.anthropic.com/v1");
    assert.equal(conn.roleModels?.verifier?.apiKey, ANTHROPIC);

    // Main is OpenAI, role switches to DeepSeek without explicit baseUrl.
    writeFileSync(
      join(dir, "plastic.config.json"),
      JSON.stringify({
        provider: "openai",
        model: "gpt-6.2-sol",
        roles: { hunter: { provider: "deepseek", model: "deepseek-flash" } },
      }),
    );
    const reversed = resolveConnection(makeContext(dir, { DEEPSEEK_API_KEY: DEEPSEEK, OPENAI_API_KEY: OPENAI }));
    assert.equal(reversed.roleModels?.hunter?.provider, "deepseek");
    assert.equal(reversed.roleModels?.hunter?.baseUrl, undefined);
    assert.equal(reversed.roleModels?.hunter?.apiKey, DEEPSEEK);
  });
});
