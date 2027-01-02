import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseScanMode } from "../agents/mode.ts";
import { parseWorkerEffort } from "../model/intensity.ts";
import type { CollectProfile, JudgeRepro, OpenProject } from "../contracts.ts";
import { displayLang, t } from "../i18n/index.ts";
import type { Prices, ProviderKind } from "../model/ai-sdk.ts";
import type { ModelClient } from "../model/types.ts";
import { renderHtml } from "../report/html.ts";
import { renderJson, renderMarkdown, renderSarif } from "../report/index.ts";
import { oneLine } from "../report/text.ts";
import type { runScan } from "../scan.ts";
import type { Opening, ResultsSource } from "../ui/index.ts";
import { type CliContext, isFinished, parseLimits, UsageError, withStore } from "./context.ts";
import { Credentials } from "./credentials.ts";
import type { downloadRepository } from "./github.ts";
import { HELP } from "./help.ts";
import { Jobs } from "./jobs.ts";
import { rmCommand, RUN_ID, runsCommand } from "./runs.ts";
import { resumeCommand, scanCommand } from "./scan.ts";
import { createResultsSource } from "./source.ts";
import { verifyCommand } from "./verify.ts";

export type RunScan = typeof runScan;

export interface ScanParts {
  openProject: OpenProject;
  judge: JudgeRepro;
  collectProfile: CollectProfile;
  runScan: RunScan;
  downloadRepository: typeof downloadRepository;
}

export interface CliDeps {
  env: Record<string, string | undefined>;
  cwd: string;
  projectRoot: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream;
  createModel: (options: { provider?: ProviderKind; apiKey: string; model?: string; baseUrl?: string; prices?: Prices; contextTokens?: number; stream?: boolean; headers?: Record<string, string> }) => ModelClient;
  /** Loaded lazily only when starting a scan or verification (brings in VM dependencies). */
  loadScanParts: () => Promise<ScanParts>;
  /** Opens the TUI. Starts on the run list when `opening` is omitted. */
  showResults: (source: ResultsSource, opening?: Opening) => Promise<void>;
  /** Opens a URL in the default browser. */
  openUrl: (url: string) => void;
  /** Registers an interrupt handler (Ctrl-C, and SIGHUP when `hangup` is true). Returns a cleanup function. */
  onInterrupt: (handler: () => void, options?: { hangup: boolean }) => () => void;
  exit: (code: number) => void;
}

const SCAN_OPTS = ["budget", "parallel", "max-turns", "out", "yes", "plain", "provider", "base-url", "model", "prices", "allow-internet", "mode", "effort"];
const VERIFY_OPTS = ["budget", "parallel", "max-turns", "yes", "plain", "provider", "base-url", "model", "prices", "id", "severity", "allow-internet", "effort"];
const START_OPTS = ["parallel", "max-turns", "out", "yes", "provider", "base-url", "model", "prices", "allow-internet", "mode", "effort"];
const ALLOWED_OPTIONS: Record<string, readonly string[]> = {
  "": START_OPTS,
  scan: SCAN_OPTS,
  resume: SCAN_OPTS,
  verify: VERIFY_OPTS,
  report: ["plain", "format"],
  runs: ["plain", "format"],
  rm: [],
};

function checkAllowedOptions(command: string, values: Record<string, unknown>) {
  const allowed = new Set(ALLOWED_OPTIONS[command] ?? []);
  for (const [key, val] of Object.entries(values)) {
    if (val === undefined || key === "help") continue;
    if (!allowed.has(key)) throw new UsageError(t("Option --{0} cannot be used with {1}.", key, command || "plastic"));
  }
}

