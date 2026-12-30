// Copies the target codebase and provisions three VM roles (workspace / prepare / runner).
// Target source never enters a networked VM: the dependency-fetch VM receives only manifests,
// its disk state is snapshotted, and source is unpacked only after restoring offline.
// The sole exception is a runner VM with `allowInternet`, which may reach only public destinations.
// JS/Python preparation lives here; Rust/Go preparation lives in `native.ts`.
import { rt, t } from "../i18n/index.ts";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { SandboxBuilder, SnapshotCreateResult } from "microsandbox";
import type { Language, OpenProject, RunnerVm, SetupStatus, SourceFile } from "../contracts.ts";
import { abortable } from "../engine/tools.ts";
import { detectLanguages, isCompiled, LANGUAGE, LANGUAGES, unsupportedWarning } from "../languages/index.ts";
import { copyProject } from "./copy.ts";
import { type Machine, type MachineOptions, Machines, makeTemp, publicInternet, removeLeftovers, removeLeftoverTemps, type RestorableSnapshot, sdk } from "./machines.ts";
import { buildCpus, buildMemory, prepareNative, type Ready } from "./native.ts";
import { makeTar, must, spareMemory, unpack, WORKSPACE_MEMORY_MIB } from "./shared.ts";

const NODE_IMAGE = "node:22"; // Also includes python3 (3.11).
const PYTHON_IMAGE = "python:3.12";
const RUNNER: MachineOptions = { maxOutputBytes: 1024 * 1024, disposable: true };
// Give workspace a larger output cap so search/listing results aren't silently truncated.
const WORKSPACE: MachineOptions = { maxOutputBytes: 16 * 1024 * 1024, disposable: false };
const RUNNER_MEMORY_MIB = 768;
const PREPARE_MEMORY_MIB = 1536; // Allocated on demand; needed to resolve large dependency trees.
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const WORKSPACE_SECONDS = 24 * 3600;
const RUNNER_SECONDS = 3600;

const TSX_LOADER = "/deps/tools/node_modules/tsx/dist/loader.mjs";
const ENV = {
  HOME: "/home/pf",
  LANG: "C.UTF-8",
  NO_COLOR: "1",
  PYTHONPATH: "/work:/work/src:/deps/python:/deps/pytest",
  PYTHONDONTWRITEBYTECODE: "1",
  NODE_PATH: "/work/node_modules",
};

const JS_MANIFEST = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/;
const PY_MANIFEST = /(^|\/)(requirements[^/]*\.txt|constraints[^/]*\.txt|requirements\/[^/]+\.txt|pyproject\.toml|Pipfile|setup\.cfg)$/;
const NOT_OURS = /(^|\/)(tests?|__tests__|fixtures?|examples?|samples?|docs?|templates?)\//i;

/** Picks only manifests required for dependency installation, skipping sample/fixture files. */
export function selectManifests(files: readonly SourceFile[], languages: readonly Language[]): string[] {
  return files
    .map((f) => f.path)
    .filter((p) => p.split("/").length <= 4 && !NOT_OURS.test(p))
    .filter((p) => (languages.includes("javascript") && JS_MANIFEST.test(p)) || (languages.includes("python") && PY_MANIFEST.test(p)));
}

/** Reserve half the host CPUs so VMs don't starve the host and distort timeout measurements. */
const spareCpus = (cpus: number) => Math.floor(cpus / 2);

/** Max concurrent normal runner VMs. If `cpus` is omitted, limits by memory only. */
export function runnerLimit(requested: number, totalBytes: number, cpus = Infinity): number {
  return Math.max(1, Math.min(requested, Math.floor(spareMemory(totalBytes) / RUNNER_MEMORY_MIB), spareCpus(cpus)));
}

/** Memory and CPU allocated to a disposable runner VM (and reserved from `Slots`). */
export const vmSize = (build: boolean, totalBytes = totalmem(), cpus = availableParallelism()) =>
  build ? { memory: buildMemory(totalBytes), cpus: buildCpus(cpus) } : { memory: RUNNER_MEMORY_MIB, cpus: 1 };

/** Resource limiter sized for the host machine: memory (MiB), CPUs, and VM count. */
export const vmSlots = (maxRunners = Infinity, totalBytes = totalmem(), cpus = availableParallelism()) =>
  new Slots(spareMemory(totalBytes), spareCpus(cpus), maxRunners);

