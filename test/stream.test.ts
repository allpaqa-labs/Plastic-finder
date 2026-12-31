import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { DeepSeekClient, type DeepSeekOptions } from "../src/model/deepseek.ts";
import { ModelError, type ModelRequest } from "../src/model/types.ts";

const KEY = "test-key";
const request = (signal = new AbortController().signal): ModelRequest => ({
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  maxTokens: 100,
  intensity: "normal",
  signal,
});

async function serve(t: TestContext, handler: (res: ServerResponse, body: any) => unknown, options: Partial<DeepSeekOptions> = {}) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (body.stream) res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    await handler(res, body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => (server.closeAllConnections(), server.close()));
  return new DeepSeekClient({ apiKey: KEY, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ...options });
}

const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (d: object, finish_reason: string | null = null) => event({ model: "m", choices: [{ index: 0, delta: d, finish_reason }], usage: null });
const USAGE = event({ model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 } });
const DONE = "data: [DONE]\n\n";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const failure = (check: (e: ModelError) => unknown) => (e: unknown) => {
  assert.ok(e instanceof ModelError, String(e));
  assert.ok(check(e), e.message);
  return true;
};

const FULL =
  ": 待機中\n\n" +
  delta({ role: "assistant", content: null, reasoning_content: "考" }) +
  delta({ reasoning_content: "え🐳" }) +
  delta({ content: "本文" }) +
  delta({ tool_calls: [{ index: 0, id: "c0", type: "function", function: { name: "read", arguments: "" } }] }) +
  delta({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }) +
  delta({ tool_calls: [{ index: 1, id: "c1", function: { name: "list", arguments: "{}" } }] }) +
  delta({ tool_calls: [{ index: 0, function: { arguments: '"鯨"}' } }] }) +
  delta({}, "tool_calls") +
  USAGE +
  DONE;

test("どこで分割されて届いても、同じ応答に組み立てる", async (t) => {
  let size = 0;
  let text = FULL;
  let seen: any;
  const client = await serve(t, async (res, body) => {
    seen = body;
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += size) {
      res.write(bytes.subarray(i, i + size));
      if (size < 50) await new Promise(setImmediate);
    }
    res.end();
  });
  for (const [bytes, wire] of [[1, FULL], [7, FULL], [100_000, FULL], [13, FULL.replaceAll("\n", "\r\n")], [100_000, FULL.replace(DONE, "")]] as const) {
    size = bytes;
    text = wire;
    const r = await client.complete(request());
    assert.deepEqual(r.message, {
      role: "assistant",
      content: "本文",
      reasoning: "考え🐳",
      toolCalls: [{ id: "c0", name: "read", arguments: '{"path":"鯨"}' }, { id: "c1", name: "list", arguments: "{}" }],
    });
    assert.deepEqual([r.stop, r.model, r.usage], ["complete", "m", { cacheHitTokens: 4, cacheMissTokens: 6, outputTokens: 5 }]);
  }
  assert.equal(seen.stream, true);
  assert.deepEqual(seen.stream_options, { include_usage: true });
});

test("複数ツールの断片的な呼び出しを正しく組み立てる", async (t) => {
  const call = (index: number, id: string | undefined, args: string) =>
    delta({ tool_calls: [{ index, ...(id && { id, type: "function" }), function: { ...(id && { name: "f" }), arguments: args } }] });
  const parts = call(0, "a", "{") + call(0, undefined, "}") + call(1, "b", "[]");
  const client = await serve(t, (res) => res.end(parts + delta({}, "tool_calls") + USAGE + DONE));
  const expected = [{ id: "a", name: "f", arguments: "{}" }, { id: "b", name: "f", arguments: "[]" }];
  assert.deepEqual((await client.complete(request())).message.toolCalls, expected);
});

