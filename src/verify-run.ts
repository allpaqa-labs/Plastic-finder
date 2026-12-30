// Verify only the still-unsettled candidates of a finished scan. The chief is bypassed; order and budget are controlled here.
import {
  addJudged,
  beginAttempt,
  type CandidateState,
  conclude,
  endAttempt,
  MAX_ATTEMPTS,
  MAX_VERIFY_GROWTH,
  minAgentUsd,
  newCandidate,
  unsettled,
  type VerifierHost,
  verifyUsd,
} from "./agents/state.ts";
import { normalizeScanMode } from "./agents/mode.ts";
import { verifierSpec } from "./agents/verifier.ts";
import { VmWork } from "./agents/vm-work.ts";
import { ProjectFiles } from "./agents/workspace.ts";
import type {
  Candidate,
  Evidence,
  FileCoverage,
  Finding,
  JudgeRepro,
  OpenProject,
  OpenReason,
  ProjectSandbox,
  RunStore,
  ScanMode,
  ScanReport,
  SourceFile,
  Verdict,
  VerifyAttempt,
  VerifyEvent,
  VerifyJob,
} from "./contracts.ts";
import { watchAgents } from "./engine/activity.ts";
import { type AgentOutcome, type EngineEvent, runAgent } from "./engine/agent.ts";
import { Budget } from "./engine/budget.ts";
import type { ModelClient } from "./model/types.ts";
import { type Lang, LANGS, many, reportLang, rt, t, writingIn } from "./i18n/index.ts";
import { oneLine } from "./report/text.ts";

export interface VerifyDeps {
  openProject: OpenProject;
  judge: JudgeRepro;
  model: ModelClient;
  store: RunStore;
}

export interface VerifyOptions {
  runId: string;
  budgetUsd: number;
  /** Maximum concurrent verifiers. */
  maxParallel: number;
  /** Optional subset of candidate IDs to verify. */
  ids?: readonly string[] | undefined;
  onEvent: (event: VerifyEvent) => void;
}

const SEVERITIES = ["critical", "high", "medium", "low"];
/** Abort remaining candidates after consecutive failures (e.g., upstream outage) since they would likely fail the same way. */
const MAX_FAILURES_IN_A_ROW = 3;
/** Agent ID prefix followed by the candidate ID. */
const AGENT = "verify-";

const concluded = (f: Finding) => f.settled === true || f.verdict.status !== "open";

/**
 * Return unsettled candidates sorted in verification order.
 * For older records without `settled`, fall back to the saved "findings" state containing only concluded findings.
 */
export function unverified(report: ScanReport, savedFindings: readonly Finding[] | null | undefined): Finding[] {
  const saved = new Set(savedFindings?.map((f) => f.candidate.id));
  const rank = (f: Finding) => {
    const at = SEVERITIES.indexOf(f.candidate.severity);
    return at < 0 ? SEVERITIES.length : at;
  };
  return report.findings.filter((f) => !concluded(f) && !saved.has(f.candidate.id)).sort((a, b) => rank(a) - rank(b));
}

/** Number of files modified, added, or removed since the scan. Falls back to line counts for older records without hashes. */
export function countChanges(
  files: readonly SourceFile[],
  hashes: Record<string, string> | null | undefined,
  coverage: readonly FileCoverage[],
): number {
  const before = new Map<string, string | number>(hashes ? Object.entries(hashes) : coverage.map((c) => [c.path, c.lines]));
  const same = files.filter((f) => before.get(f.path) === (hashes ? f.hash : f.lines)).length;
  const added = files.filter((f) => !before.has(f.path)).length;
  return before.size - same + added;
}

/** Whether a candidate's file changed since the scan. Falls back to line counts for older records without hashes. */
function hasChanged(file: SourceFile, hashes: Record<string, string> | null | undefined, coverage: readonly FileCoverage[]): boolean {
  const before = hashes?.[file.path];
  if (before !== undefined && file.hash !== undefined) return before !== file.hash;
  const lines = coverage.find((c) => c.path === file.path)?.lines;
  return lines !== undefined && lines !== file.lines;
}

