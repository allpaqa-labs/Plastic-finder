// plastic runs and plastic rm commands.
import type { ScanReport } from "../contracts.ts";
import { t } from "../i18n/index.ts";
import { oneLine } from "../report/text.ts";
import type { Opening } from "../ui/index.ts";
import { rowOf, tally } from "../ui/run.ts";
import { type CliContext, UsageError } from "./context.ts";
import type { Jobs } from "./jobs.ts";

export const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;

function runStatusOf(
  r: { finishedAt: string | null; state?: "running" | "interrupted" | undefined },
  report: ScanReport | undefined,
): "completed" | "incomplete" | "interrupted" | "running" | "unfinished" {
  if (r.state === "running") return "running";
  if (r.state === "interrupted" || report?.interrupted) return "interrupted";
  if (r.finishedAt === null) return "unfinished";
  if (!report) return "completed";
  return report.complete ? "completed" : "incomplete";
}

export async function runsCommand(
  context: CliContext,
  jobs: Jobs,
  loadReport: (id: string) => ScanReport | undefined,
  format: string | undefined,
  open: ((opening?: Opening) => Promise<void>) | undefined,
): Promise<number> {
  const { deps, redact, say } = context;
  const resolved = format ?? "plain";
  if (resolved !== "plain" && resolved !== "json") throw new UsageError(t("--format for runs must be plain or json."));
  const runs = jobs.runs();
  if (open && runs.length > 0 && format === undefined) {
    await open();
    return 0;
  }
  if (resolved === "json") {
    const rows = runs.map((r) => {
      const rep = loadReport(r.id);
      const count = rep ? tally(rep.findings.map(rowOf)) : undefined;
      const spentUsd = rep ? Number(rep.cost.spentUsd) + (rep.verifications ?? []).reduce((n, v) => n + Number(v.spentUsd), 0) : undefined;
      return {
        id: r.id,
        target: r.target,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        status: runStatusOf(r, rep),
        ...(count && { confirmed: count.confirmed, unverified: count.open, undecided: count.undecided, ruledOut: count.ruled_out }),
        ...(spentUsd !== undefined && { spentUsd, limitUsd: rep!.cost.limitUsd }),
      };
    });
    deps.stdout.write(redact(`${JSON.stringify(rows, null, 2)}\n`));
    return 0;
  }
  if (runs.length === 0) say(t("No runs."));
  for (const r of runs) {
    const rep = loadReport(r.id);
    const status = runStatusOf(r, rep);
    const stats = rep
      ? (() => {
          const count = tally(rep.findings.map(rowOf));
          const spent = Number(rep.cost.spentUsd) + (rep.verifications ?? []).reduce((n, v) => n + Number(v.spentUsd), 0);
          return `  ${t("{0} confirmed", count.confirmed)}  ${t("{0} unverified", count.open)}  $${spent.toFixed(2)}`;
        })()
      : "";
    say(`${oneLine(r.id)}  ${oneLine(r.startedAt)}  ${t(status)}${stats}  ${oneLine(r.target)}`);
  }
  return 0;
}

export function rmCommand(context: CliContext, jobs: Jobs, runId: string | undefined, extra: readonly string[]): number {
  if (runId === undefined || extra.length > 0) throw new UsageError(t("Specify a run ID to delete: plastic rm <run-id>"));
  if (!RUN_ID.test(runId)) throw new UsageError(t("Invalid run ID format. Check it with plastic runs."));
  if (!jobs.deleteRun(runId)) throw new UsageError(t("Run {0} was not found.", runId));
  context.say(t("Deleted run {0}.", runId));
  return 0;
}
