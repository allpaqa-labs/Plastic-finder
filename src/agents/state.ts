import { z } from "zod";
import type {
  Candidate,
  Evidence,
  FileCoverage,
  FileMetrics,
  Finding,
  JudgeRepro,
  OpenReason,
  ProjectProfile,
  ProjectSandbox,
  ScanMode,
  ScanPlan,
  ScanReport,
  SourceFile,
  UnitResult,
  Verdict,
  VerifyAttempt,
} from "../contracts.ts";
import type { AgentOutcome, AgentStatus } from "../engine/agent.ts";
import { type Budget, BudgetExceededError } from "../engine/budget.ts";
import { ToolFailure } from "../engine/tools.ts";
import type { ModelClient } from "../model/types.ts";
import { type CoverageCheck, checkCoverage, ReadLog, type SerializedReadLog } from "./coverage.ts";
import { DEFAULT_SCAN_MODE, normalizeScanMode, SCAN_MODES, type ScanModeProfile } from "./mode.ts";
import { DEFAULT_WORKER_EFFORT, type Intensity, normalizeWorkerEffort, type WorkerEffort } from "../model/intensity.ts";
import { many, maybe, rt, t } from "../i18n/index.ts";
import { cannotRunCandidate } from "../languages/index.ts";
import { oneLine } from "../report/text.ts";
import { clip, listSome, showPath, untrusted } from "./text.ts";
import { VmWork } from "./vm-work.ts";
import { ProjectFiles } from "./workspace.ts";

/**
 * Strix-style subagent budget ceiling: when a run stops at a finite limit, subagents stop at 90%
 * so the chief keeps 10% headroom to wrap up and write the final summary.
 * Interactive runs pause at the limit instead, so there every agent may use all of it.
 */
export const SUBAGENT_RESERVE = 0.90;
/**
 * When a run stops at a finite limit and unverified candidates remain, stop dispatching new hunters
 * at 80% so the remaining 80% -> 90% slice focuses on completing verification.
 */
export const HUNTER_VERIFY_RESERVE = 0.80;

/** Per-unit size limits. A single file is allowed to exceed MAX_UNIT_LINES on its own. */
export const MAX_UNIT_LINES = 6_000;
export const MAX_UNIT_FILES = 80;
/**
 * Extensions treated as executable source code. Static metrics only cover some languages and can fail,
 * so files matching this pattern are never treated as safe to ignore even if their measured complexity is 0.
 */
const SOURCE_FILE =
  /\.([cm]?[jt]sx?|pyw?|go|rs|java|kts?|scala|groovy|clj[cs]?|rb|erb|php|phtml|c|h|cc|cpp|cxx|hh|hpp|hxx|mm?|cs|fsx?|vb|swift|dart|lua|pl|pm|r|jl|ex|exs|erl|hs|ml|mli|nim|zig|sol|sh|bash|zsh|ps1|bat|cmd|sql|vue|svelte|astro|ejs|jsp|aspx?|cshtml|razor|graphql|proto|tf)$/i;

/** Target lines per hunter to keep related files together and avoid duplicate reads. */
const COMFORTABLE_UNIT_LINES = 2_500;

/** Minimum USD needed for one small model turn when checking whether a finite budget still has headroom. */
export const minCallUsd = (model: ModelClient) => model.maxCostUsd(4_000, 1_024);

/**
 * Paces verifiers that share one finite budget. Started all at once on a small budget they would each stop midway,
 * spending everything without a single verdict, so another one starts only while every running one can still finish.
 */
export class VerifyPacing {
  #typicalUsd: number;
  #totalUsd = 0;
  #count = 0;

  constructor(model: ModelClient) {
    // Sized for multi-turn reading, runner_exec, and evidence_submit; replaced by observed costs once available.
    this.#typicalUsd = model.maxCostUsd(80_000, 32_000);
  }

  /** Whether one more verifier may start next to `running` others. The first one always may. */
  allows(remainingUsd: number, running: number): boolean {
    return running === 0 || remainingUsd >= this.#typicalUsd * (running + 1) - 1e-9;
  }

  observe({ status, costUsd }: AgentOutcome) {
    if (costUsd <= 0 || status === "stopped" || status === "failed") return;
    this.#totalUsd += costUsd;
    this.#typicalUsd = (this.#totalUsd / ++this.#count) * 1.25;
  }
}

const NO_PLAN = "計画がまだありません。plan_submit で計画を出してください。";

/** Maximum attempts per work unit or candidate before leaving it incomplete. */
export const MAX_ATTEMPTS = 2;

const SEVERITY_ORDER: readonly Candidate["severity"][] = ["critical", "high", "medium", "low"];
/** Priority rank for severity ordering (0: critical -> 1: high -> 2: medium -> 3: low). */
export const severityRank = (severity: Candidate["severity"]): number => {
  const at = SEVERITY_ORDER.indexOf(severity);
  return at < 0 ? SEVERITY_ORDER.length : at;
};

export const unitInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  files: z
    .array(z.string().min(1))
    .min(1)
    .describe('対象ファイルの相対パス。"src/api/" のように "/" で終えると、その下の全ファイル'),
  lens: z.string().trim().min(1).max(1_000).describe("調査の観点。例: boundary values and error handling"),
  riskWeight: z.number().min(0).max(10).describe("優先度の高さ。0(低い)から10(高い)。大きい単位から先に調査する"),
  reason: z.string().trim().min(1).max(1_000).describe("この分け方と重みの理由"),
});
export const exclusionInput = z.strictObject({
  path: z.string().min(1).describe('相対パス。"dist/" で下の全ファイル、"*.svg" で拡張子の一致'),
  reason: z.string().trim().min(2).max(500),
});
export type UnitInput = z.output<typeof unitInput>;
export type ExclusionInput = z.output<typeof exclusionInput>;

