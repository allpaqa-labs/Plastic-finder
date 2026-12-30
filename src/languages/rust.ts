// Compiles a Rust repro as a child module of the target crate.
import { rt } from "../i18n/index.ts";
import type { ExecOptions, ExecResult, Vm } from "../contracts.ts";
import type { CompiledLanguage } from "./build.ts";

const CODE = "/repro/plastic_repro.rs";
const BINARY = "/repro/plastic-bin";
const PROFILE = "/tmp/plastic-trace";
const TEST = "plastic_repro_mod::plastic_repro";
export const RUSTC_WRAPPER = "/deps/plastic-rustc";

/**
 * Instruments only workspace/target crates (not dependencies) to count called functions.
 * `runtime-counter-relocation` is required for `%c` profile output so counters survive abrupt termination.
 * `--cap-lints warn` keeps `#![deny(warnings)]` from rejecting repro code.
 */
export const RUSTC_WRAPPER_SCRIPT = `#!/bin/sh\nexec "$@" -C instrument-coverage -C llvm-args=-runtime-counter-relocation --cap-lints warn\n`;

/** Disable dependency optimization and debug info to cut compile time and memory usage substantially. */
export const CARGO_FLAGS = ["--offline", "--config", 'profile.dev.package."*".opt-level=0', "--config", "profile.dev.debug=0", "--config", "profile.test.debug=0"];

interface Target {
  name: string;
  kind: string[];
  src_path: string;
  "required-features"?: string[];
}
export interface Package {
  name: string;
  manifest_path: string;
  targets: Target[];
  features?: Record<string, unknown>;
  metadata?: Record<string, unknown> | null;
}

const isLibrary = (t: Target) => t.kind.some((k) => /^(lib|rlib|dylib|cdylib|staticlib|proc-macro)$/.test(k));
const isBinary = (t: Target) => t.kind.includes("bin");
export const hasUnitTests = (t: Target) => isLibrary(t) || isBinary(t);
/** Whether the target requires explicit Cargo features to compile. */
export const needsFeatures = (t: Target) => (t["required-features"]?.length ?? 0) > 0;
/** Whether this is a cargo-component (Wasm Component) crate, which cannot build with plain `cargo test` due to missing generated bindings. */
export const isWasmComponent = (p: Package) =>
  typeof p.metadata === "object" && p.metadata !== null && "component" in p.metadata;
export const targetFlags = (t: Target) => (isLibrary(t) ? ["--lib"] : ["--bin", t.name]);
const folder = (path: string) => path.slice(0, path.lastIndexOf("/"));

export function parsePackages(stdout: string): Package[] {
  try {
    return (JSON.parse(stdout) as { packages: Package[] }).packages;
  } catch {
    return [];
  }
}

/** Finds the crate owning `file` by walking up to the nearest Cargo.toml with `[package]`. */
async function packageOf(vm: Vm, file: string, options: { signal?: AbortSignal }): Promise<{ crate: Package; crates: string[] } | string> {
  // A workspace-only Cargo.toml has no [package] section.
  const find = 'd=$(dirname "$1"); while [ "$d" != / ]; do grep -qs "^ *\\[package\\]" "$d/Cargo.toml" && { echo "$d/Cargo.toml"; exit 0; }; d=$(dirname "$d"); done; exit 1';
  const found = await vm.exec("sh", ["-c", find, "sh", file], options);
  if (found.code !== 0) return rt("This file does not belong to a crate (no Cargo.toml with [package] above it).");
  const manifest = found.stdout.trim();
  const metadata = await vm.exec("cargo", ["metadata", "--offline", "--no-deps", "--format-version", "1", "--manifest-path", manifest], { ...options, cwd: folder(manifest) });
  const packages = parsePackages(metadata.stdout);
  const crate = packages.find((p) => p.manifest_path === manifest);
  if (!crate) return rt("cargo could not read {0}: {1}", manifest, errorsOf(metadata.stderr));
  return { crate, crates: [...new Set(packages.flatMap((p) => p.targets.filter(hasUnitTests).map((t) => t.name.replaceAll("-", "_"))))] };
}

