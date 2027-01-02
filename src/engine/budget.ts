import { rt } from "../i18n/index.ts";

export class BudgetExceededError extends Error {
  override name = "BudgetExceededError";
}

const EPSILON = 1e-9;

export interface ReserveOptions {
  /** Fraction of the global limit available to this caller (e.g., 0.90 for subagents, 1 for chief). */
  capFraction?: number;
  /** Calibrated expected cost (reflecting prompt caching). A call is refused only when this no longer fits. Defaults to `maxUsd`. */
  expectedUsd?: number;
  /**
   * Plausible upper cost (e.g. the reply using its whole output cap) held while other calls are in flight, so that
   * concurrent overruns cannot add up past the limit. Calls wait for it but are never refused over it. Defaults to `expectedUsd`.
   */
  riskUsd?: number;
}

/**
 * Handler invoked when a bounded pausable budget is exhausted and all in-flight model calls have settled.
 * Return `true` after calling `raise()` to resume all parked agents with their conversation context intact,
 * or `false` to reject parked callers with `BudgetExceededError`.
 */
export type BudgetPauseHandler = () => Promise<boolean>;

/**
 * Single global LLM cost limiter (Strix-style).
 * Supports unlimited runs (`Infinity`, the default), an optional scan-wide USD ceiling,
 * and Strix-style context-preserving pause when interactive runs hit the limit.
 */
export class Budget {
  #limit: number;
  #spent = 0;
  #inFlight = 0;
  #inFlightCount = 0;
  readonly #waiters = new Set<() => boolean>();
  #waking = false;
  #moved = false;
  #onExhausted: BudgetPauseHandler | undefined;
  /** True while waiting for in-flight calls to drain and for the user's pause decision. */
  #pausing = false;
  /** True once `#onExhausted` has actually been triggered for the current pause cycle. */
  #prompting = false;
  /** True once the user declined to add funds so parked callers exit with `BudgetExceededError`. */
  #ended = false;
  #parked: PromiseWithResolvers<boolean> | undefined;

  constructor(limitUsd: number = Infinity) {
    if (limitUsd !== Infinity && (!(limitUsd > 0) || !Number.isFinite(limitUsd))) {
      throw new Error("The budget limit must be a positive number");
    }
    this.#limit = limitUsd;
  }

  /** Global limit in USD, or `Infinity` when unlimited. */
  get limitUsd(): number {
    return this.#limit;
  }