export interface UnitState extends UnitResult {
  files: SourceFile[];
  /** Number of attempts that actually started executing. */
  attempts: number;
  /** Enqueued in the coordinator and waiting for execution to begin. */
  queued?: boolean;
  /** True when the last hunter ended because it hit the global budget limit. */
  outOfBudget?: boolean;
  /** Line ranges read by hunters that finished cleanly (aborted attempts are excluded). */
  reads: ReadLog;
  /** All line ranges delivered to hunters, including aborted attempts; shown as context on retry. */
  received: ReadLog;
  /** How the previous hunter attempt stopped. */
  stopped?: { status: AgentStatus; report: string };
  /** Effort this hunter keeps for the current task. */
  effort?: Intensity;
}

/** A submission that has been executed by the judge. */
interface Judged {
  evidence: Evidence;
  verdict: Verdict;
}

export interface CandidateState {
  candidate: Candidate;
  /** Effort this verifier keeps for the current task. */
  effort?: Intensity;
  /** Number of attempts that actually started executing. */
  attempts: number;
  outOfBudget?: boolean;
  /** True from dispatch (including queue wait) until the verifier finishes. */
  running: boolean;
  /** Waiting in the queue before execution starts. */
  queued?: boolean;
  /** True from when the verifier begins executing until it ends. */
  begun?: boolean;
  /** Unconfirmed submission from the current attempt (or last attempt once ended). */
  last?: Judged | undefined;
  /** Last submission from a prior attempt; shown in reports, never treated as evidence for a new verifier. */
  earlier?: Judged | undefined;
  /** Total judged submissions across attempts. */
  submissions: number;
  /** Metadata for the last attempt that ended without a conclusion. */
  previous?: VerifyAttempt | undefined;
  /** Formatted reason why that previous attempt ended. */
  endedBy?: string;
  /** Set during standalone re-verification if the candidate's file changed since registration. */
  fileChanged?: boolean;
  /** Final finding (including `could_not_run` and `withdrawn`); none of these are retried within the same scan. */
  finding?: Finding;
}

export const newCandidate = (candidate: Candidate): CandidateState => ({ candidate, attempts: 0, running: false, submissions: 0 });

/** Starts a new verification attempt, demoting any prior `last` submission to `earlier` so it cannot satisfy the new verdict. */
export function beginAttempt(c: CandidateState) {
  c.attempts++;
  c.begun = true;
  c.earlier = c.last ?? c.earlier;
  c.last = undefined;
}

/** Ends an attempt. Candidates aborted while still queued do not count as attempted. */
export function endAttempt(c: CandidateState, { status, report }: AgentOutcome) {
  c.running = false;
  if (c.begun && !c.finding) {
    c.previous = attemptOf(c, status);
    c.endedBy = `(${status}): ${oneLine(report)}`;
  }
  c.begun = false;
}

export function addJudged(c: CandidateState, evidence: Evidence, verdict: Verdict) {
  c.submissions++;
  c.last = { evidence, verdict };
}

function attemptOf({ last, earlier, submissions }: CandidateState, ended: string): VerifyAttempt {
  const rejection = (last ?? earlier)?.verdict.reason;
  return { ended, submissions, ...(rejection !== undefined && { rejection }) };
}

/** Records the verifier's conclusion. `could_not_run` is left unsettled for deferred re-verification; confirmed findings apply recalibrated severity. */
export function conclude(
  c: CandidateState,
  evidence: Evidence | null,
  verdict: Verdict,
  openReason?: OpenReason,
  severity?: Candidate["severity"],
) {
  const candidate = verdict.status === "confirmed" && severity ? { ...c.candidate, severity } : c.candidate;
  c.finding = {
    candidate,
    evidence,
    verdict,
    ...(openReason && { openReason }),
    ...(openReason === "could_not_run" ? { attempt: attemptOf(c, openReason) } : { settled: true }),
  };
}

/** Interface consumed by verifier agents and tools; implemented by both active scans and standalone verify runs. */
export interface VerifierHost {
  readonly deps: Pick<StateDeps, "project" | "judge">;
  readonly files: ProjectFiles;
  readonly metrics?: ReadonlyMap<string, FileMetrics>;
  readonly overview: string;
  readonly mode?: ScanMode;
  /** Worker effort for this scan or verification pass. */
  readonly workerEffort: WorkerEffort;
  /** Fraction of the global budget this verifier may spend (0.90 in a scan that stops at its limit, otherwise 1). */
  readonly budgetReserve: number;
  /** Optional user override for per-agent max turns (--max-turns). */
  readonly maxTurns?: number | undefined;
  track<T>(work: Promise<T>): Promise<T>;
  /** Marks execution start; throws if the candidate cannot start (e.g. withdrawn while queued). */
  beginVerify(c: CandidateState): void;
  /** Records a submission that did not confirm the finding. */
  judged(c: CandidateState, evidence: Evidence, verdict: Verdict): void;
  settle(c: CandidateState, evidence: Evidence | null, verdict: Verdict, openReason?: OpenReason, severity?: Candidate["severity"]): void;
  /** Finalizes the attempt and returns the status summary reported back to chief. */
  endVerify(c: CandidateState, outcome: AgentOutcome): string;
}

export interface StateDeps {
  project: ProjectSandbox;
  profile: ProjectProfile;
  model: ModelClient;
  judge: JudgeRepro;
  budget: Budget;
  save: (key: string, value: unknown) => void;
  progress: (message: string) => void;
  /** Scan depth mode (defaults to `standard`). */
  mode?: ScanMode;
  /** Worker effort chosen at scan start. Defaults to auto. */
  workerEffort?: WorkerEffort;
  /** Optional user override for per-agent max turns (--max-turns). */
  maxTurns?: number | undefined;
  /** Invoked whenever progress state (plan, units, candidates, read coverage) changes. */
  changed?: () => void;
}

