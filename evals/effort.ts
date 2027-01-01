// Summarize per-intensity usage from one or more report.json files.
// Usage: node --disable-warning=ExperimentalWarning evals/effort.ts runs/<id>/report.json ...
import { readFileSync } from "node:fs";
import type { ScanReport } from "../src/contracts.ts";

const paths = process.argv.slice(2);
if (paths.length === 0) {
  console.error("report.json のパスを渡してください。");
  process.exitCode = 2;
} else {
  for (const path of paths) {
    const report = JSON.parse(readFileSync(path, "utf8")) as ScanReport;
    console.log(`${report.runId}  mode=${report.mode ?? "?"}  cost=$${report.cost.spentUsd.toFixed(4)}`);
    const effort = report.effort ?? {};
    for (const [level, row] of Object.entries(effort)) {
      console.log(`  ${level}: ${row.calls} calls, ${row.outputTokens} output tokens, $${row.costUsd.toFixed(4)}`);
    }
    if (Object.keys(effort).length === 0) console.log("  effort の記録がありません。");
  }
}
