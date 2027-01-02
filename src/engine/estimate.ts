import type { Message, ModelClient, ModelResponse } from "../model/types.ts";
import { countTokens, estimateMessageTokens } from "./tokenizer.ts";

/** Assumed price ratio for cached input relative to uncached input (~2% on DeepSeek, set higher for other providers). */
const CACHED_PRICE = 0.1;
/** Safety margin applied to observed ratios. */
const MARGIN = 1.25;
const FIRST_RATE = 0.4;
const MIN_RATE = 0.25;
const PER_MESSAGE = 16;

/**
 * Dual cost estimator for the next model call:
 * - max: worst-case upper bound (1 byte = 1 token for unsent data, no caching). Enforces the hard root cap.
 * - expected: calibrated estimate from the BPE tokenizer (gpt-tokenizer) and observed usage. Drives soft allocation and wrap-up nudges.
 * - fullReply: expected input plus the whole output cap. Held during concurrent calls so their overruns cannot add up.
 */
export class Estimate {
  readonly #model: ModelClient;
  readonly #toolsBytes: number;
  readonly #toolsTokens: number;
  /** Actual token count through the previous reply; 0 before the first reply or right after compaction. */
  #known = 0;
  #counted = 0;
  #unsentBase: number;
  #unsentBaseTokens: number;
  #tokensPerByte = FIRST_RATE / MARGIN;
  /** Observed-to-estimated ratio used to calibrate tokenizer counts. */
  #tokenScale = 1;
  /** Fraction of the prior context that hit the prompt cache. */
  #cached = 1;
  #outputs = 0;
  #replies = 0;

  constructor(model: ModelClient, toolsJson: string) {
    this.#model = model;
    this.#toolsBytes = Buffer.byteLength(toolsJson);
    this.#toolsTokens = countTokens(toolsJson);
    this.#unsentBase = this.#toolsBytes;
    this.#unsentBaseTokens = this.#toolsTokens;
  }

  /** `transient` lists messages sent with this call only; they are not part of the context that follows. */
  observe(response: ModelResponse, messages: readonly Message[], transient: readonly Message[] = []) {
    const { cacheHitTokens, cacheMissTokens, outputTokens } = response.usage;
    const prompt = Math.max(0, cacheHitTokens + cacheMissTokens - Math.ceil(this.#tokensOf(transient, 0) * this.#tokenScale));
    const unsent = messages.slice(this.#counted, -1); // Exclude the reply just appended.
    const sent = this.#bytesOf(unsent, this.#unsentBase);
    const estTokens = this.#tokensOf(unsent, this.#unsentBaseTokens);
    const delta = prompt - this.#known;
    const rate = sent > 0 ? delta / sent : 0;
    // Only update ratios on substantial deltas to avoid small-sample noise; decay downward conservatively.
    if (sent >= 1_000 && rate > 0) {
      this.#tokensPerByte = this.#known === 0 ? rate : Math.max(rate, this.#tokensPerByte * 0.8);
    }
    if (estTokens >= 250 && delta > 0) {
      const ratio = Math.min(2, Math.max(0.5, delta / estTokens));
      this.#tokenScale = this.#known === 0 ? ratio : Math.max(ratio, this.#tokenScale * 0.85);
    }
    if (this.#known > 0) this.#cached = Math.min(1, cacheHitTokens / this.#known);
    this.#known = prompt + outputTokens;
    this.#counted = messages.length;
    this.#unsentBase = 0;
    this.#unsentBaseTokens = 0;
    this.#outputs += outputTokens;
    this.#replies++;
  }

  /** Reset `#known` from tokenizer estimates after compaction rewrites earlier messages. */
  resetAfterCompaction(messages: readonly Message[]) {
    const est = Math.ceil(this.#tokensOf(messages, this.#toolsTokens) * Math.max(MARGIN, this.#tokenScale * MARGIN));
    this.#known = this.#known > 0 ? Math.min(this.#known, est) : est;
    this.#counted = messages.length;
    this.#unsentBase = 0;
    this.#unsentBaseTokens = 0;
    this.#cached = Math.min(this.#cached, 0.3);
  }

  /** Estimated tokens per byte, including safety margin. */
  get rate(): number {
    return Math.min(1, Math.max(MIN_RATE, this.#tokensPerByte * MARGIN));
  }

  /** Estimated total conversation length in tokens. */
  contextTokens(messages: readonly Message[]): number {
    return this.#known + Math.ceil(this.#unsentTokens(messages) * this.#tokenScale);
  }

  maxUsd(messages: readonly Message[], maxTokens: number): number {
    return this.#model.maxCostUsd(this.#known + this.#unsentBytes(messages), maxTokens);
  }

  expectedUsd(messages: readonly Message[], maxTokens: number): number {
    const output = this.#replies === 0 ? 2_000 : Math.max(1_000, (this.#outputs / this.#replies) * MARGIN);
    return this.#model.maxCostUsd(this.#expectedInput(messages), Math.ceil(Math.min(output, maxTokens)));
  }

  /** Same calibrated input as `expectedUsd`, but assuming the reply uses its entire output cap. */
  fullReplyUsd(messages: readonly Message[], maxTokens: number): number {
    return this.#model.maxCostUsd(this.#expectedInput(messages), maxTokens);
  }

  #expectedInput(messages: readonly Message[]): number {
    const prefix = this.#known * (1 - this.#cached + this.#cached * CACHED_PRICE);
    return Math.ceil(prefix + this.#unsentTokens(messages) * this.#tokenScale * MARGIN);
  }

  #unsentBytes(messages: readonly Message[]): number {
    return this.#bytesOf(messages.slice(this.#counted), this.#unsentBase);
  }

  #unsentTokens(messages: readonly Message[]): number {
    return this.#tokensOf(messages.slice(this.#counted), this.#unsentBaseTokens);
  }

  #bytesOf(slice: readonly Message[], base: number): number {
    return slice.reduce((sum, m) => sum + Buffer.byteLength(JSON.stringify(m)) + PER_MESSAGE, base);
  }

  #tokensOf(slice: readonly Message[], base: number): number {
    return slice.reduce((sum, m) => sum + estimateMessageTokens(m), base);
  }
}
