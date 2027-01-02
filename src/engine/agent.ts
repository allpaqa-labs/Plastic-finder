import { setTimeout as sleep } from "node:timers/promises";
import {
  type Intensity,
  type Message,
  type ModelClient,
  ModelError,
  type ModelResponse,
  type ToolCall,
} from "../model/types.ts";
import type { AgentInfo } from "../contracts.ts";
import { lowerEffort } from "../model/intensity.ts";
import { type Budget, BudgetExceededError } from "./budget.ts";
import { many, rt } from "../i18n/index.ts";
import { Estimate } from "./estimate.ts";
import type { Gate } from "./gate.ts";
import { type OutputAllowance, runToolCall, type Tool, type ToolResult } from "./tools.ts";

export interface IntensityContext {
  turns: number;
  lastTools: readonly string[];
}

export interface AgentSpec extends AgentInfo {
  /** Shared global budget limiter (unlimited by default when `budget.unlimited`). */
  budget: Budget;
  /** Fraction of the global limit this agent may spend (e.g., 0.90 for subagents, 1 for chief). Defaults to 1. */
  budgetReserve?: number;
  system: string;
  task: string;
  tools: readonly Tool[];
  intensity?: Intensity | ((ctx: IntensityContext) => Intensity);
  /** Maximum output tokens, including reasoning/thinking tokens. */
  maxTokens?: number;
  /** Minimum output tokens to which `maxTokens` may be shrunk when remaining budget is tight. */
  minTokens?: number;
  maxTurns?: number;
  /** Context length threshold (tokens) at which older read_file/search results begin to be compacted. */
  compactAtTokens?: number;
  /** Custom wrap-up instruction when approaching limits. Defaults to a generic prompt to summarize and finish. */
  wrapUp?: string;
  /** Optional dynamic wrap-up hook checked each turn (e.g., to wrap up running hunters at 80% budget so verifiers finish). */
  shouldWrapUp?: (() => string | undefined) | undefined;
  /** Called when budget is insufficient for the next call. Return a message to continue (may be empty), or undefined to stop. */
  refill?: ((signal: AbortSignal) => Promise<string | undefined>) | undefined;
}

/**
 * finished: ended via finishing tool / stalled: no progress after nudges / turn_limit: hit turn or context limit / budget: hit cost limit
 * filtered: blocked by content filter / stopped: aborted externally / failed: unexpected error
 */
export type AgentStatus = "finished" | "stalled" | "turn_limit" | "budget" | "filtered" | "stopped" | "failed";

export interface AgentOutcome {
  id: string;
  status: AgentStatus;
  /** Final report when finished; otherwise the stop reason. */
  report: string;
  turns: number;
  costUsd: number;
}

export type EngineEvent =
  | { type: "agent_started"; agentId: string; role: AgentInfo["role"]; subject: string; task: string }
  | { type: "model_replied"; agentId: string; response: ModelResponse; intensity: Intensity }
  | { type: "model_retry"; agentId: string; reason: string; attempt: number }
  | { type: "tool_finished"; agentId: string; tool: string; arguments: string; ok: boolean; content: string }
  | { type: "agent_ended"; agentId: string; outcome: AgentOutcome };

export interface EngineDeps {
  model: ModelClient;
  /** Optional per-role model overrides; unspecified roles fall back to `model`. */
  roleModels?: Partial<Record<AgentInfo["role"], ModelClient>>;
  onEvent?: (event: EngineEvent) => void;
  /** Base retry backoff delay; overridden in tests to run faster. */
  retryBaseMs?: number;
  /** Total time cap spent waiting across retries for a single model call. */
  maxRetryWaitMs?: number;
  /** User-requested pause gate. */
  gate?: Gate | undefined;
}