/** Builds a placeholder finding for an unsettled candidate, preserving the latest judge verdict if one ran. */
export function unsettled({ candidate, last, earlier, begun, previous, endedBy }: CandidateState): Finding {
  const shown = last ?? earlier;
  const now = rt(begun ? "Still being verified." : "Verification ended early.");
  const reason = shown
    ? `${now}${rt(" ")}${rt(last ? "Last verdict: {0}" : "Last verdict, from an earlier attempt: {0}", shown.verdict.reason)}`
    : begun
      ? now
      : endedBy
        ? rt("Not verified. The verification ended early {0}", endedBy)
        : rt("Not verified.");
  return {
    candidate,
    evidence: shown?.evidence ?? null,
    verdict: { status: "open", reason, runs: shown?.verdict.runs ?? [] },
    ...(previous && { attempt: previous }),
  };
}

/** Persisted read/stop info used to resume incomplete work units. */
export interface SavedUnitProgress {
  received?: SerializedReadLog;
  stopped?: { status: AgentStatus; report: string };
}

/** Authoritative state for plan validation, progress tracking, and Strix-style global budget gating. */
export class ScanState implements VerifierHost {
  readonly deps: StateDeps;
  readonly mode: ScanMode;
  readonly workerEffort: WorkerEffort;
  readonly modeProfile: ScanModeProfile;
  readonly maxAttempts: number;
  readonly maxTurns: number | undefined;
  readonly files: ProjectFiles;
  readonly metrics: ReadonlyMap<string, FileMetrics>;
  plan: ScanPlan | null = null;
  /** True when restored from a stopped or interrupted prior scan. */
  resumed = false;
  readonly units = new Map<string, UnitState>();
  readonly candidates = new Map<string, CandidateState>();
  /** Cumulative line ranges actually read by hunters. */
  readonly reads: ReadLog;
  readonly maxUnits: number;
  /** Suggested work unit count passed to chief during planning. */
  readonly suggestedUnits: number;
  readonly #minCallUsd: number;
  readonly #pacing: VerifyPacing;
  #overview = "";
  #nextUnit = 1;
  #nextCandidate = 1;
  readonly #vmWork = new VmWork();
  /** Files already assigned to at least one hunter; prevents retroactively hiding incomplete work via exclusions. */
  readonly #attempted = new Set<string>();

