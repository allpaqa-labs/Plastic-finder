// Build mixed (buggy + fixed) and fixed evaluation projects from tasks.json.
// Usage: node evals/humaneval/build.ts (deterministic selection via SEED).
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openProject } from "../../src/sandbox/index.ts";

const COUNT = 20; // Functions per language; half get the buggy implementation
const SEED = "plastic-1";

interface Task {
  task_id: string;
  prompt: string;
  canonical_solution: string;
  buggy_solution: string;
  bug_type: string;
  entry_point: string;
  import: string;
  test_setup: string;
  test: string;
}

const here = fileURLToPath(new URL(".", import.meta.url));
const tasks = JSON.parse(await readFile(join(here, "tasks.json"), "utf8")) as Record<"python" | "js", Task[]>;
const order = (t: Task) => createHash("sha256").update(`${SEED}:${t.task_id}`).digest("hex");
const number = (t: Task) => t.task_id.split("/")[1]!;

function source(language: "python" | "js", task: Task, solution: string): string {
  const body = `${task.import ? `${task.import}\n` : ""}${task.prompt}${solution}`.trim();
  if (language === "python") return `${body}\n`;
  const names = [...body.matchAll(/^const (\w+) = (?:async )?\(/gm)].map((m) => m[1]!);
  return `${body}\n\nexport { ${names.join(", ")} };\n`;
}

const README = (language: "python" | "js") => `# 小さな関数の集まり

文字列、数値、リストを扱う関数を、1ファイルに1つずつ \`lib/\` に置いています。依存はありません。

## 仕様

- 各関数の正しい動作は、その関数のコメント${language === "python" ? "(docstring)" : ""}に書いてあります。\`>>>\` の行は使用例です。
- 引数は、コメントに書かれた前提を満たすものとします。前提を満たさない引数への対応は決めていません。
`;

const empty = await mkdtemp(join(tmpdir(), "plastic-eval-"));
await writeFile(join(empty, "main.py"), "");
await writeFile(join(empty, "main.js"), "");
const sandbox = await openProject(empty, { signal: new AbortController().signal });
const truth: Record<string, { fixed: string; bugs: Array<{ file: string; type: string; task: string }> }> = {};
try {
  const used = new Set<string>(); // Avoid selecting the same task number in both languages
  for (const language of ["python", "js"] as const) {
    const extension = language === "python" ? "py" : "js";
    const vm = await sandbox.newRunner(new AbortController().signal);
    const passes = async (code: string, task: Task) => {
      const file = `/repro/check.${language === "python" ? "py" : "mjs"}`;
      const strict = "console.assert = (ok) => { if (!ok) throw new Error('assert'); };\n";
      await vm.writeFile(file, `${language === "js" ? strict : ""}${code}\n${task.test_setup}\n${task.test}\n`);
      const result = await vm.exec(language === "python" ? "python3" : "node", [file], { timeoutMs: 10_000 });
      return { ok: result.code === 0, timedOut: result.timedOut };
    };
    const chosen: Task[] = [];
    for (const task of tasks[language].toSorted((a, b) => (order(a) < order(b) ? -1 : 1))) {
      if (chosen.length === COUNT) break;
      if (used.has(number(task)) || chosen.some((c) => c.entry_point === task.entry_point)) continue; // Duplicate function name
      const fixed = await passes(source(language, task, task.canonical_solution), task);
      const buggy = await passes(source(language, task, task.buggy_solution), task);
      if (!fixed.ok || buggy.ok || buggy.timedOut) {
        console.log(`見送り: ${task.task_id} (修正済みが成功 ${fixed.ok}、バグ入りが成功 ${buggy.ok}、時間切れ ${buggy.timedOut})`);
        continue;
      }
      chosen.push(task);
      used.add(number(task));
    }
    await vm.close();
    if (chosen.length < COUNT) throw new Error(`${language} の問題が足りません`);

    const bugs = [];
    for (const kind of ["mixed", "fixed"] as const) {
      const root = join(here, kind, language);
      await rm(root, { recursive: true, force: true });
      await mkdir(join(root, "lib"), { recursive: true });
      await writeFile(join(root, "README.md"), README(language));
      if (language === "js") await writeFile(join(root, "package.json"), '{\n  "type": "module"\n}\n');
      for (const [i, task] of chosen.entries()) {
        const broken = kind === "mixed" && i % 2 === 0;
        const file = `lib/${task.entry_point}.${extension}`;
        await writeFile(join(root, file), source(language, task, broken ? task.buggy_solution : task.canonical_solution));
        if (broken) bugs.push({ file, type: task.bug_type, task: task.task_id });
      }
    }
    truth[`humaneval/mixed/${language}`] = { fixed: `humaneval/fixed/${language}`, bugs };
    console.log(`${language}: ${chosen.length}個のうち${bugs.length}個にバグ`);
  }
} finally {
  await sandbox.close();
  await rm(empty, { recursive: true, force: true });
}
await writeFile(join(here, "truth.json"), `${JSON.stringify(truth, null, 2)}\n`);
