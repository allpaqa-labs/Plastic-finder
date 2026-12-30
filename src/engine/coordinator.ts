import { rt } from "../i18n/index.ts";
import { z } from "zod";
import { type AgentOutcome, type AgentSpec, type EngineDeps, runAgent } from "./agent.ts";
import { BudgetExceededError } from "./budget.ts";
import { abortable, defineTool, type Tool, ToolFailure } from "./tools.ts";

export type ChildSpec = Omit<AgentSpec, "id">;

/** Scheduling lane. Verifiers run in their own lane so hunters cannot starve verification slots. */
export type Lane = "work" | "verify";

interface Child {
  id: string;
  name: string;
  state: "queued" | "running" | "ended";
  controller: AbortController;
  done: Promise<void>;
  outcome?: AgentOutcome;
  /** Verdict/note returned by `onEnd` to deliver to the chief. */
  note?: string | undefined;
  delivered: boolean;
}

export interface ScanResult {
  chief: AgentOutcome;
  children: AgentOutcome[];
}

/** Called right after a child ends and before its report reaches the chief; return value is attached as `judgement`. */
export type OnEnd = (outcome: AgentOutcome) => string | undefined;

const REPORTS_PER_WAIT = 8;
const REPORT_CHARS = 1_500;
const clip = (text: string) => (text.length > REPORT_CHARS ? `${text.slice(0, REPORT_CHARS)}…(省略)` : text);

/** Ask whether more budget can be added; return a message for the chief to continue, or undefined to stop. */
export type Refill = (signal: AbortSignal) => Promise<string | undefined>;

