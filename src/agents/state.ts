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

/** Share reserved strictly for chief so extra investigations cannot starve final wrap-up. */
const CHIEF_KEEP = 0.05;
/** Share of remaining funds directed to verification when budget is added or resumed so units don't consume everything. */
const RESUMED_VERIFY_SHARE = 1 / 3;

/** Per-unit size limits. A single file is allowed to exceed MAX_UNIT_LINES on its own. */
export const MAX_UNIT_LINES = 6_000;
export const MAX_UNIT_FILES = 80;
/**
 * Extensions treated as executable source code. Static metrics only cover some languages and can fail,
 * so files matching this pattern are never treated as safe to ignore even if their measured complexity is 0.
 */
const SOURCE_FILE =
  /\.([cm]?[jt]sx?|pyw?|go|rs|java|kts?|scala|groovy|clj[cs]?|rb|erb|php|phtml|c|h|cc|cpp|cxx|hh|hpp|hxx|mm?|cs|fsx?|vb|swift|dart|lua|pl|pm|r|jl|ex|exs|erl|hs|ml|mli|nim|zig|sol|sh|bash|zsh|ps1|bat|cmd|sql|vue|svelte|astro|ejs|jsp|aspx?|cshtml|razor|graphql|proto|tf)$/i;

/** Cost estimation assumptions: 0.35 tokens/byte plus fixed 10k input / 9k output overhead per unit. */
const TOKENS_PER_BYTE = 0.35;
const UNIT_INPUT_TOKENS = 10_000;
const UNIT_OUTPUT_TOKENS = 9_000;
/** Target lines per hunter to keep related files together and avoid duplicate reads. */
const COMFORTABLE_UNIT_LINES = 2_500;
/** Units and candidates may borrow unused pool/reserve funds up to this multiple of their initial allocation. */
const MAX_UNIT_GROWTH = 5;
/** Caps a single unit at this fraction of the total unit pool (unless its initial allocation already exceeded it). */
const MAX_UNIT_SHARE = 0.5;
export const MAX_VERIFY_GROWTH = 4;
/** Minimum USD needed to do useful agent work; agents are not dispatched below this threshold. */
export const minAgentUsd = (model: ModelClient) => model.maxCostUsd(20_000, 12_000);
/** Expected USD per verification attempt, sized to complete multi-turn reading, runner_exec, and evidence_submit. */
export const verifyUsd = (model: ModelClient) => model.maxCostUsd(80_000, 32_000);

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
  riskWeight: z.number().min(0).max(10).describe("リスクの高さ。0(低い)から10(高い)"),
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
  /** True when the last hunter ended because it ran out of budget. */
  outOfBudget?: boolean;
  /** Minimum budget required to start the next attempt (initially estimated; raised after an out-of-budget stop). */
  needUsd: number;
  /** Budget earmarked during planning and held until startUnit(); 0 for revised/added units. */
  committedUsd: number;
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
  needUsd: number;
  /** True from dispatch (including queue wait) until the verifier finishes. */
  running: boolean;
  /** Waiting in the queue with budget not yet carved out (after queueVerify, before startVerify). */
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

export const newCandidate = (candidate: Candidate, needUsd: number): CandidateState => ({ candidate, attempts: 0, needUsd, running: false, submissions: 0 });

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
  readonly overview: string;
  readonly mode?: ScanMode;
  /** Worker effort for this scan or verification pass. */
  readonly workerEffort: WorkerEffort;
  track<T>(work: Promise<T>): Promise<T>;
  /** Marks execution start; throws if the candidate cannot start (e.g. withdrawn while queued). */
  beginVerify(c: CandidateState): void;
  /** Records a submission that did not confirm the finding. */
  judged(c: CandidateState, evidence: Evidence, verdict: Verdict): void;
  settle(c: CandidateState, evidence: Evidence | null, verdict: Verdict, openReason?: OpenReason, severity?: Candidate["severity"]): void;
  /** Finalizes the attempt and returns the status summary reported back to chief. */
  endVerify(c: CandidateState, outcome: AgentOutcome, budget: Budget): string;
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