/** Previous attempt summary. For older records without `attempt`, extract only the judge's rejection prefix across languages, never agent-authored text. */
function savedAttempt({ attempt, evidence, verdict }: Finding): VerifyAttempt | undefined {
  if (attempt) return attempt;
  // Match records written in any supported language.
  const heads = (Object.keys(LANGS) as Lang[]).flatMap((lang) => writingIn(lang, () => [rt("Still being verified."), rt("Verification ended early.")].map((now) => `${now}${rt(" ")}${rt("Last verdict: {0}", "")}`)));
  const head = heads.find((text) => verdict.reason.startsWith(text));
  const rejection = evidence && head && verdict.reason.slice(head.length);
  return rejection ? { ended: "", submissions: 1, rejection } : undefined;
}

/** Throws immediately if verification cannot start. If opening the target fails, `done` rejects and persisted state is untouched. */
export function startVerify(deps: VerifyDeps, options: VerifyOptions): VerifyJob {
  const { store, model } = deps;
  const { runId, budgetUsd } = options;
  const report = store.loadReport(runId);
  if (!report) throw new Error(t("There is no report for run {0}.", runId));
  const saved = store.loadState<Finding[]>(runId, "findings");
  const allCandidates = unverified(report, saved);
  const only = options.ids?.length ? new Set(options.ids) : undefined;
  const candidates = only ? allCandidates.filter((f) => only.has(f.candidate.id)) : allCandidates;
  if (candidates.length === 0) throw new Error(t(only ? "None of the selected candidates are unverified." : "There are no candidates left to verify."));
  if (budgetUsd < minAgentUsd(model)) {
    throw new Error(t("A budget of {0} is too small to verify a candidate. At least {1} is needed.", `$${budgetUsd}`, `$${minAgentUsd(model).toFixed(3)}`));
  }
  const controller = new AbortController();
  const language = reportLang();
  return {
    stop: () => controller.abort(new Error(writingIn(language, () => rt("Stopped by the user")))),
    done: verify(deps, options, report, candidates, new Set(saved?.map((f) => f.candidate.id)), controller.signal),
  };
}

