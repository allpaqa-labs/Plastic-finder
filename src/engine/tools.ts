import { z } from "zod";
import type { ToolCall, ToolSpec } from "../model/types.ts";

export interface ToolContext {
  agentId: string;
  signal: AbortSignal;
  /** Total output budget shared across all tool calls in a single turn. Undefined means unlimited. */
  output?: OutputAllowance;
  /** Register a side effect to run only after the tool result is delivered (a subsequent model reply arrives). */
  onSeen?: (commit: () => void) => void;
}

export interface OutputAllowance {
  readonly totalBytes: number;
  leftBytes: number;
}

export interface Tool {
  spec: ToolSpec;
  /** Tool that terminates the agent upon success. */
  finishes: boolean;
  /** Defer termination once if sibling tools in the same turn failed, so the model sees those failures. */
  heedsFailures: boolean;
  /** Tool that only waits on other agents or the user (excluded from pause-gate busy tracking). */
  waits: boolean;
  run(rawArguments: string, context: ToolContext): Promise<ToolResult>;
}

export interface ToolResult {
  ok: boolean;
  content: string;
}

/** Failure reported back to the model so it can retry, distinct from unexpected engine bugs. */
export class ToolFailure extends Error {
  override name = "ToolFailure";
}

export const MAX_OUTPUT_CHARS = 30_000;

export function defineTool<S extends z.ZodObject>(definition: {
  name: string;
  description: string;
  input: S;
  finishes?: boolean;
  heedsFailures?: boolean;
  /** Null means no timeout (used only for waiting tools). */
  timeoutMs?: number | null;
  execute: (input: z.output<S>, context: ToolContext) => Promise<string> | string;
}): Tool {
  const { $schema: _, ...parameters } = z.toJSONSchema(definition.input, { io: "input" });
  const timeoutMs = definition.timeoutMs === undefined ? 120_000 : definition.timeoutMs;
  return {
    spec: { name: definition.name, description: definition.description, parameters },
    finishes: definition.finishes ?? false,
    heedsFailures: definition.heedsFailures ?? false,
    waits: timeoutMs === null,
    async run(rawArguments, context) {
      let json: unknown;
      try {
        json = JSON.parse(rawArguments || "{}");
      } catch {
        return { ok: false, content: "引数が正しいJSONではありません。JSONを直して呼び直してください。" };
      }
      const input = definition.input.safeParse(json);
      if (!input.success) {
        return { ok: false, content: `引数が正しくありません。\n${z.prettifyError(input.error)}` };
      }
      // Use setTimeout instead of AbortSignal.timeout because the latter does not ref the event loop and may let Node exit while a tool is hung.
      const timeout = new AbortController();
      const timer = timeoutMs === null ? undefined : setTimeout(() => timeout.abort(), timeoutMs);
      const signal = AbortSignal.any([context.signal, timeout.signal]);
      try {
        const content = await abortable(
          Promise.resolve().then(() => definition.execute(input.data, { ...context, signal })),
          signal,
        );
        return { ok: true, content: truncate(content) };
      } catch (error) {
        context.signal.throwIfAborted();
        if (timeout.signal.aborted) return { ok: false, content: `時間切れです (${timeoutMs}ms)。` };
        if (error instanceof ToolFailure) return { ok: false, content: truncate(error.message) };
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function runToolCall(tools: ReadonlyMap<string, Tool>, call: ToolCall, context: ToolContext) {
  const tool = tools.get(call.name);
  if (!tool) {
    return { ok: false, content: `「${call.name}」というツールはありません。使えるもの: ${[...tools.keys()].join(", ")}` };
  }
  return tool.run(call.arguments, context);
}

export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([work, promise]).finally(() => signal.removeEventListener("abort", onAbort));
}

function truncate(text: string): string {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  const half = MAX_OUTPUT_CHARS / 2;
  // Drop lone surrogates at cut boundaries so truncated output stays valid UTF-16.
  const head = text.slice(0, half).replace(/[\ud800-\udbff]$/, "");
  const tail = text.slice(-half).replace(/^[\udc00-\udfff]/, "");
  return `${head}\n…(${text.length - MAX_OUTPUT_CHARS}文字を省略)…\n${tail}`;
}
