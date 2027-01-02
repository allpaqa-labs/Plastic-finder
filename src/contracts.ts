// Shared contracts between components. Changes here affect the whole codebase.
import type { Lang } from "./i18n/index.ts";

// ───── Sandbox (src/sandbox) ─────

export interface ExecResult {
  /** Null when the command timed out. */
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  /** Defaults to /work. */
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** A single VM. The target lives at /work and runs as non-root. Arguments are passed directly without a shell. */
export interface Vm {
  exec(command: string, args: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  /** Write to an absolute path, creating parent directories if missing. */
  writeFile(path: string, content: string): Promise<void>;
  close(): Promise<void>;
}

/** A disposable VM. */
export interface RunnerVm extends Vm {
  /** Extract a single file so it can be passed to another VM for the same target. Call remove() when done. */
  take(path: string): Promise<VmFile>;
  /** Place a previously extracted file as an executable. */
  put(file: VmFile, path: string): Promise<void>;
}

/** A file extracted from a VM. Its contents are untrusted, so never open it on the host. */
export interface VmFile {
  readonly hostPath: string;
  remove(): Promise<void>;
}

/** A text file in the target. `path` is relative to the target root using "/" separators. */
export interface SourceFile {
  path: string;
  bytes: number;
  lines: number;
  /** SHA-256 of the contents. Used during later verification to detect whether the target changed. */
  hash?: string;
}

export interface ExcludedPath {
  path: string;
  reason: "secret" | "outside_link" | "dependency" | "binary" | "too_large" | "special";
}

export type Language = "javascript" | "python" | "rust" | "go";

export interface UnrunnablePath {
  /** Directory prefix relative to the target root ("" for root, otherwise ending with "/"). */
  prefix: string;
  /** Directory prefixes inside `prefix` that belong to other crates and are judged on their own. */
  except?: string[];
  /** Human-readable reason candidates under this path cannot be compiled or run. */
  reason: string;
  /** Optional language scope so multi-language repos only skip matching files. */
  language?: Language;
}

export interface SetupStatus {
  languages: Language[];
  /** Whether dependencies were fetched. Static investigation continues even when false. */
  ready: boolean;
  notes: string[];
  /** Areas that cannot be confirmed by reproduction and why. Absent in older records. */
  limits?: string[];
  /** Languages whose setup or compilation failed. Used to avoid spawning verifiers that cannot run. */
  failedLanguages?: Language[];
  /** Path prefixes (e.g. Wasm component crates or non-compiling crates) that cannot be compiled/run here. */
  unrunnablePaths?: UnrunnablePath[];
}

export interface RunnerUse {
  /** Use a VM with tooling for this language. Defaults to the target's first language. */
  language?: Language;
  /** Allocate extra memory and CPU for compilation, consuming proportionally more concurrency slots. Other VMs may still run if capacity remains. */
  build?: boolean;
}

export interface ProjectSandbox {
  readonly files: readonly SourceFile[];
  readonly excluded: readonly ExcludedPath[];
  readonly setup: SetupStatus;
  /** Used for reading and searching. Offline and excludes .git. */
  readonly workspace: Vm;
  /** Boot a fresh VM from the saved snapshot. Network access is restricted to public destinations when allowInternet is set. Call close() when done. Concurrency is capped internally based on host memory and CPU in FIFO order. */
  newRunner(signal: AbortSignal, use?: RunnerUse): Promise<RunnerVm>;
  close(): Promise<void>;
}

// ───── Analysis (src/analysis) ─────

export interface FileMetrics {
  path: string;
  lines: number;
  /** Approximate complexity estimated from branch counts and similar constructs. */
  complexity: number;
  /** Number of files in the target that import this file. */
  importedBy: number;
  /** Up to 10 non-test files in the target that import this file. */
  importedByFiles?: string[];
  hasTest: boolean;
  /** Up to 5 test files that import this file or share its stem. */
  testFiles?: string[];
  isTest: boolean;
  /** Indicators of proximity to high-impact boundaries such as external input or authentication. */
  signals: Array<"input" | "auth" | "database" | "filesystem" | "process" | "network">;
  /** Number of findings reported by static analyzers run in disposable VMs (Oxlint / Ruff / go vet / Clippy). */
  lintCount?: number;
  /** Sample diagnostic messages from static analysis (up to a few items). */
  lintSamples?: string[];
}

export interface FileHistory {
  path: string;
  commits: number;
  recentChangedLines: number;
  fixCommits: number;
}

export interface ProjectProfile {
  files: FileMetrics[];
  /**
   * Commit history metrics. Planned optional field populated only when the target is a GitHub repository
   * and the user opts in. Not currently implemented; always undefined.
   */
  history?: FileHistory[];
}

// ───── Planning and findings ─────

export interface WorkUnit {
  id: string;
  title: string;
  files: string[];
  /** Investigation focus lens. */
  lens: string;
  /** Priority weight (0-10); higher-weighted units are dispatched first. */
  riskWeight: number;
  reason: string;
}

export interface ScanPlan {
  units: WorkUnit[];
  exclusions: Array<{ path: string; reason: string }>;
  rationale: string;
}

/** Any status other than "done" is reported as not examined. */
export type UnitStatus = "pending" | "running" | "done" | "incomplete";

export interface UnitResult {
  unit: WorkUnit;
  status: UnitStatus;
  /** Reason left incomplete, or the assigned agent's report. */
  note: string;
}

/** Reproduction code. Placed in /repro and executed with cwd /work. Rust and Go are compiled into the package containing `place`. */
export interface Repro {
  language: Language;
  /** Required for Rust and Go. Target source file (relative to the target root) to compile the test into. */
  place?: string;
  /** Code that fails (exits non-zero) when the bug is present. */
  code: string;
  /** Code exercising the same path with valid input that exits 0. */
  control: string;
  /** Bug-specific substring guaranteed to appear in failure output. */
  expectedOutput: string;
}

export interface Candidate {
  id: string;
  unitId: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  category: string;
  file: string;
  startLine: number;
  endLine: number;
  description: string;
}

/**
 * valid: input satisfying spec and type preconditions.
 * must_reject: input the spec explicitly requires to be rejected.
 * external: input arriving from outside the project.
 */
export type Trigger = "valid" | "must_reject" | "external";

/** Submission produced by a verifier. */
export interface Evidence {
  /** Basis for the expected behavior (spec, types, docs, existing tests, etc.). */
  basis: string;
  /** Where and what was checked to confirm current behavior is unintended and not prevented upstream. Absent in older records. */
  counterevidence?: string;
  /** Post-verification rationale for final severity (reachability, preconditions, impact, reversibility). Absent in older records. */
  severityReason?: string;
  /** Classification of the triggering input. Absent in older records. */
  trigger?: Trigger;
  explanation: string;
  repro: Repro;
}

export interface ReproRun {
  kind: "failure" | "control";
  result: ExecResult;
}

export interface Verdict {
  status: "confirmed" | "ruled_out" | "open";
  reason: string;
  runs: ReproRun[];
}

/**
 * Reason for closing as open.
 * could_not_run: could not attempt due to missing environment, tools, dependencies, or build failures.
 * undecided: attempted, but could not reach a clear conclusion.
 */
export type OpenReason = "could_not_run" | "undecided";

/** A verification attempt that ended without a conclusion. Only this summary—not prior agent reasoning or code—is passed to the next verifier. */
export interface VerifyAttempt {
  /** How the verifier ended (e.g., budget, turn_limit), or "could_not_run" when closed as unrunnable. */
  ended: string;
  /** Number of judged submissions made so far. */
  submissions: number;
  /** Reason the judge did not confirm the last submission. */
  rejection?: string;
}

/** Developer triage decision state for a finding. */
export type TriageStatus = "open" | "accepted" | "dismissed" | "fixed";

export interface Triage {
  status: TriageStatus;
  updatedAt: string;
  note?: string;
}

export interface Finding {
  candidate: Candidate;
  evidence: Evidence | null;
  verdict: Verdict;
  /** Whether verification reached a conclusion. Even when open, true means it was investigated and remained undecided. Absent in older records. */
  settled?: boolean;
  /** Reason the verifier closed as open. Absent in older records. could_not_run is not a conclusion, so settled remains unset. */
  openReason?: OpenReason;
  /** Last verification attempt that ended inconclusively. Absent in older records. */
  attempt?: VerifyAttempt;
  /** Withdrawn before verification by the hunter that recorded it. verdict is ruled_out, but displayed separately from verifier rejections. */
  withdrawn?: true;
  /** Triage state assigned by the user. */
  triage?: Triage;
}

/** Record of a post-scan verification pass over previously unverified candidates. */
export interface Verification {
  startedAt: string;
  finishedAt: string;
  limitUsd: number | null;
  spentUsd: number;
  models: string[];
  /** IDs of candidates that reached a conclusion. */
  settled: string[];
  /** Number of files whose contents changed since the original scan. */
  changedFiles: number;
  /** Per-intensity model usage for this verification pass. Absent in older records. */
  effort?: ScanReport["effort"];
}

/** Line-reading coverage for a file (inclusive ranges), derived from tool execution records. */
export interface FileCoverage {
  path: string;
  lines: number;
  readLines: number;
}

/** Provenance of code fetched from GitHub. `path` is the subdirectory when only part of the repo was scanned. */
export interface ScanOrigin {
  url: string;
  commit: string;
  path?: string;
  /** Submodules or content that could not be fetched and were not scanned. */
  missing?: string;
}

export type ScanMode = "quick" | "standard" | "deep";

export interface ScanReport {
  runId: string;
  target: string;
  startedAt: string;
  finishedAt: string;
  /** True only when all work units are done and the chief finished normally. */
  complete: boolean;
  summary: string;
  overview: string;
  plan: ScanPlan | null;
  units: UnitResult[];
  findings: Finding[];
  coverage: FileCoverage[];
  excluded: readonly ExcludedPath[];
  setup: SetupStatus;
  cost: { limitUsd: number | null; spentUsd: number };
  /** Names of models that actually responded. */
  models: string[];
  /** Whether the chief finished normally. Absent in older records. */
  summarized?: boolean;
  /** Post-scan verification passes. Excluded from top-level cost and models. */
  verifications?: Verification[];
  /** Instructions sent by the user to the chief during the scan, oldest first. */
  instructions?: Instruction[];
  /** Present only when specified by URL; `target` is the local directory containing the fetched code. */
  origin?: ScanOrigin;
  /** Synthesized from the last saved progress report after the process stopped mid-scan. */
  interrupted?: true;
  /** Language used for scan text and reports. Older records without it render headings in English. */
  language?: Lang;
  /** Scan depth (quick / standard / deep). */
  mode?: ScanMode;
  /** Worker effort chosen for this scan. Absent in older records. */
  workerEffort?: "auto" | "medium" | "high" | "max";
  /** Per-intensity model usage, for comparing effort policies. Absent in older records. */
  effort?: Partial<Record<"medium" | "high" | "max", { calls: number; outputTokens: number; costUsd: number }>>;
}

// ───── Post-scan verification (src/verify-run.ts) ─────

export type VerifyEvent =
  /** Setup progress or warning messages. */
  | { type: "note"; message: string }
  /** Setup finished and verification is starting. `ids` is the verification order. */
  | { type: "ready"; ids: string[] }
  | { type: "started"; id: string }
  /** What the agent is currently doing. */
  | { type: "activity"; id: string; text: string }
  /** Agent finished. When inconclusive, finding.settled is not true. */
  | { type: "ended"; id: string; finding: Finding }
  | { type: "cost"; spentUsd: number };

/** An instruction sent by the user to the chief during a scan. Cannot override budgets or confirmation verdicts. */
export interface Instruction {
  at: string;
  text: string;
  /** Whether it was delivered to the chief. The scan may end before delivery. */
  delivered: boolean;
  /** The chief's reply. */
  reply?: string;
}

/** A running verification pass. `done` resolves with the report reflecting progress so far even if stopped early; rejects only if startup fails. */
export interface VerifyJob {
  stop(): void;
  done: Promise<ScanReport>;
}

// ───── Scan progress (src/scan.ts) ─────

export interface AgentInfo {
  id: string;
  role: "chief" | "mapper" | "hunter" | "verifier";
  /** Work unit ID for hunter, candidate ID for verifier, area for mapper, empty for chief. */
  subject: string;
}

export type ScanEvent =
  /** Setup progress or warning messages. */
  | { type: "note"; message: string }
  /** Setup finished and the chief is starting. `snapshot()` is usable from this point on. */
  | { type: "ready" }
  /** Agent began executing (not emitted while waiting in the queue). */
  | { type: "agent_started"; agent: AgentInfo }
  /** What the agent is currently doing. */
  | { type: "activity"; id: string; text: string }
  | { type: "agent_ended"; id: string }
  /** Plan, units, candidates, or coverage changed. Fetch the latest state via `snapshot()`. */
  | { type: "changed" }
  | { type: "cost"; spentUsd: number }
  /**
   * Budget is exhausted and all agents have stopped, waiting for the user to resume or finish. No cost accrues while waiting.
   * `units` counts unfinished work units and `candidates` counts unsettled candidates that can make progress with added budget;
   * both are 0 if the budget ran out before a plan was created.
   */
  | { type: "paused"; units: number; candidates: number }
  /** Budget was increased and the scan resumed. `limitUsd` is the new total limit. */
  | { type: "resumed"; limitUsd: number }
  /** All in-flight operations started before `pause()` have finished. No cost accrues until `resume()`. */
  | { type: "held" };

/** A running scan. `done` resolves with progress so far even if stopped early; rejects only if opening the target fails. */
export interface ScanJob {
  runId: string;
  stop(): void;
  /** Pause the scan. In-flight model calls and tools finish, and no new ones start. Can be called during setup. */
  pause(): void;
  /** Continue a scan paused with `pause()`. If paused due to exhausted budget, add `extraUsd` to the limit and continue. No-op otherwise. */
  resume(extraUsd: number): void;
  /** End a scan waiting on budget exhaustion with the results collected so far. No-op if not waiting. */
  finish(): void;
  /** Return current progress shaped like a report (`complete` is false, `summary` is empty). Undefined before `ready`. */
  snapshot(): ScanReport | undefined;
  done: Promise<ScanReport>;
}

// ───── Persistence (src/store) ─────

export interface RunStore {
  createRun(run: { id: string; target: string; startedAt: string; limitUsd: number | null }): void;
  /** Append an engine event in sequence. */
  appendEvent(runId: string, event: object): void;
  /** Overwrite current state such as plan, work units, or candidates. */
  saveState(runId: string, key: string, value: unknown): void;
  loadState<T>(runId: string, key: string): T | undefined;
  /** Overwrite the in-progress report. No-op for finished runs. */
  saveProgress(runId: string, report: ScanReport): void;
  finishRun(runId: string, report: ScanReport): void;
  /** Finalize an unfinished run by transforming its last saved progress report with `change`. No-op if finished or missing. */
  finishInterrupted(runId: string, change: (report: ScanReport) => ScanReport): void;
  loadReport(runId: string): ScanReport | undefined;
  /** Read the latest report and replace it with the result of `change` atomically so concurrent writes are not lost. */
  updateReport(runId: string, change: (report: ScanReport) => ScanReport): ScanReport;
  listRuns(): Array<{ id: string; target: string; startedAt: string; finishedAt: string | null }>;
  /** Delete a run's records (runs / events / state). Returns false if not found. */
  deleteRun?(runId: string): boolean;
  /** Clear `finished_at` and optionally update `limit_usd` to resume a stopped run. */
  reopenRun?(runId: string, limitUsd?: number | null): void;
  /** Return the next sequence number that will not collide with existing `agent-N` IDs on resume. */
  nextAgentSeq?(runId: string): number;
  close(): void;
}

// ───── Component entry points ─────

/** src/sandbox/index.ts. `maxRunners` caps concurrent VMs; defaults to host memory and CPU limits only. */
export type OpenProject = (
  targetDir: string,
  options: {
    signal: AbortSignal;
    maxRunners?: number;
    allowInternet?: boolean;
    /** When true, compile Rust / Go in the background and return as soon as the workspace is ready. */
    backgroundNative?: boolean;
    onProgress?: (message: string) => void;
  },
) => Promise<ProjectSandbox>;

/** src/verify/index.ts */
export type JudgeRepro = (
  sandbox: Pick<ProjectSandbox, "newRunner">,
  repro: Repro,
  signal: AbortSignal,
) => Promise<Verdict>;

/** src/analysis/index.ts */
export type CollectProfile = (
  project: Pick<ProjectSandbox, "files" | "workspace">,
  signal: AbortSignal,
) => Promise<ProjectProfile>;