async function verify(
  { openProject, judge, model, store }: VerifyDeps,
  { runId, budgetUsd, maxParallel, onEvent }: VerifyOptions,
  original: ScanReport,
  findings: readonly Finding[],
  settledBefore: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<ScanReport> {
  const startedAt = new Date().toISOString();
  const note = (message: string) => onEvent({ type: "note", message });
  /** Latest report in memory; preserves results even if persistence fails. */
  let report = original;
  /** Results from this pass. Re-applied in full on each save so a transient write failure is recovered on the next save. */
  const results = new Map<string, Finding>();
  const models = new Set<string>();
  const budget = new Budget(budgetUsd);
  let storeFailed = false;
  const watch = watchAgents(budget, {
    activity: (agentId, text) => onEvent({ type: "activity", id: agentId.slice(AGENT.length), text }),
    cost: (spentUsd) => onEvent({ type: "cost", spentUsd }),
  });
  const onEngineEvent = (event: EngineEvent) => {
    attempt(() => store.appendEvent(runId, event));
    if (event.type === "model_replied") models.add(event.response.model);
    watch(event);
  };

  let project: ProjectSandbox;
  try {
    project = await openProject(original.target, { signal, onProgress: note });
  } catch (error) {
    if (signal.aborted) return report;
    throw error;
  }
  try {
    if (signal.aborted) return report;
    const hashes = store.loadState<Record<string, string>>(runId, "files");
    const changedFiles = countChanges(project.files, hashes, original.coverage);
    // Emit warnings after "ready" because the UI clears setup notices when verification starts.
    const warnings: string[] = [];
    if (!hashes) warnings.push(t("This scan did not record file contents, so changes since then are detected by line counts only."));
    if (changedFiles > 0) {
      warnings.push(
        t(changedFiles === 1 ? "{0} has changed since the scan. Candidates are checked against the current code." : "{0} have changed since the scan. Candidates are checked against the current code.", many(changedFiles, "file")),
      );
    }
    const state = new VerifyState({ project, judge }, original.overview, model, budget, normalizeScanMode(original.mode));
    for (const finding of findings) {
      const { file } = finding.candidate;
      const current = project.files.find((f) => f.path === file);
      if (current) state.add(finding, hasChanged(current, hashes, original.coverage));
      else results.set(finding.candidate.id, open(finding, rt("Not verified: {0} no longer exists in the target.", file)));
    }
    if (results.size > 0) {
      warnings.push(t("{0} cannot be verified because the file no longer exists.", many(results.size, "candidate")));
      save();
    }
    if (state.candidates.length > 0) onEvent({ type: "ready", ids: state.candidates.map((c) => c.candidate.id) });
    warnings.forEach(note);
    if (state.candidates.length > 0) {
      await run(state);
      await state.settled();
    }
    if (state.candidates.some((c) => c.attempts > 0)) {
      const verification = {
        startedAt,
        finishedAt: new Date().toISOString(),
        limitUsd: budgetUsd,
        spentUsd: budget.spentUsd,
        models: [...models],
        settled: state.candidates.filter((c) => c.finding?.settled).map((c) => c.candidate.id),
        changedFiles,
      };
      save((latest) => ({ ...latest, verifications: [...(latest.verifications ?? []), verification] }));
    }
    return report;
  } finally {
    await project.close().catch((error) => note(t("Failed to clean up the VMs: {0}", describe(error))));
  }

  async function run(state: VerifyState) {
    const running = new Set<Promise<void>>();
    let failures = 0;
    // Skip candidates already concluded by another concurrent verify process for the same run.
    const done = () => new Set(report.findings.filter(concluded).map((f) => f.candidate.id));
    try {
      for (;;) {
        while (!signal.aborted && failures < MAX_FAILURES_IN_A_ROW && running.size < maxParallel) {
          const next = state.next(done());
          if (!next) break;
          const work = check(state, next).then((outcome) => {
            running.delete(work);
            failures = outcome.status === "failed" && !next.finding ? failures + 1 : 0;
          });
          running.add(work);
        }
        if (running.size === 0) break;
        await Promise.race(running);
      }
    } finally {
      await Promise.allSettled(running);
    }
    if (signal.aborted) return;
    if (failures >= MAX_FAILURES_IN_A_ROW) return note(t("Stopped after {0} failures in a row.", failures));
    const settled = done();
    const unrunnable = state.candidates.filter((c) => c.finding && !settled.has(c.candidate.id)).length;
    if (unrunnable > 0) note(t("{0} could not be run here and will be offered again the next time you verify.", many(unrunnable, "candidate")));
    const left = state.candidates.filter((c) => !c.finding && !settled.has(c.candidate.id));
    const waiting = left.filter((c) => c.attempts < MAX_ATTEMPTS).length;
    if (waiting < left.length) note(t("{0} had no conclusion after {1} attempts.", many(left.length - waiting, "candidate"), MAX_ATTEMPTS));
    if (waiting > 0) note(t("Stopped with {0} left: not enough budget.", many(waiting, "candidate")));
  }

  async function check(state: VerifyState, c: CandidateState): Promise<AgentOutcome> {
    const { id } = c.candidate;
    const budget = state.start(c);
    const spec = verifierSpec(state, c, budget);
    onEvent({ type: "started", id });
    const outcome = await runAgent({ ...spec, id: `${AGENT}${id}` }, { model, onEvent: onEngineEvent }, signal);
    state.endVerify(c, outcome, budget);
    const before = findings.find((f) => f.candidate.id === id)!;
    if (c.finding || c.last || c.earlier) results.set(id, c.finding ?? unsettled(c));
    else if (!before.evidence) {
      const ended = outcome.status === "stopped" ? before : open(before, rt("Verification ended early ({0}): {1}", outcome.status, oneLine(outcome.report)));
      results.set(id, { ...ended, ...(c.previous && { attempt: c.previous }) });
    }
    save();
    onEvent({ type: "ended", id, finding: results.get(id) ?? before });
    return outcome;
  }

  /** Overlay this pass's results onto the latest report without overwriting already-concluded findings. */
  function merge(latest: ScanReport): ScanReport {
    const merged = latest.findings.map((f) => {
      const { id } = f.candidate;
      if (concluded(f)) return f;
      // Mark legacy "investigated but open" findings as settled so they are distinguishable from unverified ones.
      return settledBefore.has(id) ? { ...f, settled: true } : (results.get(id) ?? f);
    });
    const complete =
      latest.complete ||
      (latest.summarized === true && latest.units.length > 0 && latest.units.every((u) => u.status === "done") && merged.every(concluded));
    return { ...latest, findings: merged, complete };
  }

  function save(change: (report: ScanReport) => ScanReport = (r) => r) {
    const saved = attempt(() => {
      report = store.updateReport(runId, (latest) => {
        const next = change(merge(latest));
        // Persist the report and concluded findings in the same transaction so they cannot diverge.
        store.saveState(runId, "findings", next.findings.filter(concluded));
        return next;
      });
    });
    if (!saved) report = change(merge(report));
  }

  /** Continue verifying even if persistence fails, reporting the error only once. */
  function attempt(write: () => void): boolean {
    try {
      write();
      return true;
    } catch (error) {
      if (!storeFailed) note(t("Failed to save the run record: {0}", describe(error)));
      storeFailed = true;
      return false;
    }
  }
}

/** Candidate scheduling and budget allowances, mirroring in-scan verification (`ScanState`). */
class VerifyState implements VerifierHost {
  readonly deps: VerifierHost["deps"];
  readonly files: ProjectFiles;
  readonly candidates: CandidateState[] = [];
  readonly overview: string;
  readonly mode: ScanMode;
  readonly #vmWork = new VmWork();
  readonly #budget: Budget;
  readonly #leastUsd: number;
  readonly #fullUsd: number;

  constructor(deps: VerifierHost["deps"], overview: string, model: ModelClient, budget: Budget, mode: ScanMode) {
    this.deps = deps;
    this.files = new ProjectFiles(deps.project.files);
    this.overview = overview;
    this.mode = mode;
    this.#budget = budget;
    this.#leastUsd = minAgentUsd(model);
    this.#fullUsd = verifyUsd(model);
  }

  add(finding: Finding, fileChanged: boolean) {
    const previous = savedAttempt(finding);
    this.candidates.push({ ...newCandidate(finding.candidate, this.#leastUsd), fileChanged, submissions: previous?.submissions ?? 0, previous });
  }

  /** Next candidate to start. Try every candidate once before retrying inconclusive ones. */
  next(done: ReadonlySet<string>): CandidateState | undefined {
    const othersRunning = this.candidates.some((c) => c.running);
    const ready = this.candidates.filter((c) => {
      if (c.finding || c.running || c.attempts >= MAX_ATTEMPTS || done.has(c.candidate.id)) return false;
      // Only run multiple verifiers concurrently when a full verification allowance is free, preventing fragmentation.
      const least = othersRunning ? Math.max(c.needUsd, this.#fullUsd) : c.needUsd;
      return this.#budget.freeUsd >= least - 1e-9;
    });
    return ready.find((c) => c.attempts === 0) ?? ready[0];
  }

  start(c: CandidateState): Budget {
    const root = this.#budget;
    const amount = Math.min(Math.max(c.needUsd, this.#fullUsd), root.freeUsd);
    const budget = root.split(amount);
    const available = () => Math.min(Math.max(0, amount * MAX_VERIFY_GROWTH - budget.limitUsd), root.freeUsd);
    budget.lender = {
      available,
      // Borrow in small chunks to avoid hitting the lender on every model call.
      lend: (usd) => budget.grow(Math.min(Math.max(usd, this.#leastUsd / 2), available())),
    };
    c.running = true;
    this.beginVerify(c); // Unlike ScanState, there is no queue wait here so execution begins immediately.
    return budget;
  }

  beginVerify(c: CandidateState) {
    beginAttempt(c);
  }

  endVerify(c: CandidateState, outcome: AgentOutcome, budget: Budget): string {
    // Retrying with the same allowance after hitting the budget limit would stop at the same point.
    c.needUsd = outcome.status === "budget" ? Math.max(this.#leastUsd, budget.spentUsd * 1.5) : this.#leastUsd;
    endAttempt(c, outcome);
    budget.close();
    return "";
  }

  judged(c: CandidateState, evidence: Evidence, verdict: Verdict) {
    addJudged(c, evidence, verdict);
  }

  settle(c: CandidateState, evidence: Evidence | null, verdict: Verdict, openReason?: OpenReason, severity?: Candidate["severity"]) {
    conclude(c, evidence, verdict, openReason, severity);
  }

  track<T>(work: Promise<T>): Promise<T> {
    return this.#vmWork.track(work);
  }

  settled(): Promise<void> {
    return this.#vmWork.settled();
  }
}

/** Replace only the reason on an inconclusive finding. */
const open = (f: Finding, reason: string): Finding => ({ ...f, verdict: { ...f.verdict, reason } });

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
