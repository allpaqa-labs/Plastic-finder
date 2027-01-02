import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { AiSdkClient, detectProvider, type ProviderKind } from "../src/model/ai-sdk.ts";
import type { Message, ModelRequest } from "../src/model/types.ts";

const KEY = "test-sdk-key-01234567";

async function serve(
  t: TestContext,
  provider: ProviderKind,
  model: string,
  handler: (req: IncomingMessage, res: ServerResponse, body: any) => void,
) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    res.setHeader("content-type", "application/json");
    handler(req, res, raw ? JSON.parse(raw) : undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return new AiSdkClient({
    provider,
    apiKey: KEY,
    model,
    baseUrl,
    stream: false,
    prices: { cacheHit: 0.1, cacheMiss: 2, output: 10 },
  });
}

const req = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  messages: [
    { role: "system", content: "You are a scanner." },
    { role: "user", content: "Check a.ts" },
  ],
  tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }],
  maxTokens: 1024,
  intensity: "high",
  signal: new AbortController().signal,
  ...extra,
});

test("openai-compatible は base URL が必須", () => {
  assert.throws(() => new AiSdkClient({ provider: "openai-compatible", apiKey: KEY }), /base URL/);
});

test("detectProvider: URLとモデル名からプロバイダーを判定する", () => {
  assert.equal(detectProvider("https://api.openai.com/v1"), "openai");
  assert.equal(detectProvider("https://api.anthropic.com/v1"), "anthropic");
  assert.equal(detectProvider("https://generativelanguage.googleapis.com/v1beta"), "google");
  assert.equal(detectProvider("https://api.deepseek.com"), "deepseek");
  assert.equal(detectProvider(undefined, "claude-sonnet-5-6"), "anthropic");
  assert.equal(detectProvider(undefined, "gemini-4-neon"), "google");
  assert.equal(detectProvider(undefined, "gpt-6.3-astra"), "openai");
  assert.equal(detectProvider("https://router.example/v1", "deepseek-v4.1-flash-eco-1214"), "deepseek");
});

