// Deterministic repro judge. Verdicts depend solely on re-executing in fresh VMs, never on agent claims.
//
// 1. Pre-screen before running (reject overly generic expectedOutput, identical control, unconditional failure, etc.).
//    Rust and Go are compiled once here and the resulting binaries are distributed to subsequent runner VMs.
// 2. Run the repro 3 times, each in a fresh VM.
// 3. Run the control in a fresh VM.
// 4. Trace both in fresh VMs to confirm both executed the same target code.
//
// Whether the claimed spec basis is valid or whether a failure after calling the target is truly caused by the bug
// cannot be fully decided programmatically; the verifier checks that and records basis + repro in the report.
import type { ExecResult, JudgeRepro, Language, ProjectSandbox, Repro, ReproRun, RunnerVm, Verdict, VmFile } from "../contracts.ts";
import { build, run, trace } from "../languages/build.ts";
import { isCompiled } from "../languages/index.ts";
import { plural, rt } from "../i18n/index.ts";
import { failsUnconditionally, isCommonJs, throwsItself, valueDecides } from "./source.ts";
import { compiledMistake, compiledProblem, overflowed, ownOutput } from "./compiled.ts";
import { preloadTraceGuest, type Trace, traceRun } from "./trace.ts";

const RUNS = 3;
const TIMEOUT_MS = 60_000;
const MAX_SAVED_CHARS = 20_000;
const MIN_EXPECTED_CHARS = 8;

// Strings composed solely of these generic words can match unrelated failures.
const GENERIC = new Set(
  `a an the is was be to of in at on not no but and or it this that should
  error errors exception traceback most recent call last uncaught unhandled thrown throw raise raised
  assertion assert asserterror panic panicked panics thread main goroutine running runtime left right assertionerror err_assertion typeerror valueerror keyerror indexerror attributeerror nameerror
  rangeerror referenceerror syntaxerror runtimeerror zerodivisionerror importerror modulenotfounderror oserror
  fail fails failed failure bug bugs wrong incorrect invalid unexpected expected actual got received returned result results output
  test tests value values equal strictly deep undefined null none nan true false exit exited code status
  reproduced confirmed found detected バグ 失敗 エラー 再現 再現しました 不正 異常`.split(/\s+/),
);

export const judgeRepro: JudgeRepro = async (sandbox, repro, signal) => {
  const open = (reason: string): Verdict => ({ status: "open", reason, runs: [] });

  const rejected = rejectBeforeRunning(repro);
  if (rejected) return open(rejected);

  const programs = await prepare(sandbox, repro, signal);
  if ("problem" in programs) return open(programs.problem);
  try {
    return await judgeRuns(sandbox, repro, programs, signal);
  } finally {
    await programs.remove();
  }
};

/** Runs the repro once. Used during evaluation to confirm patched code no longer fails. */
export async function runOnce(sandbox: Runners, repro: Repro, signal: AbortSignal): Promise<ExecResult | { problem: string }> {
  const programs = await prepare(sandbox, repro, signal);
  if ("problem" in programs) return programs;
  const vm = await sandbox.newRunner(signal, { language: repro.language });
  try {
    return await programs.failure.run(vm, { signal, timeoutMs: TIMEOUT_MS });
  } finally {
    await vm.close();
    await programs.remove();
  }
}

const prepare = async (sandbox: Runners, repro: Repro, signal: AbortSignal) => (isCompiled(repro.language) ? compileBoth(sandbox, repro, signal) : scripts(repro));

