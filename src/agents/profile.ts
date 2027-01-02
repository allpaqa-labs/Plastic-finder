import type { FileMetrics } from "../contracts.ts";
import { clip, page, PAGE_CHARS, showPath } from "./text.ts";

/** Heuristic risk score used for sorting; final prioritization is left to chief. Test files are dampened to 0.3x. */
export function riskScore(m: FileMetrics): number {
  const untested = m.complexity > 0 && !m.isTest && !m.hasTest ? 2 : 0;
  const lintBoost = m.lintCount ? Math.min(4, Math.log2(1 + m.lintCount) * 1.5) : 0;
  const score = Math.log2(1 + m.complexity) + Math.log2(1 + m.importedBy) + 2 * m.signals.length + untested + lintBoost;
  return Math.round((m.isTest ? score * 0.3 : score) * 10) / 10;
}

export interface ProfileQuery {
  dir: string;
  sort: "risk" | "lines" | "path";
  offset: number;
  limit: number;
}

const MAX_DIRS = 40;
const MAX_LINT_FILES = 10;
const MAX_LINT_SAMPLES_PER_FILE = 2;
const MAX_LINT_SECTION_CHARS = 1_400;

/** Returns directory totals (on offset 0) and a paged slice of sorted file metrics so large repos stay within output limits. */
export function renderProfile(all: readonly FileMetrics[], query: ProfileQuery): string {
  const base = query.dir.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  const prefix = base === "" || base === "." ? "" : `${base}/`;
  const files = all.filter((f) => f.path.startsWith(prefix));
  const sum = (list: readonly FileMetrics[]) => list.reduce((n, f) => n + f.lines, 0);
  const out = [`${prefix || "全体"}: ${files.length}ファイル、${sum(files)}行`];

  if (query.offset === 0) {
    const dirs = new Map<string, FileMetrics[]>();
    for (const f of files) {
      const rest = f.path.slice(prefix.length);
      const at = rest.indexOf("/");
      const name = at < 0 ? `${prefix}(直下)` : `${prefix}${rest.slice(0, at)}/`;
      dirs.set(name, [...(dirs.get(name) ?? []), f]);
    }
    const rows = [...dirs]
      .map(([name, list]) => ({ name, list, risk: list.reduce((n, f) => n + riskScore(f), 0) }))
      .sort((a, b) => b.risk - a.risk);
    out.push("", "フォルダ\tファイル数\t行数\tリスク合計");
    for (const r of rows.slice(0, MAX_DIRS)) out.push(`${showPath(r.name.slice(0, 200))}\t${r.list.length}\t${sum(r.list)}\t${Math.round(r.risk)}`);
    if (rows.length > MAX_DIRS) out.push(`ほか${rows.length - MAX_DIRS}フォルダ`);
  }

  const byPath = (a: FileMetrics, b: FileMetrics) => (a.path < b.path ? -1 : 1);
  const order = {
    risk: (a: FileMetrics, b: FileMetrics) => riskScore(b) - riskScore(a) || byPath(a, b),
    lines: (a: FileMetrics, b: FileMetrics) => b.lines - a.lines || byPath(a, b),
    path: byPath,
  }[query.sort];
  const sorted = files.toSorted(order);
  const lines = sorted.map((f) => {
    const test = f.isTest ? "テスト" : f.hasTest ? "あり" : "なし";
    const tags = [...f.signals, ...(f.lintCount ? [`lint:${f.lintCount}`] : [])];
    return `${showPath(f.path)}\t${f.lines}\t${f.complexity}\t${f.importedBy}\t${test}\t${tags.join(",") || "-"}\t${riskScore(f)}`;
  });
  // Reserve half of PAGE_CHARS for the directory summary table so the combined output stays under the cap.
  const { text, next } = page(lines, query.offset, query.limit, PAGE_CHARS / 2);
  out.push("", "ファイル\t行数\t複雑さ\t読み込まれる数\tテスト\t目印\tリスク", text);
  if (next !== null) out.push(`続きは offset=${next} (全${files.length}件)`);

  if (query.offset === 0) {
    const lintLines: string[] = [];
    let chars = 0;
    for (const f of sorted) {
      if (!f.lintSamples?.length) continue;
      if (lintLines.length >= MAX_LINT_FILES) break;
      const samples = f.lintSamples.slice(0, MAX_LINT_SAMPLES_PER_FILE).map((s) => clip(s, 140)).join(" / ");
      const row = `- ${showPath(f.path)}: ${samples}`;
      if (chars + row.length + 1 > MAX_LINT_SECTION_CHARS) break;
      lintLines.push(row);
      chars += row.length + 1;
    }
    if (lintLines.length > 0) {
      const candidate = [...out, "", "静的解析の主な指摘(計画の参考):", ...lintLines].join("\n");
      if (candidate.length <= PAGE_CHARS) return candidate;
    }
  }
  return out.join("\n");
}
