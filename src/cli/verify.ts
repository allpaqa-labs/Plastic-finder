// plastic verify and verifications launched from the results UI.
import { join } from "node:path";
import type { Finding, ScanReport, VerifyEvent, VerifyJob } from "../contracts.ts";
import { many, maybe, rt, t, writingIn } from "../i18n/index.ts";
import { oneLine } from "../report/text.ts";
import type { Opening } from "../ui/index.ts";
import { parseWorkerEffort } from "../model/intensity.ts";
import { startVerify } from "../verify-run.ts";
import { consent, describeConnection } from "./connection.ts";
import { type CliContext, isFinished, isFolder, message, parseLimits, UsageError, writeReports } from "./context.ts";
import { readyConnection } from "./credentials.ts";
import type { JobHost, Jobs } from "./jobs.ts";
import type { ScanParts } from "./run.ts";

/** Starts verification and rewrites report files on completion. `known` is an in-memory report from a scan finished in this process. */
export const startVerification = (host: JobHost, ...rest: VerifyStart): VerifyJob => writingIn(host.reportLanguage, () => start(host, ...rest));
type VerifyStart = [runId: string, budgetUsd: number, known: ScanReport | undefined, onEvent: (event: VerifyEvent) => void, ids?: readonly string[]];

function start({ context, store, connection, allowInternet, saved }: JobHost, ...[runId, budgetUsd, known, onEvent, ids]: VerifyStart): VerifyJob {
  const { deps, options, home, redact } = context;
  const { maxParallel, maxTurns } = parseLimits(options);
  // Retry persisting the finished scan if needed; abort before starting if results cannot be recorded.
  if (known && !isFinished(store, runId)) store.finishRun(runId, known);
  const target = store.loadReport(runId)?.target;
  if (target !== undefined && !isFolder(target)) throw new UsageError(rt("Target folder not found: {0}", oneLine(target)));
  let parts: ScanParts;
  const job = startVerify(
    {
      model: connection.model,
      store,
      openProject: async (dir, opts) => {
        if (connection.model.ping) {
          opts.onProgress?.(t("Checking connection to the model"));
          await connection.model.ping(opts.signal);
        }
        return (parts = await deps.loadScanParts()).openProject(dir, { ...opts, allowInternet });
      },
      judge: (...args) => parts.judge(...args),
    },
    { runId, budgetUsd, maxParallel, ...(maxTurns !== undefined && { maxTurns }), ids, onEvent, ...(parseWorkerEffort(options.effort) && { workerEffort: parseWorkerEffort(options.effort) }) },
  );
  const finish = async () => {
    const report = redact(await job.done);
    try {
      writeReports(join(home, runId), "report", report);
      saved(report);
    } catch (error) {
      saved(report, { recorded: false });
      onEvent({ type: "note", message: t("Warning: could not save the {0}: {1}", t("report"), oneLine(message(error))) });
    }
    return report;
  };
  return { stop: () => job.stop(), done: finish() };
}

export interface VerifyCommand {
  runId: string | undefined;
  /** Opens the TUI; omitted in plain (non-TUI) mode. */
  open: ((opening: Opening) => Promise<void>) | undefined;
  /** IDs of runs with reports, newest first. */
  runIds: () => string[];
  load: (runId: string) => ScanReport | undefined;
}