/** Manages chief/child relationships, per-lane concurrency limits, report delivery, and cancellation. Each lane gets its own `maxParallel` quota; the chief is excluded. */
export class Coordinator {
  readonly #deps: EngineDeps;
  readonly #maxParallel: number;
  readonly #signal: AbortSignal;
  readonly #refuseFinish: () => string | undefined;
  readonly #refill: Refill | undefined;
  readonly #children = new Map<string, Child>();
  readonly #lanes: Record<Lane, { running: number; queue: Array<{ start: () => void; priority: number }> }> = {
    work: { running: 0, queue: [] },
    verify: { running: 0, queue: [] },
  };
  #nextId = 1;
  #closed = false;
  /** Resolves whenever any child ends. */
  #news = Promise.withResolvers<void>();

  /** `scan_finish` is rejected while `refuseFinish` returns a reason. `refill` is only prompted after all children have finished. */
  constructor(
    deps: EngineDeps,
    options: { maxParallel: number; signal?: AbortSignal; startId?: number; refuseFinish?: () => string | undefined; refill?: Refill | undefined },
  ) {
    if (!Number.isInteger(options.maxParallel) || options.maxParallel < 1) throw new Error("The parallel limit must be an integer of 1 or more");
    this.#deps = deps;
    this.#maxParallel = options.maxParallel;
    this.#signal = options.signal ?? new AbortController().signal;
    this.#refuseFinish = options.refuseFinish ?? (() => undefined);
    this.#refill = options.refill;
    this.#nextId = Math.max(1, Math.trunc(options.startId ?? 1));
  }

  /** Run the chief; abort and await any remaining children before returning, regardless of how the chief exits. */
  async run(chief: ChildSpec): Promise<ScanResult> {
    const outcome = await runAgent(
      { ...chief, id: "chief", tools: [...chief.tools, ...this.#chiefTools()], refill: this.#refill && ((signal) => this.#refillChief(signal)) },
      this.#deps,
      this.#signal,
    );
    this.#closed = true;
    for (const child of this.#children.values()) child.controller.abort(new Error(rt("Stopped because the scan ended")));
    await Promise.all([...this.#children.values()].map((c) => c.done));
    return {
      chief: outcome,
      children: [...this.#children.values()].map((c) => c.outcome!),
    };
  }

  /** Wait for active children first so unused child budget returns to the root before asking the user for more funds. */
  async #refillChief(signal: AbortSignal): Promise<string | undefined> {
    const active = this.#active;
    if (active.length > 0) {
      await abortable(Promise.all(active.map((c) => c.done)), signal);
      return "";
    }
    const more = await this.#refill!(signal);
    const unread = this.#unread.length;
    return more && unread > 0 ? `${more}\n未読の報告が${unread}件あります。agents_wait で受け取れます。` : more;
  }

  /**
   * Spawn a child in the background and return its ID immediately. Excess items wait in their lane by priority (lower first, FIFO ties).
   * Passing a factory function defers spec construction until a slot opens; if creation throws `BudgetExceededError`, the child ends with status "budget".
   */
  spawn(name: string, spec: ChildSpec | (() => ChildSpec), onEnd?: OnEnd, lane: Lane = "work", priority = 0): string {
    if (this.#closed) throw new ToolFailure("調査は終了しています。");
    const id = `agent-${this.#nextId++}`;
    const controller = new AbortController();
    const child: Child = { id, name, state: "queued", controller, delivered: false, done: Promise.resolve() };
    this.#children.set(id, child);
    child.done = this.#execute(child, spec, onEnd, lane, priority, AbortSignal.any([this.#signal, controller.signal]));
    return id;
  }

  async #execute(child: Child, spec: ChildSpec | (() => ChildSpec), onEnd: OnEnd | undefined, lane: Lane, priority: number, signal: AbortSignal) {
    const hasSlot = await this.#acquire(lane, priority, signal);
    let outcome: AgentOutcome;
    try {
      signal.throwIfAborted();
      child.state = "running";
      const ready = typeof spec === "function" ? spec() : spec;
      outcome = await runAgent({ ...ready, id: child.id }, this.#deps, signal);
    } catch (error) {
      const status = signal.aborted ? "stopped" : error instanceof BudgetExceededError ? "budget" : "failed";
      outcome = { id: child.id, status, report: error instanceof Error ? error.message : String(error), turns: 0, costUsd: 0 };
    }
    try {
      child.note = onEnd?.(outcome);
    } catch (error) {
      child.note = `終了処理に失敗しました: ${String(error)}`;
    }
    child.outcome = outcome;
    child.state = "ended";
    if (hasSlot) {
      // Hand the slot directly to the next queued child (priority order) without decrementing `running`.
      const next = this.#lanes[lane].queue.shift();
      if (next) next.start();
      else this.#lanes[lane].running--;
    }
    this.#wake();
  }

  #wake() {
    this.#news.resolve();
    this.#news = Promise.withResolvers<void>();
  }

  /** Acquire a lane slot; returns false without taking a slot if aborted while queued. */
  async #acquire(name: Lane, priority: number, signal: AbortSignal): Promise<boolean> {
    const lane = this.#lanes[name];
    if (lane.running < this.#maxParallel) {
      lane.running++;
      return true;
    }
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const entry = { start: () => resolve(true), priority };
    const at = lane.queue.findIndex((item) => item.priority > priority);
    if (at < 0) lane.queue.push(entry);
    else lane.queue.splice(at, 0, entry);
    const onAbort = () => {
      const idx = lane.queue.indexOf(entry);
      if (idx < 0) return;
      lane.queue.splice(idx, 1);
      resolve(false);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    return promise.finally(() => signal.removeEventListener("abort", onAbort));
  }

  get #active(): Child[] {
    return [...this.#children.values()].filter((c) => c.state !== "ended");
  }

  #activeList() {
    return this.#active.map((c) => ({ id: c.id, name: c.name, state: c.state }));
  }

  get #unread(): Child[] {
    return [...this.#children.values()].filter((c) => c.outcome && !c.delivered);
  }

  #chiefTools(): Tool[] {
    return [
      defineTool({
        name: "agents_wait",
        description:
          "派遣したエージェントの報告を受け取る。未読の報告があればすぐに返し、なければ誰か1人が終わるまで待つ。status が finished 以外の担当分は、調査が済んでいないものとして扱うこと。",
        input: z.object({}),
        timeoutMs: null,
        execute: async (_, { signal }) => {
          for (;;) {
            signal.throwIfAborted();
            // Cap batch size and text length so reports are not truncated.
            const all = this.#unread;
            const unread = all.slice(0, REPORTS_PER_WAIT);
            if (unread.length > 0) {
              for (const c of unread) c.delivered = true;
              return JSON.stringify({
                reports: unread.map((c) => ({
                  name: c.name,
                  ...c.outcome!,
                  report: clip(c.outcome!.report),
                  ...(c.note && { judgement: clip(c.note) }),
                })),
                moreUnread: all.length - unread.length,
                active: this.#activeList(),
              });
            }
            if (this.#active.length === 0) throw new ToolFailure("待つ相手がいません。全員の報告を受け取り済みです。");
            await abortable(this.#news.promise, signal);
          }
        },
      }),
      defineTool({
        name: "agent_stop",
        description: "不要になったエージェントを止める。",
        input: z.object({ id: z.string(), reason: z.string() }),
        execute: async ({ id, reason }) => {
          const child = this.#children.get(id);
          if (!child) throw new ToolFailure(`${id} というエージェントはいません。`);
          if (child.state === "ended") return `${id} はすでに終わっています。`;
          child.controller.abort(new Error(rt("Stopped by the chief: {0}", reason)));
          await child.done;
          return `${id} を停止しました。`;
        },
      }),
      defineTool({
        name: "scan_finish",
        description: "調査全体を終える。全エージェントの報告を受け取ってから呼ぶこと。",
        input: z.object({ summary: z.string().min(1) }),
        finishes: true,
        timeoutMs: null, // May wait indefinitely for a user budget decision.
        execute: async ({ summary }, { signal }) => {
          const active = this.#active;
          if (active.length > 0) throw new ToolFailure(`まだ作業中です: ${active.map((c) => `${c.id} (${c.name})`).join(", ")}`);
          const unread = this.#unread;
          if (unread.length > 0) throw new ToolFailure(`未読の報告が${unread.length}件あります。agents_wait で受け取ってください。`);
          const refusal = this.#refuseFinish();
          if (refusal) throw new ToolFailure(refusal);
          const more = await this.#refill?.(signal);
          if (more !== undefined) throw new ToolFailure(more);
          return summary;
        },
      }),
    ];
  }
}

export const agentFinish = defineTool({
  name: "agent_finish",
  description: "担当分の作業を終え、結果をchiefに報告する。確認できなかったことも書くこと。",
  input: z.object({ report: z.string().min(1) }),
  finishes: true,
  heedsFailures: true,
  execute: ({ report }) => report,
});
