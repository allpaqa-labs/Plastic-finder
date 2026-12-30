import { z } from "zod";
import { extractOutline, formatOutline } from "../analysis/outline.ts";
import type { ProjectSandbox, SourceFile } from "../contracts.ts";
import { defineTool, type Tool, type ToolContext, ToolFailure } from "../engine/tools.ts";
import type { ReadLog } from "./coverage.ts";
import { clip, page, PAGE_CHARS, showPath, untrusted } from "./text.ts";

const MAX_LINES_PER_READ = 1_500;
/** Minimum remaining byte budget required before attempting a read_file call. */
const MIN_READ_BYTES = 1_000;
const EXEC_TIMEOUT_MS = 30_000;

/** Allowlist of project source files; blocks paths outside the target or option-like names from reaching VM commands. */
export class ProjectFiles {
  readonly all: readonly SourceFile[];
  readonly #byPath: ReadonlyMap<string, SourceFile>;

  constructor(files: readonly SourceFile[]) {
    this.all = files;
    this.#byPath = new Map([
      // Accept both the escaped display form produced by `showPath` and the raw repository path.
      ...files.map((f) => [showPath(f.path), f] as const),
      ...files.map((f) => [f.path, f] as const),
    ]);
  }

  find(path: string): SourceFile | undefined {
    return this.#byPath.get(normalize(path));
  }

  get(path: string): SourceFile {
    const file = this.find(path);
    if (!file) {
      const hints = this.suggest(path);
      const near = hints.length > 0 ? `\n近いファイル:\n${untrusted(hints.map(showPath).join("\n"))}` : "";
      throw new ToolFailure(`${showPath(clip(path, 200))} は対象にありません。対象のルートからの相対パスを list_files で確かめてください。${near}`);
    }
    return file;
  }

  /** Suggests up to 3 close file paths for typos or directory/file confusion; returns nothing for unsafe paths. */
  suggest(path: string): string[] {
    if (!path || path.startsWith("-") || (path.startsWith("/") && !path.startsWith("/work/")) || /(^|\/)\.\.(\/|$)/.test(path) || path.includes("\0")) return [];
    const norm = normalize(path).replace(/\/+$/, "");
    if (!norm) return [];
    const lower = norm.toLowerCase();
    const slash = norm.lastIndexOf("/");
    const dir = slash < 0 ? "" : norm.slice(0, slash);
    const base = slash < 0 ? norm : norm.slice(slash + 1);
    const baseLower = base.toLowerCase();
    const wantStem = stemOf(baseLower);
    const maxTypos = wantStem.length < 3 ? 0 : wantStem.length < 5 ? 1 : 2;
    // Also match ancestor paths such as `core/src/constants/policy.rs` -> `core/src/constants.rs`.
    const ancestors = new Set<string>();
    for (let cur = lower; cur; ) {
      ancestors.add(cur);
      const at = cur.lastIndexOf("/");
      cur = at < 0 ? "" : cur.slice(0, at);
    }
    const scored: Array<{ path: string; rank: number; dist: number }> = [];
    for (const f of this.all) {
      const fp = f.path;
      const fl = fp.toLowerCase();
      const fs = fp.lastIndexOf("/");
      const fDir = fs < 0 ? "" : fp.slice(0, fs);
      const fBase = (fs < 0 ? fp : fp.slice(fs + 1)).toLowerCase();
      const fStem = stemOf(fBase);
      const fNoExt = fl.slice(0, fl.length - extLen(fBase));
      let rank: number | undefined;
      if (fl === lower) rank = 1;
      else if (ancestors.has(fNoExt) || ancestors.has(fl)) rank = 2;
      else if (fDir.toLowerCase() === dir.toLowerCase()) {
        if (fStem === wantStem) rank = 3;
        else if (Math.min(fStem.length, wantStem.length) >= 3 && (fBase.includes(baseLower) || baseLower.includes(fBase) || fStem.includes(wantStem) || wantStem.includes(fStem))) rank = 4;
        else if (maxTypos > 0 && Math.abs(fStem.length - wantStem.length) <= maxTypos && editDistance(fStem, wantStem) <= maxTypos) rank = 5;
      } else if (fBase === baseLower) rank = 6;
      if (rank !== undefined) scored.push({ path: fp, rank, dist: editDistance(fBase, baseLower) });
    }
    return scored
      .sort((a, b) => a.rank - b.rank || a.dist - b.dist || a.path.localeCompare(b.path))
      .slice(0, 3)
      .map((s) => s.path);
  }

  /** Lists all files under `dir`; empty string and `"."` select the whole project. */
  under(dir: string): SourceFile[] {
    const base = normalize(dir).replace(/\/+$/, "");
    return base === "" || base === "." ? [...this.all] : this.all.filter((f) => f.path.startsWith(`${base}/`));
  }

  /** Lists up to 15 sibling subdirectories under the nearest existing ancestor; returns undefined for unsafe paths. */
  siblingDirs(dir: string): { parent: string; dirs: string[] } | undefined {
    if (!dir || dir.startsWith("-") || (dir.startsWith("/") && !dir.startsWith("/work/")) || /(^|\/)\.\.(\/|$)/.test(dir) || dir.includes("\0")) return undefined;
    let cur = normalize(dir).replace(/\/+$/, "");
    while (cur) {
      const slash = cur.lastIndexOf("/");
      cur = slash < 0 ? "" : cur.slice(0, slash);
      const found = this.under(cur);
      if (found.length === 0) continue;
      const prefix = cur ? `${cur}/` : "";
      const subs = new Set<string>();
      for (const f of found) {
        const rest = f.path.slice(prefix.length);
        const at = rest.indexOf("/");
        if (at > 0) subs.add(`${prefix}${rest.slice(0, at)}`);
      }
      if (subs.size > 0) return { parent: cur || ".", dirs: [...subs].sort().slice(0, 15) };
    }
    return undefined;
  }
}