test("最後まで届かなかった応答は、ツール呼び出しがあっても使わない", async (t) => {
  let send: (res: ServerResponse) => unknown = () => {};
  const client = await serve(t, (res) => send(res));
  const half = delta({ tool_calls: [{ index: 0, id: "c", function: { name: "f", arguments: "{}" } }] });
  const retry = failure((e) => e.retryable && e.mayBeBilled);
  send = (res) => res.end(half);
  await assert.rejects(client.complete(request()), retry);
  send = (res) => res.end(half + DONE);
  await assert.rejects(client.complete(request()), retry);
  send = (res) => res.write(half, () => res.destroy());
  await assert.rejects(client.complete(request()), retry);
  send = (res) => res.end(`${half}data: {壊れた\n\n`);
  await assert.rejects(client.complete(request()), failure((e) => e.retryable && /could not parse/i.test(e.message)));
  send = (res) => res.end(half + event({ error: { message: `混雑 ${KEY}` } }));
  await assert.rejects(client.complete(request()), failure((e) => e.retryable && /混雑/.test(e.message) && !e.message.includes(KEY)));
  send = (res) => res.end(half + delta({}, "insufficient_system_resource") + USAGE + DONE);
  await assert.rejects(client.complete(request()), retry);
});

test("DONEが届いて完了した後に接続が閉じても成功として扱う", async (t) => {
  const client = await serve(t, (res) => res.end(delta({ content: "ok" }, "stop") + USAGE + DONE));
  assert.equal((await client.complete(request())).message.content, "ok");
});

test("使用量が届かなければ、やり直さずに設定の変え方を伝える", async (t) => {
  const client = await serve(t, (res) => res.end(delta({ content: "ok" }, "stop") + DONE));
  await assert.rejects(client.complete(request()), failure((e) => !e.retryable && e.mayBeBilled && /"stream": false/.test(e.message)));
});

test("始まらない、途中で止まる、終わらない応答を、それぞれの制限で打ち切る", async (t) => {
  let send: (res: ServerResponse) => unknown = () => {};
  const at = (limits: DeepSeekOptions["limits"]) => serve(t, (res) => send(res), { limits: { firstMs: 5_000, idleMs: 5_000, totalMs: 5_000, ...limits } });
  const stopped = (pattern: RegExp) => failure((e) => e.retryable && e.mayBeBilled && pattern.test(e.message));
  const every = (text: string) => async (res: ServerResponse) => {
    while (!res.destroyed) {
      res.write(text);
      await sleep(10);
    }
  };

  send = (res) => res.flushHeaders();
  await assert.rejects((await at({ firstMs: 60 })).complete(request()), stopped(/did not start/));
  // Once content has started arriving, keepalive comments alone count as stalled
  send = (res) => (res.write(delta({ content: "a" })), every(": 待機中\n\n")(res));
  await assert.rejects((await at({ idleMs: 80 })).complete(request()), stopped(/stalled/));
  send = every(delta({ content: "a" }));
  await assert.rejects((await at({ totalMs: 120 })).complete(request()), stopped(/took too long/));

  // Queueing under load: keep waiting before the first chunk as long as keepalive comments arrive
  send = async (res) => {
    for (let i = 0; i < 12; i++) (res.write(": 待機中\n\n"), await sleep(20));
    res.end(FULL);
  };
  assert.equal((await (await at({ firstMs: 100 })).complete(request())).message.content, "本文");
});

test("受信中に中断すると、再試行の対象にせず、すぐに止まる", async (t) => {
  let closed = false;
  const client = await serve(t, (res) => (res.on("close", () => (closed = true)), res.write(delta({ content: "a" }))));
  const c = new AbortController();
  setTimeout(() => c.abort(new Error("停止")), 50);
  await assert.rejects(client.complete(request(c.signal)), /停止/);
  await sleep(50);
  assert.ok(closed);
});

test("stream: false では一括で受け取り、応答が遅くても始まりの制限をかけない", async (t) => {
  let seen: any;
  const client = await serve(
    t,
    async (res, body) => {
      seen = body;
      await sleep(30);
      res.end(JSON.stringify({ model: "m", choices: [{ finish_reason: "stop", message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    },
    { stream: false },
  );
  assert.equal((await client.complete(request())).message.content, "ok");
  assert.equal(seen.stream ?? false, false);
  assert.equal("stream_options" in seen, false);
});
