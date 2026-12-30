// Builds the ResultsSource adapter connecting the CLI to the TUI.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ScanReport } from "../contracts.ts";
import type { ResultsSource } from "../ui/index.ts";
import { connectionName } from "./connection.ts";
import type { CliContext } from "./context.ts";
import { availableModels, providerSettings, selectModel } from "./credentials.ts";
import type { Jobs } from "./jobs.ts";
import { completeTarget, completeTargetMatches, resolveTarget } from "./scan.ts";

export function createResultsSource(
  context: CliContext,
  jobs: Jobs,
  loadReport: (id: string) => ScanReport | undefined,
): { source: ResultsSource; provider: ReturnType<typeof providerSettings> } {
  const { deps, home } = context;
  const provider = providerSettings(context);
  const source: ResultsSource = {
    runs: () => jobs.runs(),
    load: loadReport,
    reportPath: (id) => {
      // Older runs created before HTML reports existed only have report.md.
      const html = join(home, id, "report.html");
      return existsSync(html) ? html : join(home, id, "report.md");
    },
    unverified: (id) => jobs.remaining(id),
    verify: (id, budgetUsd, onEvent, ids) => jobs.verify(id, budgetUsd, onEvent, ids),
    scan: (target, budgetUsd, onEvent, mode) => jobs.scan(target, budgetUsd, onEvent, undefined, mode),
    resume: (id, budgetUsd, onEvent) => jobs.resume(id, budgetUsd, onEvent),
    triage: (runId, findingId, status, noteText) => jobs.triage(runId, findingId, status, noteText),
    deleteRun: (runId) => jobs.deleteRun(runId),
    folder: deps.cwd,
    get connection() {
      return connectionName(context);
    },
    resolveFolder: (text) => resolveTarget(context, text),
    completeFolder: (text) => completeTarget(context, text),
    completeFolderMatches: (text) => completeTargetMatches(context, text),
    copy: (text) => {
      if (process.platform === "darwin") spawnSync("pbcopy", { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 1000 });
    },
    consent: () => jobs.consent(),
    agree: (host) => jobs.agree(host),
    settings: () => jobs.settings(),
    setSettings: (next) => jobs.updateSettings(next),
    provider,
    models: () => availableModels(context),
    selectModel: (modelId) => selectModel(context, modelId),
  };
  return { source, provider };
}
