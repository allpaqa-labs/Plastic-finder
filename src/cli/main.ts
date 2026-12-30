#!/usr/bin/env node
import { fileURLToPath } from "node:url";

// Suppress Node's experimental SQLite warning, which is noise for users.
const emitWarning = process.emitWarning;
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  if (String(warning).includes("SQLite")) return;
  (emitWarning as (...args: unknown[]) => void).call(process, warning, ...rest);
}) as typeof process.emitWarning;

const { run } = await import("./run.ts");
const { openUrl } = await import("./view.ts");
const { AiSdkClient } = await import("../model/ai-sdk.ts");

const code = await run(process.argv.slice(2), {
  env: process.env,
  cwd: process.cwd(),
  projectRoot: fileURLToPath(new URL("../..", import.meta.url)),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  createModel: (options) => new AiSdkClient(options),
  async loadScanParts() {
    const [sandbox, verify, analysis, scan, github] = await Promise.all([
      import("../sandbox/index.ts"),
      import("../verify/index.ts"),
      import("../analysis/index.ts"),
      import("../scan.ts"),
      import("./github.ts"),
    ]);
    return {
      openProject: sandbox.openProject,
      judge: verify.judgeRepro,
      collectProfile: analysis.collectProfile,
      runScan: scan.runScan,
      downloadRepository: github.downloadRepository,
    };
  },
  async showResults(source, opening) {
    const { showResults } = await import("../ui/index.ts");
    await showResults({ stdin: process.stdin, stdout: process.stdout, env: process.env }, source, opening);
  },
  openUrl,
  onInterrupt(handler, options) {
    let gone = false;
    const hangup = () => {
      if (gone) return; // SIGHUP can arrive from both the terminal and the shell.
      gone = true;
      // Terminal is gone; ignore stream errors so cleanup is not aborted.
      for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
      handler();
    };
    process.on("SIGINT", handler);
    process.on("SIGTERM", handler);
    if (options?.hangup) process.on("SIGHUP", hangup);
    return () => {
      process.off("SIGINT", handler);
      process.off("SIGTERM", handler);
      process.off("SIGHUP", hangup);
    };
  },
  exit: (status) => process.exit(status),
});

// Flush stdout/stderr and exit explicitly so leftover VM handles cannot keep the process alive.
process.stdout.write("", () => process.stderr.write("", () => process.exit(code)));