test("OpenAI: Responses API でツール呼び出しとキャッシュ使用量を処理する", async (t) => {
  let seen: { url?: string; auth?: string; body?: any } = {};
  const client = await serve(t, "openai", "gpt-6.3-astra", (r, res, body) => {
    seen = { url: r.url, auth: r.headers.authorization, body };
    res.end(
      JSON.stringify({
        id: "resp_1",
        object: "response",
        created_at: 1735500000,
        status: "completed",
        model: "gpt-6.3-astra",
        output: [
          {
            id: "fc_1",
            type: "function_call",
            call_id: "call_1",
            name: "read_file",
            arguments: '{"path":"a.ts"}',
            status: "completed",
          },
        ],
        usage: {
          input_tokens: 1000,
          input_tokens_details: { cached_tokens: 400 },
          output_tokens: 120,
          output_tokens_details: { reasoning_tokens: 40 },
          total_tokens: 1120,
        },
      }),
    );
  });

  const res = await client.complete(req());
  assert.equal(seen.url, "/responses");
  assert.equal(seen.auth, `Bearer ${KEY}`);
  assert.equal(seen.body.model, "gpt-6.3-astra");
  assert.equal(res.stop, "complete");
  assert.equal(res.model, "gpt-6.3-astra");
  assert.deepEqual(res.message.toolCalls, [{ id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' }]);
  assert.deepEqual(res.usage, { cacheHitTokens: 400, cacheMissTokens: 600, outputTokens: 120 });
});

test("Anthropic: Messages API で思考・ツール呼び出し・キャッシュ使用量を処理する", async (t) => {
  let seen: { url?: string; key?: string | string[]; body?: any } = {};
  const client = await serve(t, "anthropic", "claude-sonnet-5-6", (r, res, body) => {
    seen = { url: r.url, key: r.headers["x-api-key"], body };
    res.end(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-6",
        stop_reason: "tool_use",
        stop_sequence: null,
        content: [
          { type: "thinking", thinking: "Inspect a.ts first", signature: "sig_abc" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
        ],
        usage: {
          input_tokens: 500,
          cache_read_input_tokens: 300,
          cache_creation_input_tokens: 0,
          output_tokens: 80,
        },
      }),
    );
  });

  const res = await client.complete(req());
  assert.equal(seen.url, "/messages");
  assert.equal(seen.key, KEY);
  assert.equal(seen.body.model, "claude-sonnet-5-6");
  assert.equal(res.stop, "complete");
  assert.equal(res.message.reasoning, "Inspect a.ts first");
  assert.deepEqual(res.message.toolCalls, [{ id: "toolu_1", name: "read_file", arguments: '{"path":"a.ts"}' }]);
  assert.deepEqual(res.usage, { cacheHitTokens: 300, cacheMissTokens: 500, outputTokens: 80 });
});

test("Anthropic: 1回だけ送る警告があるときは、その手前までをキャッシュする", async (t) => {
  const bodies: any[] = [];
  const client = await serve(t, "anthropic", "claude-sonnet-5-6", (_, res, body) => {
    bodies.push(body);
    res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "x", stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  const messages: Message[] = [
    ...req().messages,
    { role: "assistant", content: "", toolCalls: [{ id: "toolu_1", name: "read_file", arguments: '{"path":"a.ts"}' }] },
    { role: "tool", toolCallId: "toolu_1", content: "code" },
  ];
  await client.complete(req({ messages }));
  await client.complete(req({ messages: [...messages, { role: "user", content: "[NOTICE]", transient: true }, { role: "user", content: "[URGENT]", transient: true }] }));
  const marked = (body: any) => [body.cache_control !== undefined, ...body.messages.flatMap((m: any) => m.content.map((p: any) => [p.type, p.cache_control !== undefined]))];
  assert.deepEqual(marked(bodies[0]), [true, ["text", false], ["tool_use", false], ["tool_result", false]]);
  assert.deepEqual(marked(bodies[1]), [false, ["text", false], ["tool_use", false], ["tool_result", true], ["text", false], ["text", false]]);
});

test("各プロバイダーは抽象的な intensity を、そのモデルが受け付ける値へ写す", async (t) => {
  const cases: Array<{ provider: ProviderKind; model: string; read: (body: any) => unknown; expect: Record<string, string> }> = [
    { provider: "deepseek", model: "deepseek-flash", read: (body) => body.reasoning_effort, expect: { medium: "high", high: "high", max: "max" } },
    { provider: "openai", model: "gpt-6.3-astra", read: (body) => body.reasoning?.effort, expect: { medium: "medium", high: "high", max: "max" } },
    { provider: "anthropic", model: "claude-sonnet-5-6", read: (body) => body.output_config?.effort, expect: { medium: "medium", high: "high", max: "max" } },
    { provider: "google", model: "gemini-4-neon", read: (body) => body.generationConfig?.thinkingConfig?.thinkingLevel, expect: { medium: "medium", high: "high", max: "xhigh" } },
    { provider: "google", model: "gemini-4-carbon", read: (body) => body.generationConfig?.thinkingConfig?.thinkingLevel, expect: { medium: "medium", high: "high", max: "high" } },
  ];
  for (const c of cases) {
    for (const intensity of ["medium", "high", "max"] as const) {
      let seen: any;
      const client = await serve(t, c.provider, c.model, (_r, res, body) => {
        seen = body;
        res.end(c.provider === "openai"
          ? JSON.stringify({ id: "resp_1", object: "response", created_at: 1, status: "completed", model: c.model, output: [{ id: "msg", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } })
          : c.provider === "anthropic"
            ? JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: c.model, stop_reason: "end_turn", stop_sequence: null, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })
            : c.provider === "google"
              ? JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }, modelVersion: c.model })
              : JSON.stringify({ model: c.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
      await client.complete(req({ intensity, tools: [] }));
      const sent = String(c.read(seen)).toLowerCase();
      assert.equal(sent, c.expect[intensity], `${c.provider} ${c.model} ${intensity}`);
      assert.notEqual(sent, "low", `${c.provider} ${c.model} ${intensity}`);
    }
  }
});

test("openai-compatible は intensity を送らない", async (t) => {
  let seen: any;
  const client = await serve(t, "openai-compatible", "custom", (_r, res, body) => {
    seen = body;
    res.end(JSON.stringify({ id: "chat_1", object: "chat.completion", created: 1, model: "custom", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  await client.complete(req({ intensity: "max", tools: [] }));
  assert.equal(seen.reasoning_effort, undefined);
  assert.equal(seen.reasoning, undefined);
});

test("Gemini: ネイティブ API で思考・ツール呼び出し・キャッシュ使用量を処理する", async (t) => {
  let seen: { url?: string; key?: string | string[]; body?: any } = {};
  const client = await serve(t, "google", "gemini-4-neon", (r, res, body) => {
    seen = { url: r.url, key: r.headers["x-goog-api-key"], body };
    res.end(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "Check a.ts", thought: true },
                { functionCall: { name: "read_file", args: { path: "a.ts" } }, thoughtSignature: "sig_g1" },
              ],
            },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 250,
          candidatesTokenCount: 90,
          thoughtsTokenCount: 30,
          totalTokenCount: 1120,
        },
        modelVersion: "gemini-4-neon",
      }),
    );
  });

  const res = await client.complete(req());
  assert.match(seen.url ?? "", /\/models\/gemini-4-neon:generateContent/);
  assert.equal(seen.key, KEY);
  assert.equal(res.stop, "complete");
  assert.equal(res.message.reasoning, "Check a.ts");
  assert.equal(res.message.toolCalls.length, 1);
  assert.equal(res.message.toolCalls[0]!.name, "read_file");
  assert.equal(res.message.toolCalls[0]!.arguments, '{"path":"a.ts"}');
  assert.equal(res.usage.cacheHitTokens, 250);
  assert.equal(res.usage.cacheMissTokens, 750);
});