async function judgeRuns(sandbox: Runners, repro: Repro, programs: Programs, signal: AbortSignal): Promise<Verdict> {
  const runs: ReproRun[] = [];
  const open = (reason: string): Verdict => ({ status: "open", reason, runs });
  const withVm = async <T>(use: (vm: RunnerVm) => Promise<T>): Promise<T> => {
    const vm = await sandbox.newRunner(signal, { language: repro.language });
    try {
      return await use(vm);
    } finally {
      await vm.close();
    }
  };
  const executeRaw = (kind: ReproRun["kind"]) =>
    withVm((vm) => programs[kind].run(vm, { signal, timeoutMs: TIMEOUT_MS }));
  const recordRun = (kind: ReproRun["kind"], result: ExecResult) => {
    runs.push({ kind, result: { ...result, stdout: shorten(result.stdout), stderr: shorten(result.stderr) } });
  };
  const classify = (result: ExecResult): { failure: string } | { problem: string; fatal: boolean } => {
    const p = problemOf(result, repro, programs.crates);
    return p ? { problem: p.reason, fatal: p.fatal } : { failure: rt("exit code {0}", String(result.code)) };
  };

  // Stage 1: first repro run (abort immediately on fatal errors like syntax errors without booting extra VMs).
  const first = await executeRaw("failure");
  recordRun("failure", first);
  const firstOutcome = classify(first);
  if ("problem" in firstOutcome && firstOutcome.fatal) {
    return open(rt("Run {0}: {1}", 1, firstOutcome.problem));
  }

  // Stage 2: run the remaining 2 repros in parallel; if run 1 reproduced, run the control concurrently too.
  let control: ExecResult | undefined;
  let restFailures: ExecResult[];
  if (!("problem" in firstOutcome)) {
    const [r2, r3, ctrl] = await Promise.all([executeRaw("failure"), executeRaw("failure"), executeRaw("control")]);
    restFailures = [r2, r3];
    control = ctrl;
  } else {
    restFailures = await Promise.all(Array.from({ length: RUNS - 1 }, () => executeRaw("failure")));
  }

  const outcomes: Array<{ failure: string } | { problem: string; fatal: boolean }> = [firstOutcome];
  for (let i = 0; i < restFailures.length; i++) {
    const result = restFailures[i]!;
    recordRun("failure", result);
    const out = classify(result);
    outcomes.push(out);
    if ("problem" in out && out.fatal) return open(rt("Run {0}: {1}", i + 2, out.problem));
  }
  const failures = outcomes.flatMap((o) => ("failure" in o ? [o.failure] : []));
  const problems = [...new Set(outcomes.flatMap((o) => ("problem" in o ? [o.problem] : [])))].join(" / ");
  if (failures.length === 0) return open(rt("Could not reproduce. In all {0} runs: {1}", RUNS, problems));
  if (failures.length < RUNS) return open(rt("Results are unstable. Only {0} of {1} runs failed as expected. In the other runs: {2}", failures.length, RUNS, problems));
  if (new Set(failures).size > 1) return open(rt("All {0} runs failed, but the exit codes differ ({1}).", RUNS, failures.join(", ")));

  control ??= await executeRaw("control");
  recordRun("control", control);
  if (control.timedOut) return open(rt("The control run timed out ({0} seconds).", TIMEOUT_MS / 1000));
  if (control.code !== 0) {
    return open(`${rt("The control run with normal input also failed, so this cannot be called a bug (exit code {0}).", String(control.code))} ${lastLine(control)}`);
  }
  if (output(control).includes(repro.expectedOutput.trim())) {
    return open(rt("The control output also contains expectedOutput, so the string is not specific to this bug."));
  }

  // Stage 3: trace failure and control in separate VMs in parallel so state left by one cannot affect the other.
  await preloadTraceGuest(repro.language);
  const record = (kind: ReproRun["kind"]) => withVm((vm) => programs[kind].trace(vm, { signal, timeoutMs: TIMEOUT_MS }));
  const [code, normal] = await Promise.all([record("failure"), record("control")]);
  if (!code || !normal) return open(rt("The repro failed, but which target functions were called could not be recorded, so it cannot be verified."));
  if (code.loaded.length === 0) {
    return open(rt("The repro failed, but it could not be confirmed that the repro code loaded and ran the target code (/work). Programs started in another language cannot be recorded either."));
  }
  if (normal.loaded.length === 0) return open(rt("Could not confirm that the control loaded and ran the target code (/work)."));
  let shared = code.called.filter((x) => normal.called.includes(x));
  if (code.called.length === 0 && isCompiled(repro.language)) {
    return open(rt("The repro code calls no function of the target, so it does not show a bug in the target. Call the function that has the bug, or one that uses the wrong value."));
  }
  if (code.called.length === 0) {
    // Bugs in constants or regexes can reproduce without calling a function; allow only if a target value decides pass/fail.
    const uses = (text: string, exports: typeof code.exports) => valueDecides(repro.language, text, exports);
    if (!uses(repro.code, code.exports)) {
      return open(rt("The repro code loads the target but calls no function, and it could not be confirmed that a target value decides pass or fail."));
    }
    if (!uses(repro.control, normal.exports)) return open(rt("Could not confirm that the control uses a target value to decide pass or fail."));
    shared = code.loaded.filter((x) => normal.loaded.includes(x));
  }
  if (shared.length === 0) {
    return open(rt("The repro code and the control did not go through the same target code (repro: {0}; control: {1}).", list(code.called.length > 0 ? code.called : code.loaded), list(normal.called) || rt("no calls")));
  }

  return {
    status: "confirmed",
    reason: rt('Failed with {0} in all {1} runs on new VMs, printing "{2}" every time. The control run with normal input succeeded. Target code run by both: {3}.', failures[0]!, RUNS, repro.expectedOutput.trim(), list(shared)),
    runs,
  };
}