/** Cap retries that may have been billed since each is conservatively charged at `maxUsd`. */
const MAX_BILLED_ATTEMPTS = 4;
const RETRY_BASE_MS = 2_000;
const MAX_BACKOFF_STEPS = 5; // 2s * 2^5 = ~1 min
const MAX_RETRY_WAIT_MS = 5 * 60_000;
const MAX_NUDGES = 3;
const WRAP_UP_AT = 0.8;
/** Strix-style 3-stage warning bands (NOTICE / URGENT / CRITICAL) for turns and global budget. */
const TURN_WARN_BANDS = [0.70, 0.85, 0.95] as const;
const ROOT_BUDGET_BANDS = [0.70, 0.85, 0.95] as const;
const SUBAGENT_BUDGET_BANDS = [0.75, 0.80, 0.85] as const;
/** Expected remaining-call thresholds that also trigger URGENT / CRITICAL warnings on tight budgets. */
const WRAP_UP_CALLS = 2.5;
const FINAL_WRAP_UP_CALLS = 1.2;
/** Maximum number of tool calls executed per assistant turn. */
export const MAX_CALLS_PER_TURN = 24;
/** Conversation context limit (tokens); leaves 20% headroom for output and estimation error. */
const contextLimit = (model: ModelClient) => (model.contextTokens ?? 1_000_000) * 0.8;
/** Default compaction threshold and step interval (kept high enough that prompt-cache savings outweigh compaction churn). */
const DEFAULT_COMPACT_TOKENS = 65_000;
const COMPACT_STEP_TOKENS = 30_000;
const COMPACT_KEEP_RECENT = 8;
const COMPACT_MIN_TOOL_CHARS = 1_500;
const COMPACT_MIN_SAVED_CHARS = 16_000;
const COMPACTABLE_TOOLS = new Set(["read_file", "search", "file_outline", "runner_exec"]);
const COMPACTED_PREFIX = "[省略済み:";
const DEFAULT_MAX_TOKENS = 32_000;
const DEFAULT_MIN_TOKENS = 4_096;
/** Raised output token cap applied after a truncated response. */
const RAISED_MAX_TOKENS = 64_000;
/** Per-turn tool output cap (independent of remaining dollar budget). */
const MAX_OUTPUT_BYTES_PER_TURN = 400_000;

