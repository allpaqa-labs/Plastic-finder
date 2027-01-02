// Supported language registry and shared cross-module metadata.
// To add a language, register it here and extend setup (src/sandbox), judge (src/verify), and metrics (src/analysis).
import { rt } from "../i18n/index.ts";
import type { Language, SetupStatus, SourceFile } from "../contracts.ts";

/** Display order shown in the UI and prompts. */
export const LANGUAGES = ["javascript", "python", "rust", "go"] as const satisfies readonly Language[];

interface LanguageInfo {
  label: string;
  files: RegExp;
  /** Whether repros are embedded into the target package and compiled before running. */
  compiled: boolean;
  /** Instructions on writing repros, passed to agents. */
  notes: string;
}

export const LANGUAGE: Record<Language, LanguageInfo> = {
  javascript: {
    label: "JavaScript / TypeScript",
    files: /\.([cm]?[jt]s|[jt]sx)$/,
    compiled: false,
    notes: `import { f } from "/work/src/a.ts" のように読み込む(ESM)。TypeScript ファイルも /work/src/a.ts のまま直接読み込める。依存パッケージや CommonJS は、import { createRequire } from "node:module"; const require = createRequire("/work/"); で読み込む。/tmp など /work の外へ別にコンパイルして実行すると、対象コードの実行履歴が取れず確定しない。`,
  },
  python: {
    label: "Python",
    files: /\.py$/,
    compiled: false,
    notes: `先頭に import sys; sys.path.insert(0, "/work") を書く。`,
  },
  rust: {
    label: "Rust",
    files: /\.rs$/,
    compiled: true,
    notes: `place に対象の .rs ファイル(例: "core/src/session.rs")を書く。code はそのファイルの子モジュールとして組み込まれるので、先頭に use super::*; と書けば、非公開の関数や型も呼べる。
  code には #[test] fn plastic_repro() { … } を1つだけ書く(名前は固定。#[tokio::test] など、対象の dev-dependencies にあるものも使える)。
  失敗は、対象の結果を確かめてから panic! か assert! で起こす。例: assert!(got == 3, "BUG_C1 count() returned {got}"); 再現コードの中の unwrap()、expect()、添字で起きた panic は、書き誤りと区別できないので確定しない。
  テスト用の設定でコンパイルするので、整数の桁あふれは panic になる。`,
  },
  go: {
    label: "Go",
    files: /\.go$/,
    compiled: true,
    notes: `place に対象の .go ファイル(例: "internal/calc/calc.go")を書く。code は同じフォルダの _test.go として組み込まれるので、package 文を対象と同じにすれば、非公開の関数や型も呼べる。
  code には func TestPlastic(t *testing.T) { … } を1つだけ書く(名前は固定)。そのフォルダにある元の _test.go は取り除かれるので、その中の補助関数は使えない。
  失敗は、対象の結果を確かめてから t.Fatalf で起こす。例: if got != 3 { t.Fatalf("BUG_C1 Count() returned %d", got) }  os.Exit と log.Fatal は、呼んだ関数の記録が残らないので使わない。`,
  },
};

export const isCompiled = (language: Language) => LANGUAGE[language].compiled;

export function detectLanguages(files: readonly SourceFile[]): Language[] {
  return LANGUAGES.filter((language) => files.some((f) => LANGUAGE[language].files.test(f.path)));
}

/** Returns the supported execution language inferred from a file's extension. */
export function fileLanguage(path: string): Language | undefined {
  return LANGUAGES.find((language) => LANGUAGE[language].files.test(path));
}

/** Returns the name of a language that can be read for candidates but not executed directly. */
export function unsupportedLanguageName(path: string): string | undefined {
  return UNSUPPORTED.find(([, pattern]) => pattern.test(path))?.[0];
}

/** Reason a candidate file cannot be executed in this environment, or undefined if runnable/unknown. */
export function cannotRunCandidate(path: string, setup: SetupStatus): string | undefined {
  const lang = fileLanguage(path);
  if (lang) {
    if (!setup.languages.includes(lang)) {
      return rt("Cannot run {0} code in this environment (available languages: {1}).", LANGUAGE[lang].label, setup.languages.map((l) => LANGUAGE[l].label).join(", ") || "none");
    }
    if (setup.failedLanguages?.includes(lang)) {
      return rt("Bugs in {0} code cannot be confirmed, because it could not be prepared.", LANGUAGE[lang].label);
    }
  }
  const normalized = path.replace(/^(\.\/)+/, "");
  for (const entry of setup.unrunnablePaths ?? []) {
    if (entry.language && lang !== entry.language) continue;
    if (isUnder(normalized, entry.prefix) && !entry.except?.some((prefix) => isUnder(normalized, prefix))) return entry.reason;
  }
  if (lang) return undefined;
  const other = unsupportedLanguageName(path);
  if (other && setup.languages.length === 0) {
    return rt("Bugs in {0} cannot be confirmed. Only {1} code can be run.", other, LANGUAGES.map((l) => LANGUAGE[l].label).join(", "));
  }
  return undefined;
}

function isUnder(path: string, prefix: string): boolean {
  const clean = prefix.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  return clean === "" || path === clean || path.startsWith(`${clean}/`);
}

/** Languages that agents can read to propose candidates, but cannot execute to confirm bugs. */
const UNSUPPORTED: Array<[string, RegExp]> = [
  ["Java", /\.java$/],
  ["Kotlin", /\.kts?$/],
  ["Scala", /\.scala$/],
  ["C / C++", /\.(c|h|cc|cpp|cxx|hh|hpp|hxx)$/],
  ["C#", /\.cs$/],
  ["Swift", /\.swift$/],
  ["Objective-C", /\.mm?$/],
  ["Ruby", /\.rb$/],
  ["PHP", /\.php$/],
  ["Dart", /\.dart$/],
  ["Elixir", /\.exs?$/],
  ["Lua", /\.lua$/],
  ["Zig", /\.zig$/],
  ["Haskell", /\.hs$/],
  ["Shell", /\.(sh|bash|zsh)$/],
];
/** Omit warnings for unsupported languages whose share of lines is below this threshold. */
const WORTH_NOTING = 0.1;

/** Warning message when unsupported languages represent a notable share of the codebase, or null. */
export function unsupportedWarning(files: readonly SourceFile[]): string | null {
  const lines = (pattern: RegExp) => files.reduce((sum, f) => (pattern.test(f.path) ? sum + f.lines : sum), 0);
  const others = UNSUPPORTED.map(([name, pattern]) => [name, lines(pattern)] as const).filter(([, n]) => n > 0);
  const total = LANGUAGES.reduce((sum, l) => sum + lines(LANGUAGE[l].files), 0) + others.reduce((sum, [, n]) => sum + n, 0);
  const notable = others.filter(([, n]) => n >= total * WORTH_NOTING).sort((a, b) => b[1] - a[1]);
  if (notable.length === 0) return null;
  const list = notable.map(([name, n]) => rt("{0} ({1}% of the code)", name, Math.round((n / total) * 100))).join(", ");
  return rt("Bugs in {0} can be found but not confirmed. Only {1} code can be run.", list, LANGUAGES.map((l) => LANGUAGE[l].label).join(", "));
}
