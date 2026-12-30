import type { SourceFile } from "../contracts.ts";
import { showPath } from "./text.ts";

type Range = [from: number, to: number];

/** Serializable snapshot of read coverage used for resuming an interrupted scan. */
export interface SerializedReadLog {
  lines: Record<string, Range[]>;
  partial?: Record<string, Array<{ line: number; length: number; ranges: Range[] }>>;
}

/** Adds an inclusive [from, to] range and merges any overlapping or adjacent intervals. */
function merge(ranges: readonly Range[], from: number, to: number): Range[] {
  const merged: Range[] = [];
  let current: Range = [from, to];
  for (const range of ranges) {
    if (range[1] < current[0] - 1 || range[0] > current[1] + 1) merged.push(range);
    else current = [Math.min(range[0], current[0]), Math.max(range[1], current[1])];
  }
  merged.push(current);
  return merged.sort((a, b) => a[0] - b[0]);
}
const size = (ranges: readonly Range[]) => ranges.reduce((sum, [from, to]) => sum + to - from + 1, 0);

/** Character slices read from a line too long to fit in a single response. */
interface PartialLine {
  length: number;
  ranges: Range[];
}

/** Line ranges actually delivered to the model. */
export class ReadLog {
  readonly #lines = new Map<string, Range[]>();
  readonly #partial = new Map<string, Map<number, PartialLine>>();
  readonly #onChange: (() => void) | undefined;

  constructor(onChange?: () => void) {
    this.#onChange = onChange;
  }

  /** Inclusive [from, to] line range. */
  add(path: string, from: number, to: number) {
    if (to < from) return;
    this.#lines.set(path, merge(this.#lines.get(path) ?? [], from, to));
    this.#onChange?.();
  }

  /** Records a 0-based character slice [from, to) within one line. Once total coverage reaches length, promotes it to a full line. */
  addPart(path: string, line: number, from: number, to: number, length: number) {
    if (to <= from) return;
    const parts = this.#partial.get(path) ?? new Map<number, PartialLine>();
    this.#partial.set(path, parts);
    const ranges = merge(parts.get(line)?.ranges ?? [], from, to - 1);
    parts.set(line, { length, ranges });
    if (size(ranges) >= length) this.add(path, line, line);
  }

  merge(other: ReadLog) {
    for (const [path, ranges] of other.#lines) for (const [from, to] of ranges) this.add(path, from, to);
    for (const [path, parts] of other.#partial) {
      for (const [line, { length, ranges }] of parts) {
        for (const [from, to] of ranges) this.addPart(path, line, from, to + 1, length);
      }
    }
  }

  /** Number of fully read lines, clamped to the file's actual line count. */
  readLines(file: SourceFile): number {
    return (this.#lines.get(file.path) ?? []).reduce(
      (sum, [from, to]) => sum + Math.max(0, Math.min(to, file.lines) - from + 1),
      0,
    );
  }

  /** Fully read lines plus fractional credit for partially read long lines. */
  amount(file: SourceFile): number {
    return this.#unfinished(file.path).reduce((sum, [, p]) => sum + size(p.ranges) / p.length, this.readLines(file));
  }

  /** Returns true if every line in [from, to] was read; partial reads count for overly long lines. */
  includes(path: string, from: number, to: number): boolean {
    const partial = this.#partial.get(path);
    for (let line = from; line <= to; line++) if (!this.#has(path, line) && !partial?.has(line)) return false;
    return true;
  }

  unread(file: SourceFile): Range[] {
    const gaps: Range[] = [];
    let next = 1;
    for (const [from, to] of this.#lines.get(file.path) ?? []) {
      if (from > next) gaps.push([next, Math.min(from - 1, file.lines)]);
      next = to + 1;
    }
    if (next <= file.lines) gaps.push([next, file.lines]);
    return gaps;
  }

  /** Partially read lines paired with the next character column to fetch. */
  resumePoints(path: string): Array<{ line: number; column: number }> {
    return this.#unfinished(path).map(([line, { ranges }]) => ({ line, column: ranges[0]![0] > 0 ? 0 : ranges[0]![1] + 1 }));
  }

  isEmpty(): boolean {
    return this.#lines.size === 0 && this.#partial.size === 0;
  }

  serialize(): SerializedReadLog {
    const lines: Record<string, Range[]> = {};
    for (const [path, ranges] of this.#lines) {
      if (ranges.length > 0) lines[path] = ranges.map(([a, b]) => [a, b]);
    }
    const partial: Record<string, Array<{ line: number; length: number; ranges: Range[] }>> = {};
    for (const [path, parts] of this.#partial) {
      // Drop partial entries once the full line has been recorded so snapshots stay compact.
      const entries = [...parts.entries()]
        .filter(([line]) => !this.#has(path, line))
        .map(([line, { length, ranges }]) => ({ line, length, ranges: ranges.map(([a, b]): Range => [a, b]) }));
      if (entries.length > 0) partial[path] = entries;
    }
    return Object.keys(partial).length > 0 ? { lines, partial } : { lines };
  }

  load(data: SerializedReadLog | undefined) {
    if (!data) return;
    for (const [path, ranges] of Object.entries(data.lines ?? {})) {
      if (!Array.isArray(ranges)) continue;
      for (const r of ranges) {
        if (Array.isArray(r) && typeof r[0] === "number" && typeof r[1] === "number") this.add(path, r[0], r[1]);
      }
    }
    for (const [path, entries] of Object.entries(data.partial ?? {})) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry.line !== "number" || typeof entry.length !== "number" || !Array.isArray(entry.ranges)) continue;
        for (const r of entry.ranges) {
          if (Array.isArray(r) && typeof r[0] === "number" && typeof r[1] === "number") {
            this.addPart(path, entry.line, r[0], r[1] + 1, entry.length);
          }
        }
      }
    }
  }

