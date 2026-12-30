import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { costUsd, DeepSeekClient, isPeak } from "../src/model/deepseek.ts";
import { ModelError, type ModelRequest } from "../src/model/types.ts";

const KEY = "test-key";

/** Fake server matching the documented API format. Does not connect to DeepSeek. */
async function serve(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse, body: any) => void) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    handler(req, res, raw && JSON.parse(raw));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return new DeepSeekClient({ apiKey: KEY, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, stream: false });
}

const reply = (finish_reason: string, message: object = { content: "ok" }) =>
  JSON.stringify({
    model: "deepseek-flash",
    choices: [{ index: 0, finish_reason, message: { role: "assistant", ...message } }],
    usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 600, prompt_cache_miss_tokens: 400 },
  });

const request = (extra: Partial<ModelRequest> = {}): ModelRequest => ({
  messages: [{ role: "user", content: "hi" }],
  tools: [{ name: "echo", description: "d", parameters: { type: "object" } }],
  maxTokens: 100,
  effort: "high",
  signal: new AbortController().signal,
  ...extra,
});

test("要求と応答の形式を変換し、思考内容を返送する", async (t) => {
  let seen: any;
  let auth: string | undefined;
  const client = await serve(t, (req, res, body) => {
    seen = body;
    auth = `${req.url} ${req.headers.authorization}`;
    res.end(
      reply("tool_calls", {
        content: null,
        reasoning_content: "考え",
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: "{}" } }],
      }),
    );
  });
  const r = await client.complete(
    request({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "", reasoning: "前の考え", toolCalls: [{ id: "c0", name: "echo", arguments: "{}" }] },
        { role: "tool", toolCallId: "c0", content: "結果" },
      ],
    }),
  );
  assert.equal(auth, `/chat/completions Bearer ${KEY}`);
  assert.equal(seen.model, "deepseek-flash");
  assert.deepEqual(seen.thinking, { type: "enabled" });
  assert.equal(seen.tool_choice === undefined || seen.tool_choice === "auto", true); // Forcing tool_choice in thinking mode returns 400.
  assert.equal(seen.tools[0].type, "function");
  assert.equal(seen.messages[1].reasoning_content, "前の考え");
  assert.equal(seen.messages[1].tool_calls[0].function.name, "echo");
  assert.equal(seen.messages[2].tool_call_id, "c0");
  assert.equal(r.message.reasoning, "考え");
  assert.deepEqual(r.message.toolCalls, [{ id: "c1", name: "echo", arguments: "{}" }]);
  assert.deepEqual(r.usage, { cacheHitTokens: 600, cacheMissTokens: 400, outputTokens: 100 });
});

test("待機中の空行を読み飛ばす", async (t) => {
  const client = await serve(t, (_req, res) => {
    res.write("\n\n");
    setTimeout(() => res.end(`\n${reply("stop")}`), 20);
  });
  assert.equal((await client.complete(request())).message.content, "ok");
});

test("停止理由を区別する", async (t) => {
  let reason = "";
  const client = await serve(t, (_req, res) => void res.end(reply(reason)));
  for (const [wire, expected] of [["stop", "complete"], ["length", "truncated"], ["content_filter", "filtered"]] as const) {
    reason = wire;
    assert.equal((await client.complete(request())).stop, expected);
  }
  reason = "insufficient_system_resource";
  await assert.rejects(client.complete(request()), (e: ModelError) => e.retryable && e.mayBeBilled);
});

test("HTTPエラーを再試行できるものとできないものに分け、キーを漏らさない", async (t) => {
  let status = 0;
  const client = await serve(t, (req, res) => {
    res.statusCode = status;
    res.end(`${"x".repeat(495)}${KEY} ${req.headers.authorization}`);
  });
  for (const [code, retryable] of [[400, false], [401, false], [402, false], [422, false], [429, true], [500, true], [503, true]] as const) {
    status = code;
    await assert.rejects(client.complete(request()), (e: ModelError) => {
      assert.equal(e.retryable, retryable, String(code));
      assert.equal(e.mayBeBilled, false);
      assert.ok(e.message.includes(String(code)) && !e.message.includes(KEY.slice(0, 4)));
      return true;
    });
  }
});