type Runners = Pick<ProjectSandbox, "newRunner">;

/** Repro and control packaged to run inside fresh runner VMs. */
interface Program {
  run(vm: RunnerVm, options: { signal: AbortSignal; timeoutMs: number }): Promise<ExecResult>;
  trace(vm: RunnerVm, options: { signal: AbortSignal; timeoutMs: number }): Promise<Trace | null>;
}
type Programs = Record<ReproRun["kind"], Program> & { crates?: readonly string[]; remove(): Promise<void> };

function scripts(repro: Repro): Programs {
  const program = (kind: ReproRun["kind"], code: string): Program => {
    const file = scriptPath(repro, kind, code);
    const [command, args] = commandFor(repro, file);
    return {
      async run(vm, options) {
        await vm.writeFile(file, code);
        return vm.exec(command, args, options);
      },
      async trace(vm, { signal, timeoutMs }) {
        await vm.writeFile(file, code);
        return traceRun(vm, repro.language, file, signal, timeoutMs);
      },
    };
  };
  return { failure: program("failure", repro.code), control: program("control", repro.control), remove: async () => {} };
}

/** Compiles both repro and control in one build VM and transfers only the resulting binaries to runner VMs. */
async function compileBoth(sandbox: Runners, repro: Repro, signal: AbortSignal): Promise<Programs | { problem: string }> {
  const { language, place } = repro;
  const taken: VmFile[] = [];
  let crates: readonly string[] | undefined;
  const remove = async () => void (await Promise.all(taken.map((file) => file.remove())));
  const vm = await sandbox.newRunner(signal, { language, build: true });
  try {
    const compile = async (what: string, code: string): Promise<Program | { problem: string }> => {
      const built = await build(vm, { language, place, code }, signal);
      if ("problem" in built) return { problem: `${what}: ${built.problem}` };
      crates = built.crates;
      const file = await vm.take(built.binary);
      taken.push(file);
      return {
        async run(vm, options) {
          await vm.put(file, built.binary);
          return run(vm, built, options);
        },
        async trace(vm, options) {
          await vm.put(file, built.binary);
          const called = await trace(vm, language, built, options);
          // Since it is compiled into the target package, target loading is guaranteed.
          return called && { loaded: [place!], called, exports: {} };
        },
      };
    };
    const failure = await compile(rt("The repro code"), repro.code);
    const control = "problem" in failure ? failure : await compile(rt("The control"), repro.control);
    if ("problem" in failure || "problem" in control) {
      await remove();
      return control as { problem: string };
    }
    return { failure, control, crates, remove };
  } catch (error) {
    await remove();
    throw error;
  } finally {
    await vm.close();
  }
}

function rejectBeforeRunning({ language, code, control, expectedOutput }: Repro): string | null {
  if (!code.trim() || !control.trim()) return rt("The repro code or the control is empty.");
  if (code.trim() === control.trim()) return rt("The repro code and the control are identical, so there is nothing to compare.");
  if (failsUnconditionally(language, code)) return rt("The repro code has no branch and fails no matter how the target behaves. Check the target's result before failing.");
  const expected = expectedOutput.trim();
  const words = expected.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  const numbers = words.filter((w) => /^\d+$/.test(w)).length;
  if (expected.length < MIN_EXPECTED_CHARS || (numbers < 2 && words.every((w) => GENERIC.has(w) || /^\d+$/.test(w)))) {
    return rt('expectedOutput "{0}" is too generic to tell apart from a failure with another cause. Give a string of at least {1} characters that is specific to this bug, such as the actual value.', expected, MIN_EXPECTED_CHARS);
  }
  return null;
}

