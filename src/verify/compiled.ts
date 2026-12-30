// Rust/Go-specific differences in repro judgment compared to JavaScript and Python.
import { rt } from "../i18n/index.ts";
import type { Language } from "../contracts.ts";
import { strip } from "../analysis/source.ts";

const BRANCH: Partial<Record<Language, RegExp>> = {
  // Closure bodies (`|x| ...`) are invoked conditionally by the target. `unwrap()`/`?` alone does not branch around a subsequent `panic!`.
  rust: /\b(if|match|while|for|else|matches)\b|\b(debug_)?assert(_eq|_ne|_matches)?\s*!|&&|\|[^|\n]{0,200}\|/,
  // Functions passed to `defer`, `go`, or `t.Run` are always executed unconditionally.
  go: /\b(if|for|switch|select)\b|(?<!\b(?:defer|go)\s{0,9}|\bRun\s{0,9}\([^,]{0,200},\s{0,9})\bfunc\s*\(/,
};
const RUST_FAILS = /\b(panic|unreachable|todo|unimplemented)\s*!|\bexit\s*\(\s*[1-9]|\babort\s*\(/;
/** Always-failing assert; neutralized before checking so it doesn't count as a branch. */
const HOPELESS = /\bassert\s*!\s*\(\s*false\s*([,)])/g;

/** `t.Error` fails the test, whereas `require.Error(t, err)` or `err.Error()` inspects errors; match against the test parameter name. */
function goFails(code: string): boolean {
  const names = [...code.matchAll(/\b(\w+)\s+\*?\s*testing\s*\.\s*(?:T|TB)\b/g)].map((m) => m[1]!);
  const own = names.length > 0 ? `|\\b(${[...new Set(names)].join("|")})\\s*\\.\\s*(Fatal|Fatalf|Error|Errorf|Fail|FailNow)\\s*\\(` : "";
  return new RegExp(`\\bpanic\\s*\\(|\\bos\\s*\\.\\s*Exit\\s*\\(\\s*[1-9]|\\blog\\s*\\.\\s*(Fatal|Panic)(f|ln)?\\s*\\(|\\b(require|assert)\\s*\\.\\s*(Fail|FailNow)f?\\s*\\(${own}`).test(code);
}

/** Whether the code fails unconditionally without any branch depending on target behavior. */
export function compiledFailsUnconditionally(language: Language, source: string): boolean {
  const code = strip(source, language).code.replace(language === "rust" ? HOPELESS : /$^/g, "panic!($1");
  return (language === "rust" ? RUST_FAILS.test(code) : goFails(code)) && !BRANCH[language]!.test(code);
}

/** Environment-caused failures that cannot be attributed to a target bug. */
export function compiledProblem(lines: readonly string[]): string | null {
  const has = (pattern: RegExp) => lines.some((l) => pattern.test(l));
  if (has(/^memory allocation of \d+ bytes failed|^fatal error: (runtime: )?(out of memory|cannot allocate memory)/)) return rt("Stopped because it ran out of memory.");
  if (has(/\bdial (tcp|udp)\b.*(no such host|network is unreachable|server misbehaving)|failed to lookup address information/)) {
    return rt("Failed because there is no external network access.");
  }
  return null;
}

/** Stack overflow ends via signal, but can genuinely indicate infinite recursion in the target. */
export const overflowed = (lines: readonly string[]) => lines.some((l) => /^thread '.*' .*has overflowed its stack$/.test(l));

/** Runtime panic messages formatted with runtime values, so substring matches in repro code don't prove they were intentionally authored. */
const RUST_IMPLICIT = /^(called `(Option|Result)::|index out of bounds|range (start|end)|slice index|attempt to |(start |end )?byte index|no entry found for key)/;
const RUST_AT = /^(?:.*\s)?thread '.*' (?:\(\d+\) )?panicked at (.+?):\d+:\d+:$/;

/** Checks whether `message` starts with or contains a literal fragment from `code`, distinguishing intentional messages from stdlib panics. */
function writtenIn(language: Language, code: string, message: string): boolean {
  const source = strip(code, language).noComment;
  const literal = language === "rust" ? /'(?:\\.|[^'\\])'|r(#*)"([\s\S]*?)"\1|"((?:[^"\\]|\\[\s\S])*)"/g : /'(?:\\.|[^'\\])'|(`)([^`]*)`|"((?:[^"\\\n]|\\.)*)"/g;
  const holes = language === "rust" ? /\{[^{}]*\}|\\\s*./ : /%[-+# 0-9.*[\]]*[a-zA-Z%]|\\./;
  for (const m of source.matchAll(literal)) {
    const parts = (m[2] ?? m[3] ?? "").split(holes);
    if (parts[0]!.trim().length >= 2 && message.startsWith(parts[0]!.trim())) return true;
    if (parts.some((p) => p.trim().length >= 6 && message.includes(p.trim()))) return true;
  }
  return false;
}

/**
 * Returns the message if the failure is indistinguishable from a bug in the repro code itself.
 * Excludes panics inside target crates and explicit assertion failures checking target results.
 * `crates` lists the target crate names.
 */
export function compiledMistake(language: Language, code: string, lines: readonly string[], crates: readonly string[] = []): string | null {
  const quoted = (text: string) => `"${text.slice(0, 200)}"`;
  if (language === "rust") {
    const panics = lines.flatMap((l, i) => (RUST_AT.test(l) ? [{ at: i, file: RUST_AT.exec(l)![1]! }] : []));
    if (panics.length === 0) {
      // Test returning `Result` exited via `?` (no panic message emitted).
      const error = lines.find((l) => /^Error: /.test(l));
      return error && !writtenIn(language, code, error.replace(/^Error: "?/, "")) ? quoted(error) : null;
    }
    // Target source files appear as relative paths. A repro's unwrap may simply propagate a panic from a spawned target thread.
    if (panics.some((p) => !p.file.startsWith("/"))) return null;
    const { at, file } = panics.at(-1)!;
    const message = lines[at + 1] ?? "";
    if (!file.startsWith("/repro/")) {
      // Panic inside stdlib or a dependency: check the first target crate frame to see whether target or repro called it.
      const ours = lines.slice(at).filter((l) => /^\s*\d+: /.test(l)).find((l) => crates.some((c) => new RegExp(`\\b${c}(\\[[0-9a-f]+\\])?::`).test(l)));
      return ours?.includes("plastic_repro_mod") ? quoted(message) : null;
    }
    if (/^assertion\b.*\bfailed\b/.test(message)) return null;
    return RUST_IMPLICIT.test(message) || !writtenIn(language, code, message) ? quoted(message || "panic") : null;
  }
  const message = lines.find((l) => /^panic: /.test(l));
  if (!message) return null;
  // Stack frames immediately after the final `panic(` run innermost-first.
  const from = lines.findLastIndex((l) => /^panic\(/.test(l));
  const frame = lines.slice(from + 2).find((l) => /^\t\/work\//.test(l));
  if (!frame || !/\/plastic_repro_test\.go:\d+/.test(frame)) return null;
  return /^panic: runtime error:/.test(message) || !writtenIn(language, code, message.slice("panic: ".length)) ? quoted(message) : null;
}

const RUST_NOISE = /^(running \d+ tests?$|test result: |failures:$|note: |stack backtrace:$|\s+\d+: |\s+at |\s+\S*plastic_repro$)/;
const GO_NOISE = /^\s*(=== |--- (FAIL|PASS|SKIP): |(FAIL|PASS|ok)\b|exit status |coverage: |goroutine \d+ |created by |testing\.)|^\t\/|^\S*TestPlastic\w*\(/;

/** Strips test-harness framing so only target and repro output remain for `expectedOutput` matching. */
export function ownOutput(language: Language, lines: readonly string[]): string[] {
  if (language === "go") return lines.filter((l) => !GO_NOISE.test(l)).map((l) => l.replace(/^\s+plastic_\w+_test\.go:\d+: /, ""));
  // "test <name> ... " is followed immediately by stdout with no separating newline.
  return lines
    .filter((l) => !RUST_NOISE.test(l))
    .map((l) => l.replace(/^test \S*plastic_repro( - should panic)? \.\.\. (FAILED$|ok$)?/, "").replace(/thread '.*' (\(\d+\) )?panicked at \/repro\/\S+$/, ""));
}
