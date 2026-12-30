// Collects target codebase metrics. All reads happen inside the workspace VM.

import { randomUUID } from "node:crypto";
import type { CollectProfile, FileMetrics, SourceFile, Vm } from "../contracts.ts";
import { complexity, hasInlineTest, imports, isTestPath, kindOf, signals, stem, strip } from "./source.ts";

/** Max files and bytes per exec batch, and max bytes read per individual file. */
export const FILES_PER_BATCH = 200;
export const BYTES_PER_BATCH = 1_000_000;
export const BYTES_PER_FILE = 256_000;
const MIN_BYTES_PER_FILE = 4_000;

// Prefix with ./ so a filename like "-" is not treated as stdin.
const READ = 'mark=$1; limit=$2; shift 2; i=0; for f; do printf "\\n%s %s\\n" "$mark" "$i"; head -c "$limit" -- "./$f"; i=$((i+1)); done; printf "\\n%s end\\n" "$mark"';

/** Passes the contents of `files` to `each` in order. Splits and retries if stdout is truncated. */
async function readFiles(
  workspace: Vm,
  files: readonly SourceFile[],
  signal: AbortSignal,
  each: (path: string, text: string) => void,
): Promise<void> {
  const mark = randomUUID(); // Per-run boundary marker to prevent file contents from spoofing delimiters.
  const read = async (batch: readonly SourceFile[], limit: number): Promise<void> => {
    signal.throwIfAborted();
    const result = await workspace.exec("sh", ["-c", READ, "sh", mark, String(limit), ...batch.map((f) => f.path)], { signal, timeoutMs: 60_000 });
    signal.throwIfAborted();
    const parts = result.stdout.split(`\n${mark} `);
    const complete =
      parts.length === batch.length + 2 &&
      parts.at(-1) === "end\n" &&
      batch.every((_, i) => parts[i + 1]!.startsWith(`${i}\n`));
    if (complete) {
      batch.forEach((file, i) => each(file.path, parts[i + 1]!.slice(`${i}\n`.length)));
    } else if (batch.length > 1) {
      const half = Math.ceil(batch.length / 2);
      await read(batch.slice(0, half), limit);
      await read(batch.slice(half), limit);
    } else if (limit > MIN_BYTES_PER_FILE) {
      await read(batch, Math.floor(limit / 2));
    } else {
      throw new Error(`Could not read the file: ${JSON.stringify(batch[0]!.path)} ${result.stderr}`);
    }
  };

  let batch: SourceFile[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Math.min(file.bytes, BYTES_PER_FILE);
    if (batch.length && (batch.length >= FILES_PER_BATCH || bytes + size > BYTES_PER_BATCH)) {
      await read(batch, BYTES_PER_FILE);
      batch = [];
      bytes = 0;
    }
    batch.push(file);
    bytes += size;
  }
  if (batch.length) await read(batch, BYTES_PER_FILE);
}

/** `history` is an optional field populated only when enabled by the user; currently omitted. */
export const collectProfile: CollectProfile = async (project, signal) => {
  signal.throwIfAborted();
  const paths = new Set(project.files.map((f) => f.path));
  const metrics = new Map<string, FileMetrics>(
    project.files.map(({ path, lines }) => [path, {
      path, lines, complexity: 0, importedBy: 0, hasTest: false, isTest: isTestPath(path), signals: [],
    }]),
  );
  const tested = new Set<string>(); // Files imported by a test file or containing inline tests.
  await readFiles(project.workspace, project.files, signal, (path, text) => {
    const file = metrics.get(path)!;
    const kind = kindOf(path);
    const source = strip(text, kind);
    file.complexity = complexity(source.code, kind);
    file.signals = signals(path, source.noComment);
    if (hasInlineTest(source.code, kind)) tested.add(path);
    for (const target of imports(path, source, kind, paths)) {
      metrics.get(target)!.importedBy++;
      if (file.isTest) tested.add(target);
    }
  });

  const testStems = new Set([...metrics.values()].filter((f) => f.isTest).map((f) => stem(f.path)));
  for (const file of metrics.values()) {
    if (file.isTest || kindOf(file.path) === "other") continue;
    const name = stem(file.path);
    file.hasTest = tested.has(file.path) || (name !== null && testStems.has(name));
  }
  return { files: [...metrics.values()] };
};