test("切断は課金の可能性ありとし、中断はそのまま伝える", async (t) => {
  let hang = false;
  const client = await serve(t, (req) => void (hang || req.socket.destroy()));
  await assert.rejects(client.complete(request()), (e: ModelError) => e.retryable && e.mayBeBilled);
  hang = true;
  const c = new AbortController();
  setTimeout(() => c.abort(new Error("停止")), 20);
  await assert.rejects(client.complete(request({ signal: c.signal })), /停止/);
});

test("転送先にキーを送らない", async (t) => {
  let hits = 0;
  const client = await serve(t, (_req, res) => {
    hits++;
    res.writeHead(307, { location: "/elsewhere" }).end();
  });
  await assert.rejects(client.complete(request()), ModelError);
  assert.equal(hits, 1);
});

test("料金と混雑時間帯", () => {
  const usage = { cacheHitTokens: 1_000_000, cacheMissTokens: 1_000_000, outputTokens: 1_000_000 };
  assert.ok(Math.abs(costUsd(usage, false) - 0.753) < 1e-9);
  assert.ok(Math.abs(costUsd(usage, true) - 1.506) < 1e-9);
  const at = (s: string) => isPeak(new Date(s));
  assert.deepEqual(
    [at("2026-12-28T01:00:00Z"), at("2026-12-28T04:00:00Z"), at("2026-12-28T09:59:00Z"), at("2026-12-27T02:00:00Z")],
    [true, false, true, false], // Dec 28 is Monday, Dec 27 is Sunday.
  );
});

test("キーがなければ、設定方法を示して止まる", () => {
  assert.throws(() => new DeepSeekClient({ apiKey: "" }), /DEEPSEEK_API_KEY/);
});

test("接続できなければ課金なしとし、Retry-After と料金の指定に従う", async (t) => {
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const { port } = closed.address() as AddressInfo;
  await new Promise((r) => closed.close(r));
  const refused = new DeepSeekClient({ apiKey: KEY, baseUrl: `http://127.0.0.1:${port}` });
  await assert.rejects(refused.complete(request()), (e: ModelError) => e.retryable && !e.mayBeBilled);

  const busy = await serve(t, (_req, res) => void res.writeHead(429, { "retry-after": "7" }).end());
  await assert.rejects(busy.complete(request()), (e: ModelError) => e.retryAfterMs === 7000);

  const priced = new DeepSeekClient({ apiKey: KEY, prices: { cacheHit: 1, cacheMiss: 2, output: 10 } });
  assert.equal(priced.maxCostUsd(1_000_000, 1_000_000), 12);
});

test("別の接続先: 思考の強さを固定し、cached_tokens だけの使用量も読む", async (t) => {
  let seen: any;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    seen = { path: req.url, ...JSON.parse(raw) };
    res.end(reply("stop").replace(/"usage":.*$/, '"usage":{"prompt_tokens":10,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":4}}}'));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const r = await new DeepSeekClient({ apiKey: KEY, baseUrl, model: "m", effort: "high", stream: false }).complete(request({ effort: "low" }));
  assert.deepEqual([seen.path, seen.model, seen.reasoning_effort], ["/v1/chat/completions", "m", "high"]);
  assert.deepEqual(r.usage, { cacheHitTokens: 4, cacheMissTokens: 6, outputTokens: 1 });
});

test("中継サーバーの時間切れは、課金の可能性ありとして再試行し、HTMLは題名だけを伝える", async (t) => {
  const client = await serve(t, (_req, res) => {
    res.statusCode = 524;
    res.end(`<!DOCTYPE html>\n<html><head><title>h.example | 524: A timeout occurred ${KEY}</title></head><body>本文</body></html>`);
  });
  await assert.rejects(client.complete(request()), (e: ModelError) => {
    assert.ok(e.retryable && e.mayBeBilled);
    assert.match(e.message, /HTTP 524\): h\.example \| 524: A timeout occurred \*\*\*$/);
    return true;
  });
});
