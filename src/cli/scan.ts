// plastic scan and interactive scans launched from the UI.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { ProjectSandbox, ScanEvent, ScanJob, ScanMode, ScanOrigin, ScanReport } from "../contracts.ts";
import { Gate } from "../engine/gate.ts";
import { rt, t, writingIn } from "../i18n/index.ts";
import { oneLine } from "../report/text.ts";
import { parseWorkerEffort } from "../model/intensity.ts";
import type { LiveScan } from "../scan.ts";
import type { Opening } from "../ui/index.ts";
import { consent, describeConnection } from "./connection.ts";
import { type CliContext, isFolder, message, parseLimits, UsageError, writeReports } from "./context.ts";
import { readyConnection } from "./credentials.ts";
import { parseRepository, removeStaleDownloads } from "./github.ts";
import type { JobHost, Jobs } from "./jobs.ts";
import { markProcess, progressSaver } from "./progress.ts";

/** Output sink used in plain (non-TUI) mode. */
export interface ScanOutput {
  progress: (text: string) => void;
  /** Report is ready but not yet saved to disk or DB. */
  finished: (report: ScanReport) => void;
  /** Save completed; VMs are still being cleaned up. */
  saved: (runId: string) => void;
}

/** Target could not be opened and the scan could not start. Reason has been reported and partial state saved. */
class OpenError extends Error {}

/** Validates target and save locations; returns the absolute path for folders or a normalized URL for GitHub repos. */
export function checkTarget({ deps, home, options }: CliContext, dir: string): string {
  const target = resolve(deps.cwd, dir);
  if (!isFolder(target)) {
    const repository = parseRepository(dir);
    if (repository) return repository.url;
    throw new UsageError(rt("Target folder not found: {0}", oneLine(target)));
  }
  for (const place of [home, outFolder(deps.cwd, options.out)]) {
    if (place !== undefined && isInside(place, target)) {
      throw new UsageError(
        `${rt("The save location is inside the target folder: {0}", oneLine(place))}\n${rt("Nothing is written to the target. Point --out or PLASTIC_HOME outside the target.")}`,
      );
    }
  }
  return target;
}

/** Resolves user input from the start screen (typed or dragged into the terminal) into a scan target. */
export function resolveTarget(context: CliContext, text: string): string {
  if (text.trim() === "") throw new UsageError(rt("Enter a folder or a GitHub URL to scan."));
  const { cwd, env } = context.deps;
  const home = (path: string) => path.replace(/^~(?=\/|$)/, () => env.HOME || homedir());
  // Try the literal input first in case the path actually contains quotes or backslashes.
  const typed = text.replace(/^\s+|(?<!\\)\s+$/g, "");
  const names = [text, home(typed), home(unquote(typed))];
  return checkTarget(context, names.find((name) => isFolder(resolve(cwd, name))) ?? names[2]!);
}

/** Returns subdirectory names matching the folder path currently being typed. */
export function completeTargetMatches(context: CliContext, text: string): string[] {
  const raw = text.trimStart();
  if (!raw) return [];
  const { cwd, env } = context.deps;
  const slash = raw.lastIndexOf("/");
  const head = slash >= 0 ? raw.slice(0, slash + 1) : "";
  const prefix = slash >= 0 ? raw.slice(slash + 1) : raw;
  const expanded = (head || ".").replace(/^~(?=\/|$)/, () => env.HOME || homedir());
  const dir = resolve(cwd, expanded);
  try {
    return readdirSync(dir, { withFileTypes: true })
      .map((e) => e.name)
      .filter((name) => name.startsWith(prefix) && (prefix.startsWith(".") || !name.startsWith(".")) && isFolder(join(dir, name)))
      .sort();
  } catch {
    return [];
  }
}

/** Tab-completes a folder path on the start screen; returns undefined if there are no matches. */
export function completeTarget(context: CliContext, text: string): string | undefined {
  const raw = text.trimStart();
  if (!raw) return undefined;
  const slash = raw.lastIndexOf("/");
  const head = slash >= 0 ? raw.slice(0, slash + 1) : "";
  const prefix = slash >= 0 ? raw.slice(slash + 1) : raw;
  const entries = completeTargetMatches(context, text);
  if (!entries.length) return undefined;
  if (entries.length === 1) return `${head}${entries[0]}/`;
  let common = entries[0]!;
  for (const name of entries.slice(1)) {
    let i = 0;
    while (i < common.length && i < name.length && common[i] === name[i]) i++;
    common = common.slice(0, i);
  }
  return common.length > prefix.length ? `${head}${common}` : undefined;
}