export async function verifyCommand(context: CliContext, jobs: Jobs, command: VerifyCommand): Promise<number> {
  const { options, say, note } = context;
  const { budgetUsd } = parseLimits(options);
  let runId = command.runId;
  if (runId === undefined) {
    const ids = command.runIds();
    if (ids.length === 0) throw new UsageError(t("There are no runs with a report yet."));
    runId = ids.find((id) => jobs.remaining(id).length > 0);
    if (runId === undefined) {
      say(t("There are no candidates left to verify."));
      return 0;
    }
  }
  jobs.refuseRunning(runId);
  const report = command.load(runId);
  if (!report) throw new UsageError(t("There is no report for run {0}.", runId));
  const remainingIds = jobs.remaining(runId);
  let targetIds: string[] | undefined;
  if (options.id !== undefined || options.severity !== undefined) {
    const requested = options.id?.split(",").map((s) => s.trim()).filter(Boolean);
    if (requested && requested.length === 0) throw new UsageError("--id must be a comma-separated list of candidate IDs.");
    const severities = options.severity?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    const validSev = new Set(["critical", "high", "medium", "low"]);
    if (severities && (severities.length === 0 || severities.some((s) => !validSev.has(s)))) {
      throw new UsageError(t("--severity must be a comma-separated list of critical, high, medium, low."));
    }
    const byId = new Map(report.findings.map((f) => [f.candidate.id, f]));
    targetIds = remainingIds.filter((id) => {
      if (requested && !requested.includes(id)) return false;
      if (severities && !severities.includes(byId.get(id)?.candidate.severity ?? "")) return false;
      return true;
    });
    if (targetIds.length === 0) {
      say(t("There are no matching unverified candidates in run {0}.", runId));
      return 0;
    }
  }
  const waiting = targetIds ? targetIds.length : remainingIds.length;
  if (waiting === 0) {
    say(t("There are no candidates left to verify in run {0}.", runId));
    return 0;
  }
  if (!isFolder(report.target)) throw new UsageError(rt("Target folder not found: {0}", oneLine(report.target)));
  const connection = await readyConnection(context, command.open);
  if (!(await consent(context, connection.destination))) return 2;
  jobs.allow(connection.destination.host);

  if (command.open) {
    await command.open({ runId, verify: { budgetUsd, ...(targetIds && { ids: targetIds }) } });
    const code = exitCode(jobs, runId);
    if (code === 2) note(t("Error: {0}", oneLine(jobs.error, 1000)));
    return code;
  }

  note(t("Run ID: {0}", runId));
  note(t("Target: {0}", oneLine(report.target)));
  note(
    Number.isFinite(budgetUsd)
      ? t("{0} to verify (limit {1})", many(waiting, "candidate"), `$${budgetUsd.toFixed(2)}`)
      : t("{0} to verify", many(waiting, "candidate")),
  );
  for (const line of describeConnection(connection)) note(line);
  const candidates = new Map(report.findings.map((f) => [f.candidate.id, f.candidate]));
  const place = ({ candidate: c }: Pick<Finding, "candidate">) => `[${oneLine(c.severity)}] ${oneLine(c.title, 200)} (${oneLine(c.file, 200)}:${Number(c.startLine)})`;
  let spentUsd = 0;
  await jobs.verify(runId, budgetUsd, (event) => {
    if (event.type === "note") note(oneLine(event.message));
    if (event.type === "cost") spentUsd = event.spentUsd;
    if (event.type === "started") note(t("Verifying {0}: {1}", event.id, place({ candidate: candidates.get(event.id)! })));
    if (event.type === "ended") {
      const { verdict, settled, openReason } = event.finding;
      note(settled ? t(verdict.status === "open" ? "Verdict for {0}: open" : "Verdict for {0}: {1}", event.id, maybe(verdict.status)) : t(openReason === "could_not_run" ? "Could not be run here for {0}: {1}" : "No conclusion for {0}: {1}", event.id, oneLine(verdict.reason, 300)));
    }
  }, targetIds).done;

  const pick = (status: string) => jobs.settled.filter((f) => f.verdict.status === status);
  const left = jobs.remaining(runId).length;
  say(t("Newly confirmed: {0}", pick("confirmed").length));
  for (const f of pick("confirmed")) say(`  - ${place(f)}`);
  say(t("Ruled out: {0}", pick("ruled_out").length));
  say(t("Undecided: {0}", pick("open").length));
  say(t("Remaining: {0}", left));
  say(t("Cost: {0}", `$${spentUsd.toFixed(4)}`));
  jobs.printReportPlace(runId);
  if (left > 0) say(t("To continue with the remaining candidates, run: plastic verify {0}", runId));
  return exitCode(jobs, runId);
}

function exitCode(jobs: Jobs, runId: string): number {
  if (jobs.settled.some((f) => f.verdict.status === "confirmed")) return 1;
  if (jobs.error !== undefined) return 2;
  return jobs.remaining(runId).length > 0 ? 3 : 0;
}