/** Strips compiler warnings and returns stderr starting from the first error line. */
export function errorsOf(stderr: string, max = 1_500): string {
  const lines = stderr.split("\n");
  const first = lines.findIndex((l) => /^error\b/.test(l));
  return lines.slice(Math.max(first, 0)).filter((l) => l.trim()).join("\n").slice(first === -1 ? -max : 0, first === -1 ? undefined : max);
}

/** Keeps only JSON lines containing `executable` to avoid huge stdout. Runs in the crate dir so `.cargo/config.toml` is discovered. */
const COMPILE = 'out=$(mktemp); cargo "$@" > "$out"; code=$?; grep "\\"executable\\":\\"" "$out"; rm -f "$out"; exit $code';
export const compile = (vm: Vm, crate: Package, args: readonly string[], options: ExecOptions) =>
  vm.exec(
    "sh",
    ["-c", COMPILE, "sh", "test", "--no-run", "--message-format", "json-render-diagnostics", ...CARGO_FLAGS, "--manifest-path", crate.manifest_path, "-p", crate.name, ...args],
    { ...options, cwd: folder(crate.manifest_path) },
  );

function executableOf(result: ExecResult): string | undefined {
  const line = result.stdout.trim().split("\n").at(-1) ?? "";
  try {
    return (JSON.parse(line) as { executable?: string }).executable;
  } catch {
    return undefined;
  }
}