  constructor(deps: StateDeps) {
    this.deps = deps;
    this.mode = normalizeScanMode(deps.mode, DEFAULT_SCAN_MODE);
    this.workerEffort = normalizeWorkerEffort(deps.workerEffort, DEFAULT_WORKER_EFFORT);
    this.modeProfile = SCAN_MODES[this.mode];
    this.maxAttempts = this.modeProfile.maxAttempts;
    this.maxTurns = deps.maxTurns;
    this.reads = new ReadLog(deps.changed);
    this.files = new ProjectFiles(deps.project.files);
    this.metrics = new Map(deps.profile.files.map((f) => [f.path, f]));
    this.#minCallUsd = minCallUsd(deps.model);
    this.#pacing = new VerifyPacing(deps.model);

    const { files } = deps.project;
    const totalLines = files.reduce((sum, f) => sum + f.lines, 0);
    const codeFiles = files.filter((f) => this.#isCode(f));
    const sourceLines = codeFiles.reduce((sum, f) => sum + f.lines, 0);
    const fewest = Math.max(1, Math.ceil(sourceLines / MAX_UNIT_LINES), Math.ceil(codeFiles.length / MAX_UNIT_FILES));
    const { maxSuggestedUnits, unitLineMultiplier } = this.modeProfile;
    const comfortable = Math.max(1, Math.ceil(sourceLines / (COMFORTABLE_UNIT_LINES * unitLineMultiplier)));
    this.suggestedUnits = Number.isFinite(maxSuggestedUnits)
      ? Math.max(1, Math.min(maxSuggestedUnits, comfortable))
      : Math.max(fewest, comfortable);
    const most = Math.max(
      20,
      Math.ceil((totalLines / MAX_UNIT_LINES) * 4),
      Math.ceil((files.length / MAX_UNIT_FILES) * 4),
    );
    this.maxUnits = Math.min(most, 500);
  }

  get budgetReserve(): number {
    return this.deps.budget.pausable ? 1 : SUBAGENT_RESERVE;
  }

  // ───── Overview ─────

  get overview(): string {
    return this.#overview;
  }

  setOverview(text: string) {
    this.#overview = text;
    this.deps.save("overview", text);
  }

  // ───── Plan ─────

  /** Restores overview, plan, unit statuses, candidates, settled findings, and read coverage from a prior report. */
  restore(
    prior: ScanReport,
    savedProgress?: Record<string, SavedUnitProgress>,
  ): { doneUnits: number; remainingUnits: number; settledFindings: number; unverifiedFindings: number } {
    this.resumed = true;
    if (prior.overview) {
      this.#overview = prior.overview;
      this.deps.save("overview", this.#overview);
    }
    for (const c of prior.coverage) {
      const file = this.files.find(c.path);
      if (file && c.readLines > 0) this.reads.add(file.path, 1, Math.min(c.readLines, file.lines));
    }

    let doneUnits = 0;
    let remainingUnits = 0;
    if (prior.plan) {
      this.plan = structuredClone(prior.plan);
      for (const ur of prior.units) {
        const files = ur.unit.files
          .map((p) => this.files.find(p))
          .filter((f): f is SourceFile => f !== undefined);
        const idNum = /^u(\d+)$/.exec(ur.unit.id)?.[1];
        if (idNum) this.#nextUnit = Math.max(this.#nextUnit, Number(idNum) + 1);
        const status: UnitState["status"] = ur.status === "done" ? "done" : ur.status === "running" ? "incomplete" : ur.status;
        const unitReads = new ReadLog();
        for (const f of files) {
          const readLines = this.reads.readLines(f);
          if (readLines > 0) unitReads.add(f.path, 1, Math.min(readLines, f.lines));
        }
        const saved = savedProgress?.[ur.unit.id];
        const received = new ReadLog();
        if (saved?.received) {
          received.load(saved.received);
          this.reads.merge(received);
        } else {
          received.merge(unitReads);
        }
        const stopped =
          status === "done"
            ? undefined
            : saved?.stopped
              ? saved.stopped
              : ur.note
                ? { status: "stopped" as const, report: ur.note }
                : !received.isEmpty()
                  ? { status: "stopped" as const, report: "" }
                  : undefined;
        const u: UnitState = {
          unit: { ...structuredClone(ur.unit), files: files.map((f) => f.path) },
          files,
          status,
          note: ur.note,
          attempts: 0,
          reads: status === "done" ? unitReads : new ReadLog(),
          received,
          ...(stopped ? { stopped } : {}),
        };
        if (status !== "pending") {
          for (const p of u.unit.files) this.#attempted.add(p);
        }
        this.units.set(u.unit.id, u);
        if (status === "done") doneUnits++;
        else remainingUnits++;
      }
      this.#savePlan();
    }

    let settledFindings = 0;
    let unverifiedFindings = 0;
    for (const f of prior.findings) {
      const idNum = /^c(\d+)$/.exec(f.candidate.id)?.[1];
      if (idNum) this.#nextCandidate = Math.max(this.#nextCandidate, Number(idNum) + 1);
      const cs = newCandidate(structuredClone(f.candidate));
      if (f.settled || f.withdrawn) {
        cs.finding = structuredClone(f);
        settledFindings++;
      } else {
        cs.previous = f.attempt;
        unverifiedFindings++;
      }
      this.candidates.set(cs.candidate.id, cs);
    }
    if (this.candidates.size > 0) {
      this.#saveCandidates();
      this.saveFindings();
    }
    return { doneUnits, remainingUnits, settledFindings, unverifiedFindings };
  }

  submitPlan(input: { units: UnitInput[]; exclusions: ExclusionInput[]; rationale: string }) {
    if (this.plan) throw new ToolFailure("計画は受け付け済みです。変更は plan_revise で行ってください。");
    const exclusions = this.#expandExclusions(input.exclusions);
    const units = this.#buildUnits(input.units, exclusions);
    this.#checkPlan(units, exclusions);
    if (units.length > this.maxUnits) {
      throw new ToolFailure(`作業単位が多すぎます (${units.length}個)。この規模では${this.maxUnits}個までです。近い領域をまとめてください。`);
    }
    this.#number(units);
    this.plan = { units: units.map((u) => u.unit), exclusions, rationale: input.rationale };
    this.#savePlan();
    this.deps.progress(t("Plan ready: {0}, {1}", many(units.length, "work unit"), many(exclusions.length, "excluded file")));
    return units;
  }

  /** Replaces pending/incomplete units and appends new units or exclusions while re-checking full-file coverage. */
  revisePlan(input: { replace: string[]; units: UnitInput[]; exclusions: ExclusionInput[]; reason: string }) {
    if (!this.plan) throw new ToolFailure("計画がまだありません。先に plan_submit を呼んでください。");
    const removed = new Set(input.replace.map((id) => this.unit(id)));
    for (const u of removed) {
      if (u.status === "running" || u.status === "done" || u.queued) {
        throw new ToolFailure(`${u.unit.id} は${u.queued ? "running" : u.status}なので置き換えられません。`);
      }
    }
    if (this.#nextUnit - 1 + input.units.length > this.maxUnits * 2) {
      throw new ToolFailure("作業単位の追加の上限に達しました。残っている単位を進めてください。");
    }
    const exclusions = [...this.plan.exclusions];
    const added = this.#expandExclusions(input.exclusions);
    const attempted = added.filter((e) => this.#attempted.has(e.path));
    if (attempted.length > 0) {
      throw new ToolFailure(
        `一度調査を始めたファイルは除外できません。作業単位に入れてください。読み切れなければ、未完了として報告します。\n${untrusted(listSome(attempted.map((e) => showPath(e.path))))}`,
      );
    }
    for (const e of added) {
      if (!exclusions.some((x) => x.path === e.path)) exclusions.push(e);
    }
    const units = this.#buildUnits(input.units, exclusions);
    const kept = [...this.units.values()].filter((u) => !removed.has(u));
    this.#checkPlan([...kept, ...units], exclusions);
    if (units.length > 0 && removed.size === 0 && !this.canDispatchHunter()) {
      throw new ToolFailure("作業単位を追加する予算が残っていません。");
    }
    for (const u of removed) this.units.delete(u.unit.id);
    this.#number(units);
    this.plan = {
      units: [...this.units.values()].map((u) => u.unit),
      exclusions,
      rationale: `${this.plan.rationale}\n\n[Revised] ${input.reason}`,
    };
    this.#savePlan();
    return units;
  }

  /** Wildcard exclusion patterns from the last plan_submit/plan_revise that matched zero files. */
  lastIgnoredExclusions: string[] = [];

  #expandExclusions(input: ExclusionInput[]): ScanPlan["exclusions"] {
    const found = new Map<string, string>();
    const ignored: string[] = [];
    for (const { path, reason } of input) {
      const isWildcard = path.startsWith("*.");
      const matched = isWildcard
        ? this.files.all.filter((f) => f.path.endsWith(path.slice(1)))
        : path.endsWith("/")
          ? this.files.under(path)
          : [this.files.find(path)].filter((f) => f !== undefined);
      if (matched.length === 0) {
        if (isWildcard) {
          ignored.push(path);
          continue;
        }
        throw new ToolFailure(`除外の ${showPath(clip(path, 200))} に当たるファイルが対象にありません。`);
      }
      if (isWildcard && matched.some((f) => this.#isCode(f))) {
        // Reject broad wildcards matching code files so executable source must be excluded explicitly.
        throw new ToolFailure(`${path} には処理を含むコードがあるため、まとめて除外できません。ファイルかフォルダで指定してください。`);
      }
      for (const f of matched) if (!found.has(f.path)) found.set(f.path, reason);
    }
    this.lastIgnoredExclusions = ignored;
    return [...found].map(([path, reason]) => ({ path, reason }));
  }

  #buildUnits(input: UnitInput[], exclusions: ScanPlan["exclusions"]): UnitState[] {
    const excluded = new Set(exclusions.map((e) => e.path));
    const problems: string[] = [];
    const units = input.map((u): UnitState => {
      const files = new Map<string, SourceFile>();
      for (const entry of u.files) {
        const isDir = entry.endsWith("/");
        const matched = isDir
          ? this.files.under(entry).filter((f) => !excluded.has(f.path))
          : [this.files.find(entry)].filter((f) => f !== undefined);
        if (matched.length === 0) problems.push(`「${u.title}」の ${showPath(clip(entry, 200))} は対象にありません`);
        if (!isDir && matched[0] && excluded.has(matched[0].path)) {
          problems.push(`${showPath(matched[0].path)} が作業単位と除外の両方にあります`);
        }
        for (const f of matched) files.set(f.path, f);
      }
      const list = [...files.values()];
      const lines = list.reduce((sum, f) => sum + f.lines, 0);
      if (list.length > MAX_UNIT_FILES) problems.push(`「${u.title}」は${list.length}ファイルあります。${MAX_UNIT_FILES}以下に分けてください`);
      if (list.length > 1 && lines > MAX_UNIT_LINES) {
        problems.push(`「${u.title}」は${lines}行あります。${MAX_UNIT_LINES}行以下に分けてください`);
      }
      return {
        unit: { id: "", ...u, files: list.map((f) => f.path) },
        files: list,
        status: "pending",
        note: "",
        attempts: 0,
        reads: new ReadLog(),
        received: new ReadLog(),
      };
    });
    if (problems.length > 0) throw new ToolFailure(`計画を受け付けられません。\n${untrusted(listSome(problems))}`);
    return units;
  }

  #checkPlan(units: readonly UnitState[], exclusions: ScanPlan["exclusions"]) {
    const excluded = new Set(exclusions.map((e) => e.path));
    const covered = new Set([...units.flatMap((u) => u.unit.files), ...excluded]);
    const missing = this.files.all.filter((f) => !covered.has(f.path));
    if (missing.length > 0) {
      throw new ToolFailure(
        `計画を受け付けられません。次の${missing.length}ファイルが、どの作業単位にも除外にも入っていません。どちらかに入れて、計画全体を出し直してください。\n${untrusted(listSome(missing.map((f) => `${showPath(f.path)} (${f.lines}行)`)))}`,
      );
    }
    if (units.length === 0) throw new ToolFailure("作業単位が1つもありません。");
    const code = this.files.all.filter((f) => this.#isCode(f));
    const sum = (files: SourceFile[]) => files.reduce((n, f) => n + f.lines, 0);
    // Files also listed inside a work unit are not counted as excluded.
    const inUnits = new Set(units.flatMap((u) => u.unit.files));
    const skipped = sum(code.filter((f) => !inUnits.has(f.path)));
    const maxExcluded = this.modeProfile.maxExcludedCode;
    if (skipped > sum(code) * maxExcluded) {
      const hint =
        this.mode === "quick"
          ? "quick モードでも高リスクな領域を残し、"
          : this.mode === "standard"
            ? "standard モードでは中核ロジックと高リスク領域を残し、"
            : "除外は自動生成物などに限り、";
      throw new ToolFailure(`処理を含むコードの${Math.round((skipped / sum(code)) * 100)}%が除外されています。${hint}合わせて${Math.round(maxExcluded * 100)}%以下にしてください。`);
    }
  }

  #isCode(file: SourceFile): boolean {
    const m = this.metrics.get(file.path);
    return !m?.isTest && ((m?.complexity ?? 0) > 0 || SOURCE_FILE.test(file.path));
  }

  #number(units: UnitState[]) {
    for (const u of units) {
      u.unit.id = `u${this.#nextUnit++}`;
      this.units.set(u.unit.id, u);
    }
  }