export async function runAgent(spec: AgentSpec, deps: EngineDeps, signal: AbortSignal): Promise<AgentOutcome> {
  const { onEvent } = deps;
  const { budget } = spec;
  const model = deps.roleModels?.[spec.role] ?? deps.model;
  const effectiveDeps: EngineDeps = model === deps.model ? deps : { ...deps, model };
  const tools = new Map(spec.tools.map((t) => [t.spec.name, t]));
  if (tools.size !== spec.tools.length) throw new Error(`${spec.id}: duplicate tool name`);
  const finishers = spec.tools.filter((t) => t.finishes).map((t) => t.spec.name);
  if (finishers.length === 0) throw new Error(`${spec.id}: no finishing tool`);

  // Keep message history append-only for prompt caching; batch-compact old large tool outputs only past the threshold.
  const messages: Message[] = [
    { role: "system", content: spec.system },
    { role: "user", content: spec.task },
  ];
  const toolSpecs = spec.tools.map((t) => t.spec);
  const cost = { total: 0 };
  const maxTurns = spec.maxTurns ?? 100;
  const baseCompactAt = spec.compactAtTokens ?? Math.min(DEFAULT_COMPACT_TOKENS, Math.floor(contextLimit(model) * 0.75));
  let nextCompactAt = baseCompactAt;
  let turns = 0;
  let lastTools: string[] = [];
  let nudges = 0;
  /** Highest 3-stage warning level already sent (-1: none, 0: NOTICE, 1: URGENT, 2: CRITICAL). */
  let budgetStage = -1;
  let turnStage = -1;
  let customWrapUpSent = false;
  let seenLimitUsd = budget.limitUsd;
  const capFraction = spec.budgetReserve ?? 1;
  /** Consecutive truncated responses; drives higher output caps and one step less reasoning effort. */
  let truncations = 0;
  const estimate = new Estimate(model, JSON.stringify(toolSpecs));
  /** Deferred commit callbacks (e.g., marking lines read), invoked only after the next model reply proves the tool output was delivered. */
  let unseen: Array<() => void> = [];
  /** Finishing call deferred once so the model can see sibling tool failures; replayed in `giveUp` if the agent cannot continue. */
  let postponed: ToolCall | undefined;
  let postponedOnce = false;

  const end = (status: AgentStatus, report: string): AgentOutcome => {
    const outcome = { id: spec.id, status, report, turns, costUsd: cost.total };
    onEvent?.({ type: "agent_ended", agentId: spec.id, outcome });
    return outcome;
  };
  const report = (call: ToolCall, result: ToolResult): ToolResult => {
    onEvent?.({ type: "tool_finished", agentId: spec.id, tool: call.name, arguments: call.arguments, ...result });
    return result;
  };
  /** Stop without completing. If a finishing call was deferred earlier, replay it so completed work is not discarded. */
  const giveUp = async (status: AgentStatus, reason: string): Promise<AgentOutcome> => {
    const call = postponed;
    postponed = undefined;
    if (call) {
      const result = report(call, await runToolCall(tools, call, { agentId: spec.id, signal }));
      if (result.ok) return end("finished", result.content);
    }
    return end(status, reason);
  };

  const currentBudgetStage = (): number => {
    if (budget.unlimited) return -1;
    const remaining = budget.remainingUsd(capFraction);
    const nextCall = estimate.expectedUsd(messages, spec.minTokens ?? DEFAULT_MIN_TOKENS);
    const stage = crossedStage(budget.fraction(1), capFraction < 1 ? SUBAGENT_BUDGET_BANDS : ROOT_BUDGET_BANDS);
    if (remaining < nextCall * FINAL_WRAP_UP_CALLS) return Math.max(stage, 2);
    return remaining < nextCall * WRAP_UP_CALLS ? Math.max(stage, 1) : stage;
  };
  /**
   * Reacts to a raised global limit; returns whether it was raised since the last check.
   * Earlier budget warnings stay in the append-only history, so they must be withdrawn explicitly once they no longer hold.
   */
  const noticeRaisedLimit = (announced = false): boolean => {
    if (budget.limitUsd <= seenLimitUsd) return false;
    seenLimitUsd = budget.limitUsd;
    const warned = budgetStage >= 0 || customWrapUpSent;
    if (!warned || (customWrapUpSent && spec.shouldWrapUp?.() !== undefined)) return true;
    if (budgetStage >= 0 && currentBudgetStage() >= budgetStage) return true;
    budgetStage = -1;
    customWrapUpSent = false;
    if (!announced) messages.push({ role: "user", content: BUDGET_RAISED });
    return true;
  };

  onEvent?.({ type: "agent_started", agentId: spec.id, role: spec.role, subject: spec.subject, task: spec.task });
  try {
    while (turns < maxTurns) {
      await deps.gate?.pass(signal);
      turns++;
      let response: ModelResponse;
      let intensity: Intensity;
      try {
        ({ response, intensity } = await callModel(spec, effectiveDeps, messages, toolSpecs, estimate, truncations, { turns, lastTools }, cost, noticeRaisedLimit, signal));
      } catch (error) {
        if (!spec.refill || !(error instanceof BudgetExceededError)) throw error;
        const more = await spec.refill(signal);
        if (more === undefined) throw error;
        if (more) messages.push({ role: "user", content: more });
        noticeRaisedLimit(more !== "");
        turns--;
        continue;
      }
      onEvent?.({ type: "model_replied", agentId: spec.id, response, intensity });
      messages.push(response.message);
      estimate.observe(response, messages);
      if (response.stop === "filtered") return await giveUp("filtered", rt("The response was blocked by the model's content filter."));
      for (const commit of unseen) commit();
      unseen = [];

      const calls = response.message.toolCalls;
      lastTools = calls.map((c) => c.name);
      const truncated = response.stop === "truncated";
      truncations = truncated ? truncations + 1 : 0;
      if (calls.length > 0) {
        // Do not execute tool calls from a truncated response since arguments may be corrupt; still return a tool result for every call ID.
        const excess = new Set(calls.slice(MAX_CALLS_PER_TURN));
        const output = allowance(effectiveDeps, estimate, messages);
        const run = async (call: (typeof calls)[number]) => {
          const commits: Array<() => void> = [];
          const skipped = truncated
            ? `${TRUNCATED}このツールは実行していません。引数が長いなら、短くするか分けて呼び直してください。`
            : excess.has(call)
              ? `一度に実行できるのは${MAX_CALLS_PER_TURN}件までです。実行していないので、必要なら呼び直してください。`
              : undefined;
          const result = skipped
            ? { ok: false, content: skipped }
            : await counted(tools.get(call.name)?.waits ? undefined : deps.gate, () => runToolCall(tools, call, { agentId: spec.id, signal, output, onSeen: (c) => commits.push(c) }));
          if (result.ok) unseen.push(...commits);
          return report(call, result);
        };
        // Run finishing tools only after all sibling tools in the same turn complete.
        const isFinish = (name: string) => tools.get(name)?.finishes ?? false;
        const results = new Map<string, ToolResult>();
        // Wait for all sibling tools to settle even if one throws.
        const settled = await Promise.allSettled(
          calls.filter((c) => !isFinish(c.name)).map(async (c) => results.set(c.id, await run(c))),
        );
        for (const s of settled) if (s.status === "rejected") throw s.reason;
        // Run non-heeding finishing tools (e.g., submissions) first so a closing tool sees their verdict before deciding to exit.
        const heeds = (call: ToolCall) => tools.get(call.name)!.heedsFailures;
        const finishing = calls.filter((c) => isFinish(c.name)).sort((a, b) => Number(heeds(a)) - Number(heeds(b)));
        const mayPostpone = !postponedOnce && !truncated;
        for (const call of finishing) {
          const failed = calls.filter((c) => c.name !== call.name && results.get(c.id)?.ok === false).map((c) => c.name);
          if (mayPostpone && heeds(call) && !excess.has(call) && failed.length > 0) {
            postponedOnce = true;
            postponed = call;
            results.set(call.id, report(call, { ok: false, content: postponedText(call.name, failed) }));
            continue;
          }
          if (!truncated && !excess.has(call)) postponed = undefined; // Let the new submission or finish call decide.
          const result = await run(call);
          if (result.ok) return end("finished", result.content);
          results.set(call.id, result);
        }
        for (const c of calls) messages.push({ role: "tool", toolCallId: c.id, content: results.get(c.id)!.content });
        if (!truncated) nudges = 0;
      }
      if (calls.length === 0 || truncated) {
        if (++nudges > MAX_NUDGES) return await giveUp("stalled", rt("No progress, even after prompting to continue."));
        if (calls.length === 0) {
          messages.push({
            role: "user",
            content: `${truncated ? TRUNCATED : ""}まだ終了していません。ツールを使って続けるか、終わったなら ${finishers.join(" / ")} を呼んでください。`,
          });
        }
      }
      let context = estimate.contextTokens(messages);
      if (context >= nextCompactAt) {
        const { compacted } = compactMessages(messages, COMPACT_KEEP_RECENT);
        if (compacted > 0) {
          estimate.resetAfterCompaction(messages);
          context = estimate.contextTokens(messages);
        }
        nextCompactAt = Math.max(baseCompactAt, context + COMPACT_STEP_TOKENS);
      }
      if (context >= contextLimit(model)) return await giveUp("turn_limit", rt("Reached the conversation length limit."));
      noticeRaisedLimit();
      const isRoot = spec.role === "chief";
      const finishList = finishers.join(" / ");

      // Custom dynamic wrap-up hook (e.g., 80% budget reached with pending verifications -> wrap up running hunters).
      if (!customWrapUpSent && spec.shouldWrapUp) {
        const reason = spec.shouldWrapUp();
        if (reason) {
          customWrapUpSent = true;
          messages.push({ role: "user", content: reason });
        }
      }

      // Strix-style 3-stage budget warnings (0: NOTICE, 1: URGENT, 2: CRITICAL).
      const nextBudgetStage = currentBudgetStage();
      if (nextBudgetStage > budgetStage) {
        budgetStage = nextBudgetStage;
        messages.push({
          role: "user",
          content: stageWarning("費用の上限", nextBudgetStage, isRoot, spec.wrapUp, finishList),
        });
      }

      // Strix-style 3-stage turn / context warnings (0: NOTICE, 1: URGENT, 2: CRITICAL).
      const turnRatio = maxTurns > 0 ? turns / maxTurns : 0;
      const contextRatio = context / contextLimit(model);
      let nextTurnStage = crossedStage(Math.max(turnRatio, contextRatio), TURN_WARN_BANDS);
      if (maxTurns > 2 && turns >= maxTurns - 2) nextTurnStage = Math.max(nextTurnStage, 2);
      if (nextTurnStage > turnStage) {
        turnStage = nextTurnStage;
        messages.push({
          role: "user",
          content: stageWarning("やり取りの上限", nextTurnStage, isRoot, spec.wrapUp, finishList),
        });
      }
    }
    return await giveUp("turn_limit", rt("Reached the turn limit ({0}).", many(maxTurns, "turn")));
  } catch (error) {
    if (signal.aborted) return end("stopped", describe(signal.reason));
    const status = error instanceof BudgetExceededError ? "budget" : "failed";
    try {
      return await giveUp(status, describe(error));
    } catch (later) {
      return signal.aborted ? end("stopped", describe(signal.reason)) : end("failed", describe(later));
    }
  }
}

