// Pre-triage running fast static analyzers available inside the workspace VM (Oxlint / Ruff / go vet / cargo clippy)
// at $0 to feed risk weights into `project_profile`. Missing tools are skipped silently.
import type { Language, ProjectSandbox, SetupStatus } from "../contracts.ts";
import { detectLanguages } from "../languages/index.ts";

export interface LintFinding {
  path: string;
  line?: number;
  tool: "oxlint" | "ruff" | "govet" | "clippy";
  rule: string;
  message: string;
}

/** Per-language static triage timeout: fast linters (Oxlint/Ruff) get 15s, compiled analyzers (go vet/Clippy) get longer. */
export const TRIAGE_TIMEOUT_MS: Readonly<Record<Language, number>> = {
  javascript: 15_000,
  python: 15_000,
  go: 45_000,
  rust: 60_000,
};
const MAX_SAMPLES_PER_FILE = 3;

const normalizePath = (raw: string): string => raw.replace(/^\/work\//, "").replace(/^(\.\/)+/, "");

/** Parses `oxlint --format json` output. */
export function parseOxlintJson(stdout: string, known: ReadonlySet<string>): LintFinding[] {
  try {
    const parsed = JSON.parse(stdout) as { diagnostics?: Array<{ filename?: string; code?: string; message?: string; labels?: Array<{ span?: { line?: number } }> }> };
    const list = Array.isArray(parsed) ? parsed : (parsed.diagnostics ?? []);
    const out: LintFinding[] = [];
    for (const d of list) {
      const path = normalizePath(String(d.filename ?? ""));
      if (!known.has(path)) continue;
      out.push({
        path,
        line: d.labels?.[0]?.span?.line,
        tool: "oxlint",
        rule: String(d.code ?? "lint"),
        message: String(d.message ?? "").slice(0, 120),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses `ruff check --output-format json` output. */
export function parseRuffJson(stdout: string, known: ReadonlySet<string>): LintFinding[] {
  try {
    const list = JSON.parse(stdout) as Array<{ filename?: string; code?: string; message?: string; location?: { row?: number } }>;
    if (!Array.isArray(list)) return [];
    const out: LintFinding[] = [];
    for (const d of list) {
      const path = normalizePath(String(d.filename ?? ""));
      if (!known.has(path)) continue;
      out.push({
        path,
        line: d.location?.row,
        tool: "ruff",
        rule: String(d.code ?? "lint"),
        message: String(d.message ?? "").slice(0, 120),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** Parses `go vet ./...` stderr output (`file.go:12:3: message`). */
export function parseGoVetOutput(stderr: string, known: ReadonlySet<string>): LintFinding[] {
  const out: LintFinding[] = [];
  for (const line of stderr.split("\n")) {
    const m = /^([^:\s][^:]*\.go):(\d+)(?::\d+)?:\s*(.+)$/.exec(line.trim());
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
  /** Shell command that runs only if the analyzer exists; otherwise exits immediately with 127. */
  cmd: string;
  parse: (stdout: string, stderr: string, known: ReadonlySet<string>) => LintFinding[];
}

const ANALYZERS: readonly AnalyzerSpec[] = [
  {
    language: "javascript",
    cmd: 'BIN=$(command -v oxlint || [ -x ./node_modules/.bin/oxlint ] && echo ./node_modules/.bin/oxlint); [ -n "$BIN" ] || exit 127; "$BIN" --format json .',
    parse: (stdout, _stderr, known) => parseOxlintJson(stdout, known),
  },
  {
    language: "python",
    cmd: 'command -v ruff >/dev/null 2>&1 || exit 127; ruff check --output-format json --no-cache .',
    parse: (stdout, _stderr, known) => parseRuffJson(stdout, known),
  },
  {
    language: "go",
    cmd: 'command -v go >/dev/null 2>&1 && [ -f go.mod ] || exit 127; go vet ./...',
    parse: (_stdout, stderr, known) => parseGoVetOutput(stderr, known),
  },
  {
    language: "rust",
    cmd: 'command -v cargo >/dev/null 2>&1 && [ -f Cargo.toml ] && cargo clippy --version >/dev/null 2>&1 || exit 127; cargo clippy --offline --message-format=json --quiet',
    parse: (stdout, _stderr, known) => parseClippyJson(stdout, known),
  },
];

/** Runs all available static analyzers in the workspace VM in parallel and returns per-file counts and samples. */
export async function runStaticTriage(
  project: Pick<ProjectSandbox, "workspace" | "files"> & { setup?: SetupStatus },
  signal: AbortSignal,
): Promise<Map<string, { count: number; samples: string[] }>> {
  const known = new Set(project.files.map((f) => f.path));
  const langs = new Set(project.setup?.languages ?? detectLanguages(project.files));
  const targets = ANALYZERS.filter((a) => langs.has(a.language));
  if (targets.length === 0) return new Map();
  const batches = await Promise.all(
    targets.map(async (spec) => {
      try {
        const res = await project.workspace.exec("sh", ["-c", spec.cmd], { signal, timeoutMs: TRIAGE_TIMEOUT_MS[spec.language] });
        if (res.timedOut || res.code === 127) return [];
        return spec.parse(res.stdout, res.stderr, known);
      } catch {
        return [];
      }
    }),
  );
  return summarizeLint(batches.flat());
}