export const rust: CompiledLanguage = {
  async build(vm, { code, place }, options) {
    const file = `/work/${place}`;
    if (!place.endsWith(".rs")) return { problem: rt("place must be a .rs file: {0}", place) };
    if (!/\bfn\s+plastic_repro\s*\(/.test(code)) return { problem: rt("The code must contain one test: #[test] fn plastic_repro() { ... }") };
    const found = await packageOf(vm, file, options);
    if (typeof found === "string") return { problem: found };
    const { crate, crates } = found;
    const cwd = folder(crate.manifest_path);
    await vm.writeFile(CODE, code);
    // On the second pass (control build), the module declaration is already appended.
    const attach = `grep -q "^mod plastic_repro_mod;" "$1" || printf '\\n#[cfg(test)]\\n#[allow(warnings)]\\n#[path = "${CODE}"]\\nmod plastic_repro_mod;\\n' >> "$1"`;
    const attached = await vm.exec("sh", ["-c", attach, "sh", file], options);
    if (attached.code !== 0) return { problem: `${rt("Could not add the code to {0}.", place)} ${attached.stderr.trim().slice(0, 300)}` };

    // When a crate has both lib and bin targets, try targets in priority order until one includes the file.
    const targets = crate.targets.filter(hasUnitTests).sort((a, b) => Number(b.src_path === file) - Number(a.src_path === file) || Number(isLibrary(b)) - Number(isLibrary(a)));
    // Proc-macro tests dynamically load the Rust standard library at runtime.
    const libraries = await vm.exec("sh", ["-c", 'echo "$(rustc --print sysroot)/lib:$(rustc --print target-libdir)"'], { ...options, cwd });
    const env = [`CARGO_MANIFEST_DIR=${cwd}`, `LD_LIBRARY_PATH=${libraries.stdout.trim()}`, "RUST_BACKTRACE=1", "RUST_LIB_BACKTRACE=0"];
    let problem: string | undefined;
    const passes = Object.keys(crate.features ?? {}).length > 0 || targets.some(needsFeatures) ? [[], ["--all-features"]] : [[]];
    for (const features of passes) {
      for (const target of targets) {
        if (features.length === 0 && needsFeatures(target)) continue;
        const compiled = await compile(vm, crate, [...targetFlags(target), ...features], options);
        if (compiled.timedOut) return { problem: rt("Compiling {0} did not finish in time.", crate.name) };
        const executable = executableOf(compiled);
        if (compiled.code !== 0 || !executable) {
          problem ??= `${rt("Did not compile.")}\n${errorsOf(compiled.stderr)}`;
          if (compiled.stderr.includes(CODE)) return { problem: `${rt("Did not compile.")}\n${errorsOf(compiled.stderr)}` }; // Syntax/type error in the repro code itself.
          continue;
        }
        const listed = await vm.exec("env", [...env, executable, "--list", "--format", "terse"], { ...options, timeoutMs: 30_000 });
        const name = listed.stdout.split("\n").map((l) => l.replace(/: test$/, "")).find((l) => l === TEST || l.endsWith(`::${TEST}`));
        if (!name) continue;
        const moved = await vm.exec("cp", [executable, BINARY], options);
        if (moved.code !== 0) return { problem: `${rt("Could not save the compiled program.")} ${moved.stderr.trim().slice(0, 300)}` };
        return { binary: BINARY, args: [name, "--exact", "--include-ignored", "--nocapture", "--test-threads=1"], cwd, env, crates };
      }
    }
    if (problem) return { problem };
    return { problem: rt("The test was not compiled in. {0} is not part of the crate {1} on Linux (check its mod declarations and cfg conditions), or plastic_repro has no #[test].", place, crate.name) };
  },

  async trace(vm, built, options) {
    await vm.exec("sh", ["-c", 'rm -rf "$1" && mkdir -p "$1/run" "$1/base"', "sh", PROFILE], options);
    await vm.exec("env", [...built.env, `LLVM_PROFILE_FILE=${PROFILE}/run/%c%p.profraw`, built.binary, ...built.args], { ...options, cwd: built.cwd });
    // Capture a baseline with zero tests matched to subtract startup functions (e.g. `.init_array`).
    // Pass a non-matching filter longer than the real test name so startup arg-scanning loops execute at least as many times.
    const none = `${built.args[0] ?? "plastic"}::no-such-test`;
    const base = await vm.exec("env", [...built.env, `LLVM_PROFILE_FILE=${PROFILE}/base/%c%p.profraw`, built.binary, none, ...built.args.slice(1)], { ...options, cwd: built.cwd });
    if (base.code !== 0) return null;
    const r = await vm.exec("sh", ["-c", REPORT, "sh", PROFILE, built.binary, CALLED], { ...options, cwd: built.cwd, timeoutMs: 5 * 60_000 });
    if (r.code !== 0) return null;
    return r.stdout.split("\n").filter(Boolean).map((row) => {
      const [path, line, text = ""] = row.split("\t");
      return `${path}#${/\bfn\s+(\w+)/.exec(text)?.[1] ?? "closure"} (${line})`;
    });
  },
};

const REPORT = `set -e
tools=$(dirname "$(rustc --print target-libdir)")/bin
"$tools/llvm-profdata" merge -o "$1/base.profdata" "$1/base"/*.profraw
"$tools/llvm-cov" export --format=lcov --instr-profile="$1/base.profdata" "$2" > "$1/base.lcov"
[ -s "$1/base.lcov" ]
"$tools/llvm-profdata" merge -o "$1/run.profdata" "$1/run"/*.profraw
"$tools/llvm-cov" export --format=lcov --instr-profile="$1/run.profdata" "$2" > "$1/run.lcov"
[ -s "$1/run.lcov" ]
awk "$3" "$1/base.lcov" "$1/run.lcov"`;

/** Extracts "file\tline\tsource" for target functions whose lcov hit count exceeded the startup-only baseline. */
const CALLED = `
FNR == 1 { pass++ }
/^SF:/ { file = substr($0, 4); ours = file ~ /^\\/work\\//; delete at }
ours && pass == 1 && /^FNDA:/ { rest = substr($0, 6); count = rest + 0; sub(/^[0-9]+,/, "", rest); base[file "\\t" rest] += count }
ours && pass == 2 && /^FN:/ { rest = substr($0, 4); line = rest + 0; sub(/^[0-9]+,([0-9]+,)?/, "", rest); at[rest] = line }
ours && pass == 2 && /^FNDA:/ { rest = substr($0, 6); count = rest + 0; sub(/^[0-9]+,/, "", rest); if (count > base[file "\\t" rest] + 0 && rest in at) { hit[file "\\t" at[rest]] = 1; files[file] = 1 } }
END {
  for (file in files) {
    n = 0
    while ((getline text < file) > 0) { n++; if ((file "\\t" n) in hit) print substr(file, 7) "\\t" n "\\t" substr(text, 1, 200) }
    close(file)
  }
}`;