function scriptPath({ language }: Repro, kind: ReproRun["kind"], code: string): string {
  const name = kind === "failure" ? "repro" : "control";
  if (language === "python") return `/repro/${name}.py`;
  // JS can also execute as TS. Use `.cts` only for CommonJS scripts that rely solely on `require`.
  return `/repro/${name}.${isCommonJs(code) ? "cts" : "mts"}`;
}

const commandFor = ({ language }: Repro, file: string) => [language === "python" ? "python3" : "node", [file]] as const;
const output = (r: ExecResult) => `${r.stdout}\n${r.stderr}`;

/** Inspect only the tail of output so huge target logs don't cause expensive regex scans. */
const TAIL_CHARS = 20_000;
const MAX_LINE_CHARS = 1_000;
const tailLines = (text: string) => text.slice(-TAIL_CHARS).split("\n").map((l) => l.slice(0, MAX_LINE_CHARS));

/** Returns null if the failure matches expectations. `fatal` marks environment/code issues that won't change on retry. */
function problemOf(result: ExecResult, repro: Repro, crates?: readonly string[]): { reason: string; fatal: boolean } | null {
  const lines = [...tailLines(result.stdout), ...tailLines(result.stderr)];
  const has = (pattern: RegExp) => lines.some((l) => pattern.test(l));
  const fatal = (reason: string) => ({ reason: `${reason} ${lastLine(result)}`.trim(), fatal: true });
  if (result.timedOut) return { reason: rt("Timed out ({0} seconds).", TIMEOUT_MS / 1000), fatal: false };
  if (result.code === 0) return { reason: rt("Exited normally without failing."), fatal: false };
  if (has(/JavaScript heap out of memory|^MemoryError\b/)) return fatal(rt("Stopped because it ran out of memory."));
  const overflow = isCompiled(repro.language) && overflowed(lines);
  if (!overflow && (result.code === null || result.code < 0 || (result.code > 128 && result.code <= 192))) {
    return { reason: rt("Killed by a signal (exit code {0}; possibly out of memory).", String(result.code)), fatal: false };
  }
  const environment = isCompiled(repro.language) ? compiledProblem(lines) : null;
  if (environment) return fatal(environment);
  if (hasSyntaxError(tailLines(result.stderr), repro)) return fatal(rt("Could not run because of a syntax error."));
  if (has(/ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (module|package) |ERR_UNSUPPORTED_DIR_IMPORT|does not provide an export named|^(ModuleNotFoundError|ImportError)\b/)) {
    return fatal(rt("A module or dependency was not found."));
  }
  if (has(/\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b|Temporary failure in name resolution|Network is unreachable/)) {
    return fatal(rt("Failed because there is no external network access."));
  }
  const mistake = reproMistake(tailLines(result.stderr), repro, crates);
  if (mistake) {
    return fatal(rt("Cannot be told apart from a mistake in the repro code itself. {0} was raised on a line of the repro code, not inside the target. Check the target's result with a condition or assert.", mistake));
  }
  // Exception printouts echo the failing source line verbatim; strip lines matching repro source so they can't satisfy expectedOutput.
  const expected = repro.expectedOutput.trim();
  const raw = output(result);
  const missing = () => ({ reason: `${rt("Failed with exit code {0}, but the output does not contain expectedOutput.", String(result.code))} ${lastLine(result)}`, fatal: false });
  // Fast-path reject before splitting/filtering large outputs when the first line of expectedOutput is absent altogether.
  if (!raw.includes(expected.split("\n")[0]!)) return missing();
  const source = new Set(repro.code.split("\n").map((l) => l.trim()).filter(Boolean));
  const all = raw.split("\n");
  const printed = (isCompiled(repro.language) ? ownOutput(repro.language, all) : all).filter((l) => !source.has(l.trim())).join("\n");
  if (!printed.includes(expected)) return missing();
  return null;
}

/** Identifies whether a stack frame points to `/work` or `/repro` (null for node_modules, site-packages, or stdlib). */
function frameOwner(line: string, language: Language): "work" | "repro" | null {
  if (line.includes("/node_modules/") || line.includes("/site-packages/")) return null;
  const pattern = language === "python" ? /^\s*File "\/(work|repro)\// : /^\s+at (?:.*[\s(])?(?:file:\/\/)?\/(work|repro)\//;
  return (pattern.exec(line)?.[1] as "work" | "repro" | undefined) ?? null;
}

