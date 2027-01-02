import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  APICallError,
  generateText,
  jsonSchema,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  RetryError,
  streamText,
  tool,
  type ToolSet,
} from "ai";
import { rt } from "../i18n/index.ts";
import {
  type Intensity,
  type Message,
  type ModelClient,
  ModelError,
  type ModelRequest,
  type ModelResponse,
  type StopReason,
  type ToolCall,
  type Usage,
} from "./types.ts";
import { vendorValue } from "./intensity.ts";

// https://api-docs.deepseek.com/quick_start/pricing (checked 2026-12-28). USD per million tokens.
const OFF_PEAK: Prices = { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 };
const PEAK_MULTIPLIER = 2;

/** USD per million tokens. */
export interface Prices {
  cacheHit: number;
  cacheMiss: number;
  output: number;
}

/** Supported AI providers. */
export type ProviderKind = "deepseek" | "openai" | "anthropic" | "google" | "openai-compatible";

export interface ModelPreset {
  readonly id: string;
  readonly label: string;
  /** USD per million tokens. Defaults to DeepSeek peak/off-peak pricing when omitted. */
  readonly prices?: Prices;
}

export interface ProviderMeta {
  readonly label: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly envKeys: readonly string[];
  readonly models: readonly ModelPreset[];
}

export const PROVIDERS: Readonly<Record<Exclude<ProviderKind, "openai-compatible">, ProviderMeta>> = {
  deepseek: {
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    defaultModel: "deepseek-flash",
    envKeys: ["DEEPSEEK_API_KEY"],
    models: [
      { id: "deepseek-flash", label: "DeepSeek V4.1 Flash" },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", prices: { cacheHit: 0.044, cacheMiss: 1.32, output: 3.96 } },
      { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", prices: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 } },
    ],
  },
  openai: {
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-6.3-astra",
    envKeys: ["OPENAI_API_KEY"],
    models: [
      { id: "gpt-6.3-astra", label: "GPT-6.3 Astra", prices: { cacheHit: 0.4, cacheMiss: 8, output: 40 } },
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", prices: { cacheHit: 0.1, cacheMiss: 2, output: 10 } },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", prices: { cacheHit: 0.05, cacheMiss: 1, output: 5 } },
    ],
  },
  anthropic: {
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-5-6",
    envKeys: ["ANTHROPIC_API_KEY"],
    models: [
      { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", prices: { cacheHit: 0.1, cacheMiss: 2, output: 10 } },
      { id: "claude-opus-5-6", label: "Claude Opus 5.6", prices: { cacheHit: 0.2, cacheMiss: 4, output: 20 } },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", prices: { cacheHit: 0.01, cacheMiss: 0.1, output: 0.5 } },
    ],
  },
  google: {
    label: "Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-4-neon",
    envKeys: ["GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
    models: [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", prices: { cacheHit: 0.15, cacheMiss: 3, output: 15 } },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", prices: { cacheHit: 0.2, cacheMiss: 4, output: 20 } },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", prices: { cacheHit: 0.075, cacheMiss: 1.5, output: 7.5 } },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", prices: { cacheHit: 0.075, cacheMiss: 0.75, output: 3.75 } },
    ],
  },
};

/** Infer provider from base URL or model name. */
export function detectProvider(baseUrl?: string, model?: string): ProviderKind {
  if (baseUrl) {
    const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
    if (host === "api.openai.com") return "openai";
    if (host === "api.anthropic.com") return "anthropic";
    if (host === "generativelanguage.googleapis.com") return "google";
    if (host === "api.deepseek.com") return "deepseek";
  }
  if (model) {
    const m = model.toLowerCase();
    if (m.startsWith("claude")) return "anthropic";
    if (m.startsWith("gemini")) return "google";
    if (/^(gpt-|o1|o3|o4|chatgpt-)/.test(m)) return "openai";
  }
  return "deepseek";
}

