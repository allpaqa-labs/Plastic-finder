import type { ModelClient, ModelRequest, ModelResponse, StopReason, ToolCall, Usage } from "./types.ts";

export interface ScriptedReply {
  text?: string;
  calls?: Array<{ name: string; input: unknown } | { name: string; raw: string }>;
  stop?: StopReason;
  costUsd?: number;
  delayMs?: number;
  /** Output tokens including reasoning; defaults to a value derived from reply length. */
  outputTokens?: number;
}

export interface ScriptedPrices {
  /** Actual cost charged. */
  cost(usage: Usage): number;
  /** Worst-case maximum cost. */
  max(inputTokens: number, outputTokens: number): number;
}

/** English/code averages ~0.3 tokens/char and Japanese ~0.2 tokens/byte; use 3.5 bytes/token overall. */
const BYTES_PER_TOKEN = 3.5;

/** Mock model returning scripted replies for testing the engine without API costs. */
export class ScriptedModel implements ModelClient {
  readonly requests: ModelRequest[] = [];
  readonly #script: (request: ModelRequest) => ScriptedReply | Promise<ScriptedReply>;
  readonly #maxCost: number;
  readonly #prices: ScriptedPrices | undefined;
  /** Previous token count per conversation so follow-up turns simulate prompt caching. */
  readonly #cached = new Map<string, number>();
  #nextId = 0;

  constructor(
    script: (request: ModelRequest) => ScriptedReply | Promise<ScriptedReply>,
    options: { maxCostUsd?: number; prices?: ScriptedPrices } = {},
  ) {
    this.#script = script;
    this.#maxCost = options.maxCostUsd ?? 0.01;
    this.#prices = options.prices;
  }

  maxCostUsd(inputTokens: number, outputTokens: number): number {
    return this.#prices?.max(inputTokens, outputTokens) ?? this.#maxCost;
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    request.signal.throwIfAborted();
    this.requests.push({ ...request, messages: structuredClone(request.messages) as ModelRequest["messages"] });
    const reply = await this.#script(request);
    if (reply.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, reply.delayMs);
        request.signal.addEventListener("abort", () => (clearTimeout(timer), reject(request.signal.reason)), {
          once: true,
        });
      });
    }
    const toolCalls: ToolCall[] = (reply.calls ?? []).map((c) => ({
      id: `call_${this.#nextId++}`,
      name: c.name,
      arguments: "raw" in c ? c.raw : JSON.stringify(c.input),
    }));
    const tokens = (value: unknown) => Math.ceil(Buffer.byteLength(JSON.stringify(value)) / BYTES_PER_TOKEN);
    const prompt = tokens(request.messages) + tokens(request.tools);
    const conversation = JSON.stringify(request.messages.slice(0, 2));
    const cacheHitTokens = Math.min(prompt, this.#cached.get(conversation) ?? 0);
    const outputTokens = Math.min(request.maxTokens, reply.outputTokens ?? tokens(toolCalls) + tokens(reply.text ?? ""));
    this.#cached.set(conversation, prompt);
    const usage: Usage = { cacheHitTokens, cacheMissTokens: prompt - cacheHitTokens, outputTokens };
    return {
      message: { role: "assistant", content: reply.text ?? "", reasoning: "x".repeat(Math.max(1, Math.floor((reply.outputTokens ?? 0) * BYTES_PER_TOKEN))), toolCalls },
      stop: reply.stop ?? "complete",
      usage,
      costUsd: reply.costUsd ?? this.#prices?.cost(usage) ?? 0.001,
      model: "scripted",
    };
  }
}
