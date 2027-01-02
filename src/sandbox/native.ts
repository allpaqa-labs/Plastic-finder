// Rust and Go preparation: fetch dependencies in a networked VM with manifests only,
// then pre-compile the target in an offline VM so build scripts never run with network access.
import { rt, t } from "../i18n/index.ts";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { availableParallelism, totalmem } from "node:os";
import { dirname, join } from "node:path";
import type { SetupStatus, SourceFile, UnrunnablePath, Vm } from "../contracts.ts";
import { COVER_FLAGS, mainTest, workEnv } from "../languages/go.ts";
import { compile, errorsOf, hasUnitTests, isWasmComponent, needsFeatures, type Package, parsePackages, RUSTC_WRAPPER, RUSTC_WRAPPER_SCRIPT, targetFlags } from "../languages/rust.ts";
import { type Machine, type MachineOptions, type Machines, msbHome, publicInternet, type RestorableSnapshot, sdk } from "./machines.ts";
import { makeTar, must, spareMemory, unpack } from "./shared.ts";

export interface NativeInput {
  machines: Machines;
  temp: string;
  source: string;
  sourceTar: string;
  /** Binary files that may be embedded at compile time. */
  assetsTar: string | null;
  files: readonly SourceFile[];
  allowInternet: boolean;
  signal: AbortSignal;
  onProgress: (message: string) => void;
  setup: SetupStatus;
}

/** Restorable VM snapshot and the environment variables used when booting it. */
export interface Ready {
  snapshot: RestorableSnapshot;
  env: Record<string, string>;
}

/** Bump when the tools installed by `fetch` or what `warm` records about the target change. */
const NATIVE_CACHE_VERSION = "v2";
const MAX_NATIVE_CACHE_ENTRIES = 2;

export interface NativeCacheEntry {
  kind: "rust" | "go";
  depsKey: string;
  depsName: string;
  readyKey?: string;
  readyName?: string;
  env: Record<string, string>;
  ready: boolean;
  limits: string[];
  unrunnablePaths?: UnrunnablePath[];
  lastUsedAt: number;
}

const cacheIndexPath = (home = msbHome()) => join(home, "plastic-native-cache.json");

/** Computes cache keys for native builds (deps-only and full-source ready snapshot). */
export async function nativeCacheKeys(
  kind: "rust" | "go",
  files: readonly SourceFile[],
  source: string,
  assetsTar: string | null = null,
): Promise<{ depsKey: string; readyKey: string }> {
  const tool = TOOLCHAINS[kind];
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const depsHash = createHash("sha256");
  depsHash.update(`${NATIVE_CACHE_VERSION}\0${kind}\0${tool.image}\0`);
  for (const [k, v] of Object.entries(tool.env).sort(([a], [b]) => a.localeCompare(b))) {
    depsHash.update(`${k}=${v}\0`);
  }
  for (const f of sorted) {
    if (!tool.manifest.test(f.path)) continue;
    depsHash.update(`${f.path}\0`);
    if (f.hash) {
      depsHash.update(`${f.hash}\0`);
    } else {
      const content = await readFile(join(source, f.path)).catch(() => Buffer.from(`${f.bytes}:${f.lines}`));
      depsHash.update(content);
      depsHash.update("\0");
    }
  }
  const depsKey = depsHash.digest("hex").slice(0, 16);

  const readyHash = createHash("sha256");
  readyHash.update(`${depsKey}\0`);
  for (const f of sorted) {
    readyHash.update(`${f.path}\0${f.hash ?? `${f.bytes}:${f.lines}`}\0`);
  }
  if (assetsTar) {
    const info = await stat(assetsTar).catch(() => null);
    if (info) readyHash.update(`assets:${info.size}\0`);
  }
  const readyKey = readyHash.digest("hex").slice(0, 16);
  return { depsKey, readyKey };
}