/** Whether this is a source syntax error (excluding runtime SyntaxErrors thrown by e.g. JSON.parse or ast.literal_eval). */
function hasSyntaxError(lines: string[], { language }: Repro): boolean {
  if (isCompiled(language)) return false; // Already caught during compilation.
  if (language === "python") {
    const error = lines.findLastIndex((l) => /^(SyntaxError|IndentationError|TabError)\b/.test(l));
    const last = lines.slice(0, Math.max(error, 0)).findLast((l) => /^\s*File "/.test(l));
    return last !== undefined && /^\s*File "\/(repro|work|deps)\/[^"]*", line \d+\s*$/.test(last);
  }
  if (lines.some((l) => /ERR_(INVALID|UNSUPPORTED)_TYPESCRIPT_SYNTAX|^(Error: |TransformError: )?Transform failed with/.test(l))) return true;
  // Runtime SyntaxErrors include a stack frame inside `/work` or `/repro` (and not `wrapSafe`).
  return lines.some((l) => /^SyntaxError\b/.test(l)) && (lines.some((l) => l.includes("at wrapSafe (")) || !lines.some((l) => frameOwner(l, language)));
}

/**
 * Returns the exception name if the failure looks like a mistake in the repro code (e.g. calling a missing method).
 * Excludes exceptions raised inside the target, assertions, and exceptions explicitly thrown by the repro.
 */
function reproMistake(lines: string[], { language, code, expectedOutput }: Repro, crates?: readonly string[]): string | null {
  if (isCompiled(language)) return compiledMistake(language, code, lines, crates);
  const python = language === "python";
  const pattern = python ? /^(TypeError|NameError|UnboundLocalError|AttributeError|SyntaxError)\b/ : /^(?:Uncaught )?(TypeError|ReferenceError|SyntaxError)\b/;
  const at = lines.findLastIndex((l) => pattern.test(l));
  if (at === -1) return null;
  const name = pattern.exec(lines[at]!)![1]!;
  const isFrame = (l: string) => (python ? /^\s*File "/ : /^\s+at /).test(l);
  let owner: ReturnType<typeof frameOwner> = null;
  let message = lines.slice(at);
  if (python) {
    // Python tracebacks precede the error line, innermost frame last. Don't walk back into an earlier chained traceback.
    const start = lines.slice(0, at).findLastIndex((l) => l.startsWith("Traceback "));
    owner = lines.slice(start + 1, at).filter(isFrame).map((l) => frameOwner(l, language)).findLast((o) => o !== null) ?? null;
  } else {
    const first = message.findIndex(isFrame);
    if (first === -1) return null;
    const end = message.findIndex((l, i) => i > first && !isFrame(l));
    owner = message.slice(first, end === -1 ? undefined : end).map((l) => frameOwner(l, language)).find((o) => o !== null) ?? null;
    message = message.slice(0, first);
  }
  if (owner !== "repro" || throwsItself(language, code, name)) return null;
  // For caught-and-printed exceptions, reject only if `expectedOutput` relies on the exception text itself.
  const rest = lines.slice(at).filter((l) => l.trim());
  const uncaught = python ? rest.length <= 3 : rest.some((l) => /^Node\.js v\d/.test(l));
  return uncaught || message.join("\n").includes(expectedOutput.trim()) ? name : null;
}

function lastLine(r: ExecResult): string {
  const lines = tailLines(r.stderr.trim() ? r.stderr : r.stdout).map((l) => l.trim().slice(0, 300)).filter(Boolean);
  const panicked = lines.findLastIndex((l) => /^thread '.*' (\(\d+\) )?panicked at /.test(l)); // Rust prints the panic reason on the next line.
  const line = panicked >= 0 && lines[panicked + 1]
    ? `${lines[panicked]} ${lines[panicked + 1]}`
    : (lines.findLast((l) => /^([\w.]*(Error|Exception)\b|panic:|fatal error:)/.test(l) && l.includes(":")) ?? lines.at(-1));
  return line ? rt("Output: {0}", line) : "";
}

const list = (items: readonly string[]) => items.slice(0, 5).join(", ") + (items.length > 5 ? ` ${rt("and {0} more", items.length - 5)}` : "");

function shorten(text: string): string {
  if (text.length <= MAX_SAVED_CHARS) return text;
  const half = MAX_SAVED_CHARS / 2;
  return `${text.slice(0, half)}\n…(${plural(text.length - MAX_SAVED_CHARS, "character")} omitted)…\n${text.slice(-half)}`;
}
