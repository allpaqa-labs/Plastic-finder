// microsandbox lifecycle manager. Tracks every VM and snapshot so failures still clean up.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CreationProgressCreate, ExecHandle, RestoreBuilder, Sandbox as Box, SandboxBuilder, SnapshotCreateResult } from "microsandbox";
import type { ExecOptions, ExecResult, Vm, VmFile } from "../contracts.ts";
import { plural, rt } from "../i18n/index.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TAKEN_BYTES = 1024 * 1024 * 1024;
export const USER = "1000:1000";

let sdkPromise: Promise<typeof import("microsandbox")> | undefined;
/** Actual `MSB_HOME` path used by the SDK; avoids silently using the user's global config directory. */
export function msbHome(): string {
  process.env.MSB_HOME ||= fileURLToPath(new URL("../../.msb", import.meta.url));
  return process.env.MSB_HOME;
}
/** The SDK reads `MSB_HOME` on its first operation after import. */
export function sdk() {
  msbHome();
  return (sdkPromise ??= import("microsandbox"));
}

/** Snapshot accepted by `restore()` (newly created SnapshotCreateResult or cached Snapshot instance). */
export type RestorableSnapshot =
  | SnapshotCreateResult
  | Pick<SnapshotCreateResult["checkpoint"], "spawnSandboxWithProgressWith">;

/** Extracts the restorable target from either a SnapshotCreateResult (`{ checkpoint }`) or a Snapshot/Checkpoint instance. */
export function restoreTarget(
  from: RestorableSnapshot,
): Pick<SnapshotCreateResult["checkpoint"], "spawnSandboxWithProgressWith"> {
  if ("spawnSandboxWithProgressWith" in from && typeof from.spawnSandboxWithProgressWith === "function") {
    return from;
  }
  return (from as SnapshotCreateResult).checkpoint;
}

/** Network policy for `allowInternet`: permits only public destinations and DNS, blocking host, LAN, link-local, and metadata endpoints. */
export async function publicInternet() {
  return (await sdk()).NetworkPolicy.fromProfiles(["public"]);
}