export async function run(argv: readonly string[], deps: CliDeps): Promise<number> {
  const home = resolve(deps.cwd, deps.env.PLASTIC_HOME || join(deps.projectRoot, "runs"));
  const credentials = new Credentials(deps.env);
  // Never leak API keys into any output, including provider error messages.
  const { redact } = credentials;
  const say = (text: string) => void deps.stdout.write(`${redact(text)}\n`);
  const note = (text: string) => void deps.stderr.write(`${redact(text)}\n`);
  try {
    let args;
    try {
      args = parseArgs({
        args: [...argv],
        allowPositionals: true,
        options: {
          budget: { type: "string" },
          parallel: { type: "string" },
          "max-turns": { type: "string" },
          out: { type: "string" },
          yes: { type: "boolean" },
          provider: { type: "string" },
          "base-url": { type: "string" },
          model: { type: "string" },
          prices: { type: "string" },
          format: { type: "string" },
          plain: { type: "boolean" },
          id: { type: "string" },
          severity: { type: "string" },
          "allow-internet": { type: "boolean" },
          mode: { type: "string" },
          effort: { type: "string" },
          help: { type: "boolean", short: "h" },
        },
      });
    } catch (error) {
      throw new UsageError(t("Invalid arguments ({0}). See --help.", oneLine((error as Error).message, 200)));
    }
    const { values, positionals } = args;
    if (values.help) {
      deps.stdout.write(HELP[displayLang()]);
      return 0;
    }
    const parsedMode = values.mode !== undefined ? parseScanMode(values.mode) : undefined;
    if (values.mode !== undefined && !parsedMode) {
      throw new UsageError(t("--mode must be quick, standard, or deep."));
    }
    const parsedEffort = values.effort !== undefined ? parseWorkerEffort(values.effort) : undefined;
    if (values.effort !== undefined && !parsedEffort) {
      throw new UsageError(t("--effort must be auto, medium, high, or max."));
    }
    const [command, argument, ...extra] = positionals;
    const dbPath = join(home, "plastic.db");

    // If final DB persistence failed, keep returning the final in-memory report for the rest of this process.
    const loadReport = (id: string) => {
      const done = jobs.finished(id);
      return redact(existsSync(dbPath) ? withStore(dbPath, (s) => (done && !isFinished(s, id) ? done : s.loadReport(id))) : undefined) ?? done;
    };
    const context: CliContext = { deps, options: values, credentials, home, dbPath, redact, say, note };
    const interactive =
      deps.stdin.isTTY === true && deps.stdout.isTTY === true && deps.env.TERM !== "dumb" && !values.plain && values.format === undefined;
    const jobs = new Jobs(context);
    const { source, provider } = createResultsSource(context, jobs, loadReport);
    const open = async (opening?: Opening) => {
      try {
        await deps.showResults(source, opening);
      } finally {
        await jobs.finish();
      }
    };

    if (command === undefined && interactive) {
      if (values.budget !== undefined) throw new UsageError(t("--budget needs a command, such as plastic scan <dir>. Without one, you choose the limit on the start screen."));
      checkAllowedOptions("", values);
      parseLimits(values);
      if (values.yes) jobs.agreeForNow();
      await open({ start: true, ...(provider.needed() && { setup: true }) });
      return 0;
    }
    if (command === "runs" && argument === undefined) {
      checkAllowedOptions("runs", values);
      return await runsCommand(context, jobs, loadReport, values.format, interactive ? open : undefined);
    }
    if (command === "rm") {
      checkAllowedOptions("rm", values);
      return rmCommand(context, jobs, argument, extra);
    }
    if ((command === "report" || command === "verify" || command === "resume") && extra.length === 0) {
      checkAllowedOptions(command, values);
      if (argument !== undefined && !RUN_ID.test(argument)) throw new UsageError(t("Invalid run ID format. Check it with plastic runs."));
      if (command === "verify") {
        return await verifyCommand(context, jobs, {
          runId: argument,
          open: interactive ? open : undefined,
          runIds: () => jobs.runs().filter((r) => r.finishedAt !== null).map((r) => r.id),
          load: loadReport,
        });
      }
      if (command === "resume") {
        return await resumeCommand(context, jobs, {
          runId: argument,
          open: interactive ? open : undefined,
          runIds: () => jobs.runs().filter((r) => r.finishedAt !== null).map((r) => r.id),
          load: loadReport,
        });
      }
      const runs = jobs.runs();
      const id = argument ?? runs.find((r) => r.finishedAt !== null && loadReport(r.id))?.id;
      if (id === undefined) throw new UsageError(t("There are no runs with a report yet."));
      const report = loadReport(id);
      if (!report) throw new UsageError(t("There is no report for run {0}.", id));
      const running = runs.some((r) => r.id === id && r.state === "running");
      const format = values.format ?? "md";
      if (format !== "md" && format !== "json" && format !== "sarif" && format !== "html") {
        throw new UsageError(t("--format must be md, json, sarif, or html."));
      }
      if (interactive) await open({ runId: id });
      else {
        if (running) note(t("This scan is still running. These are its results so far."));
        const out =
          format === "json" ? renderJson(report)
            : format === "sarif" ? renderSarif(report)
              : format === "html" ? renderHtml(report, { running })
                : renderMarkdown(report);
        deps.stdout.write(redact(out));
      }
      return 0;
    }
    if (command === "scan") {
      checkAllowedOptions("scan", values);
      if (argument === undefined || extra.length > 0) throw new UsageError(t("Usage: plastic scan <dir|url> [options]. See --help."));
      return await scanCommand(context, jobs, argument, interactive ? open : undefined);
    }
    note(HELP[displayLang()]);
    return 2;
  } catch (error) {
    if (error instanceof UsageError) note(error.message);
    else note(t("Error: {0}", oneLine((error as Error)?.message ?? error, 1000)));
    return 2;
  }
}
