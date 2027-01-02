// Shared run store and report I/O used by both scan and verify.
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunStore, ScanReport } from "../contracts.ts";
import { t } from "../i18n/index.ts";
import { renderHtml } from "../report/html.ts";
import { renderJson, renderMarkdown } from "../report/index.ts";
import { openStore } from "../store/index.ts";
import type { Credentials } from "./credentials.ts";
import type { CliDeps } from "./run.ts";

/** User-facing error reported with exit code 2. */
export class UsageError extends Error {}

export const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export interface CliOptions {
  budget?: string | undefined;
  parallel?: string | undefined;
  "max-turns"?: string | undefined;
  out?: string | undefined;
  yes?: boolean | undefined;
  provider?: string | undefined;
  "base-url"?: string | undefined;
  model?: string | undefined;
  prices?: string | undefined;
  id?: string | undefined;
  severity?: string | undefined;
  "allow-internet"?: boolean | undefined;
  mode?: string | undefined;
  effort?: string | undefined;
}

export interface CliContext {
  deps: CliDeps;
  options: CliOptions;
  /** Provider selection and API keys. Read on demand because they can change from the UI. */
  credentials: Credentials;
  home: string;
  dbPath: string;
  /** Strips all known API keys from any string inside a value. */
  redact: <T>(value: T) => T;
  say: (text: string) => void;
  note: (text: string) => void;
  /** Local folder being scanned. Used to walk up for plastic.config.json. */
  scanTarget?: string;
}

export function parseLimits(options: CliOptions): { budgetUsd: number; maxParallel: number; maxTurns?: number | undefined } {
  const budgetUsd = options.budget === undefined ? Infinity : Number(options.budget);
  if (options.budget !== undefined && (!(budgetUsd > 0) || !Number.isFinite(budgetUsd))) {
    throw new UsageError(t("--budget must be a positive number."));
  }
  const maxParallel = Number(options.parallel ?? "6");
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 16) {
    throw new UsageError(t("--parallel must be an integer from 1 to 16."));
  }
  const maxTurns = options["max-turns"] === undefined ? undefined : Number(options["max-turns"]);
  if (maxTurns !== undefined && (!Number.isInteger(maxTurns) || maxTurns < 1)) {
    throw new UsageError(t("--max-turns must be a positive integer."));
  }
  return { budgetUsd, maxParallel, ...(maxTurns !== undefined && { maxTurns }) };
}

export const isFolder = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

export function withStore<T>(dbPath: string, use: (store: RunStore) => T): T {
  const store = openStore(dbPath);
  try {
    return use(store);
  } finally {
    store.close();
  }
}

/** True only when completion is recorded in the store; a partial progress report does not count as finished. */
export const isFinished = (store: RunStore, runId: string): boolean => store.listRuns().some((r) => r.id === runId && r.finishedAt !== null);

/** Writes atomically via a temp file and rename so readers never see partial content and symlinks are not followed. */
export function replaceFile(path: string, content: string): void {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    chmodSync(temp, 0o600);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/** Writes reports for humans (html, md) and tooling (json). */
export function writeReports(dir: string, name: string, report: ScanReport): void {
  const files = { md: renderMarkdown(report), json: renderJson(report), html: renderHtml(report) };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [extension, content] of Object.entries(files)) replaceFile(join(dir, `${name}.${extension}`), content);
}
