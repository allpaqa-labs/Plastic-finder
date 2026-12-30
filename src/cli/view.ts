// Utility for opening HTML reports or URLs in the default browser (for future browser preview support).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ScanReport } from "../contracts.ts";
import { renderHtml } from "../report/html.ts";
import { type CliContext, replaceFile } from "./context.ts";

/** Opens a URL in the default browser without reporting whether it succeeded. */
export function openUrl(url: string): void {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] as const : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] as const : ["xdg-open", [url]] as const;
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // Do not crash the UI if the opener command is unavailable.
  child.unref();
}

/** Rewrites report.html with the latest results, opens it at `anchor`, and returns its path. */
export function openReport({ deps, home, redact }: CliContext, runId: string, report: ScanReport, { anchor, running = false }: { anchor?: string | undefined; running?: boolean } = {}): string {
  const dir = join(home, runId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "report.html");
  replaceFile(path, renderHtml(redact(report), { running }));
  if (!anchor) {
    deps.openUrl(pathToFileURL(path).href);
    return path;
  }
  // macOS `open` strips #fragments from file:// URLs, so bounce through a small meta-refresh page.
  const jump = join(dir, ".open.html");
  replaceFile(jump, `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=report.html#${encodeURIComponent(anchor)}"><title>plastic</title>\n`);
  deps.openUrl(pathToFileURL(jump).href);
  return path;
}