/** Authoritative state for plan validation, progress tracking, and budget pool invariants. */
export class ScanState implements VerifierHost {
  readonly deps: StateDeps;
  readonly mode: ScanMode;
  readonly workerEffort: WorkerEffort;
  readonly modeProfile: ScanModeProfile;
  readonly maxAttempts: number;
  readonly files: ProjectFiles;
  readonly metrics: ReadonlyMap<string, FileMetrics>;
  plan: ScanPlan | null = null;
  /** True when restored from a stopped or interrupted prior scan. */
  resumed = false;
  readonly units = new Map<string, UnitState>();
  readonly candidates = new Map<string, CandidateState>();
  /** Cumulative line ranges actually read by hunters. */
  readonly reads: ReadLog;
  readonly minAgentUsd: number;
  maxUnits = 0;
  readonly reserve: Budget;
  readonly #unitPool: Budget;
  readonly #verifyPool: Budget;
  /** Fallback allocation guide for added or retried units without a planned commitment. */
  #typicalUsd = 0;
  #overview = "";
  #nextUnit = 1;
  #nextCandidate = 1;
  readonly #vmWork = new VmWork();
  /** Files already assigned to at least one hunter; prevents retroactively hiding incomplete work via exclusions. */
  readonly #attempted = new Set<string>();
  readonly #verifyUsd: number;
  /** Soft cap on how much a single work unit may consume from the unit pool. */
  #unitShareUsd = 0;
  /** Funds held back strictly for chief's orchestration and wrap-up. */
  #keepUsd = 0;
  /** Estimated minimum budget needed for a project of this size. */
  readonly neededUsd: number;
  /** Suggested work unit count passed to chief during planning. */
  readonly suggestedUnits: number;

