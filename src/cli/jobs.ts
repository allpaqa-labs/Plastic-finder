// Runs one scan or verification job at a time inside this process. Shared by the TUI and plain CLI modes.
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseScanMode } from "../agents/mode.ts";
import { parseWorkerEffort } from "../model/intensity.ts";
import type { Finding, RunStore, ScanEvent, ScanJob, ScanMode, ScanReport, TriageStatus, VerifyEvent, VerifyJob } from "../contracts.ts";
import type { WorkerEffort } from "../model/intensity.ts";
import { displayLang, type Lang, t, writingIn } from "../i18n/index.ts";
import { renderMarkdown } from "../report/index.ts";
import { oneLine } from "../report/text.ts";
import { openStore } from "../store/index.ts";
import { unverified } from "../verify-run.ts";
import type { Consent, RunSummary } from "../ui/results.ts";
import { connect, consentDetails, consentedHosts, resolveConnection, saveConsent } from "./connection.ts";
import { type CliContext, message, UsageError, withStore, writeReports } from "./context.ts";
import { settleInterrupted, stateOf } from "./progress.ts";
import { checkTarget, type ScanOutput, startResume, startScan } from "./scan.ts";
import { cleanSettings, loadSettings, saveSettings, type UserSettings } from "./settings.ts";
import { startVerification } from "./verify.ts";

interface Job {
  /** Present only for scan and resume jobs. */
  runId?: string;
  stop(): void;
  done: Promise<ScanReport>;
}

type Note = { type: "note"; message: string };
const isNote = (event: { type: string }): event is Note => event.type === "note";

interface Start<E, J> {
  /** Command hint shown when consent has not been given yet. */
  command: string;
  /** Message printed on the first Ctrl-C. */
  stopping: string;
  onEvent: (event: E | Note) => void;
  /** Output sink used in plain (non-TUI) mode. */
  print?: ((text: string) => void) | undefined;
  /** Pre-flight check run before opening the store; throws on failure. */
  check?: () => void;
  begin: (host: JobHost, emit: (event: E) => void) => J;
}

/** Execution context provided to a running job. */
export interface JobHost {
  context: CliContext;
  store: RunStore;
  connection: ReturnType<typeof connect>;
  allowInternet: boolean;
  scanMode: ScanMode;
  workerEffort: WorkerEffort;
  /** Report language captured at job start; unaffected by later settings changes. */
  reportLanguage: Lang;
  /** Signals whether report.md was saved, supplying fallback details when saving failed. */
  saved: (report: ScanReport, instead?: Omit<Unsaved, "report">) => void;
}

/** Fallback details when report.md could not be written to disk. */
interface Unsaved {
  report: ScanReport;
  /** Copy written via --out, if any. */
  copy?: string | undefined;
  /** Whether the report was recorded in the database. */
  recorded: boolean;
}

export class Jobs {
  readonly #context: CliContext;
  /** Hosts consented to for the lifetime of this process. */
  readonly #allowed = new Set<string>();
  #running: Job | undefined;
  #interrupted = false;
  /** True when the UI closed while a job was still running. */
  #closed = false;
  /** Completed reports kept in memory so results remain available even if saving failed. */
  readonly #reports = new Map<string, ScanReport>();
  readonly #unsaved = new Map<string, Unsaved>();
  /** Candidates settled by verification during this session. */
  readonly settled: Finding[] = [];
  /** Scan run IDs started by this instance, in start order. */
  readonly scans: string[] = [];
  /** Failure message from the most recently started job. */
  error: string | undefined;
  #settings: UserSettings | undefined;

  constructor(context: CliContext) {
    this.#context = context;
  }

