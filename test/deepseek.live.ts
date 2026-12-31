// Connects to a real model (incurs a tiny charge). Run with `npm run test:live`.
// Endpoint and model follow plastic.config.json.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { type EngineEvent, runAgent } from "../src/engine/agent.ts";
import { Budget } from "../src/engine/budget.ts";
import { agentFinish } from "../src/engine/coordinator.ts";
import { defineTool } from "../src/engine/tools.ts";
import { fileURLToPath } from "node:url";
import { loadConfig, parsePrices } from "../src/cli/connection.ts";
import { DeepSeekClient } from "../src/model/deepseek.ts";

test("ツールを使う短いやり取りが完了する", { skip: !process.env.PLASTIC_LIVE }, async (t) => {
  const lookup = defineTool({
    name: "lookup",
    description: "名前に対応する合言葉を返す。",
    input: z.object({ name: z.string() }),
    execute: ({ name }) => `${name} の合言葉は「青い鯨 4827」です。`,
  });
  const { prices, ...config } = loadConfig(process.env, fileURLToPath(new URL("..", import.meta.url)));
  console.log(`接続先: ${config.baseUrl ?? "https://api.deepseek.com"} / モデル: ${config.model ?? "deepseek-flash"}`);
  const model = new DeepSeekClient({
    ...config,
    apiKey: process.env.DEEPSEEK_API_KEY ?? "",
    ...(prices !== undefined && { prices: parsePrices(prices) }),
  });
  // Log how responses actually arrive, in case the endpoint ignores stream settings.
  const realFetch = globalThis.fetch;
  t.after(() => void (globalThis.fetch = realFetch));
  const arrivals: Array<{ 形式: string | null; 分割数: number; 最初ms: number; 最後ms: number }> = [];
  globalThis.fetch = async (...args) => {
    const start = performance.now();
    const response = await realFetch(...args);
    const seen = { 形式: response.headers.get("content-type"), 分割数: 0, 最初ms: 0, 最後ms: 0 };
    arrivals.push(seen);
    const transform = (chunk: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) => {
      seen.最後ms = Math.round(performance.now() - start);
      if (seen.分割数++ === 0) seen.最初ms = seen.最後ms;
      controller.enqueue(chunk);
    };
    return new Response(response.body!.pipeThrough(new TransformStream({ transform })), response);
  };
  const events: EngineEvent[] = [];
  const outcome = await runAgent(
    {
      id: "live",
      role: "hunter",
      subject: "",
      budget: new Budget(0.05),
      system: "あなたは指示された作業をツールで行うエージェントです。",
      task: "lookup で「太郎」の合言葉を調べ、agent_finish でその合言葉を報告してください。",
      tools: [lookup, agentFinish],
      intensity: "medium",
      maxTokens: 8000,
      maxTurns: 6,
    },
    { model, onEvent: (e) => events.push(e) },
    AbortSignal.timeout(120_000),
  );
  console.log(outcome);
  console.log("応答の届き方:", arrivals);
  for (const e of events) {
    if (e.type === "model_replied") {
      const { model: name, usage, stop, message } = e.response;
      console.log({ model: name, stop, ...usage, 思考内容の文字数: message.reasoning?.length ?? 0 });
    }
  }
  assert.equal(outcome.status, "finished", outcome.report);
  assert.match(outcome.report, /4827/);
  assert.ok(events.some((e) => e.type === "tool_finished" && e.tool === "lookup" && e.ok));
});
