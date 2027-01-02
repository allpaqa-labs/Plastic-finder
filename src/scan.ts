import { chiefSpec } from "./agents/chief.ts";
import { DEFAULT_SCAN_MODE, normalizeScanMode } from "./agents/mode.ts";
import { DEFAULT_WORKER_EFFORT, normalizeWorkerEffort, type WorkerEffort } from "./model/intensity.ts";
import { type SavedUnitProgress, ScanState } from "./agents/state.ts";
import { type LintSummary, runStaticTriage } from "./analysis/triage.ts";
import type {
  AgentInfo,
  CollectProfile,
  JudgeRepro,
  ProjectProfile,
  ProjectSandbox,
  RunStore,
  ScanEvent,
  ScanMode,
  ScanReport,
  SourceFile,
} from "./contracts.ts";
import { watchAgents } from "./engine/activity.ts";
import type { AgentOutcome, EngineEvent } from "./engine/agent.ts";
import { Budget } from "./engine/budget.ts";
import { Coordinator } from "./engine/coordinator.ts";
import type { Gate } from "./engine/gate.ts";
import { abortable } from "./engine/tools.ts";
import { detectLanguages, isCompiled } from "./languages/index.ts";
import { reportLang, rt, t } from "./i18n/index.ts";
import type { ModelClient } from "./model/types.ts";

export interface ScanDeps {
  project: ProjectSandbox;
  model: ModelClient;
  /** Optional per-role model overrides (e.g. a lighter model for mapper / chief). */
  roleModels?: Partial<Record<AgentInfo["role"], ModelClient>>;
  judge: JudgeRepro;
  collectProfile: CollectProfile;
  store: RunStore;
}

export interface ScanOptions {
  runId: string;
  target: string;
  /** Optional global cost limit in USD. Omit (or pass Infinity) for unlimited. */
  budgetUsd?: number | undefined;
  /** Maximum concurrent hunters. Verifiers run in a separate lane with the same limit. */
  maxParallel: number;
  /** Optional override for per-agent maximum turns (--max-turns). */
  maxTurns?: number | undefined;
  signal: AbortSignal;
  /** When budget runs out with work remaining, pause for user decision instead of ending. */
  pausable?: boolean;
  /** User-requested pause gate. */
  gate?: Gate;
  /** Restore partial state (overview, plan, completed units, candidates) from a stopped run's report to resume it. */
  resumeFrom?: ScanReport | undefined;
  /** Scan depth. Defaults to standard. */
  mode?: ScanMode | undefined;
  /** Worker effort. Defaults to auto. Resume reuses the prior report when omitted. */
  workerEffort?: WorkerEffort | undefined;
  /** Plain-text progress messages. */
  onProgress?: (message: string) => void;
  /** Events for the UI. */
  onEvent?: (event: ScanEvent) => void;
  /** Invoked just before the chief starts, exposing controls for the live scan. */
  onReady?: (live: LiveScan) => void;
}

/** External controls for a running scan. */
export interface LiveScan {
  /** Current progress snapshot; returned values are never mutated afterward. */
  snapshot(): ScanReport;
  /** Increase the limit and continue. No-op if not waiting or if `extraUsd` is not positive. */
  resume(extraUsd: number): void;
  /** End the scan with results collected so far. No-op if not waiting. */
  finish(): void;
}