  constructor(deps: StateDeps) {
    this.deps = deps;
    this.mode = normalizeScanMode(deps.mode, DEFAULT_SCAN_MODE);
    this.workerEffort = normalizeWorkerEffort(deps.workerEffort, DEFAULT_WORKER_EFFORT);
    this.modeProfile = SCAN_MODES[this.mode];
    this.maxAttempts = this.modeProfile.maxAttempts;
    this.reads = new ReadLog(deps.changed);
    this.files = new ProjectFiles(deps.project.files);
    this.metrics = new Map(deps.profile.files.map((f) => [f.path, f]));
    const { budget, model } = deps;
    const total = budget.limitUsd;
    const { evenShare, riskShare, verifyShare, maxSuggestedUnits, unitLineMultiplier } = this.modeProfile;
    const unitShare = evenShare + riskShare;
    this.#unitPool = budget.split(total * unitShare);
    this.#verifyPool = budget.split(total * verifyShare);
    this.reserve = budget.split(budget.freeUsd);
    this.minAgentUsd = minAgentUsd(model);
    this.#applyTotal(total * CHIEF_KEEP);
    this.#verifyUsd = verifyUsd(model);
    const { files } = deps.project;
    // Exclude likely non-code files (lockfiles, docs, assets) from the budget estimate.
    const codeFiles = files.filter((f) => this.#isCode(f));
    const sourceBytes = codeFiles.reduce((sum, f) => sum + f.bytes, 0);
    const sourceLines = codeFiles.reduce((sum, f) => sum + f.lines, 0);
    const fewest = Math.max(1, Math.ceil(sourceLines / MAX_UNIT_LINES), Math.ceil(codeFiles.length / MAX_UNIT_FILES));
    const readUsd = model.maxCostUsd(Math.ceil(sourceBytes * TOKENS_PER_BYTE), 0);
    const perUnitUsd = Math.max(1e-6, model.maxCostUsd(UNIT_INPUT_TOKENS, UNIT_OUTPUT_TOKENS));
    if (Number.isFinite(maxSuggestedUnits)) {
      const targetUnits = Math.max(1, Math.min(maxSuggestedUnits, Math.ceil(sourceLines / (COMFORTABLE_UNIT_LINES * unitLineMultiplier))));
      const scopedReadUsd = readUsd * Math.min(1, targetUnits / Math.max(1, fewest));
      this.neededUsd = (scopedReadUsd + targetUnits * perUnitUsd) / unitShare;
      const affordable = Math.max(1, Math.floor((this.#unitPool.limitUsd - scopedReadUsd) / perUnitUsd));
      this.suggestedUnits = Math.max(1, Math.min(targetUnits, affordable));
    } else {
      this.neededUsd = (readUsd + fewest * perUnitUsd) / unitShare;
      const affordable = Math.floor((this.#unitPool.limitUsd - readUsd) / perUnitUsd);
      this.suggestedUnits = Math.max(fewest, Math.min(affordable, Math.ceil(sourceLines / COMFORTABLE_UNIT_LINES)));
    }
  }

  /** Recomputes derived unit caps and chief's protected reserve from the current total limit. */
  #applyTotal(keepUsd: number) {
    const { budget, project } = this.deps;
    const unitsUsd = budget.limitUsd * (this.modeProfile.evenShare + this.modeProfile.riskShare);
    this.#unitShareUsd = unitsUsd * MAX_UNIT_SHARE;
    this.#keepUsd = keepUsd;
    budget.protect(this.reserve, keepUsd);
    const lines = project.files.reduce((sum, f) => sum + f.lines, 0);
    const most = Math.max(
      2,
      Math.floor(unitsUsd / Math.max(this.minAgentUsd, 1e-6)),
      Math.ceil((lines / MAX_UNIT_LINES) * 2),
      Math.ceil((project.files.length / MAX_UNIT_FILES) * 2),
    );
    this.maxUnits = Math.min(most, 500);
  }

  // ───── Overview ─────

  get overview(): string {
    return this.#overview;
  }

  setOverview(text: string) {
    this.#overview = text;
    this.deps.save("overview", text);
  }

  get budgetWarning(): string | undefined {
    const { limitUsd } = this.deps.budget;
    if (limitUsd >= this.neededUsd) return undefined;
    return rt("A budget of {0} is likely too small for a project of this size (estimated at least {1} at peak-hour prices). Some parts may be left unexamined.", `$${limitUsd.toFixed(2)}`, `$${this.neededUsd.toFixed(2)}`);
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
      const unfinished: UnitState[] = [];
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
          needUsd: this.#estimateUsd(files),
          committedUsd: 0,
          reads: status === "done" ? unitReads : new ReadLog(),
          received,
          ...(stopped ? { stopped } : {}),
        };
        if (status !== "pending") {
          for (const p of u.unit.files) this.#attempted.add(p);
        }
        this.units.set(u.unit.id, u);
        if (status === "done") doneUnits++;
        else {
          remainingUnits++;
          unfinished.push(u);
        }
      }
      if (unfinished.length > 0) {
        this.#allocate(unfinished);
      } else {
        this.#returnSurplus();
      }
      this.#savePlan();
    }

    let settledFindings = 0;
    let unverifiedFindings = 0;
    for (const f of prior.findings) {
      const idNum = /^c(\d+)$/.exec(f.candidate.id)?.[1];
      if (idNum) this.#nextCandidate = Math.max(this.#nextCandidate, Number(idNum) + 1);
      const cs = newCandidate(structuredClone(f.candidate), this.minAgentUsd);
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
    // Shift funds toward verification on resume when unverified candidates remain so hunting doesn't starve verification.
    if (remainingUnits === 0 && unverifiedFindings > 0) {
      this.#returnSurplus();
    } else if (remainingUnits > 0 && unverifiedFindings > 0) {
      const targetVerify = this.deps.budget.limitUsd * RESUMED_VERIFY_SHARE;
      const need = targetVerify - this.#verifyPool.freeUsd;
      if (need > 0 && this.#unitPool.freeUsd > 0) {
        const move = Math.min(need, this.#unitPool.freeUsd * 0.5);
        this.#unitPool.moveTo(this.#verifyPool, move);
        const unfinished = [...this.units.values()].filter((u) => u.status !== "done");
        if (unfinished.length > 0) this.#allocate(unfinished);
      }
    }
    return { doneUnits, remainingUnits, settledFindings, unverifiedFindings };
  }

  submitPlan(input: { units: UnitInput[]; exclusions: ExclusionInput[]; rationale: string }) {
    if (this.plan) throw new ToolFailure("計画は受け付け済みです。変更は plan_revise で行ってください。");
    const exclusions = this.#expandExclusions(input.exclusions);
    const units = this.#buildUnits(input.units, exclusions);
    this.#checkPlan(units, exclusions);
    if (units.length > this.maxUnits) {
      throw new ToolFailure(`作業単位が多すぎます (${units.length}個)。この予算と規模では${this.maxUnits}個までです。近い領域をまとめてください。`);
    }
    this.#number(units);
    this.#allocate(units);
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
    const releasedUsd = [...removed].reduce((sum, u) => sum + u.committedUsd, 0);
    if (units.length > 0 && removed.size === 0 && this.#extraUsd() + releasedUsd < this.minAgentUsd) {
      throw new ToolFailure("作業単位を追加する予算が残っていません。");
    }
    for (const u of removed) this.units.delete(u.unit.id);
    this.#number(units);
    this.plan = {
      units: [...this.units.values()].map((u) => u.unit),
      exclusions,
      rationale: `${this.plan.rationale}\n\n[Revised] ${input.reason}`,
    };
    this.#returnSurplus();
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
        needUsd: this.#estimateUsd(list),
        committedUsd: 0,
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

  /** Splits the unit pool using size for the even share and riskWeight for the weighted share, flooring each unit at minAgentUsd. */
  #allocate(units: UnitState[]) {
    const pool = this.#unitPool.freeUsd;
    const size = (u: UnitState) => Math.max(50, u.files.reduce((sum, f) => sum + f.lines, 0));
    const sizes = units.reduce((sum, u) => sum + size(u), 0);
    const risks = units.reduce((sum, u) => sum + u.unit.riskWeight, 0);
    const evenRatio = this.modeProfile.evenShare / (this.modeProfile.evenShare + this.modeProfile.riskShare);
    const raw = units.map(
      (u) =>
        pool *
        ((evenRatio * size(u)) / sizes +
          (1 - evenRatio) * (risks > 0 ? u.unit.riskWeight / risks : size(u) / sizes)),
    );
    // Scale down excess above `floor` so total commitments exactly match the available pool.
    const floor = Math.min(this.minAgentUsd, pool / units.length);
    const excess = raw.map((r) => Math.max(0, r - floor));
    const scale = (pool - floor * units.length) / (excess.reduce((a, b) => a + b, 0) || 1);
    for (const [i, u] of units.entries()) u.committedUsd = floor + excess[i]! * scale;
    this.#typicalUsd = pool / units.length;
  }

  // ───── Work Units ─────

  unit(id: string): UnitState {
    const unit = this.units.get(id);
    if (!unit) throw new ToolFailure(`${JSON.stringify(clip(id, 50))} という作業単位はありません。coverage_status で確かめてください。`);
    return unit;
  }

  /** True if the unit can be dispatched now (within attempt limit and backed by enough pool/cash funds). */
  dispatchable(u: UnitState): boolean {
    const waiting = u.status === "pending" || u.status === "incomplete";
    const funds = Math.min(this.#unitFunds(u), this.#unitPool.cashUsd);
    return !u.queued && waiting && u.attempts < this.maxAttempts && funds >= u.needUsd - 1e-9;
  }

  /** Marks the unit queued without flipping status to `running` until execution actually begins. */
  queueUnit(u: UnitState) {
    if (!this.dispatchable(u)) throw new ToolFailure(`${u.unit.id} は派遣できません (状態: ${u.status}、試行${u.attempts}回)。`);
    u.queued = true;
    u.note = "";
  }

  startUnit(u: UnitState): Budget {
    const own = this.#ownFunds(u);
    const funds = Math.min(this.#unitFunds(u), this.#unitPool.cashUsd);
    if (funds < u.needUsd - 1e-9) throw new BudgetExceededError(rt("Not started: not enough budget."));
    const wanted = Math.max(u.needUsd, u.committedUsd || this.#typicalUsd);
    const amount = Math.min(wanted, funds);
    u.committedUsd = 0;
    const budget = this.#take(this.#unitPool, own, amount);
    u.queued = false;
    u.status = "running";
    u.attempts++;
    for (const path of u.unit.files) this.#attempted.add(path);
    this.saveUnits();
    // If this unit runs low mid-execution, borrow from uncommitted surplus first, then reclaim commitments
    // from unstarted units in ascending riskWeight order (finishing fewer units beats stalling all of them).
    const most = Math.max(amount, Math.min(amount * MAX_UNIT_GROWTH, this.#unitShareUsd));
    this.#lend(budget, most, this.#unitPool, () => this.#uncommitted, () =>
      [...this.units.values()].filter((x) => x.committedUsd > 0).sort((a, b) => a.unit.riskWeight - b.unit.riskWeight || b.committedUsd - a.committedUsd),
    );
    return budget;
  }

  /** Marks a unit `done` only if the hunter finished cleanly and met read coverage thresholds. `budget` is undefined if start failed. */
  endUnit(u: UnitState, outcome: AgentOutcome, reads: ReadLog, budget: Budget | undefined): string {
    u.queued = false;
    if (!budget) {
      u.status = u.attempts === 0 ? "pending" : "incomplete";
      u.note = rt("Could not start ({0}): {1}", outcome.status, outcome.report);
      this.saveUnits();
      return `${u.unit.id}: ${u.note}`;
    }
    const spentUsd = budget.spentUsd;
    budget.close();
    const finished = outcome.status === "finished";
    u.outOfBudget = outcome.status === "budget";
    if (finished) u.reads.merge(reads);
    u.received.merge(reads);
    u.stopped = { status: outcome.status, report: outcome.report };
    // Require 1.5x the prior spend after an out-of-budget stop so a retry does not stall at the same point.
    u.needUsd = u.outOfBudget ? Math.max(this.minAgentUsd, spentUsd * 1.5) : this.minAgentUsd;
    const { enough, ratio } = this.checkUnit(u);
    const read = `${Math.floor(ratio * 100)}%`;
    u.status = finished && enough ? "done" : "incomplete";
    u.note =
      u.status === "done"
        ? outcome.report
        : finished
          ? rt("Not enough of the code was actually read ({0}). Agent report: {1}", rt("read {0}", read), outcome.report)
          : rt("The agent could not finish ({0}): {1}", outcome.status, outcome.report);
    this.#returnSurplus();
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
    this.candidates.set(candidate.id, newCandidate(candidate, this.minAgentUsd));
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

  /** Computes remaining verification capacity after deducting estimated budgets for queued-but-unstarted verifiers. */
  verifyCapacity(): { dispatchable: number; running: number; waitingBudget: number; fundsUsd: number } {
    const all = [...this.candidates.values()];
    const running = all.filter((c) => c.running).length;
    const unverified = all
      .filter((c) => !c.finding && !c.running && c.attempts < this.maxAttempts && !this.cannotRunReason(c))
      .sort((a, b) => severityRank(a.candidate.severity) - severityRank(b.candidate.severity));
    const fundsUsd = Math.max(0, this.#availableVerifyFunds());
    let dispatchable = 0;
    let remaining = fundsUsd;
    let hasRunning = running > 0;
    for (const c of unverified) {
      const least = hasRunning ? Math.max(c.needUsd, this.#verifyUsd) : c.needUsd;
      if (remaining < least - 1e-9) break;
      const take = Math.min(Math.max(c.needUsd, this.#verifyUsd), remaining);
      remaining -= take;
      dispatchable++;
      hasRunning = true;
    }
    return { dispatchable, running, waitingBudget: Math.max(0, unverified.length - dispatchable), fundsUsd };
  }

  /**
   * True if verification can start now. Avoids starting many underfunded verifiers that would all abort early:
   * when others are running, require a full `#verifyUsd` estimate before dispatching another.
   */
  verifiable(c: CandidateState): boolean {
    if (c.finding || c.running || c.attempts >= this.maxAttempts) return false;
    if (this.cannotRunReason(c)) return false;
    const othersRunning = [...this.candidates.values()].some((x) => x.running);
    const least = othersRunning ? Math.max(c.needUsd, this.#verifyUsd) : c.needUsd;
    return this.#availableVerifyFunds() >= least - 1e-9;
  }

  /** Enqueues a candidate without carving budget until startVerify() so active verifiers can borrow while it waits. */
  queueVerify(c: CandidateState) {
    if (!this.verifiable(c)) throw new ToolFailure(`${c.candidate.id} の検証は始められません (${this.whyNotVerifiable(c)})。`);
    c.running = true;
    c.queued = true;
  }

  startVerify(c: CandidateState): Budget {
    if (c.queued) {
      if (c.finding) throw new Error(rt("The candidate was withdrawn before its verification started."));
      if (this.#verifyFunds < c.needUsd - 1e-9) throw new BudgetExceededError(rt("Not started: not enough budget."));
    } else if (!this.verifiable(c)) {
      throw new ToolFailure(`${c.candidate.id} の検証は始められません (${this.whyNotVerifiable(c)})。`);
    }
    const amount = Math.min(Math.max(c.needUsd, this.#verifyUsd), this.#verifyFunds);
    const budget = this.#take(this.#verifyPool, this.#verifyPool.freeUsd, amount);
    this.#lend(budget, amount * MAX_VERIFY_GROWTH, this.#verifyPool, () => this.#verifyPool.freeUsd, () => []);
    c.queued = false;
    c.running = true;
    return budget;
  }

  beginVerify(c: CandidateState) {
    if (c.finding) throw new Error(rt("The candidate was withdrawn before its verification started."));
    beginAttempt(c);
    this.deps.changed?.();
  }

  whyNotVerifiable(c: CandidateState): string {
    if (c.finding) return c.finding.withdrawn ? "取り下げ済み" : "検証済み";
    if (c.running) return "検証中";
    if (c.attempts >= this.maxAttempts) return `試行${c.attempts}回で上限`;
    const unrunnable = this.cannotRunReason(c);
    if (unrunnable) return `この環境では実行できません (${unrunnable})`;
    return "いま使える予算が足りない。検証中のものがあれば、終わって余りが戻ると始められる";
  }

  endVerify(c: CandidateState, outcome: AgentOutcome, budget: Budget | undefined): string {
    c.queued = false;
    const spentUsd = budget?.spentUsd ?? 0;
    budget?.close();
    if (c.begun) {
      c.outOfBudget = outcome.status === "budget";
      c.needUsd = c.outOfBudget ? Math.max(this.minAgentUsd, spentUsd * 1.5) : this.minAgentUsd;
    }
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
    if (ready.length === 0) {
      const cap = this.verifyCapacity();
      if (cap.waitingBudget > 0 && cap.running > 0) {
        return `\n未検証の候補が${cap.waitingBudget}件ありますが、現在は検証予算の空き待ちです(検証中 ${cap.running}件、検証残高 $${cap.fundsUsd.toFixed(3)})。進行中の検証が終わってから verifier_dispatch してください。`;
      }
      return "";
    }
    const cap = this.verifyCapacity();
    const ids = ready.map((c) => c.candidate.id);
    return `\nいま検証を始められる候補: ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ` ほか${ids.length - 20}件` : ""}。最大${cap.dispatchable}件派遣可(検証残高 $${cap.fundsUsd.toFixed(3)})、hunter を待たずに派遣できます。`;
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

  /** Work that can progress if more budget is added; empty before planning, undefined when nothing remains. */
  #fundable(): { units: UnitState[]; candidates: CandidateState[] } | undefined {
    const retry = (x: UnitState | CandidateState) => x.attempts < this.maxAttempts || x.outOfBudget;
    const units = [...this.units.values()].filter((u) => !u.queued && (u.status === "pending" || u.status === "incomplete") && retry(u));
    const candidates = [...this.candidates.values()].filter((c) => !c.finding && !c.running && retry(c));
    return this.plan && units.length + candidates.length === 0 ? undefined : { units, candidates };
  }

  /** Count of units and candidates that could resume if extra budget is supplied. */
  get waiting(): { units: number; candidates: number } | undefined {
    const work = this.#fundable();
    return work && { units: work.units.length, candidates: work.candidates.length };
  }

  /** Raises the total budget limit while idle and resets out-of-budget gates so remaining work can dispatch. */
  addBudget(extraUsd: number): string {
    const { budget } = this.deps;
    const { units, candidates } = this.#fundable() ?? { units: [], candidates: [] };
    budget.raise(extraUsd);
    // Reserve funds can serve units, verification, or chief; fold unspent verify pool back before re-splitting.
    this.reserve.grow(budget.freeUsd);
    if (this.plan) {
      this.#verifyPool.moveTo(this.reserve, this.#verifyPool.freeUsd);
      if (units.length > 0 && candidates.length > 0) this.reserve.moveTo(this.#verifyPool, this.reserve.freeUsd * RESUMED_VERIFY_SHARE);
    }
    // Cap chief's protected share at 25% of the reserve so small top-ups are not entirely locked up.
    this.#applyTotal(Math.min(budget.limitUsd * CHIEF_KEEP, this.reserve.freeUsd / 4));
    // Re-open one attempt for out-of-budget items and lower `needUsd` (leaving headroom for chief's dispatch turn).
    const allow = (x: UnitState | CandidateState, fundsUsd: number) => {
      if (x.outOfBudget) x.attempts = Math.min(x.attempts, this.maxAttempts - 1);
      x.needUsd = Math.min(x.needUsd, Math.max(this.minAgentUsd / 2, (fundsUsd * 2) / 3));
    };
    for (const u of units) allow(u, this.#unitFunds(u));
    for (const c of candidates) allow(c, this.#verifyFunds);
    return [
      `利用者が予算を $${extraUsd.toFixed(2)} 足し、費用の上限は合計 $${budget.limitUsd.toFixed(2)} になりました。上限が近いという前の知らせと、それに伴う指示は取り消します。調査を続けてください。`,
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

  // ───── Budget ─────

  /** Allocates mapper funding from the shared reserve. */
  startMapper(): Budget {
    const wanted = Math.max(this.minAgentUsd, this.deps.budget.limitUsd * 0.02);
    const spare = this.#spareReserve();
    if (spare < this.minAgentUsd) throw new ToolFailure("mapperを派遣する予算がありません。自分で読んで計画を立ててください。");
    return this.reserve.split(Math.min(wanted, spare));
  }

  /** Estimates USD for reading, analyzing, and reporting on a unit, clamped to [minAgentUsd, max(minAgentUsd, #unitShareUsd)]. */
  #estimateUsd(files: readonly SourceFile[]): number {
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    const usd = this.deps.model.maxCostUsd(Math.ceil(bytes * TOKENS_PER_BYTE) + UNIT_INPUT_TOKENS, UNIT_OUTPUT_TOKENS);
    return Math.min(Math.max(this.minAgentUsd, usd), Math.max(this.minAgentUsd, this.#unitShareUsd));
  }

  /** Reserve funds available for extra investigations after subtracting chief's protected share. */
  #spareReserve(): number {
    return Math.max(0, this.reserve.freeUsd - this.#keepUsd);
  }

  get #committed(): number {
    let sum = 0;
    for (const u of this.units.values()) sum += u.committedUsd;
    return sum;
  }

  /** Planned units may draw from the full unit pool free balance; unallocated/added units only see uncommitted surplus. */
  #ownFunds(u: UnitState): number {
    const free = this.#unitPool.freeUsd;
    return u.committedUsd > 0 ? free : this.#uncommitted;
  }

  #unitFunds(u: UnitState): number {
    return this.#ownFunds(u) + this.#spareReserve() - this.#unitPool.overspentUsd;
  }

  get #uncommitted(): number {
    return Math.max(0, this.#unitPool.freeUsd - this.#committed);
  }

  #extraUsd(): number {
    return this.#uncommitted + this.#spareReserve();
  }

  /** Verification can spend the verify pool plus any surplus returned to the reserve, capped by overall cash balance. */
  get #verifyFunds(): number {
    return Math.min(this.#verifyPool.freeUsd + this.#spareReserve() - this.#verifyPool.overspentUsd, this.#verifyPool.cashUsd);
  }

  /** Available verify funds after reserving estimated costs for queued-but-unstarted verifiers (used for dispatch gating). */
  #availableVerifyFunds(): number {
    let queued = 0;
    for (const c of this.candidates.values()) {
      if (c.queued && !c.finding) queued += Math.max(c.needUsd, this.#verifyUsd);
    }
    return Math.max(0, this.#verifyFunds - queued);
  }

  /** Wires dynamic borrowing in order: pool surplus -> spare reserve -> committed budgets of `victims`. */
  #lend(budget: Budget, maxUsd: number, pool: Budget, free: () => number, victims: () => UnitState[]) {
    const room = () => Math.max(0, maxUsd - budget.limitUsd);
    const available = () =>
      Math.min(room(), free() + this.#spareReserve() + victims().reduce((sum, u) => sum + u.committedUsd, 0));
    budget.lender = {
      available,
      // In-flight chief calls release their unspent portion back into `reserve` when they settle.
      pending: () => Math.max(0, Math.min(room() - available(), this.reserve.callingUsd)),
      lend: (usd) => {
        // Borrow in chunks of at least half `minAgentUsd` to avoid thrashing on every model turn.
        let missing = Math.min(Math.max(usd, this.minAgentUsd / 2), available());
        const own = Math.min(missing, free());
        const spare = Math.min(missing - own, this.#spareReserve());
        if (spare > 0) this.reserve.moveTo(pool, spare);
        const granted = missing;
        missing -= own + spare;
        for (const u of victims()) {
          if (missing <= 0) break;
          const taken = Math.min(u.committedUsd, missing);
          u.committedUsd -= taken;
          missing -= taken;
        }
        budget.grow(Math.min(granted, pool.freeUsd));
      },
    };
  }

  /** Transfers the shortfall (including any pool overspend) from `reserve` into `pool` before splitting `amount`. */
  #take(pool: Budget, own: number, amount: number): Budget {
    // Cover any existing overspend on the pool first, otherwise `pool.split()` cannot carve out `amount`.
    const missing = amount - own + pool.overspentUsd;
    if (missing > 0) this.reserve.moveTo(pool, Math.min(missing, this.reserve.freeUsd));
    return pool.split(amount);
  }

  /** Returns uncommitted unit-pool surplus to `reserve` so retries, added units, and verifiers can reuse it. */
  #returnSurplus() {
    const surplus = this.#uncommitted;
    if (surplus > 0) this.#unitPool.moveTo(this.reserve, surplus);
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
