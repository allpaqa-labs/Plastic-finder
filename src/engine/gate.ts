import { abortable } from "./tools.ts";

/**
 * User-requested pause gate. While closed, agents block right before their next model call.
 * Already-started calls and tools run to completion so work and spent cost are not wasted.
 */
export class Gate {
  /** Number of in-flight model calls and tools. */
  #busy = 0;
  #opened: PromiseWithResolvers<void> | undefined;
  #told = false;
  readonly #onQuiet: () => void;

  /** `onQuiet` fires once when all in-flight work completes after closing the gate. */
  constructor(onQuiet: () => void = () => {}) {
    this.#onQuiet = onQuiet;
  }

  close() {
    if (this.#opened) return;
    this.#opened = Promise.withResolvers<void>();
    this.#told = false;
    this.#check();
  }

  open() {
    this.#opened?.resolve();
    this.#opened = undefined;
  }

  /** Wait while the gate is closed. */
  async pass(signal: AbortSignal): Promise<void> {
    while (this.#opened) await abortable(this.#opened.promise, signal);
  }

  /** Track `work` as active until it settles. */
  async run<T>(work: () => Promise<T>): Promise<T> {
    this.#busy++;
    try {
      return await work();
    } finally {
      this.#busy--;
      this.#check();
    }
  }

  /** Defer briefly so the gap between a model reply completing and its tools starting does not look idle. */
  #check() {
    if (!this.#opened) return;
    setImmediate(() => {
      if (!this.#opened || this.#busy > 0 || this.#told) return;
      this.#told = true;
      this.#onQuiet();
    });
  }
}