/** Run a scan to completion and return the report. Still returns partial results on budget exhaustion, chief failure, or abort. */
export async function runScan(deps: ScanDeps, options: ScanOptions): Promise<ScanReport> {
  const { project, model, judge, store } = deps;
  const { runId, target, signal, resumeFrom } = options;
  const startedAt = resumeFrom?.startedAt ?? new Date().toISOString();
  const mode: ScanMode = normalizeScanMode(options.mode ?? resumeFrom?.mode, DEFAULT_SCAN_MODE);
  const workerEffort: WorkerEffort = normalizeWorkerEffort(options.workerEffort ?? resumeFrom?.workerEffort, DEFAULT_WORKER_EFFORT);
  const language = reportLang();
  const budget = new Budget(options.budgetUsd ?? Infinity);
  const models = new Set<string>(resumeFrom?.models ?? []);
  // On resume, Budget tracks only the new allocation; report() adds priorSpent back to keep cumulative totals accurate.
  const priorSpent = resumeFrom?.cost.spentUsd ?? 0;
  const problems: string[] = [];
  const progress = (message: string) => options.onProgress?.(message);
  const emit = (event: ScanEvent) => options.onEvent?.(event);
  const problem = (message: string) => {
    problems.push(message);
    progress(message);
    emit({ type: "note", message });
  };

  // Continue scanning even if persistence fails, and report the error in the summary only once.
  let storeFailed = false;
  const record = (write: () => void) => {
    try {
      write();
    } catch (error) {
      if (!storeFailed) problem(rt("Failed to save the run record: {0}", describe(error)));
      storeFailed = true;
    }
  };
  const watch = watchAgents(budget, {
    activity: (id, text) => emit({ type: "activity", id, text }),
    cost: (spentUsd) => emit({ type: "cost", spentUsd }),
  });
  const effort: NonNullable<ScanReport["effort"]> = { ...(resumeFrom?.effort ?? {}) };
  const onEvent = (event: EngineEvent) => {
    if (event.type === "model_replied") {
      models.add(event.response.model);
      const row = effort[event.intensity] ?? { calls: 0, outputTokens: 0, costUsd: 0 };
      effort[event.intensity] = {
        calls: row.calls + 1,
        outputTokens: row.outputTokens + event.response.usage.outputTokens,
        costUsd: row.costUsd + event.response.costUsd,
      };
    }
    record(() => store.appendEvent(runId, event));
    if (event.type === "agent_started") emit({ type: "agent_started", agent: { id: event.agentId, role: event.role, subject: event.subject } });
    watch(event);
    if (event.type === "agent_ended") emit({ type: "agent_ended", id: event.agentId });
  };

  let profile: ProjectProfile;
  let profileError: string | undefined;
  const languages = project.setup.languages ?? detectLanguages(project.files);
  const lintStop = new AbortController();
  const [profileResult, scriptLint] = await Promise.all([
    deps.collectProfile(project, signal).then(
      (ok) => ({ ok }),
      (error) => ({ error }),
    ),
    runStaticTriage(project, languages.filter((l) => !isCompiled(l)), signal),
  ]);
  if ("ok" in profileResult) {
    profile = profileResult.ok;
  } else {
    profileError = describe(profileResult.error);
    profile = { files: project.files.map(sizeOnly) };
  }
  const addLint = (lint: LintSummary) => {
    for (const file of profile.files) {
      const info = lint.get(file.path);
      if (!info) continue;
      file.lintCount = info.count;
      file.lintSamples = info.samples;
    }
  };
  addLint(scriptLint);
  // Compiled languages may still be building, so planning does not wait for their linters. Hunters dispatched later see the results.
  const lintAdded = runStaticTriage(project, languages.filter(isCompiled), AbortSignal.any([signal, lintStop.signal])).then(addLint);

  const state = new ScanState({
    project,
    profile,
    model,
    judge,
    budget,
    save: (key, value) => {
      record(() => store.saveState(runId, key, value));
      changed();
    },
    progress,
    mode,
    workerEffort,
    ...(options.maxTurns !== undefined && { maxTurns: options.maxTurns }),
    changed,
  });
  if (resumeFrom) {
    const savedProgress = store.loadState<Record<string, SavedUnitProgress>>(runId, "unit_progress");
    state.restore(resumeFrom, savedProgress);
  }
  /** Populated only while waiting for the user's budget decision; receives added USD or undefined to finish. */
  let decide: ((extraUsd: number | undefined) => void) | undefined;
  let declinedBudget = false;
  let activeBudgetAsk: Promise<string | undefined> | undefined;
  if (options.pausable && !budget.unlimited) {
    budget.setPauseHandler(async () => (await askForBudget(signal, { units: 0, candidates: 0 })) !== undefined);
  }
  const runnable = !signal.aborted && project.files.length > 0;
  if (runnable) {
    options.onReady?.({
      snapshot: () => report({ finishedAt: new Date().toISOString(), complete: false, summary: "" }),
      resume: (extraUsd) => void (extraUsd > 0 && Number.isFinite(extraUsd) && decide?.(extraUsd)),
      finish: () => decide?.(undefined),
    });
    emit({ type: "ready" });
  }
  // Emit warnings after "ready" because the UI clears setup notices when "ready" arrives.
  const hashes = project.files.flatMap((f) => (f.hash === undefined ? [] : [[f.path, f.hash] as const]));
  record(() => store.saveState(runId, "files", Object.fromEntries(hashes)));
  if (profileError !== undefined && !signal.aborted) problem(rt("Could not collect metrics. Planning from size only: {0}", profileError));
  const chief = await runChief();
  await state.settled();
  lintStop.abort();
  await lintAdded;

  for (const u of state.units.values()) {
    if (u.status === "pending" && !u.note) {
      u.note =
        chief?.status === "finished" ? rt("Not started: not enough budget.") : rt("The scan ended before this unit was started.");
    }
  }
  if (state.plan) state.saveUnits();

  const finished = chief?.status === "finished";
  const complete = finished && state.allDone;
  return report({
    finishedAt: new Date().toISOString(),
    complete,
    summary: [
      finished ? chief.report : `${rt("The scan ended early.")} ${stopReason(chief)}`,
      ...problems.map((p) => rt("Note: {0}", p)),
    ].join("\n\n"),
    summarized: finished,
  });

  function changed() {
    emit({ type: "changed" });
  }

  /** All nested values are immutable after creation. */
  function report(result: Pick<ScanReport, "finishedAt" | "complete" | "summary" | "summarized">): ScanReport {
    return {
      runId,
      target,
      startedAt,
      overview: state.overview,
      plan: state.plan,
      units: state.unitResults(),
      findings: state.findings(),
      coverage: state.coverage(),
      excluded: project.excluded,
      setup: project.setup,
      cost: { limitUsd: budget.unlimited ? null : priorSpent + budget.limitUsd, spentUsd: priorSpent + budget.spentUsd },
      models: [...models],
      language,
      mode,
      workerEffort,
      effort: structuredClone(effort),
      ...(resumeFrom?.verifications && { verifications: resumeFrom.verifications }),
      ...(resumeFrom?.origin && { origin: resumeFrom.origin }),
      ...(resumeFrom?.instructions?.length && { instructions: resumeFrom.instructions }),
      ...result,
    };
  }

  async function runChief(): Promise<AgentOutcome | undefined> {
    if (!runnable) return undefined;
    if (profileError === undefined) progress(t("Metrics collected. The chief is making a plan"));
    const startId = resumeFrom ? (store.nextAgentSeq?.(runId) ?? 1) : 1;
    const coordinator: Coordinator = new Coordinator(
      { model, ...(deps.roleModels && { roleModels: deps.roleModels }), onEvent, gate: options.gate },
      { maxParallel: options.maxParallel, signal, startId, refuseFinish: () => state.finishRefusal(), refill: options.pausable ? (stop) => askForBudget(stop) : undefined },
    );
    try {
      return (await coordinator.run(chiefSpec(state, () => coordinator))).chief;
    } catch (error) {
      return { id: "chief", status: "failed", report: describe(error), turns: 0, costUsd: 0 };
    }
  }

  /** `fallback` asks even with no units or candidates left, for when the chief still needs funds to plan or summarize. */
  async function askForBudget(stop: AbortSignal, fallback?: NonNullable<ScanState["waiting"]>): Promise<string | undefined> {
    if (declinedBudget) return undefined;
    if (activeBudgetAsk) return await activeBudgetAsk;
    const waiting = state.waiting ?? fallback;
    if (!waiting) return undefined;
    const work = (async () => {
      await options.gate?.pass(stop); // Do not prompt for budget while paused by the user.
      const answer = Promise.withResolvers<number | undefined>();
      decide = answer.resolve;
      emit({ type: "paused", ...waiting });
      const extraUsd = await abortable(answer.promise, stop).finally(() => (decide = undefined));
      if (extraUsd === undefined) {
        declinedBudget = true;
        return undefined;
      }
      const message = state.addBudget(extraUsd);
      emit({ type: "resumed", limitUsd: budget.limitUsd });
      return message;
    })().finally(() => {
      activeBudgetAsk = undefined;
    });
    activeBudgetAsk = work;
    return await work;
  }

  function stopReason(outcome: AgentOutcome | undefined): string {
    if (signal.aborted) return rt("Interrupted: {0}", describe(signal.reason));
    if (!outcome) return rt("The target has no files to scan.");
    return rt("Chief status {0}: {1}", outcome.status, outcome.report);
  }
}

const sizeOnly = ({ path, lines }: SourceFile) => ({
  path,
  lines,
  complexity: 0,
  importedBy: 0,
  hasTest: false,
  isTest: false,
  signals: [],
});

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