  // ───── Global Budget Gates (Strix-style) ─────

  /** Whether a subagent (mapper, hunter, or verifier) can start. In interactive runs it can always start, and parks if funds are short. */
  canDispatchSubagent(): boolean {
    const { budget } = this.deps;
    if (budget.unlimited || budget.pausable) return true;
    return !budget.declined && budget.remainingUsd(SUBAGENT_RESERVE) >= this.#minCallUsd - 1e-9;
  }

  /** Whether another verifier can start without starving the ones already queued or running. */
  #canStartVerifier(): boolean {
    const running = [...this.candidates.values()].filter((c) => c.running).length;
    return this.canDispatchSubagent() && this.#pacing.allows(this.deps.budget.remainingUsd(this.budgetReserve), running);
  }

  /** Whether unverified runnable candidates exist that should get priority near the budget ceiling. */
  #hasPendingVerify(): boolean {
    return [...this.candidates.values()].some(
      (c) => !c.finding && c.attempts < this.maxAttempts && !this.cannotRunReason(c),
    );
  }

  /** Whether running hunters should wrap up now because the run stops at its limit, 80% is spent, and verifications remain. */
  shouldWrapUpHunter(): boolean {
    const { budget } = this.deps;
    return !budget.unlimited && !budget.pausable && this.#hasPendingVerify() && budget.spentUsd >= budget.limitUsd * HUNTER_VERIFY_RESERVE - 1e-9;
  }

  /** Whether a hunter can start. Above 80% in a run that stops at its limit, new hunters yield to pending verifications. */
  canDispatchHunter(): boolean {
    if (!this.canDispatchSubagent()) return false;
    return !this.shouldWrapUpHunter();
  }

  // ───── Work Units ─────

  unit(id: string): UnitState {
    const unit = this.units.get(id);
    if (!unit) throw new ToolFailure(`${JSON.stringify(clip(id, 50))} という作業単位はありません。coverage_status で確かめてください。`);
    return unit;
  }

  /** True if the unit can be dispatched now. */
  dispatchable(u: UnitState): boolean {
    const waiting = u.status === "pending" || u.status === "incomplete";
    return !u.queued && !u.outOfBudget && waiting && u.attempts < this.maxAttempts && this.canDispatchHunter();
  }

  whyNotDispatchable(u: UnitState): string {
    if (u.queued) return "派遣待ち";
    if (u.status === "done") return "完了済み";
    if (u.status === "running") return "調査中";
    if (u.outOfBudget) return "全体予算の上限に達したため中断済み";
    if (u.attempts >= this.maxAttempts) return `試行${u.attempts}回で上限`;
    if (this.canDispatchSubagent() && this.#hasPendingVerify()) {
      return "予算の上限が近いため、未検証の候補の検証を優先しています。先に verifier_dispatch を進めてください";
    }
    return "全体予算の上限に近いため新規の調査を開始できません";
  }

  /** Marks the unit queued without flipping status to `running` until execution actually begins. */
  queueUnit(u: UnitState) {
    if (!this.dispatchable(u)) throw new ToolFailure(`${u.unit.id} は派遣できません (${this.whyNotDispatchable(u)})。`);
    u.queued = true;
    u.note = "";
  }

  startUnit(u: UnitState): Budget {
    if (!this.canDispatchHunter()) throw new BudgetExceededError(rt("Not started: not enough budget."));
    u.queued = false;
    u.status = "running";
    u.attempts++;
    for (const path of u.unit.files) this.#attempted.add(path);
    this.saveUnits();
    return this.deps.budget;
  }

  /** Marks a unit `done` only if the hunter finished cleanly and met read coverage thresholds. `started` is false if start failed. */
  endUnit(u: UnitState, outcome: AgentOutcome, reads: ReadLog, started: boolean): string {
    u.queued = false;
    if (!started) {
      if (outcome.status === "budget") u.outOfBudget = true;
      u.status = u.attempts === 0 ? "pending" : "incomplete";
      u.note = rt("Could not start ({0}): {1}", outcome.status, outcome.report);
      this.saveUnits();
      return `${u.unit.id}: ${u.note}`;
    }
    const finished = outcome.status === "finished";
    u.outOfBudget = outcome.status === "budget";
    if (finished) u.reads.merge(reads);
    u.received.merge(reads);
    u.stopped = { status: outcome.status, report: outcome.report };
    const { enough, ratio } = this.checkUnit(u);
    const read = `${Math.floor(ratio * 100)}%`;
    u.status = finished && enough ? "done" : "incomplete";
    u.note =
      u.status === "done"
        ? outcome.report
        : finished
          ? rt("Not enough of the code was actually read ({0}). Agent report: {1}", rt("read {0}", read), outcome.report)
          : rt("The agent could not finish ({0}): {1}", outcome.status, outcome.report);
    this.saveUnits();
    this.deps.progress(`${u.unit.id} "${u.unit.title}": ${maybe(u.status)}`);
    return `${u.unit.id}: ${u.status} (read ${read})${this.dispatchable(u) ? "。unit_dispatch でやり直せます" : ""}${this.#readyNote()}`;
  }

  checkUnit(u: UnitState, extra?: ReadLog): CoverageCheck {
    const reads = new ReadLog();
    reads.merge(u.reads);
    if (extra) reads.merge(extra);
    return checkCoverage(u.files, reads, { minUnitRead: this.modeProfile.minUnitRead, minFileRead: this.modeProfile.minFileRead });
  }

  // ───── Candidates & Verification ─────

  /** Allows overlapping with withdrawn candidates so a later hunter can re-file a bug withdrawn by mistake. */
  #refuseSame(input: Omit<Candidate, "id">, self?: string) {
    for (const { candidate: c, finding } of this.candidates.values()) {
      if (c.id === self || finding?.withdrawn) continue;
      if (c.file === input.file && c.startLine === input.startLine && c.endLine === input.endLine && c.category === input.category) {
        throw new ToolFailure(`同じ場所と種類の候補 ${c.id}「${c.title}」が登録済みです。別のバグなら category か行の範囲を分けてください。`);
      }
    }
  }

  addCandidate(input: Omit<Candidate, "id">): string {
    this.#refuseSame(input);
    const candidate = { id: `c${this.#nextCandidate++}`, ...input };
    this.candidates.set(candidate.id, newCandidate(candidate));
    this.#saveCandidates();
    this.deps.progress(t("Candidate {0}: {1} ({2})", candidate.id, candidate.title, `${candidate.file}:${candidate.startLine}`));
    return candidate.id;
  }

  /** Updates a candidate registered by this hunter before verification begins. */
  updateCandidate(id: string, change: Partial<Omit<Candidate, "id" | "unitId" | "file">>) {
    const c = this.#editable(id);
    const candidate = { ...c.candidate, ...change };
    this.#refuseSame(candidate, id);
    c.candidate = candidate; // Replace object immutably so previously emitted snapshots stay untouched.
    this.#saveCandidates();
    this.deps.progress(t("Candidate {0} was corrected: {1} ({2})", id, candidate.title, `${candidate.file}:${candidate.startLine}`));
  }

  /** Withdraws an unverified candidate and records the reason without spawning a verifier. */
  withdrawCandidate(id: string, reason: string) {
    const c = this.#editable(id);
    c.finding = { candidate: c.candidate, evidence: null, verdict: { status: "ruled_out", reason, runs: [] }, settled: true, withdrawn: true };
    this.saveFindings();
    this.deps.progress(t("Candidate {0} was withdrawn: {1}", id, reason));
  }

  #editable(id: string): CandidateState {
    const c = this.candidate(id);
    if (c.finding?.withdrawn) throw new ToolFailure(`${id} は取り下げ済みです。`);
    if (c.begun || c.attempts > 0 || c.finding) {
      throw new ToolFailure(`${id} は検証が始まっているので、直すことも取り下げることもできません。誤りは agent_finish の report に書いてください。`);
    }
    return c;
  }

  candidate(id: string): CandidateState {
    const found = this.candidates.get(id);
    if (!found) throw new ToolFailure(`${JSON.stringify(clip(id, 50))} という候補はありません。coverage_status で確かめてください。`);
    return found;
  }

  /** Returns why this candidate cannot be executed in the current environment, if applicable. */
  cannotRunReason(c: CandidateState): string | undefined {
    return cannotRunCandidate(c.candidate.file, this.deps.project.setup);
  }

  /** Immediately settles unrunnable candidates as `open (could_not_run)` without spawning verifiers. */
  settleUnrunnable(candidates: readonly CandidateState[]): string[] {
    const settled: string[] = [];
    for (const c of candidates) {
      if (c.finding || c.running) continue;
      const reason = this.cannotRunReason(c);
      if (!reason) continue;
      this.settle(c, null, { status: "open", reason, runs: [] }, "could_not_run");
      settled.push(`${c.candidate.id}: open (could_not_run) — ${reason}`);
    }
    return settled;
  }

  /** Computes remaining verification capacity against the shared global budget. */
  verifyCapacity(): { dispatchable: number; running: number; waitingBudget: number; fundsUsd: number } {
    const all = [...this.candidates.values()];
    const running = all.filter((c) => c.running).length;
    const dispatchable = all.filter((c) => this.verifiable(c)).length;
    const waitingBudget = all.filter(
      (c) => !c.finding && !c.running && !this.cannotRunReason(c) && (c.outOfBudget || (c.attempts < this.maxAttempts && !this.#canStartVerifier())),
    ).length;
    return {
      dispatchable,
      running,
      waitingBudget,
      fundsUsd: this.deps.budget.remainingUsd(this.budgetReserve),
    };
  }

  verifiable(c: CandidateState): boolean {
    if (c.finding || c.running || c.outOfBudget || c.attempts >= this.maxAttempts) return false;
    if (this.cannotRunReason(c)) return false;
    return this.#canStartVerifier();
  }

  queueVerify(c: CandidateState) {
    if (!this.verifiable(c)) throw new ToolFailure(`${c.candidate.id} の検証は始められません (${this.whyNotVerifiable(c)})。`);
    c.running = true;
    c.queued = true;
  }

  startVerify(c: CandidateState): Budget {
    if (c.queued) {
      if (c.finding) throw new Error(rt("The candidate was withdrawn before its verification started."));
      if (!this.canDispatchSubagent()) throw new BudgetExceededError(rt("Not started: not enough budget."));
    } else if (!this.verifiable(c)) {
      throw new ToolFailure(`${c.candidate.id} の検証は始められません (${this.whyNotVerifiable(c)})。`);
    }
    c.queued = false;
    c.running = true;
    return this.deps.budget;
  }

  beginVerify(c: CandidateState) {
    if (c.finding) throw new Error(rt("The candidate was withdrawn before its verification started."));
    beginAttempt(c);
    this.deps.changed?.();
  }

  whyNotVerifiable(c: CandidateState): string {
    if (c.finding) return c.finding.withdrawn ? "取り下げ済み" : "検証済み";
    if (c.running) return "検証中";
    if (c.outOfBudget) return "全体予算の上限に達したため中断済み";
    if (c.attempts >= this.maxAttempts) return `試行${c.attempts}回で上限`;
    const unrunnable = this.cannotRunReason(c);
    if (unrunnable) return `この環境では実行できません (${unrunnable})`;
    if (this.canDispatchSubagent()) return "残りの予算では、いま動いている検証と同時に進めると、どれも終わらなくなる。agents_wait で報告を受け取った後に、もう一度派遣する";
    return "全体予算の上限に近いため検証を開始できません";
  }

  endVerify(c: CandidateState, outcome: AgentOutcome): string {
    c.queued = false;
    if (outcome.status === "budget") {
      c.outOfBudget = true;
    } else if (c.begun) {
      c.outOfBudget = false;
    }
    this.#pacing.observe(outcome);
    endAttempt(c, outcome);
    this.deps.changed?.();
    const { id } = c.candidate;
    const { finding } = c;
    const result = finding?.withdrawn
      ? "登録した hunter が取り下げたので、検証していません"
      : finding
        ? `${finding.verdict.status}${finding.openReason ? ` (${finding.openReason})` : ""}`
        : `検証を終えられませんでした (${outcome.status})${this.verifiable(c) ? "。verifier_dispatch でやり直せます" : ""}`;
    return `${id}: ${result}${this.#readyNote()}`;
  }

  /** Reminds chief in severity order that candidates can be dispatched immediately without waiting for running hunters. */
  #readyNote(): string {
    const ready = [...this.candidates.values()]
      .filter((c) => this.verifiable(c))
      .sort((a, b) => severityRank(a.candidate.severity) - severityRank(b.candidate.severity));
    if (ready.length === 0) return "";
    const ids = ready.map((c) => c.candidate.id);
    return `\nいま検証を始められる候補: ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ` ほか${ids.length - 20}件` : ""}。hunter を待たずに verifier_dispatch で派遣できます。`;
  }

  judged(c: CandidateState, evidence: Evidence, verdict: Verdict) {
    addJudged(c, evidence, verdict);
    this.deps.changed?.();
  }

  settle(c: CandidateState, evidence: Evidence | null, verdict: Verdict, openReason?: OpenReason, severity?: Candidate["severity"]) {
    conclude(c, evidence, verdict, openReason, severity);
    this.saveFindings();
    this.deps.progress(t(openReason === "could_not_run" ? "Verdict for candidate {0}: {1} (could not be run)" : verdict.status === "open" ? "Verdict for candidate {0}: open" : "Verdict for candidate {0}: {1}", c.candidate.id, maybe(verdict.status)));
  }

  findings(): Finding[] {
    return [...this.candidates.values()].map((c) => c.finding ?? unsettled(c));
  }

  // ───── Completion Checks ─────

  /** Returns a refusal message if dispatchable work still remains within budget. */
  finishRefusal(): string | undefined {
    if (!this.plan) return NO_PLAN;
    const work = this.#startable();
    return work && `予算が残っているので、まだ終了できません。\n${work}`;
  }

  /** Lists all work units and candidates that can be dispatched right now. */
  #startable(): string | undefined {
    const units = [...this.units.values()].filter((u) => this.dispatchable(u));
    const candidates = [...this.candidates.values()]
      .filter((c) => this.verifiable(c))
      .sort((a, b) => severityRank(a.candidate.severity) - severityRank(b.candidate.severity));
    if (units.length === 0 && candidates.length === 0) return undefined;
    return [
      ...(units.length > 0
        ? [`unit_dispatch が必要な作業単位:\n${untrusted(listSome(units.map((u) => `${u.unit.id}「${u.unit.title}」(${u.status}) ${u.note}`), 20))}`]
        : []),
      ...(candidates.length > 0
        ? [`verifier_dispatch が必要な候補:\n${untrusted(listSome(candidates.map((c) => `${c.candidate.id}[${c.candidate.severity}]「${c.candidate.title}」`), 20))}`]
        : []),
    ].join("\n");
  }

  /** Count of units and candidates that could resume if extra budget is supplied (including running/parked ones). */
  get waiting(): { units: number; candidates: number } | undefined {
    if (this.deps.budget.unlimited) return undefined;
    const retry = (x: UnitState | CandidateState) => x.attempts < this.maxAttempts || x.outOfBudget;
    const units = [...this.units.values()].filter((u) => u.status !== "done" && (u.status === "running" || u.queued || retry(u)));
    const candidates = [...this.candidates.values()].filter((c) => !c.finding && !this.cannotRunReason(c) && (c.running || retry(c)));
    return this.plan && units.length + candidates.length === 0 ? undefined : { units: units.length, candidates: candidates.length };
  }

  /** Raises the global budget limit and re-opens out-of-budget items for retry. */
  addBudget(extraUsd: number): string {
    const { budget } = this.deps;
    budget.raise(extraUsd);
    for (const x of [...this.units.values(), ...this.candidates.values()]) {
      if (!x.outOfBudget) continue;
      x.attempts = Math.min(x.attempts, this.maxAttempts - 1);
      x.outOfBudget = false;
    }
    return [
      `利用者が予算を $${extraUsd.toFixed(2)} 足し、費用の上限は合計 $${budget.limitUsd.toFixed(2)} になりました。調査を続けてください。`,
      this.plan ? (this.#startable() ?? "いま派遣できるものはありません。coverage_status で確かめてください。") : `${NO_PLAN}作業単位は${this.maxUnits}個までです。`,
    ].join("\n");
  }

  /** True when every unit is `done` and every non-withdrawn candidate has a settled verdict. */
  get allDone(): boolean {
    return (
      this.units.size > 0 &&
      [...this.units.values()].every((u) => u.status === "done") &&
      [...this.candidates.values()].every((c) => c.finding?.settled)
    );
  }

  unitResults(): UnitResult[] {
    return [...this.units.values()].map(({ unit, status, note }) => ({ unit, status, note }));
  }

  coverage(): FileCoverage[] {
    return this.files.all.map((f) => ({ path: f.path, lines: f.lines, readLines: this.reads.readLines(f) }));
  }

  // ───── Mapper ─────

  startMapper(): Budget {
    if (!this.canDispatchSubagent()) throw new ToolFailure("mapperを派遣する予算がありません。自分で読んで計画を立ててください。");
    return this.deps.budget;
  }

  // ───── Persistence ─────

  track<T>(work: Promise<T>): Promise<T> {
    return this.#vmWork.track(work);
  }

  settled(): Promise<void> {
    return this.#vmWork.settled();
  }

  #savePlan() {
    this.deps.save("plan", this.plan);
    this.saveUnits();
  }

  saveUnits() {
    this.deps.save("units", this.unitResults());
    const progress: Record<string, SavedUnitProgress> = {};
    for (const u of this.units.values()) {
      if (u.status === "done" || (u.status === "running" && !u.stopped)) continue;
      if (u.received.isEmpty() && !u.stopped) continue;
      progress[u.unit.id] = {
        ...(!u.received.isEmpty() && { received: u.received.serialize() }),
        ...(u.stopped && { stopped: u.stopped }),
      };
    }
    if (Object.keys(progress).length > 0) this.deps.save("unit_progress", progress);
  }

  #saveCandidates() {
    this.deps.save("candidates", [...this.candidates.values()].map((c) => c.candidate));
  }

  saveFindings() {
    // Persist only settled findings so subsequent verify-run passes pick up every remaining unsettled candidate.
    this.deps.save(
      "findings",
      [...this.candidates.values()].flatMap((c) => (c.finding?.settled ? [c.finding] : [])),
    );
  }
}
