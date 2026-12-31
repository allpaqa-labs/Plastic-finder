// Vendor-neutral reasoning intensity, and the provider values each built-in model actually accepts.
import type { ProviderKind } from "./ai-sdk.ts";

// ProviderKind is a type-only import so this table can live next to the model client.

/**
 * Reasoning level sent on a model call.
 * `high` is the vendor's literal high. `max` is that model's top level.
 */
export type Intensity = "medium" | "high" | "max";

export const INTENSITIES: readonly Intensity[] = ["medium", "high", "max"];

/** What the user picks for mapper, hunter, and verifier. `auto` lets the chief choose per dispatch. */
export type WorkerEffort = "auto" | Intensity;

export const WORKER_EFFORTS: readonly WorkerEffort[] = ["auto", "medium", "high", "max"];

export const DEFAULT_WORKER_EFFORT: WorkerEffort = "auto";

/** Used when the user chose `auto` and the chief omitted `effort` on the dispatch. */
export const AUTO_EFFORT_DEFAULT: Intensity = "high";

/** Chief always uses the vendor's literal high. */
export const CHIEF_INTENSITY: Intensity = "high";

/**
 * Provider values for each intensity.
 * DeepSeek has three distinct levels, and recommends max for complex agent work:
 * https://api-docs.deepseek.com/guides/thinking_mode/
 * https://api-docs.deepseek.com/updates/
 * OpenAI Responses accepts max on the built-in GPT-6 models; Chat Completions may reject max:
 * https://developers.openai.com/api/docs/guides/reasoning
 * https://developers.openai.com/api/docs/models/gpt-6.3-astra
 * Anthropic effort works with adaptive thinking; max is the top level:
 * https://platform.claude.com/docs/en/build-with-claude/effort
 * Gemini top level depends on the model. Carbon and 3.8 Flash stop at high:
 * https://ai.google.dev/gemini-api/docs/thinking
 */
export const VENDOR_INTENSITY = {
  // DeepSeek has no distinct medium: the API maps medium to high.
  deepseek: { medium: "high", high: "high", max: "max" },
  openai: { medium: "medium", high: "high", max: "max" },
  anthropic: { medium: "medium", high: "high", max: "max" },
  google: { medium: "medium", high: "high", max: "xhigh" },
} as const;

/** Models whose documented top thinking level is xhigh. */
const GOOGLE_XHIGH_TOP = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);

export function vendorValue(
  provider: Exclude<ProviderKind, "openai-compatible">,
  model: string,
  intensity: Intensity,
): "medium" | "high" | "xhigh" | "max" {
  if (provider !== "google") return VENDOR_INTENSITY[provider][intensity];
  if (intensity === "medium") return "medium";
  if (intensity === "high") return "high";
  const id = model.toLowerCase();
  if (GOOGLE_XHIGH_TOP.has(id)) return "xhigh";
  // Carbon, 3.8 Flash, and unknown Gemini IDs top out at high.
  return "high";
}

/** One step down after a truncated response. Never goes below medium. */
export function lowerEffort(level: Intensity): Intensity {
  return level === "max" ? "high" : "medium";
}

export function parseWorkerEffort(value: unknown): WorkerEffort | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "auto":
      return "auto";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

/** Uses `fallback` only when the value is missing. An unknown value is not rewritten. */
export function normalizeWorkerEffort(value: unknown, fallback: WorkerEffort = DEFAULT_WORKER_EFFORT): WorkerEffort {
  if (value === undefined || value === null || value === "") return fallback;
  const effort = parseWorkerEffort(value);
  if (!effort) throw new Error("Worker effort must be auto, medium, high, or max.");
  return effort;
}

/** Level a worker keeps for the whole task. A fixed user choice ignores the chief's field. */
export function resolveWorkerEffort(choice: WorkerEffort, assigned?: Intensity): Intensity {
  if (choice !== "auto") return choice;
  return assigned ?? AUTO_EFFORT_DEFAULT;
}
