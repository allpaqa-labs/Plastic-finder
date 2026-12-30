import { rt } from "../i18n/index.ts";
export class BudgetExceededError extends Error {
  override name = "BudgetExceededError";
}

const EPSILON = 1e-9;

/** Source to borrow unused allowance from when this account runs short. */
export interface Lender {
  /** Amount currently available to borrow. */
  available(): number;
  /** Attempt to add at least `usd` to the borrower; may lend less or nothing. */
  lend(usd: number): void;
  /** Amount currently held by other in-flight calls that might become borrowable once settled, so waiters defer rejection. */
  pending?(): number;
}

/**
 * Two-tier cost limiter:
 * - Root budget: reserves worst-case `maxUsd` across all active calls (`#inFlight`), so the global limit is never exceeded.
 * - Split allowance: soft allocation checked against `expectedUsd`; may overshoot by one call, still bounded by the root limit.
 */
export class Budget {
  #limit: number;
  /** Settled spend on this account, excluding still-open children. */
  #settled = 0;
  /** Sum of expected costs for in-flight direct calls and full limits of open children. */
  #held = 0;
  /** Subset of `#held` from direct calls started on this account (excluding child allocations). */
  #calling = 0;
  #closed = false;
  readonly #root: Budget;
  readonly #parent: Budget | undefined;
  readonly #open = new Set<Budget>();
  // Fields below are used on the root budget only.
  #inFlight = 0;
  #protected: { account: Budget; usd: number } | undefined;
  readonly #waiters = new Set<() => boolean>();
  #waking = false;
  #moved = false;
  lender: Lender | undefined;

  constructor(limitUsd: number, parent?: Budget) {
    if (!(limitUsd > 0) || !Number.isFinite(limitUsd)) throw new Error("The budget limit must be a positive number");
    this.#limit = limitUsd;
    this.#parent = parent;
    this.#root = parent ? parent.#root : this;
  }

  get limitUsd(): number {
    return this.#limit;
  }

  /** Global root limit. */
  get totalUsd(): number {
    return this.#root.#limit;
  }

  get spentUsd(): number {
    let sum = this.#settled;
    for (const child of this.#open) sum += child.spentUsd;
    return sum;
  }

  /** Amount immediately available to split off from this allowance. */
  get freeUsd(): number {
    return Math.max(0, this.#limit - this.#settled - this.#held);
  }

  /** Expected cost held by direct in-flight calls; unused difference returns when settled. */
  get callingUsd(): number {
    return this.#calling;
  }

  /** Amount spent beyond this allowance's limit (covered by the root cap). */
  get overspentUsd(): number {
    return Math.max(0, this.#settled + this.#held - this.#limit);
  }

  /** Estimated remaining allowance including borrowable funds. */
  get availableUsd(): number {
    return Math.max(0, this.#limit - this.spentUsd) + (this.lender?.available() ?? 0);
  }

  /** Remaining root cash excluding funds protected for another account (e.g. chief reserve). A single call's `maxUsd` cannot exceed this. */
  get cashUsd(): number {
    const root = this.#root;
    const guard = root.#protected;
    const keep = guard && guard.account !== this ? Math.min(guard.usd, guard.account.freeUsd) : 0;
    return Math.max(0, root.#limit - root.spentUsd - keep);
  }

  /** Prevent accounts other than `account` from draining the last `usd` of root cash. */
  protect(account: Budget, usd: number) {
    this.#root.#protected = { account, usd };
  }

  /**
   * Reserve funds before a model call; callers must invoke the returned function to settle actual cost.
   * Waits when other in-flight calls releasing headroom could satisfy the reservation.
   */
  async reserve(maxUsd: number, signal: AbortSignal, expectedUsd = maxUsd): Promise<(actualUsd: number) => void> {
    signal.throwIfAborted();
    const root = this.#root;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const tryStart = () => {
      const short = () => this.spentUsd + expectedUsd - this.#limit;
      if (short() > EPSILON) this.lender?.lend(short());
      if (short() > (this.lender?.pending?.() ?? 0) + EPSILON || maxUsd > this.cashUsd + EPSILON) {
        reject(
          new BudgetExceededError(
            rt("Reached the cost limit (allowance {0}, used {1}, total remaining {2})", `$${this.#limit.toFixed(4)}`, `$${this.spentUsd.toFixed(4)}`, `$${this.cashUsd.toFixed(4)}`),
          ),
        );
        return true;
      }
      if (short() > EPSILON || expectedUsd > this.freeUsd + EPSILON || maxUsd > this.cashUsd - root.#inFlight + EPSILON) return false;
      this.#held += expectedUsd;
      this.#calling += expectedUsd;
      root.#inFlight += maxUsd;
      resolve();
      return true;
    };
    if (!tryStart()) {
      root.#waiters.add(tryStart);
      const onAbort = () => {
        if (root.#waiters.delete(tryStart)) reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
    }
    await promise;

    let settled = false;
    return (actualUsd) => {
      if (settled) return;
      settled = true;
      root.#inFlight = Math.max(0, root.#inFlight - maxUsd);
      this.#calling = Math.max(0, this.#calling - expectedUsd);
      this.#release(expectedUsd, actualUsd);
    };
  }

  /** Carve out a child allowance. Call `close()` when finished to return unused funds to the parent. */
  split(limitUsd: number): Budget {
    this.#assertFree(limitUsd);
    const child = new Budget(limitUsd, this);
    this.#held += limitUsd;
    this.#open.add(child);
    return child;
  }

  /** Increase the root limit; new funds stay free on the root until allocated. */
  raise(amountUsd: number) {
    if (this.#parent) throw new Error("Only the total limit can be raised");
    if (!(amountUsd > 0) || !Number.isFinite(amountUsd)) throw new Error("The added budget must be a positive number");
    this.#limit += amountUsd;
    this.#wake();
  }

  /** Enlarge an open child allowance from its parent's free balance. */
  grow(amountUsd: number) {
    if (!this.#parent || this.#closed) throw new Error("Only a split-off allowance can be enlarged");
    this.#parent.#assertFree(amountUsd);
    this.#parent.#held += amountUsd;
    this.#limit += amountUsd;
  }

  /** Transfer free funds between sibling allowances sharing the same parent. */
  moveTo(other: Budget, amountUsd: number) {
    if (!this.#parent || this.#parent !== other.#parent || other === this) throw new Error("Funds can only be moved between allowances with the same parent");
    this.#assertFree(amountUsd);
    this.#limit -= amountUsd;
    other.#limit += amountUsd;
    this.#root.#wake();
  }

  close() {
    if (this.#closed || !this.#parent) return;
    this.#closed = true;
    this.lender = undefined;
    const spent = this.spentUsd;
    this.#parent.#open.delete(this);
    this.#parent.#release(this.#limit, spent);
  }

  #assertFree(usd: number) {
    if (!(usd >= 0) || usd > this.freeUsd + EPSILON) {
      throw new BudgetExceededError(rt("Not enough budget (need {0}, remaining {1})", `$${usd.toFixed(4)}`, `$${this.freeUsd.toFixed(4)}`));
    }
  }

  #release(heldUsd: number, actualUsd: number) {
    this.#held = Math.max(0, this.#held - heldUsd);
    this.#settled += actualUsd;
    this.#root.#wake();
  }

  /** Re-try waiting reservations. Guards against re-entrancy because borrowing inside `tryStart()` can move funds and invoke `#wake()` again. */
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
