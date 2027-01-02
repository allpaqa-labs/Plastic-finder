export interface ToolCall {
  id: string;
  name: string;
  /** Raw JSON string emitted by the model; may be malformed, so always validate before use. */
  arguments: string;
}

export type Message =
  /** `transient` marks a trailing message that is sent once and absent from later requests, so caches must end before it. */
  | { role: "system" | "user"; content: string; transient?: boolean }
  | { role: "assistant"; content: string; reasoning?: string; toolCalls: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

import type { Intensity } from "./intensity.ts";

export type { Intensity };

export interface ModelRequest {
  messages: readonly Message[];
  tools: readonly ToolSpec[];
  maxTokens: number;
  intensity: Intensity;
  signal: AbortSignal;
}

export interface Usage {
  cacheHitTokens: number;
  cacheMissTokens: number;
  outputTokens: number;
}

/** complete: normal finish / truncated: hit output limit / filtered: blocked by content filter */
export type StopReason = "complete" | "truncated" | "filtered";

export interface ModelResponse {
  message: Extract<Message, { role: "assistant" }>;
  stop: StopReason;
  usage: Usage;
  costUsd: number;
  /** Actual model ID returned by the provider (recorded because aliases can update over time). */
  model: string;
}

export interface ModelClient {
  complete(request: ModelRequest): Promise<ModelResponse>;
  /** Verify auth, model ID, and policy access at minimal cost before scanning or building VMs. Rejects only on permanent errors. */
  ping?(signal: AbortSignal): Promise<void>;
  /** Worst-case cost for the given input and output tokens, used for upfront budget reservation. */
  maxCostUsd(inputTokens: number, outputTokens: number): number;
  /** Combined context window (input + output tokens); defaults to 1M if omitted. */
  readonly contextTokens?: number | undefined;
}

export class ModelError extends Error {
  override name = "ModelError";
  readonly retryable: boolean;
  /** Whether the request may have been billed (e.g. disconnected after sending). */
  readonly mayBeBilled: boolean;
  /** Retry delay requested by the provider. */
  readonly retryAfterMs: number | undefined;
  constructor(
    message: string,
    options: { retryable: boolean; mayBeBilled: boolean; retryAfterMs?: number | undefined; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
    this.mayBeBilled = options.mayBeBilled;
    this.retryAfterMs = options.retryAfterMs;
  }
}