/** Weekdays 01:00-04:00 and 06:00-10:00 UTC. Ignores Chinese public holidays so estimates err on the higher side. */
export function isPeak(at: Date): boolean {
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day >= 1 && day <= 5 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

export function costUsd(usage: Usage, peak: boolean, prices: Prices = OFF_PEAK): number {
  const base =
    usage.cacheHitTokens * prices.cacheHit +
    usage.cacheMissTokens * prices.cacheMiss +
    usage.outputTokens * prices.output;
  return (base * (peak ? PEAK_MULTIPLIER : 1)) / 1_000_000;
}

export interface TimeLimits {
  /** Time until the first byte or event arrives. */
  firstMs: number;
  /** Max gap between meaningful chunks after streaming starts (keep-alive signals do not count). */
  idleMs: number;
  /** Overall timeout for the entire response. */
  totalMs: number;
}

/** Aborts a stalled response and records which limit was hit in `exceeded`. */
class Limits {
  readonly #limits: TimeLimits;
  readonly #controller = new AbortController();
  readonly #total: NodeJS.Timeout;
  #wait: NodeJS.Timeout | undefined;
  exceeded: string | undefined;
  #started = false;

  constructor(limits: TimeLimits) {
    this.#limits = limits;
    this.#total = this.#after(limits.totalMs, rt("Aborted because the response took too long"));
    this.#wait = this.#after(limits.firstMs, rt("Aborted because the response did not start"));
  }
  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  /** During congestion only keep-alive signals arrive; clear `firstMs` and rely on `totalMs` until content starts. */
  alive(): void {
    if (!this.#started) clearTimeout(this.#wait);
  }
  progress(): void {
    this.#started = true;
    clearTimeout(this.#wait);
    this.#wait = this.#after(this.#limits.idleMs, rt("Aborted because the response stalled"));
  }
  stop(): void {
    clearTimeout(this.#wait);
    clearTimeout(this.#total);
  }
  #after(ms: number, message: string): NodeJS.Timeout {
    return setTimeout(() => {
      this.exceeded ??= `${message} (${ms / 1000} ${ms === 1000 ? "second" : "seconds"})`;
      this.#controller.abort();
    }, ms);
  }
}

const STOP: Record<string, StopReason> = {
  stop: "complete",
  "tool-calls": "complete",
  length: "truncated",
  "content-filter": "filtered",
};

// 408/413/422 etc. will not succeed on retry.
// 520-524 are transient proxy errors returned by Cloudflare in front of the API.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);
/** Proxy timed out waiting for upstream; the model may have finished and billed the request. */
const TIMED_OUT_STATUS = new Set([504, 524]);

/** Whether failure happened before sending the request (unbilled). */
function failedToConnect(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const code = String((current as { code?: unknown }).code ?? "");
    if (/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)$|CERT|^ERR_TLS_/.test(code)) {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Retry-After header can be either delay-seconds or an HTTP date. */
function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/** Tap the response body stream and call `onBytes` whenever a chunk arrives. */
function observeBody(body: ReadableStream<Uint8Array>, onBytes: () => void): ReadableStream<Uint8Array> {
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        onBytes();
        controller.enqueue(chunk);
      },
    }),
  );
}

function defaultBaseUrl(provider: ProviderKind): string {
  if (provider === "openai-compatible") throw new Error("openai-compatible requires a base URL.");
  return PROVIDERS[provider].baseUrl;
}

function defaultModel(provider: ProviderKind): string {
  return provider === "openai-compatible" ? PROVIDERS.deepseek.defaultModel : PROVIDERS[provider].defaultModel;
}

function missingKeyMessage(provider: ProviderKind): string {
  if (provider === "deepseek") return rt("No API key. Set the environment variable DEEPSEEK_API_KEY.");
  if (provider === "openai-compatible") return rt("No API key. Set env or apiKey ({env:VAR}) in plastic.config.json, or save a key for this origin.");
  const envName = PROVIDERS[provider].envKeys[0]!;
  return `No API key. Set the environment variable ${envName}.`;
}

export interface AiSdkOptions {
  /** Provider override; defaults to detection from `baseUrl` or `model`, then `deepseek`. */
  provider?: ProviderKind;
  apiKey: string;
  model?: string;
  /** Custom endpoint base URL. */
  baseUrl?: string;
  /** Set false to use non-streaming requests for endpoints where streaming is unreliable. */
  stream?: boolean;
  limits?: Partial<TimeLimits>;
  /** Custom pricing; treated as flat rates with no peak multiplier. */
  prices?: Prices;
  contextTokens?: number;
  /** Extra request headers, already resolved from config. */
  headers?: Record<string, string>;
}

/** Weakly caches raw SDK assistant content arrays (including thinking signatures and providerMetadata) across turns. */
const sdkContents = new WeakMap<object, readonly unknown[]>();

export class AiSdkClient implements ModelClient {
  readonly #provider: ProviderKind;
  readonly #apiKey: string;
  readonly #modelId: string;
  readonly #baseUrl: string;
  readonly #host: string;
  readonly #stream: boolean;
  readonly #limits: TimeLimits;
  readonly #prices: Prices | undefined;
  readonly #headers: Record<string, string> | undefined;
  readonly contextTokens: number | undefined;

  constructor(options: AiSdkOptions) {
    this.#provider = options.provider ?? detectProvider(options.baseUrl, options.model);
    if (!options.apiKey) throw new Error(missingKeyMessage(this.#provider));
    this.#apiKey = options.apiKey;
    this.#modelId = options.model ?? defaultModel(this.#provider);
    this.#baseUrl = (options.baseUrl ?? defaultBaseUrl(this.#provider)).replace(/\/+$/, "");
    this.#host = new URL(this.#baseUrl).host;
    this.#prices = options.prices;
    this.#headers = options.headers;
    this.contextTokens = options.contextTokens;
    this.#stream = options.stream ?? true;
    const totalMs = 15 * 60_000;
    // Non-streaming responses normally emit nothing until the entire reply finishes.
    this.#limits = { firstMs: this.#stream ? 120_000 : totalMs, idleMs: 300_000, totalMs, ...options.limits };
  }

  maxCostUsd(inputTokens: number, outputTokens: number): number {
    return this.#cost({ cacheHitTokens: 0, cacheMissTokens: inputTokens, outputTokens }, true);
  }

  #cost(usage: Usage, peak: boolean): number {
    return this.#prices ? costUsd(usage, false, this.#prices) : costUsd(usage, peak);
  }

  #createModel(customFetch: typeof fetch): LanguageModel {
    const common = { apiKey: this.#apiKey, baseURL: this.#baseUrl, fetch: customFetch };
    switch (this.#provider) {
      case "deepseek":
        return createDeepSeek(common).chat(this.#modelId);
      case "openai":
        return createOpenAI(common)(this.#modelId);
      case "anthropic":
        return createAnthropic(common)(this.#modelId);
      case "google":
        return createGoogleGenerativeAI(common)(this.#modelId);
      case "openai-compatible":
        return createOpenAICompatible({ name: "openai-compatible", ...common, includeUsage: true }).chatModel(this.#modelId);
    }
  }

  /**
   * Preflight-check API key, model ID, and gateway policies (e.g. ZDR) before building or booting VMs.
   * Transient errors (429/5xx) are ignored so startup proceeds to the normal retry loop.
   */
  async ping(outerSignal: AbortSignal): Promise<void> {
    outerSignal.throwIfAborted();
    const limits = new Limits({ firstMs: 20_000, idleMs: 20_000, totalMs: 20_000 });
    const signal = AbortSignal.any([outerSignal, limits.signal]);
    const state = { responded: false };
    const model = this.#createModel(this.#makeFetch(limits, state));
    try {
      await generateText({
        model,
        messages: [{ role: "user", content: "ok" }],
        maxOutputTokens: 16,
        abortSignal: signal,
        maxRetries: 0,
      });
    } catch (cause) {
      outerSignal.throwIfAborted();
      const unwrapped = unwrapModelError(cause);
      if (unwrapped) {
        if (!unwrapped.retryable) throw unwrapped;
        return;
      }
      if (failedToConnect(cause)) {
        throw new ModelError(`${this.#host}: ${rt("The connection was lost")}`, {
          retryable: false,
          mayBeBilled: false,
          cause,
        });
      }
      // Ignore timeouts and transient errors during preflight connectivity check.
    } finally {
      limits.stop();
    }
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const startedAt = new Date();
    const limits = new Limits(this.#limits);
    const signal = AbortSignal.any([request.signal, limits.signal]);
    const state = { responded: false };
    const customFetch = this.#makeFetch(limits, state);
    const model = this.#createModel(customFetch);
    const messages = toModelMessages(request.messages, this.#provider);
    const tools = toToolSet(request.tools);
    const providerOptions = providerOptionsFor(this.#provider, this.#modelId, request.intensity, !request.messages.some(isTransient));

    try {
      const outcome = this.#stream
        ? await this.#runStream(model, messages, tools, request.maxTokens, signal, providerOptions, limits, state)
        : await this.#runGenerate(model, messages, tools, request.maxTokens, signal, providerOptions);

      const stop = STOP[outcome.finishReason];
      if (!stop) {
        throw new ModelError(`${this.#host}: the response was interrupted (${outcome.rawFinishReason ?? outcome.finishReason})`, {
          retryable: true,
          mayBeBilled: true,
        });
      }
      const usage = this.#extractUsage(outcome.usage);
      const message: Extract<Message, { role: "assistant" }> = {
        role: "assistant",
        content: outcome.text,
        ...(outcome.reasoning !== undefined && { reasoning: outcome.reasoning }),
        toolCalls: outcome.toolCalls,
      };
      if (outcome.sdkContent !== undefined) sdkContents.set(message, outcome.sdkContent);
      return {
        message,
        stop,
        usage,
        costUsd: this.#cost(usage, isPeak(startedAt) || isPeak(new Date())),
        model: outcome.modelId || this.#modelId,
      };
    } catch (cause) {
      request.signal.throwIfAborted();
      const unwrapped = unwrapModelError(cause);
      if (unwrapped) throw unwrapped;
      const reason =
        limits.exceeded ??
        (isParseError(cause) ? rt("Could not parse the response") : rt("The connection was lost"));
      throw new ModelError(`${this.#host}: ${reason}`, {
        retryable: true,
        mayBeBilled: !failedToConnect(cause),
        cause,
      });
    } finally {
      limits.stop();
    }
  }

  async #runGenerate(
    model: LanguageModel,
    messages: ModelMessage[],
    tools: ToolSet | undefined,
    maxOutputTokens: number,
    abortSignal: AbortSignal,
    providerOptions: ReturnType<typeof providerOptionsFor>,
  ): Promise<RawOutcome> {
    const result = await generateText({
      model,
      messages,
      allowSystemInMessages: true,
      ...(tools && { tools }),
      maxOutputTokens,
      abortSignal,
      maxRetries: 0,
      ...(providerOptions && { providerOptions }),
    });
    return {
      text: result.text,
      reasoning: result.reasoningText,
      toolCalls: result.toolCalls.map(toToolCall),
      sdkContent: extractAssistantContent(result.response.messages),
      finishReason: result.finishReason,
      rawFinishReason: result.rawFinishReason,
      usage: result.usage,
      modelId: result.response.modelId,
    };
  }

  async #runStream(
    model: LanguageModel,
    messages: ModelMessage[],
    tools: ToolSet | undefined,
    maxOutputTokens: number,
    abortSignal: AbortSignal,
    providerOptions: ReturnType<typeof providerOptionsFor>,
    limits: Limits,
    state: { responded: boolean },
  ): Promise<RawOutcome> {
    const result = streamText({
      model,
      messages,
      allowSystemInMessages: true,
      ...(tools && { tools }),
      maxOutputTokens,
      abortSignal,
      maxRetries: 0,
      onError: () => {},
      ...(providerOptions && { providerOptions }),
    });

    let streamError: unknown;
    let completedStep: { finishReason: string; rawFinishReason?: string; usage: LanguageModelUsage } | undefined;
    try {
      for await (const part of result.fullStream) {
        if (part.type === "error") {
          streamError = part.error;
          break;
        }
        if (
          part.type === "text-delta" ||
          part.type === "reasoning-delta" ||
          part.type === "tool-input-start" ||
          part.type === "tool-input-delta" ||
          part.type === "tool-call" ||
          part.type === "finish-step" ||
          part.type === "finish"
        ) {
          limits.progress();
        }
        if (part.type === "finish-step") {
          completedStep = {
            finishReason: part.finishReason,
            rawFinishReason: part.rawFinishReason,
            usage: part.usage,
          };
        }
      }
    } catch (error) {
      // Ignore trailing stream errors once a step already finished so completed work and usage are kept.
      if (!completedStep || unwrapModelError(error)) throw error;
    }

    if (streamError !== undefined) {
      const existing = unwrapModelError(streamError);
      if (existing) throw existing;
      if (!state.responded || failedToConnect(streamError)) throw streamError;
      if (isParseError(streamError)) {
        throw new ModelError(`${this.#host}: ${rt("Could not parse the response")}`, {
          retryable: true,
          mayBeBilled: true,
          cause: streamError,
        });
      }
      const detail = this.#mask(describeUnknownError(streamError)).slice(0, 500);
      throw new ModelError(rt("{0} returned an error partway through the response: {1}", this.#host, detail), {
        retryable: true,
        mayBeBilled: true,
        cause: streamError,
      });
    }

    const [text, reasoning, toolCalls, finishReason, rawFinishReason, usage, response] = await Promise.all([
      result.text,
      result.reasoningText,
      result.toolCalls,
      result.finishReason,
      result.rawFinishReason,
      result.usage,
      result.response,
    ]);

    return {
      text,
      reasoning,
      toolCalls: toolCalls.map(toToolCall),
      sdkContent: extractAssistantContent(response.messages),
      finishReason: completedStep?.finishReason ?? finishReason,
      rawFinishReason: completedStep?.rawFinishReason ?? rawFinishReason,
      usage: completedStep?.usage ?? usage,
      modelId: response.modelId,
    };
  }

  #extractUsage(usage: LanguageModelUsage): Usage {
    const input = usage.inputTokens;
    const output = usage.outputTokens;
    if (input == null || output == null || !Number.isFinite(input) || !Number.isFinite(output)) {
      throw new ModelError(
        `${this.#host}: ${rt('the response has no usage data, so cost cannot be tracked. Add "stream": false to plastic.config.json.')}`,
        { retryable: false, mayBeBilled: true },
      );
    }
    const reported = usage.inputTokenDetails?.cacheReadTokens ?? 0;
    const cacheHitTokens = Math.min(Math.max(0, reported), input);
    return {
      cacheHitTokens,
      cacheMissTokens: input - cacheHitTokens,
      outputTokens: output,
    };
  }

  #makeFetch(limits: Limits, state: { responded: boolean }): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(this.#headers ?? {})) headers.set(name, value);
      const response = await fetch(input, { ...init, headers, redirect: "error" }); // Prevent leaking API keys on redirects.
      state.responded = true;
      if (!response.ok) {
        throw this.#httpError(response, await response.text());
      }
      if (!response.body) return response;
      const body = observeBody(response.body, () => limits.alive());
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }) as typeof fetch;
  }

  #httpError(response: Response, body: string): ModelError {
    const { status } = response;
    const text = this.#mask(body).trim();
    const title = /^<(!doctype|html)/i.test(text) ? /<title>([^<]*)/i.exec(text.slice(0, 5_000))?.[1]?.trim() : undefined;
    return new ModelError(rt("{0} returned an error (HTTP {1}): {2}", this.#host, status, (title ?? text).slice(0, 500)), {
      retryable: RETRYABLE_STATUS.has(status),
      mayBeBilled: TIMED_OUT_STATUS.has(status),
      retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
    });
  }

  /** Mask the API key before truncating so upstream error echoes cannot leak even a partial key. */
  #mask(text: string): string {
    return text.replaceAll(this.#apiKey, "***");
  }
}

interface RawOutcome {
  text: string;
  reasoning: string | undefined;
  toolCalls: ToolCall[];
  sdkContent: readonly unknown[] | undefined;
  finishReason: string;
  rawFinishReason: string | undefined;
  usage: LanguageModelUsage;
  modelId: string;
}

function toToolSet(specs: readonly ModelRequest["tools"][number][]): ToolSet | undefined {
  if (specs.length === 0) return undefined;
  const set: ToolSet = {};
  for (const spec of specs) {
    set[spec.name] = tool({
      description: spec.description,
      inputSchema: jsonSchema(spec.parameters),
    });
  }
  return set;
}

function toToolCall(call: { toolCallId: string; toolName: string; input: unknown }): ToolCall {
  return {
    id: call.toolCallId,
    name: call.toolName,
    arguments: typeof call.input === "string" ? call.input : JSON.stringify(call.input ?? {}),
  };
}

function toModelMessages(messages: readonly Message[], provider?: ProviderKind): ModelMessage[] {
  const toolNames = new Map<string, string>();
  const out: ModelMessage[] = [];
  const anthropicCache = provider === "anthropic" ? { anthropic: { cacheControl: { type: "ephemeral" } } } : undefined;
  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: m.content, ...(anthropicCache && { providerOptions: anthropicCache }) });
    } else if (m.role === "user") {
      out.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      for (const c of m.toolCalls) toolNames.set(c.id, c.name);
      const saved = sdkContents.get(m);
      if (saved) {
        out.push({ role: "assistant", content: saved as Exclude<Extract<ModelMessage, { role: "assistant" }>["content"], string> });
      } else {
        const parts: Array<
          | { type: "reasoning"; text: string }
          | { type: "text"; text: string }
          | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
        > = [];
        if (m.reasoning !== undefined) parts.push({ type: "reasoning", text: m.reasoning });
        if (m.content) parts.push({ type: "text", text: m.content });
        for (const c of m.toolCalls) {
          parts.push({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: parseArgs(c.arguments) });
        }
        out.push({ role: "assistant", content: parts.length > 0 ? parts : m.content });
      }
    } else if (m.role === "tool") {
      const toolName = toolNames.get(m.toolCallId) ?? "tool";
      out.push({
        role: "tool",
        content: [{ type: "tool-result", toolCallId: m.toolCallId, toolName, output: { type: "text", value: m.content } }],
      });
    }
  }
  // Automatic caching would end the cached prefix at the transient message, which the next request no longer contains.
  const stable = out[messages.findIndex(isTransient) - 1];
  if (stable && anthropicCache) stable.providerOptions = anthropicCache;
  return out;
}

