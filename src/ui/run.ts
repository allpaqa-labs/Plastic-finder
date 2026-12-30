// Precomputes display-ready view data from a ScanReport once per update.
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Finding, ScanReport, UnitResult } from "../contracts.ts";
import { t } from "../i18n/index.ts";
import { flat } from "./screen.ts";

/** List display order: verifying (active), open (unverified), undecided (investigated without a clear verdict), withdrawn (retracted before verification). */
export const STATUSES = ["confirmed", "verifying", "open", "undecided", "ruled_out", "withdrawn"] as const;
export type Status = (typeof STATUSES)[number];
export interface FindingRow {
  data: Finding; status: Status; id: string; title: string; place: string;
  /** Original index within the report. */
  at: number;
  /** Current activity of the verifier agent checking this finding. */
  doing: string;
}
export interface FileRow { path: string; read: number; lines: number }
export interface UnitRow {
  data: UnitResult; id: string; title: string; read: number; lines: number; ratio: number; files: FileRow[];
  /** Current activities of hunter agents working on this unit. */
  doing: string[];
}
export interface RunView {
  id: string; report: ScanReport; target: string; path: string; models: string; duration: string;
  findings: FindingRow[]; units: UnitRow[]; count: Record<Status, number>; undone: number;
  /** Cost of post-scan verification runs. */
  laterUsd: number;
  /** True when viewing a live in-progress report from another process. */
  running?: boolean;
}

const SEVERITIES = ["critical", "high", "medium", "low"];
export const usd = (n: number) => `$${Number(n).toFixed(2)}`;
/** Repository name for GitHub URLs, otherwise the directory basename. */
export const targetName = (path: string) => flat(/^https:\/\/github\.com\/[^/]+\/([^/]+)/.exec(path)?.[1] ?? basename(path)) || flat(path) || t("(unknown)");

export function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return t("unknown date");
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function span(seconds: number): string {
  if (!(seconds >= 0)) return t("unknown duration");
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds % 60)];
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

export const statusOf = ({ verdict, settled, withdrawn }: Finding): Status =>
  withdrawn === true ? "withdrawn" : verdict.status === "confirmed" || verdict.status === "ruled_out" ? verdict.status : settled === true ? "undecided" : "open";
export const tally = (findings: Array<{ status: Status }>) =>
  Object.fromEntries(STATUSES.map((s) => [s, findings.filter((f) => f.status === s).length])) as Record<Status, number>;

export function rowOf(data: Finding, at: number): FindingRow {
  const c = data.candidate;
  const [from, to] = [Number(c.startLine), Number(c.endLine)];
  return { data, at, status: statusOf(data), id: flat(c.id, 40), title: flat(c.title) || t("(untitled)"), place: `${flat(c.file)}:${from}${to > from ? `-${to}` : ""}`, doing: "" };
}

/** Re-sorts and recounts findings, preserving row object references for unchanged entries. */
export function arrange(run: RunView, rows: FindingRow[]): RunView {
  const rank = (value: string) => (SEVERITIES.includes(value) ? SEVERITIES.indexOf(value) : SEVERITIES.length);
  const findings = [...rows].sort((a, b) =>
    STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status) || rank(a.data.candidate.severity) - rank(b.data.candidate.severity) || a.at - b.at);
  return { ...run, findings, count: tally(findings) };
}

/** Reuses unchanged FindingRow objects from `before` so expensive wrapped detail text stays cached. */
export function viewOf(id: string, report: ScanReport, path: string, before?: RunView): RunView {
  const coverage = new Map(report.coverage.map((c) => [c.path, c]));
  const units = report.units.map((data): UnitRow => {
    const files = data.unit.files.map((path) => {
      const c = coverage.get(path);
      return { path: flat(path), read: Number(c?.readLines ?? 0), lines: Number(c?.lines ?? 0) };
    });
    const read = files.reduce((n, f) => n + f.read, 0);
    const lines = files.reduce((n, f) => n + f.lines, 0);
    // Treat tracked empty files as fully read rather than 0%.
    const ratio = lines > 0 ? read / lines : data.unit.files.some((f) => coverage.has(f)) ? 1 : 0;
    return { data, id: flat(data.unit.id, 40), title: flat(data.unit.title) || t("(untitled)"), read, lines, ratio, files, doing: [] };
  });
  // Sort incomplete work units to the bottom in Coverage while preserving the original order of others.
  units.sort((a, b) => Number(a.data.status === "incomplete") - Number(b.data.status === "incomplete"));
  const run: RunView = {
    id, report, units, findings: [], count: tally([]),
    path: flat(path, 2000),
    target: targetName(report.target),
    models: report.models.map((m) => flat(m, 100)).join(", ") || t("no model responded"),
    duration: span(Math.round((Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000)),
    undone: units.filter((u) => u.data.status !== "done").length,
    laterUsd: (report.verifications ?? []).reduce((n, v) => n + Number(v.spentUsd), 0),
  };
  const known = new Map(before?.findings.map((f) => [f.data.candidate.id, f]));
  return arrange(run, report.findings.map((data, at) => {
    const row = known.get(data.candidate.id);
    return row?.at === at && isDeepStrictEqual(row.data, data) ? row : rowOf(data, at);
  }));
}
