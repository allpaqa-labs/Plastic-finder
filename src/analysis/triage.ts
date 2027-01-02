// Pre-triage running fast static analyzers (Oxlint / Ruff / go vet / cargo clippy) in disposable VMs at $0
// to feed risk weights into `project_profile`. Missing tools are skipped silently.
import type { Language, ProjectSandbox } from "../contracts.ts";
import { isCompiled } from "../languages/index.ts";

export interface LintFinding {
  path: string;
  line?: number;
  tool: "oxlint" | "ruff" | "govet" | "clippy";
  rule: string;
  message: string;
}

/** Installed by `install-js.mjs` and `install-py.py` while the prepare VM is online. */
const OXLINT = "/deps/lint/node_modules/oxlint/bin/oxlint";
const RUFF = "/deps/ruff/bin/ruff";

/** Planning waits for the fast linters (Oxlint/Ruff). Compiled analyzers (go vet/Clippy) run in the background and may have to check every dependency. */
export const TRIAGE_TIMEOUT_MS: Readonly<Record<Language, number>> = {
  javascript: 15_000,
  python: 15_000,
  go: 120_000,
  rust: 180_000,
};
const MAX_SAMPLES_PER_FILE = 3;

const normalizePath = (raw: string): string => raw.replace(/^\/work\//, "").replace(/^(\.\/)+/, "");

/** Parses `oxlint --format unix` lines (`path:1:5: message [Warning/eslint(rule)]`). */
export function parseOxlintUnix(stdout: string, known: ReadonlySet<string>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^(.+?):(\d+):\d+: (.*) \[\w+(?:\/(.+))?\]$/.exec(line);
    if (!m) continue;
    const path = normalizePath(m[1]!);
    if (!known.has(path)) continue;
    out.push({ path, line: Number(m[2]), tool: "oxlint", rule: m[4] ?? "lint", message: m[3]!.slice(0, 120) });
  }
  return out;
}

/** Parses `ruff check --output-format json-lines` output. */
export function parseRuffJsonLines(stdout: string, known: ReadonlySet<string>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const d = JSON.parse(line) as { filename?: string; code?: string | null; message?: string; location?: { row?: number } | null };
      const path = normalizePath(String(d.filename ?? ""));
      if (!known.has(path)) continue;
      out.push({ path, line: d.location?.row, tool: "ruff", rule: d.code ?? "lint", message: String(d.message ?? "").slice(0, 120) });
    } catch {
      // A line cut by the output cap.
    }
  }
  return out;
}

/** Parses `go vet ./...` stderr output (`file.go:12:3: message`). */
export function parseGoVetOutput(stderr: string, known: ReadonlySet<string>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const line of stderr.split("\n")) {
    const m = /^(?:vet: )?([^:\s][^:]*\.go):(\d+)(?::\d+)?:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const path = normalizePath(m[1]!);
    if (!known.has(path)) continue;
    out.push({ path, line: Number(m[2]), tool: "govet", rule: "govet", message: m[3]!.slice(0, 120) });
  }
  return out;
}

/** Parses `cargo clippy --message-format=json` output. */
export function parseClippyJson(stdout: string, known: ReadonlySet<string>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const item = JSON.parse(line) as {
        reason?: string;
        message?: { level?: string; code?: { code?: string } | null; message?: string; spans?: Array<{ file_name?: string; line_start?: number; is_primary?: boolean }> };
      };
      if (item.reason !== "compiler-message") continue;
      const msg = item.message;
      if (!msg || (msg.level !== "warning" && msg.level !== "error")) continue;
      const primary = msg.spans?.find((s) => s.is_primary) ?? msg.spans?.[0];
      if (!primary?.file_name) continue;
      const path = normalizePath(primary.file_name);
      if (!known.has(path)) continue;
      out.push({
        path,
        line: primary.line_start,
        tool: "clippy",
        rule: msg.code?.code ?? "clippy",
        message: String(msg.message ?? "").slice(0, 120),
      });
    } catch {
      // Ignore incomplete/malformed JSON lines.
    }
  }
  return out;
}