  #has(path: string, line: number): boolean {
    return (this.#lines.get(path) ?? []).some((r) => r[0] <= line && line <= r[1]);
  }

  #unfinished(path: string) {
    return [...(this.#partial.get(path) ?? [])].filter(([line]) => !this.#has(path, line));
  }
}

/** Subtracts `holes` from `ranges`; both inputs must be sorted in ascending order. */
function without(ranges: readonly Range[], holes: readonly Range[]): Range[] {
  return ranges.flatMap(([from, to]) => {
    const left: Range[] = [];
    let next = from;
    for (const [a, b] of holes) {
      if (b < next || a > to) continue;
      if (a > next) left.push([next, a - 1]);
      next = b + 1;
    }
    if (next <= to) left.push([next, to]);
    return left;
  });
}

const showRanges = (file: SourceFile, ranges: readonly Range[]) => `${showPath(file.path)}: ${ranges.map(([a, b]) => `${a}-${b}`).join(", ")}行`;

/** Splits unexamined ranges into lines delivered to an aborted agent (`received`) vs never delivered (`never`). */
export function splitUnexamined(files: readonly SourceFile[], examined: ReadLog, received: ReadLog): { received: string[]; never: string[] } {
  const all = new ReadLog();
  all.merge(examined);
  all.merge(received);
  const result = { received: [] as string[], never: [] as string[] };
  for (const f of files) {
    const never = all.unread(f);
    const seen = without(examined.unread(f), never);
    const partial = all.resumePoints(f.path).map((p) => p.line);
    if (seen.length > 0) result.received.push(showRanges(f, seen));
    if (never.length > 0) result.never.push(`${showRanges(f, never)}${partial.length > 0 ? ` (${partial.join("、")}行目は、一部だけ受け取った)` : ""}`);
  }
  return result;
}

/** Default minimum read ratios to treat a work unit as examined (70% overall, 30% per file). */
export const MIN_UNIT_READ = 0.7;
export const MIN_FILE_READ = 0.3;

export interface CoverageCheck {
  enough: boolean;
  /** Ratio in [0, 1]. */
  ratio: number;
  /** Human-readable descriptions of remaining unread ranges. */
  missing: string[];
}

export interface CoverageThresholds {
  minUnitRead?: number;
  minFileRead?: number;
}

export function checkCoverage(files: readonly SourceFile[], reads: ReadLog, thresholds?: CoverageThresholds): CoverageCheck {
  const minUnitRead = thresholds?.minUnitRead ?? MIN_UNIT_READ;
  const minFileRead = thresholds?.minFileRead ?? MIN_FILE_READ;
  const total = files.reduce((sum, f) => sum + f.lines, 0);
  const read = files.reduce((sum, f) => sum + reads.amount(f), 0);
  const ratio = total === 0 ? 1 : read / total;
  const enough =
    ratio >= minUnitRead && files.every((f) => f.lines === 0 || reads.amount(f) / f.lines >= minFileRead);
  const missing = files.flatMap((f) => {
    const gaps = reads.unread(f);
    if (gaps.length === 0) return [];
    const resume = reads.resumePoints(f.path).map((p) => `${p.line}行目は startColumn=${p.column} から`);
    return [`${showRanges(f, gaps)}${resume.length > 0 ? ` (${resume.join("、")})` : ""}`];
  });
  return { enough, ratio, missing };
}