/** Strips `/work/` and leading `./` so paths copied from repro scripts resolve identically. */
const normalize = (path: string) => path.replace(/^\/work(\/|$)/, "").replace(/^(\.\/)+/, "");

const extLen = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.length - dot : 0;
};
const stemOf = (name: string) => name.slice(0, name.length - extLen(name)) || name;

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! : 1 + Math.min(prev[j - 1]!, prev[j]!, next[j - 1]!);
    }
    prev = next;
  }
  return prev[b.length]!;
}

/** Refuses reads when remaining per-turn or total-budget bytes drop below MIN_READ_BYTES. */
function checkAllowance({ output }: ToolContext) {
  if (!output || output.leftBytes >= MIN_READ_BYTES) return;
  throw new ToolFailure(
    output.totalBytes < MIN_READ_BYTES
      ? "残りの費用では、これ以上読めません。ここまでに分かったことで、終了用のツールを呼んでください。"
      : "1回の応答で読める量に達したため、これは読んでいません。次の応答で読んでください。",
  );
}

/** Returns an end offset within `maxChars` and `maxBytes` without splitting UTF-8 sequences or UTF-16 high surrogates. */
function cutAt(line: string, from: number, maxChars: number, maxBytes: number): number {
  let to = from;
  let bytes = 0;
  for (const char of line.slice(from, from + maxChars)) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes || /^[\uD800-\uDBFF]$/.test(char)) break;
    to += char.length;
  }
  return Math.max(to, from + 1);
}

/** Converts VM operational errors into ToolFailure for the model while rethrowing aborts and timeouts. */
export async function inVm<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  try {
    const result = await work();
    signal.throwIfAborted();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ToolFailure) throw error;
    throw new ToolFailure(`VMの操作に失敗しました: ${clip(String(error), 500)}`);
  }
}

