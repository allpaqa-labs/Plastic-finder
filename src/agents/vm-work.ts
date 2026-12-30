/** Maximum time to wait for disposable VM cleanup after abort. */
const CLEANUP_MS = 15_000;

/** Tracks in-flight VM operations so shutdown can await cleanup even after an abort. */
export class VmWork {
  readonly #pending = new Set<Promise<unknown>>();

  track<T>(work: Promise<T>): Promise<T> {
    this.#pending.add(work);
    const forget = () => this.#pending.delete(work);
    work.then(forget, forget);
    return work;
  }

  async settled(): Promise<void> {
    const limit = Promise.withResolvers<void>();
    const timer = setTimeout(limit.resolve, CLEANUP_MS);
    await Promise.race([Promise.allSettled(this.#pending), limit.promise]);
    clearTimeout(timer);
  }
}
