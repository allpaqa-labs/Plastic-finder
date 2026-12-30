// Score scan results against ground truth. Usage: npm run eval:score [runId or report.json path ...]
// With no arguments, scores the latest scan for each evaluation target.
//
// Confirmed bugs are re-run against the fixed codebase. A finding counts as a true positive only
// when it points at a buggy file and its repro passes (stops failing) on the fixed version, so
// right-file / wrong-reason matches are not credited.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Finding, OpenProject, ScanReport } from "../src/contracts.ts";
import { runOnce } from "../src/verify/index.ts";

export interface Truth {
  fixed: string;
  bugs: Array<{ file: string }>;
}

export interface Score {
  found: string[];
  /** Buggy files that were not confirmed, along with the furthest stage reached. */
  missed: Array<{ file: string; reason: string }>;
  /** Confirmed findings that do not qualify as a valid match to a known bug. */
  wrong: Array<{ id: string; file: string; title: string; reason: string }>;
}

/** `fixedPasses` is the set of candidate IDs whose repro exited 0 on the fixed codebase. */
export function score(findings: readonly Finding[], truth: Truth, fixedPasses: ReadonlySet<string>): Score {
  const buggy = new Set(truth.bugs.map((b) => b.file));
  const found = new Set<string>();
  const wrong: Score["wrong"] = [];
  for (const { candidate: c, verdict } of findings) {
    if (verdict.status !== "confirmed") continue;
    if (buggy.has(c.file) && fixedPasses.has(c.id)) found.add(c.file);
    else {
      const reason = buggy.has(c.file) ? "修正済みのコードでも同じ失敗になる" : "バグを入れていないファイル";
      wrong.push({ id: c.id, file: c.file, title: c.title, reason });
    }
  }
  const missed = [...buggy]
    .filter((file) => !found.has(file))
    .map((file) => {
      const statuses = new Set(findings.filter((f) => f.candidate.file === file).map((f) => f.verdict.status));
      const reason = statuses.has("confirmed")
        ? "別の理由で確定"
        : statuses.has("open")
          ? "候補にしたが未確定"
          : statuses.has("ruled_out")
            ? "候補にしたが否定"
            : "候補にならず";
      return { file, reason };
    });
  return { found: [...found], missed, wrong };
}

export function loadTruth(evals: string): Map<string, Truth> {
  const read = (path: string) => JSON.parse(readFileSync(join(evals, path), "utf8"));
  const truth = new Map<string, Truth>(Object.entries(read("humaneval/truth.json") as Record<string, Truth>));
  for (const [name, { clean, bugs }] of Object.entries(read("samples/ANSWERS.json") as Record<string, { clean?: string; bugs: Truth["bugs"] }>)) {
    truth.set(`samples/${name}`, { fixed: `samples/${clean ?? name}`, bugs });
  }
  return truth;
}

/** Run each finding's repro against the fixed codebase and return IDs of candidates that pass. */
export async function runOnFixed(findings: readonly Finding[], fixedDir: string, openProject: OpenProject): Promise<Set<string>> {
  const passed = new Set<string>();
  if (findings.length === 0) return passed;
  const { signal } = new AbortController();
  const project = await openProject(fixedDir, { signal });
  try {
    if (!project.setup.ready) throw new Error(`修正済みのコードを準備できません: ${project.setup.notes.join(" / ")}`);
    for (const { candidate, evidence } of findings) {
      if (!evidence) continue;
      const result = await runOnce(project, evidence.repro, signal);
      if ("problem" in result) throw new Error(`修正済みのコードで再現コードを動かせません(${candidate.id}): ${result.problem}`);
      if (result.code === 0) passed.add(candidate.id);
    }
  } finally {
    await project.close();
  }
  return passed;
}

async function main(args: string[]): Promise<number> {
  const evals = fileURLToPath(new URL(".", import.meta.url));
  const home = resolve(process.env.PLASTIC_HOME || join(evals, "../runs"));
  const truth = loadTruth(evals);
  const load = (path: string) => JSON.parse(readFileSync(path, "utf8")) as ScanReport;
  const key = (report: ScanReport) => relative(evals, report.target);

  let reports: ScanReport[];
  if (args.length > 0) {
    reports = args.map((a) => load(a.endsWith(".json") ? a : join(home, a, "report.json")));
  } else {
    const latest = new Map<string, ScanReport>();
    for (const id of existsSync(home) ? readdirSync(home).sort() : []) {
      const path = join(home, id, "report.json");
      if (!existsSync(path)) continue;
      const report = load(path);
      if (truth.has(key(report))) latest.set(key(report), report);
    }
    reports = [...latest.values()];
  }
  if (reports.length === 0) {
    console.error("採点できる調査がありません。evals/ の中のプロジェクトを scan してから実行してください。");
    return 2;
  }

  const { openProject } = await import("../src/sandbox/index.ts");
  const total = { bugs: 0, found: 0, wrong: 0, cost: 0 };
  for (const report of reports) {
    const answer = truth.get(key(report));
    if (!answer) {
      console.error(`正解のない対象です: ${report.target}`);
      return 2;
    }
    const confirmed = report.findings.filter((f) => f.verdict.status === "confirmed");
    const result = score(report.findings, answer, await runOnFixed(confirmed, join(evals, answer.fixed), openProject));
    console.log(`\n${key(report)} (${report.runId})${report.complete ? "" : " ※調査は途中まで"}`);
    console.log(`  見つけたバグ: ${result.found.length} / ${answer.bugs.length}   誤った確定: ${result.wrong.length}   費用: $${report.cost.spentUsd.toFixed(4)}`);
    for (const m of result.missed) console.log(`  見逃し ${m.file}: ${m.reason}`);
    for (const w of result.wrong) console.log(`  誤り ${w.id} ${w.file}: ${w.title.replace(/\s+/g, " ").slice(0, 100)} (${w.reason})`);
    total.bugs += answer.bugs.length;
    total.found += result.found.length;
    total.wrong += result.wrong.length;
    total.cost += report.cost.spentUsd;
  }
  console.log(`\n合計  見つけたバグ: ${total.found} / ${total.bugs}   誤った確定: ${total.wrong}   費用: $${total.cost.toFixed(4)}`);
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
