// Builds repros for compiled languages (Rust and Go) into executables and traces which target functions were called.
// Repro code is embedded directly into the target package (standard unit-test layout), allowing calls to private functions.
import { rt } from "../i18n/index.ts";
import type { ExecOptions, Language, Repro, Vm } from "../contracts.ts";
import { go } from "./go.ts";
import { rust } from "./rust.ts";

export type Program = Pick<Repro, "language" | "code" | "place">;

/** Compiled output. The binary can be copied to the same path in another VM and executed directly. */
export interface Built {
  binary: string;
  args: string[];
  /** Working directory and environment variables matching the language's standard test runner. */
  cwd: string;
  env: string[];
  /** Target crate names (Rust only), used to distinguish target stack frames from dependencies. */
  crates?: string[];
}

/** Target functions invoked by the repro: "<file>#<func> (<line>)". */
export type Called = string[];

export interface CompiledLanguage {
  /** Compiles inside an existing VM, or returns `{ problem }` explaining why compilation failed. */
  build(vm: Vm, program: Program & { place: string }, options: ExecOptions): Promise<Built | { problem: string }>;
  /** Runs with tracing enabled and returns called target functions, or null if tracing failed. */
  trace(vm: Vm, built: Built, options: ExecOptions): Promise<Called | null>;
}

const COMPILED: Partial<Record<Language, CompiledLanguage>> = { rust, go };
const BUILD_TIMEOUT_MS = 10 * 60_000;

/** Rejects filenames containing whitespace, quotes, or shell metacharacters. */
const PLACE = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\s"'\\$`]+$/;

export async function build(vm: Vm, program: Program, signal: AbortSignal): Promise<Built | { problem: string }> {
  const { place, language } = program;
  if (!place) return { problem: rt("place is missing. Give the target source file that the code is compiled into.") };
  const relative = place.replace(/^(\.\/|\/work\/)/, "");
  if (!PLACE.test(relative) || (await vm.exec("test", ["-f", `/work/${relative}`], { signal })).code !== 0) {
    return { problem: `place "${place}" is not a file in the target.` };
  }
  return COMPILED[language]!.build(vm, { ...program, place: relative }, { signal, timeoutMs: BUILD_TIMEOUT_MS });
}

export const run = (vm: Vm, built: Built, options: ExecOptions) =>
  vm.exec("env", [...built.env, built.binary, ...built.args], { ...options, cwd: built.cwd });

export const trace = (vm: Vm, language: Language, built: Built, options: ExecOptions) => COMPILED[language]!.trace(vm, built, options);