/** Keeps only the head and tail of output, dropping the middle so runaway output cannot exhaust host memory. */
class Output {
  #head: Buffer[] = [];
  #tail: Buffer[] = [];
  #headBytes = 0;
  #tailBytes = 0;
  #dropped = 0;
  readonly half: number;
  constructor(limit: number) {
    this.half = Math.floor(limit / 2);
  }
  push(data: Uint8Array) {
    let chunk = Buffer.from(data);
    if (this.#headBytes < this.half) {
      const part = chunk.subarray(0, this.half - this.#headBytes);
      this.#head.push(part);
      this.#headBytes += part.length;
      chunk = chunk.subarray(part.length);
    }
    if (chunk.length === 0) return;
    this.#tail.push(chunk);
    this.#tailBytes += chunk.length;
    while (this.#tailBytes - this.#tail[0]!.length >= this.half) {
      const old = this.#tail.shift()!;
      this.#tailBytes -= old.length;
      this.#dropped += old.length;
    }
  }
  toString() {
    if (this.#dropped === 0) return Buffer.concat([...this.#head, ...this.#tail]).toString();
    return `${Buffer.concat(this.#head)}\n…(${plural(this.#dropped, "byte")} omitted)…\n${Buffer.concat(this.#tail)}`;
  }
}

export interface MachineOptions {
  /** Byte cap applied separately to stdout and stderr. */
  maxOutputBytes: number;
  /** If true, kills all guest processes of the runner user on timeout. */
  disposable: boolean;
}

interface RunOptions extends ExecOptions {
  root?: boolean;
  stdin?: string;
}

export class Machine implements Vm {
  readonly box: Box;
  readonly #options: MachineOptions;
  readonly #destroy: () => Promise<void>;
  #closing: Promise<void> | undefined;
  #broken = false;

  constructor(box: Box, options: MachineOptions, destroy: () => Promise<void>) {
    this.box = box;
    this.#options = options;
    this.#destroy = destroy;
  }

  exec(command: string, args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    return this.run(command, args, options);
  }

  /** Exit code is `-1` if killed by a signal (including OOM), or `127` if the command could not start. */
  async run(command: string, args: readonly string[], options: RunOptions): Promise<ExecResult> {
    const { cwd = "/work", timeoutMs = DEFAULT_TIMEOUT_MS, signal, root, stdin } = options;
    signal?.throwIfAborted();
    if (this.#closing || this.#broken) throw new Error(rt("The VM has already stopped."));
    const stdout = new Output(this.#options.maxOutputBytes);
    const stderr = new Output(this.#options.maxOutputBytes);
    let handle: ExecHandle | undefined;

    const work = (async () => {
      handle = await this.box.execStreamWith(command, (e) => {
        e.args([...args]).cwd(cwd).user(root ? "0:0" : USER);
        return stdin === undefined ? e.stdinNull() : e.stdinBytes(Buffer.from(stdin));
      });
      // SDK 0.8.7 emits `undefined` when a process fails to start.
      for await (const event of handle as AsyncIterable<Awaited<ReturnType<ExecHandle["recv"]>> | undefined>) {
        if (!event) {
          stderr.push(Buffer.from(`Cannot start: ${command} (cwd: ${cwd})\n`));
          return 127;
        }
        if (event.kind === "stdout") stdout.push(event.data);
        else if (event.kind === "stderr") stderr.push(event.data);
        else if (event.kind === "exited") return event.code;
      }
      throw new Error(rt("Lost the connection to the VM while running a command."));
    })();

    const stop = Promise.withResolvers<"timeout" | "abort">();
    const timer = setTimeout(() => stop.resolve("timeout"), timeoutMs);
    const onAbort = () => stop.resolve("abort");
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const outcome = await Promise.race([work, stop.promise]);
      if (typeof outcome === "number") {
        return { code: outcome, stdout: `${stdout}`, stderr: `${stderr}`, timedOut: false };
      }
      work.catch(() => {});
      await this.#reap(handle);
      signal?.throwIfAborted();
      return { code: null, stdout: `${stdout}`, stderr: `${stderr}`, timedOut: true };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Ensures timed-out processes don't linger. Kills the whole VM if cleanup cannot be confirmed. */
  async #reap(handle: ExecHandle | undefined) {
    const within = <T>(p: Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out")), 5000);
        p.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    try {
      if (!handle) throw new Error("still starting");
      await within(handle.kill());
      // Killing only the leader leaves detached children running; wipe every process owned by the runner user.
      if (this.#options.disposable) {
        const r = await within(this.box.execWith("sh", (e) => e.args(["-c", "kill -9 -1"]).user(USER).cwd("/")));
        if (r.code !== 0) throw new Error("cannot stop");
      }
    } catch {
      this.#broken = true;
      await this.box.kill().catch(() => {}); // `close()` retries cleanup if anything remains.
    }
  }

  async writeFile(path: string, content: string): Promise<void> {
    if (!path.startsWith("/")) throw new Error(`Not an absolute path: ${path}`);
    const script = 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"';
    const r = await this.run("sh", ["-c", script, "sh", path], { cwd: "/", stdin: content });
    if (r.code !== 0) throw new Error(rt("Cannot write to the VM: {0}: {1}", path, r.stderr.trim()));
  }

  /** Copies a file from a disposable VM into `dir`, checking type and size first since its contents are untrusted. */
  async take(path: string, dir: string): Promise<VmFile> {
    const size = await this.run("stat", ["-c", "%F %s", path], { cwd: "/" });
    const bytes = /^regular file (\d+)$/.exec(size.stdout.trim())?.[1];
    if (size.code !== 0 || bytes === undefined) throw new Error(rt("Not a regular file in the VM: {0}", path));
    if (Number(bytes) > MAX_TAKEN_BYTES) throw new Error(rt("The compiled program is too large ({0} MiB).", Math.round(Number(bytes) / 1024 / 1024)));
    // `copyToHost` occasionally drops mid-transfer; on failure, delete the partial file and retry once under a fresh name.
    for (let attempt = 0; ; attempt++) {
      const hostPath = join(dir, `taken-${randomBytes(6).toString("hex")}`);
      try {
        await this.box.fs().copyToHost(path, hostPath);
        return { hostPath, remove: () => rm(hostPath, { force: true }) };
      } catch (error) {
        await rm(hostPath, { force: true }).catch(() => {});
        if (attempt >= 1) throw error;
      }
    }
  }

  async put(file: VmFile, path: string): Promise<void> {
    await this.box.fs().copyFromHost(file.hostPath, path);
    const r = await this.run("chmod", ["755", path], { cwd: "/", root: true });
    if (r.code !== 0) throw new Error(rt("Cannot write to the VM: {0}: {1}", path, r.stderr.trim()));
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#destroy());
  }
}

/** Owns all VMs and snapshots created during a single scan. */
export class Machines {
  readonly #prefix = `plastic-${process.pid}-${randomBytes(4).toString("hex")}`;
  readonly #stopped = new AbortController();
  readonly #starting = new Set<Promise<unknown>>();
  readonly #boxes = new Map<string, Machine | undefined>();
  readonly #snapshots: SnapshotCreateResult[] = [];
  #count = 0;
  #closing: Promise<void> | undefined;

  create(kind: string, options: MachineOptions, signal: AbortSignal, configure: (b: SandboxBuilder) => SandboxBuilder) {
    return this.#start(kind, options, signal, async (name) =>
      configure((await sdk()).Sandbox.builder(name).user(USER).security("restricted")).createWithProgress(),
    );
  }

  /** Restores from a snapshot. Permits only public egress when `allowInternet` is true; otherwise disables networking. */
  restore(
    kind: string,
    from: RestorableSnapshot,
    options: MachineOptions,
    signal: AbortSignal,
    configure: (b: RestoreBuilder) => RestoreBuilder,
    allowInternet = false,
  ) {
    return this.#start(kind, options, signal, async (name) => {
      const policy = allowInternet ? await publicInternet() : undefined;
      const target = restoreTarget(from);
      return target.spawnSandboxWithProgressWith((b) => {
        const next = configure(b.name(name).user(USER).security("restricted"));
        return policy ? next.network((n) => n.policy(policy)) : next.disableNetwork();
      });
    });
  }

  /** Stops the VM, snapshots its disk state, and disposes the original VM. */
  async snapshot(machine: Machine, name: string, signal: AbortSignal): Promise<SnapshotCreateResult> {
    signal.throwIfAborted();
    await machine.box.stop();
    const saving = machine.box.snapshot(`${this.#prefix}-${name}`).then((s) => (this.#snapshots.push(s), s));
    const result = await this.#track(saving);
    await machine.close();
    signal.throwIfAborted();
    return result;
  }

  /**
   * Saves a named cache snapshot reusable across resumes/rescans.
   * Not deleted by `close()`; managed by cache LRU eviction instead.
   */
  async snapshotCached(machine: Machine, exactName: string, signal: AbortSignal): Promise<SnapshotCreateResult> {
    signal.throwIfAborted();
    await machine.box.stop();
    const saving = machine.box.snapshot(exactName);
    const result = await this.#track(saving);
    await machine.close();
    signal.throwIfAborted();
    return result;
  }

  /** Waits for in-flight starts/snapshots, then tears down all VMs and snapshots. */
  close(): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#stopped.abort(new Error(rt("The scan environment has been closed.")));
      while (this.#starting.size > 0) await Promise.allSettled(this.#starting);
      const errors: unknown[] = [];
      const attempt = (work: Promise<unknown>) => work.catch((e) => void errors.push(e));
      // Only failed boxes remain in `#boxes`, so retry destroying them once more.
      await Promise.allSettled([...this.#boxes].map(([name, machine]) => machine?.close() ?? this.#destroy(name)));
      await Promise.all([...this.#boxes.keys()].map((name) => attempt(this.#destroy(name))));
      // Snapshots can depend on earlier ones, so remove newest first.
      for (const snapshot of this.#snapshots.splice(0).reverse()) await attempt(snapshot.snapshot.remove());
      if (this.#boxes.size > 0 || errors.length > 0) throw new AggregateError(errors, rt("Could not clean up part of the scan environment."));
    })());
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#starting.add(work);
    const done = () => void this.#starting.delete(work);
    work.then(done, done);
    return work;
  }

  #start(kind: string, options: MachineOptions, outer: AbortSignal, begin: (name: string) => Promise<CreationProgressCreate>) {
    const signal = AbortSignal.any([outer, this.#stopped.signal]);
    signal.throwIfAborted();
    const name = `${this.#prefix}-${kind}${++this.#count}`;
    return this.#track(
      (async () => {
        this.#boxes.set(name, undefined);
        let creation: CreationProgressCreate | undefined;
        const cancel = () => creation?.cancel();
        signal.addEventListener("abort", cancel, { once: true });
        try {
          creation = await begin(name);
          if (signal.aborted) cancel();
          const box = await creation.awaitSandbox();
          const machine = new Machine(box, options, () => this.#destroy(name));
          this.#boxes.set(name, machine);
          signal.throwIfAborted();
          return machine;
        } catch (error) {
          await this.#destroy(name).catch(() => {}); // `close()` retries cleanup if anything remains.
          signal.throwIfAborted();
          throw error;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      })(),
    );
  }

  async #destroy(name: string) {
    const { Sandbox, SandboxNotFoundError } = await sdk();
    try {
      const box = this.#boxes.get(name)?.box ?? (await Sandbox.get(name));
      await box.kill().catch(() => {}); // May already be stopped.
      await box.destroy();
    } catch (error) {
      if (!(error instanceof SandboxNotFoundError)) throw error;
    }
    this.#boxes.delete(name);
  }
}

/** Returns true if the PID encoded in `name` no longer exists. */
function abandoned(name: string, pattern: RegExp): boolean {
  const pid = pattern.exec(name)?.[1];
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** Removes leftover VMs and snapshots from dead processes (e.g. after a crash or SIGKILL). */
export async function removeLeftovers() {
  const { Sandbox, Snapshot } = await sdk();
  const ours = (item: { name: string }) => abandoned(item.name, /^plastic-(\d+)-[0-9a-f]{8}-/);
  await sweep(async () => (await Sandbox.list()).sandboxes.filter(ours), async (box) => {
    await box.kill().catch(() => {});
    await box.destroy();
  });
  await sweep(async () => (await Snapshot.list()).filter(ours), (snapshot) => snapshot.remove());
}

/** Base snapshots cannot be removed before their children; loop until no more items can be deleted. */
export async function sweep<T>(list: () => Promise<T[]>, remove: (item: T) => Promise<unknown>) {
  for (let left = await list(), before = Infinity; left.length > 0 && left.length < before; ) {
    before = left.length;
    for (const item of left) await remove(item).catch(() => {});
    left = await list();
  }
}

const TEMP_NAME = /^plastic-(\d+)-[A-Za-z0-9]{6}$/;

/** Temp directory for staged target copies; also registered to be removed on process exit. */
export async function makeTemp(parent = tmpdir()) {
  const path = await mkdtemp(join(parent, `plastic-${process.pid}-`));
  const onExit = () => rmSync(path, { recursive: true, force: true });
  process.once("exit", onExit);
  return {
    path,
    async remove() {
      await rm(path, { recursive: true, force: true });
      process.off("exit", onExit);
    },
  };
}

/** Removes temp directories left behind by dead processes. Only touches real dirs owned by the current UID. */
export async function removeLeftoverTemps(parent = tmpdir()) {
  for (const name of await readdir(parent)) {
    if (!abandoned(name, TEMP_NAME)) continue;
    const path = join(parent, name);
    const info = await lstat(path).catch(() => null);
    if (info?.isDirectory() && info.uid === process.getuid?.()) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}