  get unlimited(): boolean {
    return !Number.isFinite(this.#limit);
  }

  get spentUsd(): number {
    return this.#spent;
  }

  get inFlightUsd(): number {
    return this.#inFlight;
  }

  /** Effective ceiling in USD for a caller limited to `capFraction` of the global budget. */
  capUsd(capFraction = 1): number {
    return this.unlimited ? Infinity : this.#limit * capFraction;
  }

  /** Remaining spendable USD before reaching `capUsd(capFraction)`. */
  remainingUsd(capFraction = 1): number {
    return this.unlimited ? Infinity : Math.max(0, this.capUsd(capFraction) - this.#spent);
  }

  /** Fraction of `capUsd(capFraction)` already spent (0 when unlimited). */
  fraction(capFraction = 1): number {
    const cap = this.capUsd(capFraction);
    return Number.isFinite(cap) && cap > 0 ? this.#spent / cap : 0;
  }

  /** Register a context-preserving pause handler (Strix `budget_policy = "pause"`). */
  setPauseHandler(handler: BudgetPauseHandler | undefined) {
    this.#onExhausted = handler;
  }

  /**
   * Reserve estimated cost before a model call; callers must invoke the returned function to settle actual cost.
   * Uses `expectedUsd` when supplied so prompt-cached concurrent calls are not over-throttled by worst-case `maxUsd`.
   * Concurrent calls start only while their combined `riskUsd` fits; a call running alone needs just `expectedUsd`, so at most one call can overrun.
   * When a pause handler is installed, callers park with their conversation state intact until budget is raised or declined.
   */
  async reserve(maxUsd: number, signal: AbortSignal, options?: ReserveOptions): Promise<(actualUsd: number) => void> {
    const capFraction = options?.capFraction ?? 1;
    const holdUsd = options?.expectedUsd !== undefined ? Math.min(maxUsd, options.expectedUsd) : maxUsd;
    const riskUsd = Math.max(holdUsd, Math.min(maxUsd, options?.riskUsd ?? holdUsd));

    for (;;) {
      signal.throwIfAborted();
      if (this.unlimited) {
        let settled = false;
        return (actualUsd) => {
          if (settled) return;
          settled = true;
          this.#spent += actualUsd;
        };
      }

      // If another caller already triggered a pause cycle, park right here before touching funds.
      if (this.#pausing) {
        const resumed = await this.#waitForPause(signal);
        if (resumed) continue;
        throw this.#exceeded(capFraction);
      }

      const { promise, resolve, reject } = Promise.withResolvers<boolean>();
      const tryStart = () => {
        if (this.unlimited) {
          resolve(true);
          return true;
        }
        if (this.#pausing) {
          resolve(false);
          return true;
        }
        const cap = this.capUsd(capFraction);
        const remaining = Math.max(0, cap - this.#spent);
        if (holdUsd > remaining + EPSILON) {
          // Park subagents (capFraction < 1) with their conversation context intact; chief (capFraction === 1) uses Coordinator refill so it receives the resume message.
          if (capFraction < 1 && this.#onExhausted && !this.#ended) {
            this.#beginPause();
            resolve(false);
            return true;
          }
          reject(this.#exceeded(capFraction));
          return true;
        }
        if (this.#inFlightCount > 0 && this.#spent + this.#inFlight + riskUsd > cap + EPSILON) return false;
        this.#inFlight += riskUsd;
        this.#inFlightCount++;
        resolve(true);
        return true;
      };
      if (!tryStart()) {
        this.#waiters.add(tryStart);
        const onAbort = () => {
          if (this.#waiters.delete(tryStart)) reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        promise.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
      }
      const acquired = await promise;
      if (!acquired) continue;

      let settled = false;
      return (actualUsd) => {
        if (settled) return;
        settled = true;
        this.#inFlight = Math.max(0, this.#inFlight - riskUsd);
        this.#inFlightCount = Math.max(0, this.#inFlightCount - 1);
        this.#spent += actualUsd;
        if (this.#pausing) this.#maybePrompt();
        this.#wake();
      };
    }
  }

  /** Increase a finite global limit and wake any waiting or parked callers. */
  raise(amountUsd: number) {
    if (!(amountUsd > 0) || !Number.isFinite(amountUsd)) throw new Error("The added budget must be a positive number");
    if (this.unlimited) return;
    this.#limit += amountUsd;
    this.#ended = false;
    this.#wake();
  }

  #exceeded(capFraction: number): BudgetExceededError {
    const cap = this.capUsd(capFraction);
    return new BudgetExceededError(
      rt("Reached the cost limit (used {0}, limit {1})", `$${this.#spent.toFixed(4)}`, `$${cap.toFixed(4)}`),
    );
  }

  #beginPause() {
    if (this.#pausing) return;
    this.#pausing = true;
    this.#prompting = false;
    this.#parked = Promise.withResolvers<boolean>();
    this.#wake(); // Move queued waiters into the parked state so they don't start mid-pause.
    this.#maybePrompt();
  }

  #maybePrompt() {
    if (!this.#pausing || this.#prompting || this.#inFlightCount > 0 || !this.#onExhausted) return;
    this.#prompting = true;
    const handler = this.#onExhausted;
    const parked = this.#parked!;
    const clear = () => {
      this.#pausing = false;
      this.#prompting = false;
      this.#parked = undefined;
    };
    void Promise.resolve()
      .then(() => handler())
      .then(
        (resumed) => {
          clear();
          if (!resumed) this.#ended = true;
          parked.resolve(resumed);
          this.#wake();
        },
        (error) => {
          clear();
          this.#ended = true;
          parked.reject(error);
          this.#wake();
        },
      );
  }

  async #waitForPause(signal: AbortSignal): Promise<boolean> {
    const parked = this.#parked;
    if (!parked) return !this.#ended;
    signal.throwIfAborted();
    return await new Promise<boolean>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      parked.promise.then(
        (resumed) => {
          signal.removeEventListener("abort", onAbort);
          resolve(resumed);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  #wake() {
    this.#moved = true;
    if (this.#waking) return;
    this.#waking = true;
    try {
      while (this.#moved) {
        this.#moved = false;
        for (const tryStart of this.#waiters) if (tryStart()) this.#waiters.delete(tryStart);
      }
    } finally {
      this.#waking = false;
    }
  }
}