/** Read-only workspace tools. `reads` logs lines only after delivery via `onSeen`; `delivered` logs eagerly on tool return. */
export function workspaceTools(
  project: Pick<ProjectSandbox, "workspace"> & { excluded?: ProjectSandbox["excluded"] },
  files: ProjectFiles,
  reads: readonly ReadLog[],
  delivered?: ReadLog,
): Tool[] {
  const { workspace } = project;
  const excludedUnder = (raw: string) => {
    const base = normalize(raw).replace(/\/+$/, "");
    if (!base || base === "." || !project.excluded?.length) return [];
    return project.excluded.filter((e) => e.path === base || e.path.startsWith(`${base}/`));
  };
  return [
    defineTool({
      name: "read_file",
      description:
        "対象のファイルを行番号付きで読む。範囲を省略すると先頭から読む。長いときは途中で区切られるので、案内された startLine(と startColumn)から続きを読むこと。1回の応答で最大24件まで複数のファイルをまとめて読める。",
      input: z.strictObject({
        path: z.string().describe("対象のルートからの相対パス"),
        startLine: z.int().min(1).optional(),
        endLine: z.int().min(1).optional().describe("この行を含む"),
        startColumn: z.int().min(0).optional().describe("とても長い行の続きを読むときだけ使う。startLine の行の、文字の位置(0から)"),
      }),
      execute: async ({ path, startLine = 1, endLine, startColumn = 0 }, context) => {
        const { signal } = context;
        const file = files.get(path);
        const name = showPath(file.path);
        if (file.lines === 0) return `${name} は空です。`;
        if (startLine > file.lines) throw new ToolFailure(`${name} は全${file.lines}行です。`);
        const last = Math.min(endLine ?? file.lines, file.lines, startLine + MAX_LINES_PER_READ - 1);
        if (last < startLine) throw new ToolFailure("endLine は startLine 以上にしてください。");
        checkAllowance(context);
        const result = await inVm(signal, () =>
          workspace.exec("sed", ["-n", "-e", `${startLine},${last}p`, "--", `./${file.path}`], {
            signal,
            timeoutMs: EXEC_TIMEOUT_MS,
          }),
        );
        if (result.code !== 0 && !result.timedOut) throw new ToolFailure(`読めませんでした: ${untrusted(clip(result.stderr, 500))}`);

        const lines = result.stdout.replace(/\n$/, "").split("\n");
        // Drop the trailing line if output was truncated or timed out, since it may be incomplete.
        const cut = lines.length <= last - startLine || (!result.stdout.endsWith("\n") && last < file.lines);
        if (result.timedOut || cut) lines.pop();
        if (lines.length === 0) throw new ToolFailure(`${name} の${startLine}行目を読み取れませんでした。`);
        if (startColumn > 0 && startColumn >= lines[0]!.length) {
          throw new ToolFailure(`${name} の${startLine}行目は${lines[0]!.length}文字です。startLine=${startLine + 1} から読んでください。`);
        }

        // No awaits follow until `leftBytes` is updated, preventing accounting races across parallel read_file calls.
        checkAllowance(context);
        const maxBytes = context.output?.leftBytes ?? Infinity;
        const shown: string[] = [];
        let part: { from: number; to: number; length: number } | undefined;
        let whole = 0;
        let chars = 0;
        let bytes = 0;
        for (const [i, line] of lines.slice(0, last - startLine + 1).entries()) {
          const number = startLine + i;
          const from = i === 0 ? startColumn : 0;
          const text = `${number}\t${from > 0 ? `(${from}文字目から) ` : ""}${line.slice(from)}`;
          const textBytes = Buffer.byteLength(text) + 1;
          if (chars + text.length < PAGE_CHARS && bytes + textBytes <= maxBytes) {
            shown.push(text);
            chars += text.length + 1;
            bytes += textBytes;
            if (from > 0) part = { from, to: line.length, length: line.length };
            else whole++;
            continue;
          }
          // When even a single line exceeds the remaining limit, slice it by character offset.
          if (i === 0) {
            const to = cutAt(line, from, PAGE_CHARS - 200, maxBytes - 200);
            shown.push(`${number}\t(${from}-${to}文字目 / 全${line.length}文字) ${line.slice(from, to)}`);
            bytes = Buffer.byteLength(shown[0]!);
            part = { from, to, length: line.length };
          }
          break;
        }
        if (context.output) context.output.leftBytes -= bytes;

        const firstWhole = part ? startLine + 1 : startLine;
        const seen = part;
        const record = (log: ReadLog) => {
          log.add(file.path, firstWhole, firstWhole + whole - 1);
          if (seen) log.addPart(file.path, startLine, seen.from, seen.to, seen.length);
        };
        if (delivered) record(delivered);
        context.onSeen?.(() => {
          for (const log of reads) record(log);
        });
        const end = startLine + shown.length - 1;
        const next =
          part && part.to < part.length
            ? ` 続きは startLine=${startLine}, startColumn=${part.to}`
            : end < file.lines
              ? ` 続きは startLine=${end + 1}`
              : "";
        return `${untrusted(shown.join("\n"))}\n${name} の${startLine}-${end}行 (全${file.lines}行)。${next}`;
      },
    }),
    defineTool({
      name: "search",
      description:
        "対象の中を検索し、ファイル名、行番号、行を返す。既定は拡張正規表現(grep -E)。literal=true で文字列そのまま(grep -F)、include でファイル名パターン(例: \"*.ts\")に絞れる。ここで見えた行は、読んだことにはならない。",
      input: z.strictObject({
        pattern: z.string().min(1).max(500),
        path: z.string().optional().describe("ファイルかフォルダ。省略すると全体"),
        include: z.string().min(1).max(100).optional().describe('対象を絞るファイル名パターン(例: "*.ts", "*.rs")'),
        literal: z.boolean().optional().describe("true のとき正規表現ではなく文字列そのままを検索する"),
        ignoreCase: z.boolean().optional(),
        offset: z.int().min(0).optional(),
      }),
      execute: async ({ pattern, path, include, literal, ignoreCase, offset = 0 }, { signal }) => {
        if (include !== undefined && (/[/\\\0\r\n]/.test(include) || include.startsWith("-") || include.includes(".."))) {
          const split = /^([^/\\\0\r\n]+(?:\/[^/\\\0\r\n]+)*)\/([^/\\\0\r\n]+)$/.exec(include);
          const hint = split && !include.startsWith("-") && !include.includes("..")
            ? `(例: path=${JSON.stringify(split[1])}, include=${JSON.stringify(split[2])})`
            : '(例: "*.ts")';
          throw new ToolFailure(`include にはフォルダを含まないファイル名パターンを指定してください${hint}。`);
        }
        let target = ".";
        if (path !== undefined && !["", ".", "./"].includes(path)) {
          const file = files.find(path);
          if (!file && files.under(path).length === 0) files.get(path);
          target = `./${file ? file.path : normalize(path).replace(/\/+$/, "")}`;
        }
        const result = await inVm(signal, () =>
          workspace.exec(
            "grep",
            [
              literal ? "-rHnIZF" : "-rHnIZE",
              ...(ignoreCase ? ["-i"] : []),
              ...(include !== undefined ? [`--include=${include}`] : []),
              "--max-count=100",
              "--exclude-dir=node_modules",
              "--exclude-dir=.git",
              "-e",
              pattern,
              "--",
              target,
            ],
            { signal, timeoutMs: EXEC_TIMEOUT_MS },
          ),
        );
        if (result.timedOut) throw new ToolFailure("検索が時間内に終わりませんでした。範囲を絞ってください。");
        if (result.code !== 0 && result.code !== 1 && !result.stdout) {
          throw new ToolFailure(`検索できませんでした: ${untrusted(clip(result.stderr, 500))}`);
        }
        // grep -Z emits `<path>\0<line>:<text>\n`; split on NUL so filenames containing newlines parse safely.
        const hits: string[] = [];
        for (let at = 0; ; ) {
          const nul = result.stdout.indexOf("\0", at);
          if (nul < 0) break;
          const newline = result.stdout.indexOf("\n", nul);
          const end = newline < 0 ? result.stdout.length : newline;
          const file = files.find(result.stdout.slice(at, nul));
          if (file) hits.push(`${showPath(file.path)}:${clip(result.stdout.slice(nul + 1, end), 300)}`);
          at = end + 1;
        }
        if (hits.length === 0) return "見つかりませんでした。";
        const { text, next } = page(hits, offset, 150);
        return `${untrusted(text)}\n全${hits.length}件(1ファイル100件まで)。${next === null ? "" : `続きは offset=${next}`}`;
      },
    }),
    defineTool({
      name: "file_outline",
      description:
        "ファイルの関数・クラス・構造体・メソッドの一覧と行範囲だけを返す(tree-sitter AST 解析)。大きいファイルや担当外の参照ファイルを丸読みせず構造を確認したいときに使う。ここで見えた行は、読んだことにはならない。",
      input: z.strictObject({
        path: z.string().describe("対象のルートからの相対パス"),
        offset: z.int().min(0).optional(),
      }),
      execute: async ({ path, offset = 0 }, { signal }) => {
        const file = files.get(path);
        const name = showPath(file.path);
        if (file.lines === 0) return `${name} は空です。`;
        const maxLines = Math.min(file.lines, 10_000);
        const result = await inVm(signal, () =>
          workspace.exec("sed", ["-n", "-e", `1,${maxLines}p`, "--", `./${file.path}`], {
            signal,
            timeoutMs: EXEC_TIMEOUT_MS,
          }),
        );
        if (result.code !== 0 && !result.timedOut) throw new ToolFailure(`読めませんでした: ${untrusted(clip(result.stderr, 500))}`);
        const entries = await extractOutline(file.path, result.stdout);
        if (entries.length === 0) return `${name} (全${file.lines}行) からシンボルを抽出できませんでした。read_file か search を使ってください。`;
        const lines = formatOutline(entries).split("\n");
        const { text, next } = page(lines, offset, 200);
        return `${untrusted(text)}\n${name} (全${file.lines}行): 全${entries.length}シンボル。${next === null ? "" : `続きは offset=${next}`}`;
      },
    }),
    defineTool({
      name: "list_files",
      description: "対象のファイルと行数の一覧。",
      input: z.strictObject({
        dir: z.string().optional().describe("このフォルダの下だけを一覧にする"),
        path: z.string().optional().describe("dir の別名。フォルダの相対パス"),
        offset: z.int().min(0).optional(),
      }),
      execute: ({ dir, path, offset = 0 }) => {
        const raw = dir ?? path ?? "";
        const found = files.under(raw);
        if (found.length === 0) {
          const ex = excludedUnder(raw);
          if (ex.length > 0) {
            const sample = ex.slice(0, 20).map((e) => `${showPath(e.path)}\t(${e.reason})`).join("\n");
            const more = ex.length > 20 ? `\nほか${ex.length - 20}件。` : "";
            return `${showPath(clip(raw, 200))} にコード読取対象のファイルはありませんが、除外されたファイルが${ex.length}件あります(バイナリ等の実行資産は /work 配下に存在します):\n${untrusted(sample)}${more}`;
          }
          const near = files.suggest(raw);
          const nearText = near.length > 0 ? `\n近いファイル:\n${untrusted(near.map(showPath).join("\n"))}` : "";
          const sib = files.siblingDirs(raw);
          const sibText = sib ? `\n${showPath(sib.parent)} の下のフォルダ:\n${untrusted(sib.dirs.map(showPath).join("\n"))}` : "";
          throw new ToolFailure(`その場所に対象のファイルはありません。${nearText}${sibText}`);
        }
        const { text, next } = page(found.map((f) => `${showPath(f.path)}\t${f.lines}行`), offset, 500);
        return `${untrusted(text)}\n全${found.length}件。${next === null ? "" : `続きは offset=${next}`}`;
      },
    }),
  ];
}