export const openProject: OpenProject = async (targetDir, { signal, maxRunners, allowInternet = false, backgroundNative = false, onProgress = () => {} }) => {
  signal.throwIfAborted();
  await removeLeftoverTemps();
  const { path: temp, remove: removeTemp } = await makeTemp();
  const machines = new Machines();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= machines.close().finally(removeTemp));

  try {
    onProgress(t("Copying the target"));
    const source = join(temp, "source");
    const { files, excluded, assets } = await copyProject(targetDir, source, signal);
    const sourceTar = await makeTar(source, signal);
    const languages = detectLanguages(files);

    onProgress(t("Starting the VM used for reading the code"));
    await removeLeftovers();
    const workspace = await machines.create("workspace", WORKSPACE, signal, (b) =>
      offline(b, NODE_IMAGE, WORKSPACE_MEMORY_MIB).maxDurationSeconds(WORKSPACE_SECONDS),
    );
    await unpack(workspace, sourceTar, signal);

    const setup: SetupStatus = { languages, ready: true, notes: [] };
    const warning = unsupportedWarning(files);
    if (warning) {
      onProgress(t("Warning: {0}", warning));
      setup.limits = [warning];
    }
    const input = { assetsTar: assets && (await makeTar(assets, signal)), machines, temp, source, sourceTar, files, languages, allowInternet, signal, onProgress, setup };
    const ready = new Map<Language, Ready>();
    const scripts = languages.filter((l) => !isCompiled(l));
    let fallback: Ready | undefined;
    if (scripts.length > 0 || languages.length === 0) {
      fallback = await prepare({ ...input, languages: scripts });
      for (const language of scripts) ready.set(language, fallback);
    }
    const nativeAbort = new AbortController();
    const nativeSignal = AbortSignal.any([signal, nativeAbort.signal]);
    const nativeInput = { ...input, signal: nativeSignal };
    const nativePending = new Map<Language, Promise<Ready | undefined>>();
    const nativeLangs = (["rust", "go"] as const).filter((l) => languages.includes(l));
    let nativeChain: Promise<void> = Promise.resolve();
    const cleanupSourceTemp = async () => {
      // Source copy is no longer needed; keep the temp dir for passing compiled binaries between VMs.
      for (const name of await readdir(temp).catch(() => [])) {
        if (name.startsWith("taken-")) continue;
        await rm(join(temp, name), { recursive: true, force: true }).catch(() => {});
      }
    };
    if (nativeLangs.length > 0) {
      // Build Rust and Go serially to avoid memory pressure. When `backgroundNative=true`, runs concurrently with reading/mapping.
      for (const language of nativeLangs) {
        const done = nativeChain.then(async (): Promise<Ready | undefined> => {
          if (nativeSignal.aborted) return undefined;
          try {
            const built = await prepareNative(language, nativeInput);
            ready.set(language, built);
            return built;
          } catch (error) {
            if (nativeSignal.aborted) return undefined;
            setup.ready = false;
            (setup.failedLanguages ??= []).push(language);
            (setup.limits ??= []).push(
              rt("Bugs in {0} code cannot be confirmed, because it could not be prepared: {1}", LANGUAGE[language].label, (error as Error).message.slice(0, 400)),
            );
            return undefined;
          }
        });
        nativePending.set(language, done);
        nativeChain = done.then(() => {});
      }
      nativeChain = nativeChain.finally(cleanupSourceTemp);
      if (!backgroundNative) await nativeChain;
    } else {
      await cleanupSourceTemp();
    }

    if (maxRunners !== undefined) {
      const limit = runnerLimit(maxRunners, totalmem(), availableParallelism());
      if (limit < maxRunners) onProgress(t("Reducing concurrent execution VMs from {0} to {1} to leave spare memory and CPU", maxRunners, limit));
    }
    const slots = vmSlots(maxRunners);
    const runnerCap = runnerLimit(maxRunners ?? 4, totalmem(), availableParallelism());
    const pool = new RunnerPool<RestorableSnapshot, RunnerVm>(
      runnerCap >= 2 ? Math.min(2, runnerCap - 1) : 0,
      (stateKey, poolSignal) => {
        const entry = [...ready.values(), ...(fallback ? [fallback] : [])].find((r) => r.snapshot === stateKey);
        if (!entry) return undefined;
        const { memory, cpus } = vmSize(false);
        const release = slots.tryAcquire(memory, cpus, 1);
        if (!release) return undefined;
        return machines
          .restore("runner", entry.snapshot, RUNNER, poolSignal, (b) => b.cpus(cpus).memory(memory).envs(entry.env).maxDurationSeconds(RUNNER_SECONDS), allowInternet)
          .then((machine): RunnerVm => ({
            exec: (command, args, options) => machine.exec(command, args, options),
            writeFile: (path, content) => machine.writeFile(path, content),
            take: (path) => machine.take(path, temp),
            put: (file, path) => machine.put(file, path),
            close: () => machine.close().catch(() => {}).finally(release),
          }))
          .catch((error) => {
            release();
            throw error;
          });
      },
      (vm) => vm.close(),
    );
    return {
      files,
      excluded,
      setup,
      workspace,
      async newRunner(runnerSignal, { language = languages[0], build = false } = {}) {
        const pending = language ? nativePending.get(language) : undefined;
        if (pending && !ready.has(language!)) {
          await abortable(pending, runnerSignal);
        }
        const state = (language && ready.get(language)) ?? (language && isCompiled(language) ? undefined : fallback);
        if (!state) throw new Error(`${language ? rt("{0} code cannot be run in this project.", LANGUAGE[language].label) : rt("This code cannot be run in this project.")} ${(setup.limits ?? []).join(" ")}`.trim());
        if (!build) {
          const warmed = pool.take(state.snapshot);
          if (warmed) {
            pool.warm(state.snapshot);
            return warmed;
          }
          await pool.evictAll();
        } else {
          await pool.evictAll();
        }
        const { memory, cpus } = vmSize(build);
        const release = await slots.acquire(runnerSignal, memory, cpus, 1);
        try {
          const machine = await machines.restore("runner", state.snapshot, RUNNER, runnerSignal, (b) =>
            b.cpus(cpus).memory(memory).envs(state.env).maxDurationSeconds(RUNNER_SECONDS),
            allowInternet,
          );
          if (!build) pool.warm(state.snapshot);
          return {
            exec: (command, args, options) => machine.exec(command, args, options),
            writeFile: (path, content) => machine.writeFile(path, content),
            take: (path) => machine.take(path, temp),
            put: (file, path) => machine.put(file, path),
            // Ignore close errors so results aren't lost; ProjectSandbox.close cleans up any leftovers.
            close: () => machine.close().catch(() => {}).finally(release),
          };
        } catch (error) {
          release();
          throw error;
        }
      },
      close() {
        nativeAbort.abort(new Error(rt("The scan environment has been closed.")));
        slots.close();
        return nativeChain
          .catch(() => {})
          .then(() => pool.close())
          .finally(close);
      },
    };
  } catch (error) {
    await close().catch((e) => onProgress(t("Cleanup failed: {0}", (e as Error).message)));
    signal.throwIfAborted();
    throw error;
  }
};