export async function loadNativeCache(home = msbHome()): Promise<NativeCacheEntry[]> {
  try {
    const parsed = JSON.parse(await readFile(cacheIndexPath(home), "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as NativeCacheEntry[]) : [];
  } catch {
    return [];
  }
}

export async function saveNativeCache(entries: readonly NativeCacheEntry[], home = msbHome()): Promise<void> {
  await mkdir(home, { recursive: true }).catch(() => {});
  await writeFile(cacheIndexPath(home), JSON.stringify(entries, null, 2), "utf8").catch(() => {});
}

/** Selects entries over the LRU cap and returns snapshots to delete (`ready` first, skipping shared `deps`). */
export function planNativeCacheEviction(
  entries: readonly NativeCacheEntry[],
  maxEntries = MAX_NATIVE_CACHE_ENTRIES,
): { kept: NativeCacheEntry[]; removeSnapshots: string[] } {
  const ordered = [...entries].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  const kept = ordered.slice(0, maxEntries);
  const evicted = ordered.slice(maxEntries);
  const keptDeps = new Set(kept.map((e) => e.depsName));
  const removeSnapshots: string[] = [];
  for (const e of evicted) {
    if (e.readyName) removeSnapshots.push(e.readyName);
  }
  for (const e of evicted) {
    if (!keptDeps.has(e.depsName) && !removeSnapshots.includes(e.depsName)) removeSnapshots.push(e.depsName);
  }
  return { kept, removeSnapshots };
}

async function lookupSnapshot(name: string): Promise<RestorableSnapshot | undefined> {
  try {
    const { Snapshot } = await sdk();
    const found = await Snapshot.get(name);
    if (found && typeof found.spawnSandboxWithProgressWith === "function") return found;
  } catch {
    return undefined;
  }
  return undefined;
}

async function removeSnapshotByName(name: string): Promise<void> {
  try {
    const { Snapshot } = await sdk();
    const found = await Snapshot.get(name);
    await found?.remove();
  } catch {
    // Ignore if already deleted or currently in use by another process.
  }
}

const MACHINE: MachineOptions = { maxOutputBytes: 8 * 1024 * 1024, disposable: true };
const DISK_MIB = 24 * 1024; // Allocated sparsely on demand.
/** Compilation is long-running, so reserve host headroom for other work. */
export const buildCpus = (cpus = availableParallelism()) => Math.max(1, Math.min(4, Math.floor(cpus / 4)));
const CPUS = buildCpus();
const FETCH_TIMEOUT_MS = 15 * 60_000;
const BUILD_DEADLINE_MS = 25 * 60_000;
const VM_SECONDS = 3600;
const MAX_NOTED = 5;
/** Skip packages under examples, testdata, and test-only modules. */
const NOT_OURS = /(^|\/)(tests?|testdata|test[_-]?modules?|fixtures?|examples?|samples?|benches|fuzz|templates?)\//i;

/** Memory allocated for native build VMs. */
export function buildMemory(totalBytes = totalmem()): number {
  return Math.max(1024, Math.min(4096, spareMemory(totalBytes)));
}

const plain = { HOME: "/home/pf", LANG: "C.UTF-8", NO_COLOR: "1" };

interface Toolchain {
  label: string;
  image: string;
  domains: string[];
  env: Record<string, string>;
  /** Files needed to fetch deps. `stub` files are created empty so only their existence is signaled without exposing contents. */
  manifest: RegExp;
  stub?: RegExp;
  /** Fetches dependencies. Returned env vars are persisted into subsequent offline builds and runs. */
  fetch: (machine: Machine, input: NativeInput) => Promise<Record<string, string>>;
  /** Pre-compiles the target inside an offline VM. */
  warm: (machine: Machine, input: NativeInput) => Promise<void>;
}

export async function prepareNative(kind: "rust" | "go", input: NativeInput): Promise<Ready> {
  const { machines, temp, source, sourceTar, assetsTar, files, allowInternet, signal, onProgress, setup } = input;
  const tool = TOOLCHAINS[kind];
  const { NetworkPolicy } = await sdk();
  const open = allowInternet ? await publicInternet() : undefined;
  const memory = buildMemory();
  const useCache = process.env.PLASTIC_NO_BUILD_CACHE !== "1";
  const { depsKey, readyKey } = useCache
    ? await nativeCacheKeys(kind, files, source, assetsTar)
    : { depsKey: "", readyKey: "" };
  const depsName = `plastic-cache-${kind}-deps-${depsKey}`;
  const readyName = `plastic-cache-${kind}-ready-${readyKey}`;

  let entries = useCache ? await loadNativeCache() : [];
  if (useCache) {
    const hit = entries.find((e) => e.kind === kind && e.readyKey === readyKey && e.readyName === readyName);
    if (hit?.readyName) {
      const cachedReady = await lookupSnapshot(hit.readyName);
      if (cachedReady) {
        hit.lastUsedAt = Date.now();
        await saveNativeCache(entries);
        if (!hit.ready) setup.ready = false;
        if (hit.limits.length > 0) (setup.limits ??= []).push(...hit.limits);
        if (hit.unrunnablePaths?.length) (setup.unrunnablePaths ??= []).push(...hit.unrunnablePaths);
        onProgress(t("Reusing cached {0} build", tool.label));
        return { snapshot: cachedReady, env: { ...plain, ...hit.env } };
      }
    }
  }

  let env = tool.env;
  let fetched: RestorableSnapshot | undefined;
  let depsCached = false;
  if (useCache) {
    const depsHit = entries.find((e) => e.kind === kind && e.depsKey === depsKey && e.depsName === depsName);
    if (depsHit) {
      const cachedDeps = await lookupSnapshot(depsHit.depsName);
      if (cachedDeps) {
        fetched = cachedDeps;
        env = { ...tool.env, ...depsHit.env };
        depsCached = true;
        depsHit.lastUsedAt = Date.now();
        await saveNativeCache(entries);
        onProgress(t("Reusing cached {0} dependencies", tool.label));
      }
    }
  }

  if (!fetched) {
    onProgress(t("Fetching {0} dependencies", tool.label));
    const dir = join(temp, `manifests-${kind}`);
    await mkdir(dir);
    for (const { path } of files) {
      const stub = tool.stub?.test(path);
      if (!stub && !tool.manifest.test(path)) continue;
      await mkdir(dirname(join(dir, path)), { recursive: true });
      if (stub) await writeFile(join(dir, path), "");
      else await copyFile(join(source, path), join(dir, path));
    }
    const configure = { image: tool.image, disk: DISK_MIB };
    const fetcher = await machines.create(`${kind}-fetch`, MACHINE, signal, (b) => {
      const base = b.image(configure.image).rootDisk(configure.disk).cpus(CPUS).memory(memory).envs({ ...plain, ...tool.env }).maxDurationSeconds(VM_SECONDS);
      if (open) return base.network((n) => n.policy(open));
      return base
        .network((n) =>
          n.policy(
            tool.domains.reduce(
              (policy, domain) => policy.egress((e) => e.tcp().port(443).allowDomain(domain)),
              NetworkPolicy.builder().defaultDeny().egress((e) => e.udp().tcp().port(53).allowHost()),
            ),
          ),
        )
        .interceptTls();
    });
    try {
      await unpack(fetcher, await makeTar(dir, signal), signal);
      env = { ...env, ...(await tool.fetch(fetcher, input)) };
      if (useCache) {
        try {
          fetched = await machines.snapshotCached(fetcher, depsName, signal);
          depsCached = true;
        } catch {
          fetched = (await lookupSnapshot(depsName)) ?? (await machines.snapshot(fetcher, `${kind}-deps`, signal));
          depsCached = !("snapshot" in fetched);
        }
      } else {
        fetched = await machines.snapshot(fetcher, `${kind}-deps`, signal);
      }
    } finally {
      await fetcher.close();
    }
  }

  onProgress(t("Compiling the {0} code (this can take several minutes)", tool.label));
  const limitsBefore = setup.limits?.length ?? 0;
  const unrunnableBefore = setup.unrunnablePaths?.length ?? 0;
  const readyBefore = setup.ready;
  const base = await machines.restore(`${kind}-base`, fetched, MACHINE, signal, (b) =>
    b.cpus(CPUS).memory(memory).envs({ ...plain, ...env }).maxDurationSeconds(VM_SECONDS),
  );
  try {
    await unpack(base, sourceTar, signal);
    if (assetsTar) await unpack(base, assetsTar, signal);
    await tool.warm(base, input);
    const addedLimits = (setup.limits ?? []).slice(limitsBefore);
    const addedUnrunnable = (setup.unrunnablePaths ?? []).slice(unrunnableBefore);
    const warmReady = setup.ready || !readyBefore;
    let built: RestorableSnapshot;
    let readyCached = false;
    if (useCache && depsCached) {
      try {
        built = await machines.snapshotCached(base, readyName, signal);
        readyCached = true;
      } catch {
        built = (await lookupSnapshot(readyName)) ?? (await machines.snapshot(base, `${kind}-ready`, signal));
        readyCached = !("snapshot" in built);
      }
    } else {
      built = await machines.snapshot(base, `${kind}-ready`, signal);
    }
    if (useCache && depsCached) {
      entries = (await loadNativeCache()).filter((e) => !(e.kind === kind && e.readyKey === readyKey));
      entries.push({
        kind,
        depsKey,
        depsName,
        ...(readyCached && { readyKey, readyName }),
        env,
        ready: warmReady,
        limits: addedLimits,
        ...(addedUnrunnable.length > 0 && { unrunnablePaths: addedUnrunnable }),
        lastUsedAt: Date.now(),
      });
      const { kept, removeSnapshots } = planNativeCacheEviction(entries);
      await saveNativeCache(kept);
      for (const name of removeSnapshots) await removeSnapshotByName(name);
    }
    return { snapshot: built, env: { ...plain, ...env } };
  } catch (error) {
    await base.close().catch(() => {});
    signal.throwIfAborted();
    throw error;
  }
}

/** Records a preparation failure as a limit and continues so static scanning can still proceed. */
function failed({ setup }: NativeInput, message: string) {
  setup.ready = false;
  (setup.limits ??= []).push(message.replace(/\s+/g, " ").slice(0, 500));
}

const TOOLCHAINS: Record<"rust" | "go", Toolchain> = {
  rust: {
    label: "Rust",
    image: "rust:1-slim",
    domains: ["index.crates.io", "static.crates.io", "static.rust-lang.org"],
    env: {
      CARGO_TARGET_DIR: "/deps/target",
      CARGO_TERM_COLOR: "never",
      // Disable incremental cache during disposable pre-compilation so it doesn't bloat snapshots by gigabytes.
      CARGO_INCREMENTAL: "0",
      RUSTC_WORKSPACE_WRAPPER: RUSTC_WRAPPER,
      RUSTC_WRAPPER: "", // Clear repo wrappers like sccache that are not installed in the VM.
      // Redirected to a real path only during traced runs.
      LLVM_PROFILE_FILE: "/dev/null",
      RUSTUP_PERMIT_COPY_RENAME: "1",
    },
    manifest: /(^|\/)(Cargo\.(toml|lock)|rust-toolchain(\.toml)?|\.cargo\/config(\.toml)?)$/,
    stub: /\.rs$/, // Cargo refuses to parse Cargo.toml without the referenced `.rs` files present.
    fetch: fetchRust,
    warm: warmRust,
  },
  go: {
    label: "Go",
    image: "golang:1",
    domains: ["proxy.golang.org", "sum.golang.org", "storage.googleapis.com"],
    env: { GOPATH: "/deps/go", GOCACHE: "/deps/go-build", GOFLAGS: "-buildvcs=false", GOTELEMETRY: "off" },
    manifest: /(^|\/)(go\.(mod|sum|work|work\.sum)|vendor\/modules\.txt)$/,
    fetch: fetchGo,
    warm: warmGo,
  },
};

/** Directories containing `name`, sorted shallowest first. */
const foldersWith = (files: readonly SourceFile[], name: string) =>
  files
    .map((f) => f.path)
    .filter((p) => (p === name || p.endsWith(`/${name}`)) && !NOT_OURS.test(p) && !/(^|\/)vendor\//.test(p))
    .map((p) => (p === name ? "/work" : `/work/${p.slice(0, -name.length - 1)}`))
    .sort((a, b) => a.length - b.length);

const shown = (path: string) => path.replace(/^\/work\/?/, "") || ".";

/** Relative directory prefix for a Cargo manifest path inside `/work` ("" for root, otherwise trailing "/"). */
export function cratePrefix(manifestPath: string): string {
  const dir = shown(dirname(manifestPath));
  return dir === "." ? "" : `${dir}/`;
}

/** Marks one crate as unrunnable, leaving out crates nested in its folder (a root crate would otherwise cover the whole workspace). */
export function unrunnableCrate(p: Package, files: readonly SourceFile[], reason: string): UnrunnablePath {
  const prefix = cratePrefix(p.manifest_path);
  const except = files
    .filter((f) => f.path.endsWith("/Cargo.toml") && f.path.startsWith(prefix) && f.path !== `${prefix}Cargo.toml`)
    .map((f) => f.path.slice(0, -"Cargo.toml".length));
  return { prefix, ...(except.length > 0 && { except }), language: "rust", reason };
}

/** Builds `UnrunnablePath` records for Wasm component crates that cannot be compiled via plain `cargo test`. */
export function wasmUnrunnablePaths(packages: readonly Package[], files: readonly SourceFile[]): UnrunnablePath[] {
  return packages
    .filter(isWasmComponent)
    .map((p) => unrunnableCrate(p, files, rt("Crate {0} is a Wasm component (cargo-component) and cannot be compiled here.", p.name)));
}

function addUnrunnable(setup: SetupStatus, entry: UnrunnablePath) {
  const list = (setup.unrunnablePaths ??= []);
  if (!list.some((e) => e.prefix === entry.prefix && e.language === entry.language)) list.push(entry);
}

// ───── Rust ─────

async function fetchRust(machine: Machine, input: NativeInput) {
  const { files, signal } = input;
  const sh = (script: string, ...args: string[]) => machine.exec("sh", ["-c", script, "sh", ...args], { signal, timeoutMs: FETCH_TIMEOUT_MS });
  await machine.writeFile(RUSTC_WRAPPER, RUSTC_WRAPPER_SCRIPT);
  await must(machine, "chmod", ["755", RUSTC_WRAPPER], { signal });
  const env: Record<string, string> = {};

  // Install the Rust version pinned by the repo if possible; otherwise fall back to the image's default.
  const addTools = 'cd "$1" && rustup set profile minimal && rustup show active-toolchain >/dev/null 2>&1 || rustup toolchain install || exit 1; cd "$1" && rustup component add llvm-tools && { rustup component add clippy || :; }'; // Clippy only gives hints, so it may be missing.
  const pinned = files.map((f) => f.path).filter((p) => /(^|\/)rust-toolchain(\.toml)?$/.test(p) && !NOT_OURS.test(p));
  for (const dir of new Set(["/", ...pinned.map((p) => dirname(`/work/${p}`))])) {
    const r = await sh(addTools, dir);
    if (r.code === 0) continue;
    if (dir === "/") throw new Error(rt("could not install llvm-tools: {0}", r.stderr.trim().slice(-300)));
    env.RUSTUP_TOOLCHAIN = (await sh("cd / && rustup default")).stdout.split(" ")[0]!.trim();
    failed(input, rt("The Rust version asked for by {0} could not be installed, so {1} is used: {2}", `${shown(dir)}/rust-toolchain`, env.RUSTUP_TOOLCHAIN, r.stderr.trim().slice(-200)));
    break;
  }

  // Override cross-compile targets (e.g. wasm) so builds target the VM host triple.
  env.CARGO_BUILD_TARGET = (await sh('rustc -vV | sed -n "s/^host: //p"')).stdout.trim();

  for (const root of await workspaces(machine, input, env)) {
    if (await vendored(input, root)) continue; // Dependencies are vendored inside the repo.
    const fetch = 'cd "$1" && cargo fetch --target "$(rustc -vV | sed -n "s/^host: //p")"';
    const r = await machine.exec("env", [...pairs(env), "sh", "-c", fetch, "sh", root], { signal, timeoutMs: FETCH_TIMEOUT_MS });
    if (r.code !== 0) failed(input, rt("Could not fetch the {0} dependencies of {1}: {2}", "Rust", shown(root), r.timedOut ? rt("timed out") : errorsOf(r.stderr, 400)));
  }
  return env;
}

/** Whether `.cargo/config(.toml)` configures vendored dependencies from a local directory. */
async function vendored({ files, source }: NativeInput, root: string): Promise<boolean> {
  for (const { path } of files) {
    const at = /^(.*?)\/?\.cargo\/config(\.toml)?$/.exec(path);
    if (!at || !`${root}/`.startsWith(at[1] ? `/work/${at[1]}/` : "/work/")) continue;
    const text = await readFile(join(source, path), "utf8");
    if (/^\s*replace-with\s*=/m.test(text) && /^\s*directory\s*=/m.test(text)) return true;
  }
  return false;
}

const pairs = (env: Record<string, string>) => Object.entries(env).map(([k, v]) => `${k}=${v}`);

/** Collapses member crates into their enclosing Cargo workspace root. */
async function workspaces(machine: Machine, { files, signal }: NativeInput, env: Record<string, string>): Promise<string[]> {
  const roots = new Set<string>();
  for (const dir of foldersWith(files, "Cargo.toml")) {
    const r = await machine.exec("env", [...pairs(env), "cargo", "locate-project", "--workspace", "--message-format", "plain", "--manifest-path", `${dir}/Cargo.toml`], { signal, cwd: dir });
    const root = r.stdout.trim().replace(/\/Cargo\.toml$/, "");
    roots.add(r.code === 0 && root.startsWith("/work") ? root : dir);
  }
  return [...roots];
}

/**
 * Pre-compiles every unit-testable target of a crate. A repro needs only the one target containing its file, so a failing
 * target (e.g. a library whose own tests no longer compile) does not stop the rest. `broken` is set only when nothing can run.
 */
export async function warmCrate(vm: Vm, p: Package, until: number, signal: AbortSignal): Promise<{ problem?: string; partial?: boolean; broken?: string }> {
  const options = () => ({ signal, timeoutMs: Math.max(10_000, until - Date.now()) });
  let compiled = 0;
  let problem: string | undefined;
  let broken: string | undefined;
  for (const target of p.targets.filter((t) => hasUnitTests(t) && !needsFeatures(t))) {
    const args = targetFlags(target);
    let r = await compile(vm, p, args, options());
    // Retry single-threaded compilation if parallel rustc ran out of memory.
    if (r.code !== 0 && /signal: 9|SIGKILL|memory allocation/.test(r.stderr)) r = await compile(vm, p, ["-j", "1", ...args], options());
    if (r.code === 0) {
      compiled++;
      continue;
    }
    problem ??= r.timedOut ? rt("timed out") : errorsOf(r.stderr, 300);
    if (r.timedOut) return { problem, partial: compiled > 0 }; // Unknown rather than broken: a runner may still finish compiling it.
    broken ??= errorsOf(r.stderr, 200);
  }
  if (problem === undefined) return {};
  if (compiled > 0) return { problem, partial: true };
  // Runners also try `--all-features`, which can make a crate compile that does not by default.
  const featuresMayHelp = Object.keys(p.features ?? {}).length > 0 || p.targets.some(needsFeatures);
  return { problem, ...(broken !== undefined && !featuresMayHelp && { broken }) };
}

async function warmRust(machine: Machine, input: NativeInput) {
  const { files, signal, onProgress } = input;
  const size = (p: Package) => files.reduce((sum, f) => (f.path.endsWith(".rs") && `/work/${f.path}`.startsWith(dirname(p.manifest_path)) ? sum + f.lines : sum), 0);
  // Clear file checksum lists so vendored crates still build if large files or certs were excluded during copy.
  const accept = `find /work -name .cargo-checksum.json -print0 | xargs -0r sed -i 's/"files" *: *{[^}]*}/"files":{}/'`;
  await must(machine, "sh", ["-c", accept], { signal });
  const allPackages: Package[] = [];
  for (const root of await workspaces(machine, input, {})) {
    const r = await machine.exec("cargo", ["metadata", "--offline", "--no-deps", "--format-version", "1"], { signal, cwd: root });
    const found = parsePackages(r.stdout).filter((p) => !NOT_OURS.test(shown(p.manifest_path)) && !allPackages.some((q) => q.manifest_path === p.manifest_path));
    if (r.code !== 0) failed(input, rt("cargo could not read {0}: {1}", `${shown(root)}/Cargo.toml`, errorsOf(r.stderr, 400)));
    allPackages.push(...found);
  }
  const wasmCrates = allPackages.filter(isWasmComponent);
  if (wasmCrates.length > 0) {
    (input.setup.limits ??= []).push(
      rt(
        "Skipped {0} Wasm component crates (cargo-component) that cannot be compiled here: {1}",
        wasmCrates.length,
        wasmCrates.slice(0, 8).map((p) => p.name).join(", "),
      ),
    );
    for (const entry of wasmUnrunnablePaths(wasmCrates, files)) addUnrunnable(input.setup, entry);
  }
  const packages = allPackages.filter((p) => !isWasmComponent(p));
  packages.sort((a, b) => size(b) - size(a)); // Build largest crates first in case the pre-compile deadline hits.

  const until = Date.now() + BUILD_DEADLINE_MS;
  const problems: string[] = [];
  const partial: string[] = [];
  for (const [i, p] of packages.entries()) {
    const left = until - Date.now();
    if (left < 10_000) {
      problems.push(rt("{0} more crates were not compiled in advance because time ran out", packages.length - i));
      break;
    }
    if (packages.length > 1) onProgress(t("Compiling {0} ({1} of {2})", p.name, i + 1, packages.length));
    const result = await warmCrate(machine, p, until, signal);
    if (result.problem !== undefined) (result.partial ? partial : problems).push(`${p.name} (${result.problem})`);
    if (result.broken !== undefined) {
      addUnrunnable(input.setup, unrunnableCrate(p, files, rt("Crate {0} does not compile here: {1}", p.name, result.broken.replace(/\s+/g, " "))));
    }
  }
  report(input, "crate", problems, packages.length);
  for (const problem of partial.slice(0, MAX_NOTED)) failed(input, rt("Some bugs in this crate cannot be confirmed, because part of it does not compile here: {0}", problem));
}

function report(input: NativeInput, unit: "crate" | "module", problems: string[], total: number) {
  if (problems.length === 0) return;
  for (const problem of problems.slice(0, MAX_NOTED)) failed(input, rt(unit === "crate" ? "Bugs in this crate cannot be confirmed, because it does not compile here: {0}" : "Bugs in this module cannot be confirmed, because it does not compile here: {0}", problem));
  if (problems.length > MAX_NOTED) failed(input, rt(unit === "crate" ? "{0} of {1} crates do not compile here." : "{0} of {1} modules do not compile here.", problems.length, total));
}

// ───── Go ─────

async function fetchGo(machine: Machine, input: NativeInput) {
  const { files, signal } = input;
  for (const dir of foldersWith(files, "go.mod")) {
    if (files.some((f) => `/work/${f.path}` === `${dir}/vendor/modules.txt`)) continue; // Dependencies are vendored inside the repo.
    const r = await machine.exec("env", [...(await workEnv(machine, dir, { signal })), "go", "mod", "download", "all"], { signal, cwd: dir, timeoutMs: FETCH_TIMEOUT_MS });
    if (r.code !== 0) failed(input, rt("Could not fetch the {0} dependencies of {1}: {2}", "Go", shown(dir), r.timedOut ? rt("timed out") : r.stderr.trim().slice(-400)));
  }
  return {};
}

async function warmGo(machine: Machine, input: NativeInput) {
  const { files, signal, onProgress } = input;
  const problems: string[] = [];
  const modules = foldersWith(files, "go.mod");
  const until = Date.now() + BUILD_DEADLINE_MS;
  for (const [i, dir] of modules.entries()) {
    if (modules.length > 1) onProgress(t("Compiling {0} ({1} of {2})", shown(dir), i + 1, modules.length));
    const options = { signal, cwd: dir, timeoutMs: Math.max(10_000, until - Date.now()) };
    const env = await workEnv(machine, dir, { signal });
    const built = await machine.exec("env", [...env, "go", "build", "./..."], options);
    if (built.code !== 0) problems.push(`${shown(dir)} (${built.timedOut ? rt("timed out") : built.stderr.trim().slice(0, 300)})`);
    // Also pre-compile with coverage flags; instrumenting any single package builds the full module with `-coverpkg=./...`.
    const first = await machine.exec("env", [...env, "go", "list", "-e", "-f", '{{if .GoFiles}}{{.Dir}}{{"\\t"}}{{.Name}}{{end}}', "./..."], options);
    const [folder, name] = first.stdout.split("\n").find((l) => l.startsWith("/work"))?.split("\t") ?? [];
    if (!folder || !name) continue;
    const test = `${folder}/plastic_main_test.go`;
    await machine.writeFile(test, `${mainTest(name)}\nfunc TestPlastic(t *plasticTesting.T) {}\n`);
    await machine.exec("env", [...env, "go", "test", "-c", ...COVER_FLAGS, "-coverpkg=./...", "-o", "/dev/null", folder], options);
    await must(machine, "rm", ["-f", test], { signal });
  }
  report(input, "module", problems, modules.length);
}
