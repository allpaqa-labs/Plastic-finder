// Periodic progress report persistence and cleanup of runs left unfinished when a process exited.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Finding, RunStore, ScanEvent, ScanReport } from "../contracts.ts";
import { rt, toLang, writingIn } from "../i18n/index.ts";
import type { RunSummary } from "../ui/results.ts";
import { type CliContext, writeReports } from "./context.ts";

// ───── Progress saving ─────

/** Coalesce updates because serializing large reports can be slow. */
const CHANGED_MS = 1_000;
const COST_MS = 10_000;

/** Saves progress reports at throttled intervals; failures never abort the scan. */
export function progressSaver(save: () => void) {
  let timer: NodeJS.Timeout | undefined;
  let due = Infinity;
  let closed = false;
  const now = () => {
    if (closed) return;
    clearTimeout(timer);
    due = Infinity;
    try {
      save();
    } catch {
      // A later save will catch up; final persistence failures are reported explicitly.
    }
  };
  const within = (ms: number) => {
    const at = Date.now() + ms;
    if (closed || due <= at) return;
    clearTimeout(timer);
    due = at;
    // Unref so a pending save timer never keeps the process alive on exit.
    timer = setTimeout(now, ms).unref();
  };
  return {
    now,
    see({ type }: ScanEvent) {
      if (type === "cost") within(COST_MS);
      else if (type !== "note" && type !== "activity" && type !== "agent_started" && type !== "agent_ended") within(CHANGED_MS);
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

// ───── Process liveness check ─────

/** Process owning a run. PIDs can be recycled, so start time is paired with the PID. */
interface ProcessMark {
  pid: number;
  startedAt?: string | undefined;
}

const PROCESS = "process";

function startTime(pid: number): string | undefined {
  // Force UTC and C locale so start times match across terminals with different timezones or locales.
  const env = { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" };
  const { status, stdout } = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { env, encoding: "utf8", timeout: 2_000 });
  return status === 0 ? stdout.trim() || undefined : undefined;
}

let self: ProcessMark | undefined;

/** Records this process as the owner of the given run. */
export function markProcess(store: RunStore, runId: string) {
  store.saveState(runId, PROCESS, (self ??= { pid: process.pid, startedAt: startTime(process.pid) }));
}

function isAlive({ pid, startedAt }: ProcessMark): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
  }
  // If start time cannot be checked, assume alive to avoid falsely finalizing a running scan. Allow slight rounding differences.
  const now = startedAt === undefined ? undefined : startTime(pid);
  return now === undefined || !(Math.abs(Date.parse(now) - Date.parse(startedAt!)) > 2_000);
}

/** Returns current state of a run with no recorded finish time (undefined for legacy records). `own` is the runId active in this process. */
export function stateOf(store: RunStore, runId: string, own: string | undefined): RunSummary["state"] {
  const mark = store.loadState<ProcessMark>(runId, PROCESS);
  if (!Number.isSafeInteger(mark?.pid) || mark!.pid <= 0) return undefined;
  return (mark!.pid === process.pid ? runId === own : isAlive(mark!)) ? "running" : "interrupted";
}

// ───── Interrupted run cleanup ─────

/** Finalizes an interrupted run using its last saved progress report. */
export function settleInterrupted(store: RunStore, { home, redact }: CliContext, runId: string) {
  store.finishInterrupted(runId, (partial) => {
    // If report.json exists, the process likely wrote reports before failing to finish the DB record, so it is fresher.
    const last = writtenReport(home, runId);
    if (last) return redact(last);
    const report = redact(writingIn(toLang(partial.language), () => interrupted(partial, store.loadState<Finding[]>(runId, "findings") ?? [])));
    try {
      writeReports(join(home, runId), "report", report);
    } catch {
      // Content remains readable from the DB even if writing report files fails.
    }
    return report;
  });
}

function writtenReport(home: string, runId: string): ScanReport | undefined {
  try {
    const report = JSON.parse(readFileSync(join(home, runId, "report.json"), "utf8")) as ScanReport;
    return report.runId === runId ? report : undefined;
  } catch {
    return undefined;
  }
}

/** `settled` holds concluded findings persisted immediately, so it may be newer than the partial report. */
function interrupted(partial: ScanReport, settled: readonly Finding[]): ScanReport {
  const known = new Map(settled.map((f) => [f.candidate.id, f]));
  const reason = rt("The scan ended early. Interrupted: the process stopped before the scan finished. This report holds the results saved until then.");
  const [now, early] = [rt("Still being verified."), rt("Verification ended early.")];
  return {
    ...partial,
    complete: false,
    summarized: false,
    interrupted: true,
    summary: [reason, partial.summary].filter(Boolean).join("\n\n"),
    units: partial.units.map((u) => {
      if (u.status === "running") return { ...u, status: "incomplete", note: rt("The agent could not finish (interrupted): the scan stopped before it reported.") };
      return u.status === "pending" && !u.note ? { ...u, note: rt("The scan ended before this unit was started.") } : u;
    }),
    findings: partial.findings.map((f) => {
      const { verdict } = f;
      return known.get(f.candidate.id) ?? { ...f, verdict: { ...verdict, reason: verdict.reason.startsWith(now) ? early + verdict.reason.slice(now.length) : verdict.reason } };
    }),
  };
}