/** Aggregates lint hit counts and representative sample messages per file. */
export function summarizeLint(findings: readonly LintFinding[]): Map<string, { count: number; samples: string[] }> {
  const byFile = new Map<string, { count: number; samples: string[] }>();
  for (const f of findings) {
    const entry = byFile.get(f.path) ?? { count: 0, samples: [] };
    entry.count++;
    if (entry.samples.length < MAX_SAMPLES_PER_FILE) {
      const loc = f.line ? `L${f.line} ` : "";
      entry.samples.push(`${f.tool}:${f.rule} ${loc}${f.message}`.trim());
    }
    byFile.set(f.path, entry);
  }
  return byFile;
}

interface AnalyzerSpec {
  language: Language;
  /** Root file the analyzer needs; without it no VM is booted. */
  manifest?: string;
  /** Shell command that exits with 127 when the analyzer is missing. */
  cmd: string;
  parse: (stdout: string, stderr: string, known: ReadonlySet<string>) => LintFinding[];
}

// Runner output drops its middle beyond a cap, so every analyzer prints one finding per line.
// Repo lint configs are ignored: they may need plugins that are not installed, and style rules would drown out likely bugs.
export const ANALYZERS: readonly AnalyzerSpec[] = [
  {
    language: "javascript",
    // NODE_OPTIONS is cleared because it preloads tsx, which the linter does not need.
    cmd: `BIN=${OXLINT}; [ -f "$BIN" ] || exit 127; echo '{}' > /tmp/oxlintrc.json && NODE_OPTIONS= node "$BIN" -c /tmp/oxlintrc.json --ignore-pattern '**/node_modules/**' --format unix .`,
    parse: (stdout, _stderr, known) => parseOxlintUnix(stdout, known),
  },
  {
    language: "python",
    cmd: `BIN=${RUFF}; [ -x "$BIN" ] || exit 127; "$BIN" check --isolated --target-version py314 --select E9,F,B,PLE --ignore F401 --output-format json-lines --no-cache .`,
    parse: (stdout, _stderr, known) => parseRuffJsonLines(stdout, known),
  },
  {
    language: "go",
    manifest: "go.mod",
    cmd: "command -v go >/dev/null 2>&1 || exit 127; go vet ./...",
    parse: (_stdout, stderr, known) => parseGoVetOutput(stderr, known),
  },
  {
    language: "rust",
    manifest: "Cargo.toml",
    cmd: "cargo clippy --version >/dev/null 2>&1 || exit 127; cargo clippy --offline --workspace --keep-going --message-format=json --quiet",
    parse: (stdout, _stderr, known) => parseClippyJson(stdout, known),
  },
];

export type LintSummary = Map<string, { count: number; samples: string[] }>;

/**
 * Runs the analyzers for `languages` in disposable VMs, where dependencies and tools are installed, and returns per-file counts
 * and samples. Compiled languages wait for their VM to be prepared first. Failures only mean fewer hints, so they are ignored.
 */
export async function runStaticTriage(
  project: Pick<ProjectSandbox, "newRunner" | "files">,
  languages: readonly Language[],
  signal: AbortSignal,
): Promise<LintSummary> {
  const known = new Set(project.files.map((f) => f.path));
  const targets = ANALYZERS.filter((a) => languages.includes(a.language) && (!a.manifest || known.has(a.manifest)));
  const batches = await Promise.all(
    targets.map(async ({ language, cmd, parse }) => {
      try {
        const vm = await project.newRunner(signal, { language, build: isCompiled(language) });
        try {
          const res = await vm.exec("sh", ["-c", cmd], { cwd: "/work", signal, timeoutMs: TRIAGE_TIMEOUT_MS[language] });
          return res.code === 127 ? [] : parse(res.stdout, res.stderr, known); // After a timeout, keep what was printed so far.
        } finally {
          await vm.close();
        }
      } catch {
        return [];
      }
    }),
  );
  return summarizeLint(batches.flat());
}