const postponedText = (name: string, failed: readonly string[]) =>
  `同じ応答で呼んだ ${[...new Set(failed)].join("、")} が失敗したので、まだ終えていません。その結果を確かめ、必要ならやり直してください。やり直さないなら、もう一度 ${name} を呼べば終わります。`;

const BUDGET_RAISED =
  "利用者が予算を足したので、費用の上限が近いという前の知らせと、それに伴う指示(新しい調査をしない、すぐに終えるなど)は取り消します。やり残した作業の続きから、通常どおりツールを使って進めてください。";

const TRUNCATED = "前の応答は、出力の上限(思考の分を含む)で途切れました。考えを短くまとめ、すぐにツールを呼んでください。";

async function callModel(
  spec: AgentSpec,
  deps: EngineDeps,
  messages: readonly Message[],
  tools: AgentSpec["tools"][number]["spec"][],
  estimate: Estimate,
  truncations: number,
  intensityCtx: IntensityContext,
  cost: { total: number },
  noticeRaisedLimit: () => boolean,
  signal: AbortSignal,
): Promise<{ response: ModelResponse; intensity: Intensity }> {
  const { budget } = spec;
  const minTokens = spec.minTokens ?? DEFAULT_MIN_TOKENS;
  // Repeating the same token cap and intensity after a truncation would likely truncate again.
  const wanted = Math.min(RAISED_MAX_TOKENS, (spec.maxTokens ?? DEFAULT_MAX_TOKENS) * 2 ** truncations);
  const specIntensity = typeof spec.intensity === "function" ? spec.intensity(intensityCtx) : spec.intensity;
  const chosen = specIntensity ?? "high";
  // One step down, never below medium. DeepSeek maps medium to high.
  const intensity = truncations > 0 ? lowerEffort(chosen) : chosen;
  const maxWaitMs = deps.maxRetryWaitMs ?? MAX_RETRY_WAIT_MS;
  let waitedMs = 0;
  let billedAttempts = 0;
  const capFraction = spec.budgetReserve ?? 1;
  for (let attempt = 1; ; attempt++) {
    noticeRaisedLimit();
    // Shrink the output token cap only when a full-length reply would exceed the remaining finite budget.
    let maxTokens = Math.max(wanted, minTokens);
    const remaining = budget.remainingUsd(capFraction);
    const tooMuch = () => !budget.unlimited && estimate.fullReplyUsd(messages, maxTokens) > remaining;
    while (maxTokens > minTokens && tooMuch()) maxTokens = Math.max(minTokens, Math.floor(maxTokens / 2));
    const maxUsd = estimate.maxUsd(messages, maxTokens);
    const expectedUsd = Math.min(maxUsd, estimate.expectedUsd(messages, maxTokens));
    const settle = await budget.reserve(maxUsd, signal, { capFraction, expectedUsd, riskUsd: estimate.fullReplyUsd(messages, maxTokens) });
    if (noticeRaisedLimit()) {
      // The call waited through a top-up: redo it with the withdrawn warnings and the larger output cap.
      settle(0);
      attempt--;
      continue;
    }
    let charged = 0;
    let waitMs: number;
    try {
      // The scan may be paused while waiting for budget reservation or retry backoff.
      await deps.gate?.pass(signal);
      charged = maxUsd; // Assume worst-case cost when billing outcome is uncertain.
      const response = await counted(deps.gate, () => deps.model.complete({ messages, tools, maxTokens, intensity, signal }));
      charged = response.costUsd;
      return { response, intensity };
    } catch (error) {
      if (!(error instanceof ModelError)) throw error;
      if (error.mayBeBilled) billedAttempts++;
      else charged = 0;
      const backoff = (deps.retryBaseMs ?? RETRY_BASE_MS) * 2 ** Math.min(attempt - 1, MAX_BACKOFF_STEPS);
      waitMs = Math.max(error.retryAfterMs ?? 0, backoff * (0.5 + Math.random() / 2));
      if (!error.retryable || billedAttempts >= MAX_BILLED_ATTEMPTS || waitedMs + waitMs > maxWaitMs) throw error;
      deps.onEvent?.({ type: "model_retry", agentId: spec.id, reason: error.message, attempt });
    } finally {
      settle(charged);
      cost.total += charged;
    }
    await sleep(waitMs, undefined, { signal });
    waitedMs += waitMs;
  }
}