/** Strips shell quotes and backslash escapes. */
const unquote = (text: string) =>
  text.replace(/\\(.)|'([^']*)'|"((?:\\.|[^"\\])*)"/gs, (_, escaped?: string, single?: string, double?: string) =>
    escaped ?? single ?? double!.replace(/\\(["\\$`])/g, "$1"),
  );

const outFolder = (cwd: string, out: string | undefined) => (out === undefined ? undefined : resolve(cwd, out));

/** Creates a run record and runs the scan in the background, saving progress regardless of outcome. `place` is a validated folder or URL. */
export const startScan = (host: JobHost, ...rest: ScanStart): ScanJob => writingIn(host.reportLanguage, () => start(host, ...rest));
type ScanStart = [place: string, budgetUsd: number, onEvent: (event: ScanEvent) => void, output?: ScanOutput, mode?: ScanMode];

/** Resumes a stopped or interrupted scan under the same runId using its prior report. */
export const startResume = (
  host: JobHost,
  runId: string,
  budgetUsd: number,
  known: ScanReport | undefined,
  onEvent: (event: ScanEvent) => void,
  output?: ScanOutput,
): ScanJob =>
  writingIn(host.reportLanguage, () => {
    const prior = known ?? host.store.loadReport(runId);
    if (!prior) throw new UsageError(t("There is no report for run {0}.", runId));
    if (prior.complete) throw new UsageError(t("Run {0} is already complete.", runId));
    if (!isFolder(prior.target)) throw new UsageError(rt("Target folder not found: {0}", oneLine(prior.target)));
    return start(host, prior.target, budgetUsd, onEvent, output, undefined, { runId, prior });
  });

function start(
  host: JobHost,
  place: string,
  budgetUsd: number,
  onEvent: (event: ScanEvent) => void,
  output?: ScanOutput,
  mode?: ScanMode,
  resuming?: { runId: string; prior: ScanReport },
): ScanJob {
  const { context, store, connection, reportLanguage: language } = host;
  const { deps, home, options, redact } = context;
  if (budgetUsd !== Infinity && (!(budgetUsd > 0) || !Number.isFinite(budgetUsd))) throw new UsageError(rt("The budget must be a positive number."));
  const { maxParallel, maxTurns } = parseLimits(options);
  const startedAt = resuming?.prior.startedAt ?? new Date().toISOString();
  const runId = resuming?.runId ?? `${startedAt.slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;
  // Keep downloaded source with the run so later verification or resume can use it.
  const repository = resuming || isFolder(place) ? undefined : parseRepository(place);
  const target = resuming ? resuming.prior.target : repository ? join(home, runId, "source", repository.name) : place;
  let origin: ScanOrigin | undefined = resuming?.prior.origin;
  const controller = new AbortController();
  const { signal } = controller;
  let project: ProjectSandbox | undefined;
  let live: LiveScan | undefined;
  const emit = (event: ScanEvent) => {
    progress.see(event);
    onEvent(event);
  };
  const gate = new Gate(() => emit({ type: "held" }));
  const tell = (text: string) => {
    output?.progress(text);
    onEvent({ type: "note", message: text });
  };
  // Persist partial reports during the scan so results survive abrupt termination.
  const progress = progressSaver(() =>
    writingIn(language, () => {
      const about = origin?.missing ? noteOn(origin.missing) : repository && !origin ? rt("Repository: {0}", repository.url) : "";
      store.saveProgress(runId, { ...(live?.snapshot() ?? empty()), summary: live ? "" : (resuming?.prior.summary ?? about), ...(origin && { origin }) });
    }),
  );
  const finiteLimit = Number.isFinite(budgetUsd) ? budgetUsd : null;
  if (resuming) {
    store.reopenRun?.(runId, finiteLimit === null ? null : resuming.prior.cost.spentUsd + finiteLimit);
  } else {
    store.createRun({ id: runId, target, startedAt, limitUsd: finiteLimit });
  }
  try {
    markProcess(store, runId);
  } catch {
    // Scan can still continue; it only loses interrupted-run detection if marking fails.
  }
  progress.now();
  return {
    runId,
    stop() {
      controller.abort(new Error(writingIn(language, () => rt("Interrupted by the user"))));
      progress.now();
    },
    pause: () => gate.close(),
    resume(extraUsd) {
      gate.open();
      live?.resume(extraUsd);
    },
    finish: () => live?.finish(),
    // Called from the UI, so re-apply the report's language.
    snapshot: () => live && writingIn(language, () => redact({ ...live!.snapshot(), ...(origin && { origin }) })),
    done: run(),
  };

  /** Empty report placeholder; when resuming, preserves prior results as-is. */
  function empty(): ScanReport {
    if (resuming) return { ...structuredClone(resuming.prior), finishedAt: new Date().toISOString() };
    return {
      runId,
      target,
      startedAt,
      finishedAt: new Date().toISOString(),
      complete: false,
      summary: "",
      overview: "",
      plan: null,
      units: [],
      findings: [],
      coverage: [],
      excluded: project?.excluded ?? [],
      setup: project?.setup ?? { languages: [], ready: false, notes: [] },
      cost: { limitUsd: live?.snapshot().cost.limitUsd ?? finiteLimit, spentUsd: connection.spent() },
      models: [...connection.models],
      summarized: false,
      language,
    };
  }

  async function run(): Promise<ScanReport> {
    let report: ScanReport;
    let failure: string | undefined;
    try {
      try {
        const parts = await deps.loadScanParts();
        if (connection.model.ping) {
          tell(t("Checking connection to the model"));
          await connection.model.ping(signal);
        }
        if (repository) {
          await removeStaleDownloads(home);
          origin = await parts.downloadRepository(repository, target, { signal, onProgress: (text) => tell(oneLine(text)) });
          progress.now();
          if (origin.missing) tell(oneLine(notDownloaded(origin.missing)));
        }
        project = await parts.openProject(target, {
          signal,
          allowInternet: host.allowInternet,
          backgroundNative: true,
          onProgress: (text) => tell(oneLine(text)),
        });
        signal.throwIfAborted();
        report = await parts.runScan(
          {
            project,
            model: connection.model,
            ...(connection.roleModels && { roleModels: connection.roleModels }),
            judge: parts.judge,
            collectProfile: parts.collectProfile,
            store,
          },
          {
            runId, target, budgetUsd, maxParallel, ...(maxTurns !== undefined && { maxTurns }), signal, onEvent: emit, gate,
            ...(resuming
              ? { resumeFrom: resuming.prior, ...(parseWorkerEffort(options.effort) && { workerEffort: parseWorkerEffort(options.effort) }) }
              : { mode: mode ?? host.scanMode, workerEffort: host.workerEffort }),
            pausable: !output, // Plain mode has no interactive prompt to answer budget pauses.
            onProgress: (text) => output?.progress(oneLine(text)),
            onReady: (scan) => (live = scan),
          },
        );
      } catch (error) {
        const reason = signal.aborted ? rt("Interrupted by the user.") : rt("Stopped by an error: {0}", redact(oneLine(message(error), 1000)));
        tell(reason);
        if (!project && !signal.aborted) failure = redact(message(error));
        // Preserve partial results even if an error stops the scan mid-way.
        report = { ...(live?.snapshot() ?? empty()), complete: false, summary: `${reason}\n${rt("The scan did not finish.")}${repository && !origin ? `\n${rt("Repository: {0}", repository.url)}` : ""}` };
      }
      progress.close();
      report = redact({ ...report, ...(origin && { origin }) });
      if (origin?.missing) report.summary += `\n\n${noteOn(origin.missing)}`;
      // Output results before saving so confirmed bugs are not lost if persistence fails.
      output?.finished(report);
      save(report);
      output?.saved(runId);
      if (failure !== undefined) throw new OpenError(failure);
      return report;
    } finally {
      progress.close();
      try {
        await project?.close();
      } catch (error) {
        tell(t("Failed to clean up the VMs: {0}", oneLine(message(error))));
      }
    }
  }

  /** Treats save failures as warnings so the exit code still reflects scan results. */
  function save(report: ScanReport) {
    const attempt = (what: string, write: () => void) => {
      try {
        write();
        return true;
      } catch (error) {
        tell(t("Warning: could not save the {0}: {1}", what, oneLine(message(error))));
        return false;
      }
    };
    const written = attempt(t("report"), () => writeReports(join(home, runId), "report", report));
    // --out targets a user directory, so include runId to avoid overwriting other reports.
    const out = outFolder(deps.cwd, options.out);
    const name = `plastic-${runId}`;
    const copied = out !== undefined && attempt(t("report copy for --out"), () => writeReports(out, name, report));
    const recorded = attempt(t("run record"), () => store.finishRun(runId, report));
    host.saved(report, written ? undefined : { copy: copied ? join(out, `${name}.md`) : undefined, recorded });
  }
}

const notDownloaded = (what: string) => rt("Not downloaded, so not scanned: {0}.", what);
const noteOn = (what: string) => rt("Note: {0}", notDownloaded(what));

/** `open` opens the TUI; omit it for plain (non-TUI) mode. */
export async function scanCommand(context: CliContext, jobs: Jobs, dir: string, open: ((opening: Opening) => Promise<void>) | undefined): Promise<number> {
  const { deps, options, home, say, note } = context;
  const { budgetUsd } = parseLimits(options);
  const target = checkTarget(context, dir);
  if (!parseRepository(target)) context.scanTarget = target;
  const connection = await readyConnection(context, open);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!(await consent(context, connection.destination))) return 2;
  jobs.allow(connection.destination.host);
  await deps.loadScanParts(); // Fail before creating a run record if scan modules cannot be loaded.

  if (open) {
    await open({ scan: { target, budgetUsd } });
    const report = jobs.scans[0] === undefined ? undefined : jobs.finished(jobs.scans[0]);
    if (report) return exitCode(report);
    note(t("Error: {0}", oneLine(jobs.error ?? t("The scan did not start."), 1000)));
    return 2;
  }

  for (const line of describeConnection(connection)) note(line);
  const job = jobs.scan(target, budgetUsd, () => {}, {
    progress: note,
    finished(report) {
      const confirmed = report.findings.filter((f) => f.verdict.status === "confirmed");
      say(t(report.complete ? "Confirmed bugs: {0}" : "Confirmed bugs: {0} (scan incomplete)", confirmed.length));
      for (const f of confirmed.slice(0, 20)) {
        const c = f.candidate;
        say(`  - [${oneLine(c.severity)}] ${oneLine(c.title, 200)} (${oneLine(c.file, 200)}:${Number(c.startLine)})`);
      }
      if (confirmed.length === 0) say(t("0 confirmed bugs does not mean there are no bugs."));
      say(t("Cost: {0}", `$${Number(report.cost.spentUsd).toFixed(4)}`));
    },
    saved: (runId) => jobs.printReportPlace(runId),
  });
  note(t("Run ID: {0}", job.runId));
  try {
    return exitCode(await job.done);
  } catch (error) {
    if (error instanceof OpenError) return 2;
    throw error;
  }
}

/** Resumes a stopped or interrupted scan from the CLI (plastic resume [run-id]). */
export async function resumeCommand(
  context: CliContext,
  jobs: Jobs,
  command: { runId: string | undefined; open: ((opening: Opening) => Promise<void>) | undefined; runIds: () => string[]; load: (runId: string) => ScanReport | undefined },
): Promise<number> {
  const { deps, options, home, say, note } = context;
  const { budgetUsd } = parseLimits(options);
  let runId = command.runId;
  if (runId === undefined) {
    const ids = command.runIds();
    if (ids.length === 0) throw new UsageError(t("There are no runs with a report yet."));
    runId = ids.find((id) => {
      const rep = command.load(id);
      return rep && !rep.complete;
    });
    if (runId === undefined) throw new UsageError(t("There are no incomplete runs to resume."));
  }
  jobs.refuseRunning(runId);
  const prior = command.load(runId);
  if (!prior) throw new UsageError(t("There is no report for run {0}.", runId));
  if (prior.complete) throw new UsageError(t("Run {0} is already complete.", runId));
  if (!isFolder(prior.target)) throw new UsageError(rt("Target folder not found: {0}", oneLine(prior.target)));

  const connection = await readyConnection(context, command.open);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!(await consent(context, connection.destination))) return 2;
  jobs.allow(connection.destination.host);
  await deps.loadScanParts();

  if (command.open) {
    await command.open({ runId, resume: { budgetUsd } });
    const report = jobs.finished(runId);
    if (report) return exitCode(report);
    note(t("Error: {0}", oneLine(jobs.error ?? t("The scan did not start."), 1000)));
    return 2;
  }

  for (const line of describeConnection(connection)) note(line);
  const job = jobs.resume(runId, budgetUsd, () => {}, {
    progress: note,
    finished(report) {
      const confirmed = report.findings.filter((f) => f.verdict.status === "confirmed");
      say(t(report.complete ? "Confirmed bugs: {0}" : "Confirmed bugs: {0} (scan incomplete)", confirmed.length));
      for (const f of confirmed.slice(0, 20)) {
        const c = f.candidate;
        say(`  - [${oneLine(c.severity)}] ${oneLine(c.title, 200)} (${oneLine(c.file, 200)}:${Number(c.startLine)})`);
      }
      if (confirmed.length === 0) say(t("0 confirmed bugs does not mean there are no bugs."));
      say(t("Cost: {0}", `$${Number(report.cost.spentUsd).toFixed(4)}`));
    },
    saved: (id) => jobs.printReportPlace(id),
  });
  note(t("Run ID: {0}", job.runId));
  try {
    return exitCode(await job.done);
  } catch (error) {
    if (error instanceof OpenError) return 2;
    throw error;
  }
}

function exitCode(report: ScanReport): number {
  if (report.findings.some((f) => f.verdict.status === "confirmed")) return 1;
  return report.complete ? 0 : 3;
}

/** Resolves symlinks (including for non-existent paths) to check whether `path` lies inside `parent`. */
function isInside(path: string, parent: string): boolean {
  const real = (p: string): string => (existsSync(p) ? realpathSync.native(p) : join(real(dirname(p)), basename(p)));
  const rel = relative(real(parent), real(path));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && resolve(rel) !== rel;
}