const isTransient = (m: Message) => m.role === "user" && m.transient === true;

type ProviderOpts = NonNullable<Parameters<typeof generateText>[0]["providerOptions"]>;

function providerOptionsFor(provider: ProviderKind, model: string, intensity: Intensity, autoCache: boolean): ProviderOpts | undefined {
  switch (provider) {
    case "deepseek":
      return { deepseek: { thinking: { type: "enabled" }, reasoningEffort: vendorValue("deepseek", model, intensity) } };
    case "openai":
      return { openai: { reasoningEffort: vendorValue("openai", model, intensity) } };
    case "anthropic":
      return { anthropic: { thinking: { type: "adaptive" }, effort: vendorValue("anthropic", model, intensity), ...(autoCache && { cacheControl: { type: "ephemeral" } }) } };
    case "google":
      return { google: { thinkingConfig: { includeThoughts: true, thinkingLevel: vendorValue("google", model, intensity) } } };
    case "openai-compatible":
      return undefined;
  }
}

function parseArgs(raw: string): unknown {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    return raw;
  }
}

function extractAssistantContent(messages: readonly ModelMessage[]): readonly unknown[] | undefined {
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  if (!last || typeof last.content === "string") return undefined;
  return last.content;
}

function unwrapModelError(error: unknown): ModelError | undefined {
  if (error instanceof ModelError) return error;
  if (RetryError.isInstance(error)) return unwrapModelError(error.lastError);
  if (APICallError.isInstance(error)) return unwrapModelError(error.cause);
  if (error && typeof error === "object" && "cause" in error) {
    return unwrapModelError((error as { cause?: unknown }).cause);
  }
  return undefined;
}

function isParseError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  if (error && typeof error === "object") {
    const name = (error as { name?: unknown }).name;
    if (name === "AI_JSONParseError" || name === "AI_TypeValidationError" || name === "ZodError") return true;
    if ("cause" in error && isParseError((error as { cause?: unknown }).cause)) return true;
  }
  return false;
}

function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