const counted = <T>(gate: Gate | undefined, work: () => Promise<T>): Promise<T> => (gate ? gate.run(work) : work());

/** Output byte allowance for tool calls this turn, bounded solely by context headroom and the per-turn cap. */
function allowance(deps: EngineDeps, estimate: Estimate, messages: readonly Message[]): OutputAllowance {
  const bytes = Math.min(
    MAX_OUTPUT_BYTES_PER_TURN,
    (contextLimit(deps.model) * WRAP_UP_AT - estimate.contextTokens(messages)) / estimate.rate,
  );
  const totalBytes = Math.max(0, Math.floor(bytes));
  return { totalBytes, leftBytes: totalBytes };
}

function crossedStage(fraction: number, bands: readonly [number, number, number]): number {
  let stage = -1;
  for (let i = 0; i < bands.length; i++) {
    if (fraction >= bands[i]!) stage = i;
  }
  return stage;
}

function stageWarning(
  kind: "費用の上限" | "やり取りの上限",
  stage: number,
  isRoot: boolean,
  customWrapUp: string | undefined,
  finishList: string,
): string {
  if (stage === 0) {
    return isRoot
      ? `[NOTICE] ${kind}の70%に近づいています。新しい大きな探索を広げすぎず、未検証候補の検証と全体の収束を意識してください。`
      : `[NOTICE] ${kind}に近づいています。大きな新規探索は控え、見つけかけているバグの登録や再現の完了を優先してください。`;
  }
  if (stage === 1) {
    const todo = customWrapUp ?? `新しい調査は始めず、ここまでの結果をまとめて ${finishList} を呼んでください。`;
    return `[URGENT] ${kind}が近づいています。${todo}`;
  }
  return `[CRITICAL] ${kind}の残りがわずかです。次の応答が最後になる見込みです。新しい read_file / search / runner_exec は呼ばず、未登録の候補の登録または ${finishList} だけを今すぐ呼んでください。`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Trim old large `read_file` / `search` / `file_outline` / `runner_exec` outputs and old assistant reasoning text
 * while keeping the most recent messages intact. No-op when total savings are too small to justify breaking the prompt cache.
 */
export function compactMessages(
  messages: Message[],
  keepRecent = COMPACT_KEEP_RECENT,
  minSavedChars = COMPACT_MIN_SAVED_CHARS,
): { compacted: number; savedChars: number } {
  const cutoff = messages.length - keepRecent;
  if (cutoff <= 2) return { compacted: 0, savedChars: 0 };
  const calls = new Map<string, ToolCall>();
  const strippedReasoning: number[] = [];
  let savedChars = 0;
  for (let i = 0; i < cutoff; i++) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      for (const c of m.toolCalls) calls.set(c.id, c);
      if (i >= 2 && m.reasoning) {
        strippedReasoning.push(i);
        savedChars += m.reasoning.length;
      }
    }
  }
  const replacements: Array<{ index: number; content: string; saved: number }> = [];
  for (let i = 2; i < cutoff; i++) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    if (m.content.length < COMPACT_MIN_TOOL_CHARS || m.content.startsWith(COMPACTED_PREFIX)) continue;
    const call = calls.get(m.toolCallId);
    if (!call || !COMPACTABLE_TOOLS.has(call.name)) continue;
    const footer = m.content.trimEnd().split("\n").at(-1)?.slice(0, 200) ?? "";
    const shortArgs = call.arguments.length > 160 ? `${call.arguments.slice(0, 160)}…` : call.arguments;
    const summary = `${COMPACTED_PREFIX} ${call.name}(${shortArgs}) の古い結果 (${m.content.length}文字)。読了記録は維持されています。必要なら再度呼び出してください]${footer ? `\n${footer}` : ""}`;
    const saved = m.content.length - summary.length;
    if (saved <= 0) continue;
    replacements.push({ index: i, content: summary, saved });
    savedChars += saved;
  }
  if (savedChars < minSavedChars) return { compacted: 0, savedChars: 0 };
  for (const idx of strippedReasoning) {
    const prev = messages[idx]!;
    if (prev.role === "assistant") {
      messages[idx] = { role: "assistant", content: prev.content, toolCalls: prev.toolCalls };
    }
  }
  for (const r of replacements) {
    const prev = messages[r.index]!;
    if (prev.role === "tool") messages[r.index] = { ...prev, content: r.content };
  }
  return { compacted: replacements.length + strippedReasoning.length, savedChars };
}
