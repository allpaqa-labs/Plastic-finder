// Vendor-neutral reasoning intensity, and the provider values each built-in model actually accepts.
import type { ProviderKind } from "./ai-sdk.ts";

// ProviderKind is a type-only import so this table can live next to the model client.

/**
 * Abstract reasoning intensity chosen by the scan mode and agent phase.
 * `high` is the vendor's literal high level. `deep` is that model's top level.
 * Hunter and verifier `normal` is not always literal high: Carbon and 3.8 Flash use medium.
 */
export type Intensity = "light" | "normal" | "high" | "deep";

export const INTENSITIES: readonly Intensity[] = ["light", "normal", "high", "deep"];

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
  deepseek: { light: "high", normal: "high", high: "high", deep: "max" },
  openai: { light: "medium", normal: "high", high: "high", deep: "max" },
  anthropic: { light: "medium", normal: "high", high: "high", deep: "max" },
  google: { light: "medium", normal: "high", high: "high", deep: "xhigh" },
} as const;

/** Gemini models whose documented top thinking level is high, not xhigh. */
const GOOGLE_HIGH_TOP = new Set(["gemini-4-carbon", "gemini-3.8-flash"]);

/** Models whose documented top thinking level is xhigh. */
const GOOGLE_XHIGH_TOP = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);

export function vendorValue(
  provider: Exclude<ProviderKind, "openai-compatible">,
  model: string,
  intensity: Intensity,
): "medium" | "high" | "xhigh" | "max" {
  if (provider !== "google") return VENDOR_INTENSITY[provider][intensity];
  if (intensity === "light") return "medium";
  if (intensity === "high") return "high";
  const id = model.toLowerCase();
  if (GOOGLE_XHIGH_TOP.has(id)) return intensity === "deep" ? "xhigh" : "high";
  // Carbon and 3.8 Flash top out at high, so hunter/verifier normal uses medium.
  if (GOOGLE_HIGH_TOP.has(id)) return intensity === "deep" ? "high" : "medium";
  // Unknown Gemini IDs must not receive xhigh. High is the widely supported top.
  return "high";
}