async function prepare(input: {
  machines: Machines;
  temp: string;
  source: string;
  sourceTar: string;
  files: readonly SourceFile[];
  languages: Language[];
  allowInternet: boolean;
  signal: AbortSignal;
  onProgress: (message: string) => void;
  setup: SetupStatus;
}): Promise<Ready> {
  const { machines, temp, source, sourceTar, files, languages, allowInternet, signal, onProgress, setup } = input;
  let tsx = false; // Whether `tsx` is available to execute TypeScript.
  const js = languages.includes("javascript");
  const python = languages.includes("python");
  const typescript = files.some((f) => /\.([cm]?ts|[jt]sx)$/.test(f.path) && !f.path.endsWith(".d.ts"));
  const image = python && !js ? PYTHON_IMAGE : NODE_IMAGE;
  if (languages.length === 0) setup.notes.push(rt("No files in a supported language ({0}).", LANGUAGES.map((l) => LANGUAGE[l].label).join(", ")));
  if (js && python) setup.notes.push(rt("The project contains both JavaScript and Python, so Python runs on 3.11 (3.12 for Python-only projects)."));

  const manifests = selectManifests(files, languages);
  let saved: SnapshotCreateResult | undefined;
  if (python || typescript || manifests.some((p) => p.endsWith("package.json"))) {
    onProgress(t("Fetching dependencies"));
    try {
      saved = await installDependencies();
    } catch (error) {
      signal.throwIfAborted();
      setup.ready = false;
      tsx = false;
      setup.notes.push(rt("Could not fetch dependencies: {0}", (error as Error).message.slice(0, 400)));
    }
  }

  onProgress(t("Saving the state used for execution"));
  const base = saved
    ? await machines.restore("base", saved, RUNNER, signal, (b) => b.cpus(1).memory(RUNNER_MEMORY_MIB).maxDurationSeconds(RUNNER_SECONDS))
    : await machines.create("base", RUNNER, signal, (b) => offline(b, image, RUNNER_MEMORY_MIB).maxDurationSeconds(RUNNER_SECONDS));
  await unpack(base, sourceTar, signal);
  // Symlink node_modules into /repro so ESM repros can resolve the target's packages.
  const modules = await must(base, "find", ["/work", "-maxdepth", "4", "-name", "node_modules", "-prune", "-print"], { signal });
  const nearest = modules.trim().split("\n").sort((a, b) => a.length - b.length)[0];
  if (nearest) await must(base, "ln", ["-s", nearest, "/repro/node_modules"], { signal });
  return { snapshot: await machines.snapshot(base, "ready", signal), env: environment(tsx) };

  async function installDependencies() {
    const { NetworkPolicy } = await sdk();
    const open = allowInternet ? await publicInternet() : undefined;
    const dir = join(temp, "manifests");
    await mkdir(dir);
    for (const path of manifests) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await copyFile(join(source, path), join(dir, path));
    }
    // Pass an empty stub so the installer only knows `setup.py` exists without seeing its contents.
    if (files.some((f) => f.path === "setup.py")) await writeFile(join(dir, "setup.py"), "");
    const machine = await machines.create("prepare", { ...RUNNER, maxOutputBytes: 4 * 1024 * 1024 }, signal, (b) => {
      const base = b
        .image(image)
        .cpus(2)
        .memory(PREPARE_MEMORY_MIB)
        .envs({ HOME: ENV.HOME, LANG: ENV.LANG, NO_COLOR: "1" })
        .maxDurationSeconds(RUNNER_SECONDS);
      if (open) return base.network((n) => n.policy(open));
      return base
        .network((n) =>
          n.policy(
            ["registry.npmjs.org", "pypi.org", "files.pythonhosted.org"].reduce(
              (policy, domain) => policy.egress((e) => e.tcp().port(443).allowDomain(domain)),
              NetworkPolicy.builder().defaultDeny().egress((e) => e.udp().tcp().port(53).allowHost()),
            ),
          ),
        )
        .interceptTls(); // TLS inspection is required for domain-level egress allowlists.
    });
    try {
      await unpack(machine, await makeTar(dir, signal), signal);
      if (js) await install(machine, "node", "install-js.mjs", typescript ? ["--tsx"] : []);
      if (python) await install(machine, "python3", "install-py.py", []);
      await must(machine, "sh", ["-c", "rm -rf /home/pf/.npm /home/pf/.cache /tmp/* /work/setup.py"], { signal });
      return await machines.snapshot(machine, "deps", signal);
    } finally {
      await machine.close();
    }
  }

  async function install(machine: Machine, command: string, script: string, args: string[]) {
    const path = `/deps/${script}`;
    await machine.writeFile(path, await readFile(new URL(`./guest/${script}`, import.meta.url), "utf8"));
    const r = await machine.exec(command, [path, ...args], { signal, timeoutMs: INSTALL_TIMEOUT_MS });
    if (r.timedOut) throw new Error(rt("Timed out."));
    if (r.code !== 0) throw new Error(rt("{0} failed with exit code {1}: {2}", script, String(r.code), r.stderr.trim().slice(-300)));
    const result = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as { ready: boolean; notes: string[]; tsx?: boolean };
    setup.ready &&= result.ready;
    setup.notes.push(...result.notes.slice(0, 20));
    tsx ||= result.tsx ?? false;
  }
}