  settings(): UserSettings {
    if (!this.#settings) {
      const base = loadSettings(this.#context.home);
      const { options } = this.#context;
      const modeOpt = parseScanMode(options.mode);
      const effortOpt = parseWorkerEffort(options.effort);
      this.#settings = cleanSettings({
        ...base,
        allowInternet: options["allow-internet"] === true ? true : base.allowInternet,
        ...(modeOpt ? { scanMode: modeOpt } : {}),
        ...(effortOpt ? { workerEffort: effortOpt } : {}),
      });
    }
    return this.#settings;
  }

  updateSettings(next: UserSettings): UserSettings {
    const clean = cleanSettings(next);
    this.#settings = clean;
    try {
      saveSettings(this.#context.home, clean);
    } catch {
      // Keep changes in memory for this process even if writing fails.
    }
    return clean;
  }

  /** In-memory report from a job that completed in this process. */
  finished(runId: string): ScanReport | undefined {
    return this.#reports.get(runId);
  }

  /** Lists runs newest-first, finalizing any run whose process exited without recording completion. */
  runs(): RunSummary[] {
    const { dbPath } = this.#context;
    if (!existsSync(dbPath)) return [];
    return withStore(dbPath, (store) =>
      store.listRuns().map((run) => {
        if (run.finishedAt !== null) return run;
        // Treat runs that finished in this process as finished even if DB persistence failed.
        const done = this.finished(run.id);
        if (done) return { ...run, finishedAt: done.finishedAt };
        let state: RunSummary["state"];
        try {
          state = stateOf(store, run.id, this.#running?.runId);
          if (state !== "interrupted") return { ...run, state };
          settleInterrupted(store, this.#context, run.id);
          // Re-check because the run may have completed normally while inspecting state.
          const now = store.listRuns().find((r) => r.id === run.id);
          if (now && now.finishedAt !== null) return now;
        } catch {
          // Do not block listing runs if settling an interrupted run fails.
        }
        return { ...run, state };
      }),
    );
  }

  /** Rejects verifying or modifying a running scan, whose later writes would overwrite the changes. */
  refuseRunning(runId: string) {
    if (this.runs().some((r) => r.id === runId && r.state === "running")) throw new UsageError(t("Run {0} is still running. Verify it after it ends.", runId));
  }

  /** IDs of candidates still needing verification, in verification order. */
  remaining(runId: string): string[] {
    return withStore(this.#context.dbPath, (store) => {
      const report = this.finished(runId) ?? store.loadReport(runId);
      return report ? unverified(report, store.loadState<Finding[]>(runId, "findings")).map((f) => f.candidate.id) : [];
    });
  }

  allow(host: string) {
    this.#allowed.add(host);
  }

  /** Returns consent prompt details if the current destination has not yet been approved. */
  consent(): Consent | undefined {
    const { host } = resolveConnection(this.#context).destination;
    return this.#agreed(host) ? undefined : { host, details: consentDetails(host) };
  }

  /** Treats the current destination as consented for this session when launched with --yes. */
  agreeForNow() {
    try {
      this.allow(resolveConnection(this.#context).destination.host);
    } catch {
      // Config errors will be reported by consent() when starting a scan.
    }
  }

  agree(host: string) {
    this.allow(host);
    try {
      saveConsent(this.#context.home, host);
    } catch {
      // Still allow this session; the user will be asked again next time.
    }
  }

  #agreed(host: string): boolean {
    return this.#allowed.has(host) || consentedHosts(this.#context.home).includes(host);
  }

  // The next three methods may be called while the TUI is active, so they never write directly to stdout/stderr; failures are thrown.

  /** `output` is passed in plain mode. `mode` overrides the default scan depth setting. */
  scan(target: string, budgetUsd: number, onEvent: (event: ScanEvent) => void, output?: ScanOutput, mode?: ScanMode): ScanJob {
    let path = "";
    return this.#start<ScanEvent, ScanJob>({
      command: `scan ${oneLine(target, 200)}`,
      stopping: t("Interrupting. Writing a partial report (press Ctrl-C again to exit immediately)."),
      onEvent,
      print: output?.progress,
      check: () => void (path = checkTarget(this.#context, target)),
      begin: (host, emit) => {
        const job = startScan(host, path, budgetUsd, emit, output, mode);
        this.scans.push(job.runId);
        return job;
      },
    });
  }

  /** Resumes a stopped or interrupted scan under the same runId. */
  resume(runId: string, budgetUsd: number, onEvent: (event: ScanEvent) => void, output?: ScanOutput): ScanJob {
    return this.#start<ScanEvent, ScanJob>({
      command: `resume ${runId}`,
      check: () => this.refuseRunning(runId),
      stopping: t("Interrupting. Writing a partial report (press Ctrl-C again to exit immediately)."),
      onEvent,
      print: output?.progress,
      begin: (host, emit) => {
        const job = startResume(host, runId, budgetUsd, this.finished(runId), emit, output);
        this.scans.push(job.runId);
        return job;
      },
    });
  }

  verify(runId: string, budgetUsd: number, onEvent: (event: VerifyEvent) => void, ids?: readonly string[]): VerifyJob {
    return this.#start<VerifyEvent, VerifyJob>({
      command: `verify ${runId}`,
      check: () => this.refuseRunning(runId),
      stopping: t("Stopping. Results so far are kept (press Ctrl-C again to exit immediately)."),
      onEvent,
      begin: (host, emit) =>
        startVerification(
          host,
          runId,
          budgetUsd,
          this.finished(runId),
          (event) => {
            if (event.type === "ended" && event.finding.settled) this.settled.push(event.finding);
            emit(event);
          },
          ids,
        ),
    });
  }

  /** Records a triage status (accepted/dismissed/fixed/open) on a finding and updates both DB and report files. */
  triage(runId: string, findingId: string, status: TriageStatus, note?: string): ScanReport {
    this.refuseRunning(runId);
    const { dbPath, home, redact } = this.#context;
    if (!existsSync(dbPath)) throw new UsageError(t("There is no report for run {0}.", runId));
    const updated = withStore(dbPath, (store) =>
      store.updateReport(runId, (report) => {
        let hit = false;
        const findings = report.findings.map((f) => {
          if (f.candidate.id !== findingId) return f;
          hit = true;
          const nextNote = note?.trim();
          return {
            ...f,
            triage: { status, updatedAt: new Date().toISOString(), ...(nextNote ? { note: redact(nextNote) } : {}) },
          };
        });
        if (!hit) throw new UsageError(t("Finding {0} was not found in run {1}.", findingId, runId));
        return { ...report, findings };
      }),
    );
    this.#reports.set(runId, updated);
    try {
      writeReports(join(home, runId), "report", updated);
    } catch {}
    return updated;
  }

  /** Deletes a run's DB records and saved folder (including any downloaded repository). */
  deleteRun(runId: string): boolean {
    this.refuseRunning(runId);
    const { dbPath, home } = this.#context;
    const removed = existsSync(dbPath) ? withStore(dbPath, (store) => store.deleteRun?.(runId) ?? false) : false;
    const dir = join(home, runId);
    const hadDir = existsSync(dir);
    if (hadDir) rmSync(dir, { recursive: true, force: true });
    this.#reports.delete(runId);
    return removed || hadDir;
  }

  #start<E extends { type: string }, J extends Job>({ command, stopping, onEvent, print, check, begin }: Start<E, J>): J {
    const { deps, dbPath, redact, note } = this.#context;
    if (this.#running) throw new Error(t("Another scan or verification is already running."));
    this.error = undefined;
    const emit = (event: E | Note) => {
      if (this.#closed && isNote(event)) note(oneLine(event.message)); // UI has already closed.
      // Events go to the UI, so do not leak the report's AsyncLocalStorage language into handlers.
      writingIn(undefined, () => onEvent(redact(event)));
    };
    let store: RunStore | undefined;
    let release = () => {};
    const close = () => {
      release();
      try {
        store?.close();
      } catch (error) {
        const text = t("Could not close the run record: {0}", oneLine(message(error)));
        print?.(text);
        emit({ type: "note", message: text });
      }
    };
    try {
      check?.();
      const connection = this.#connect(command);
      store = openStore(dbPath);
      let job: J;
      this.#interrupted = false;
      // First Ctrl-C requests graceful shutdown; a second forces exit 130.
      release = deps.onInterrupt(
        () => {
          if (this.#interrupted) return deps.exit(130);
          this.#interrupted = true;
          print?.(`\n${stopping}`);
          emit({ type: "note", message: stopping });
          job.stop();
        },
        { hangup: true },
      );
      const saved: JobHost["saved"] = (report, instead) => {
        if (instead) this.#unsaved.set(report.runId, { report, ...instead });
        else this.#unsaved.delete(report.runId);
      };
      const cur = this.settings();
      job = begin({ context: this.#context, store: redacted(store, redact), connection, allowInternet: cur.allowInternet, scanMode: cur.scanMode, workerEffort: cur.workerEffort, reportLanguage: displayLang(), saved }, emit);
      const finish = async () => {
        try {
          const report = await job.done;
          this.#reports.set(report.runId, report);
          return report;
        } catch (error) {
          throw this.#failed(error);
        } finally {
          close();
          this.#running = undefined;
        }
      };
      const done = finish();
      done.catch(() => {}); // Prevent unhandled rejection if the UI closed before awaiting done.
      const running = { ...job, done };
      this.#running = running;
      return running;
    } catch (error) {
      close();
      throw this.#failed(error);
    }
  }

  #connect(command: string): ReturnType<typeof connect> {
    const connection = resolveConnection(this.#context);
    const { host } = connection.destination;
    if (!this.#agreed(host)) {
      throw new UsageError(t("You have not agreed to send code to {0} yet. Run plastic {1} --plain in a terminal and answer the question first.", host, command));
    }
    return connect(this.#context.deps, connection);
  }

  #failed(error: unknown): Error {
    const safe = error instanceof Error ? error : new Error(String(error));
    safe.message = this.#context.redact(safe.message);
    this.error = safe.message;
    return safe;
  }

  /** Called after the UI closes: stops any active job, waits for cleanup, and prints any unsaved reports. */
  async finish(): Promise<void> {
    if (this.#running) {
      const { done, stop } = this.#running;
      this.#interrupted = this.#closed = true;
      this.#context.note(t("Stopping and cleaning up. Results so far are kept (press Ctrl-C to exit immediately)."));
      stop();
      await done.catch(() => {});
    }
    for (const runId of this.#unsaved.keys()) this.printReportPlace(runId);
  }

  /** Prints the report location, or falls back to printing its Markdown content if saving failed. */
  printReportPlace(runId: string) {
    const { home, say, note } = this.#context;
    const unsaved = this.#unsaved.get(runId);
    if (!unsaved) return say(t("Report: {0}", oneLine(join(home, runId, "report.md"))));
    if (unsaved.copy !== undefined) return say(t("Report: {0}", oneLine(unsaved.copy)));
    say(`${t("The report file could not be saved, so its content is shown here.")}\n`);
    say(renderMarkdown(unsaved.report));
    if (unsaved.recorded) note(t("The run record was saved. You can also view it with plastic report {0}.", runId));
  }
}

/** Wraps a RunStore so every value written to the DB has API keys redacted. */
const redacted = (store: RunStore, redact: CliContext["redact"]): RunStore => ({
  ...store,
  appendEvent: (runId, event) => store.appendEvent(runId, redact(event)),
  saveState: (runId, key, value) => store.saveState(runId, key, redact(value)),
  saveProgress: (runId, report) => store.saveProgress(runId, redact(report)),
  finishRun: (runId, report) => store.finishRun(runId, redact(report)),
  finishInterrupted: (runId, change) => store.finishInterrupted(runId, (report) => redact(change(report))),
  updateReport: (runId, change) => store.updateReport(runId, (report) => redact(change(report))),
});