const environment = (tsx: boolean) => ({
  ...ENV,
  NODE_OPTIONS: tsx ? `--import=${TSX_LOADER}` : "--experimental-transform-types --disable-warning=ExperimentalWarning",
});

const offline = (b: SandboxBuilder, image: string, memoryMiB: number) =>
  b.image(image).cpus(1).memory(memoryMiB).envs(ENV).disableNetwork();

/** FIFO multi-resource semaphore (memory, CPU, VM count) with abort support. */
export class Slots {
  readonly #limits: readonly number[];
  readonly #free: number[];
  readonly #waiting: Array<{ need: readonly number[]; enter: () => void }> = [];
  readonly #closed = new AbortController();
  constructor(...limits: number[]) {
    this.#limits = limits.map((limit) => Math.max(1, limit));
    this.#free = [...this.#limits];
  }

  /** Acquires `amounts` (default 1 per resource) atomically in FIFO order, clamping requests to capacity. Release function is idempotent. */
  async acquire(outer: AbortSignal, ...amounts: number[]): Promise<() => void> {
    const signal = AbortSignal.any([outer, this.#closed.signal]);
    signal.throwIfAborted();
    const need = this.#limits.map((limit, i) => Math.min(amounts[i] ?? 1, limit));
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        this.#waiting.splice(this.#waiting.indexOf(item), 1);
        this.#next(); // Removing a large waiter can unblock smaller waiters behind it.
        reject(signal.reason);
      };
      const item = {
        need,
        enter: () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.#waiting.push(item);
      this.#next();
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      need.forEach((n, i) => (this.#free[i]! += n));
      this.#next();
    };
  }

  /** Non-blocking acquire used for pre-warming VMs only when no callers are queued. */
  tryAcquire(...amounts: number[]): (() => void) | undefined {
    if (this.#closed.signal.aborted || this.#waiting.length > 0) return undefined;
    const need = this.#limits.map((limit, i) => Math.min(amounts[i] ?? 1, limit));
    if (!need.every((n, i) => n <= this.#free[i]!)) return undefined;
    need.forEach((n, i) => (this.#free[i]! -= n));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      need.forEach((n, i) => (this.#free[i]! += n));
      this.#next();
    };
  }

  // Strict head-of-line FIFO prevents large multi-CPU/high-memory build VMs from starving behind small runner VMs.
  #next() {
    while (this.#waiting.length > 0 && this.#waiting[0]!.need.every((n, i) => n <= this.#free[i]!)) {
      const { need, enter } = this.#waiting.shift()!;
      need.forEach((n, i) => (this.#free[i]! -= n));
      enter();
    }
  }

  close() {
    this.#closed.abort(new Error(rt("The scan environment has been closed.")));
  }
}

/** Background pool that pre-warms clean disposable VMs when slots are free and closes them on shutdown. */
export class RunnerPool<K, V> {
  readonly #maxPerKey: number;
  readonly #create: (key: K, signal: AbortSignal) => Promise<V> | undefined;
  readonly #destroy: (vm: V) => Promise<void>;
  readonly #idle = new Map<K, V[]>();
  readonly #warming = new Map<K, number>();
  readonly #inFlight = new Set<Promise<void>>();
  readonly #closed = new AbortController();

  constructor(maxPerKey: number, create: (key: K, signal: AbortSignal) => Promise<V> | undefined, destroy: (vm: V) => Promise<void>) {
    this.#maxPerKey = Math.max(0, maxPerKey);
    this.#create = create;
    this.#destroy = destroy;
  }

  take(key: K): V | undefined {
    if (this.#closed.signal.aborted) return undefined;
    return this.#idle.get(key)?.pop();
  }

  warm(key: K): void {
    if (this.#closed.signal.aborted || this.#maxPerKey === 0) return;
    const idleCount = this.#idle.get(key)?.length ?? 0;
    const warmCount = this.#warming.get(key) ?? 0;
    if (idleCount + warmCount >= this.#maxPerKey) return;
    const pending = this.#create(key, this.#closed.signal);
    if (!pending) return;
    this.#warming.set(key, warmCount + 1);
    const tracked = pending
      .then(
        async (vm) => {
          if (this.#closed.signal.aborted) {
            await this.#destroy(vm).catch(() => {});
            return;
          }
          const list = this.#idle.get(key) ?? [];
          if (list.length >= this.#maxPerKey) {
            await this.#destroy(vm).catch(() => {});
            return;
          }
          list.push(vm);
          this.#idle.set(key, list);
        },
        () => {},
      )
      .finally(() => {
        this.#warming.set(key, Math.max(0, (this.#warming.get(key) ?? 1) - 1));
        this.#inFlight.delete(tracked);
      });
    this.#inFlight.add(tracked);
  }

  /** Releases idle pre-warmed VMs to free memory and CPU before a larger acquisition (e.g. a build VM). */
  async evictAll(): Promise<void> {
    const vms: V[] = [];
    for (const list of this.#idle.values()) vms.push(...list);
    this.#idle.clear();
    await Promise.all(vms.map((vm) => this.#destroy(vm).catch(() => {})));
  }

  async close(): Promise<void> {
    if (!this.#closed.signal.aborted) this.#closed.abort(new Error(rt("The scan environment has been closed.")));
    await Promise.all([...this.#inFlight]);
    await this.evictAll();
  }
}
