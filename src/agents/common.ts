import { z } from "zod";
import type { ExecOptions, ExecResult, Language, SetupStatus, Vm } from "../contracts.ts";
import { defineTool, type Tool, ToolFailure } from "../engine/tools.ts";
import { build, type Program, run } from "../languages/build.ts";
import { isCompiled, LANGUAGE } from "../languages/index.ts";
import { isCommonJs } from "../verify/source.ts";
import type { ScanState, VerifierHost } from "./state.ts";
import { clip, showPath, untrusted, writtenIn } from "./text.ts";
import { inVm } from "./workspace.ts";

const MAX_OVERVIEW = 16_000;

export const overviewRead = (state: Pick<VerifierHost, "overview">): Tool =>
  defineTool({
    name: "overview_read",
    description: "全エージェントで共有する「プロジェクト概要」の最新版を読む。",
    input: z.strictObject({}),
    execute: () => (state.overview ? untrusted(state.overview) : "概要はまだありません。"),
  });

/** Only chief and mapper may amend the overview; writing investigation findings here would compromise verifier independence. */
export function overviewTools(state: Pick<ScanState, "overview" | "setOverview">): Tool[] {
  return [
    overviewRead(state),
    defineTool({
      name: "overview_amend",
      description: "ほかの担当者にも役立つ事実(前提、信頼境界、常に成り立つべき条件)を、プロジェクト概要に短く書き足す。バグの報告には使わない。",
      input: z.strictObject({ note: z.string().trim().min(1).max(1_000).describe(`${writtenIn()}で書く`) }),
      execute: ({ note }, { agentId }) => {
        const text = `${state.overview}\n- (${agentId}) ${note}`.trim();
        if (text.length > MAX_OVERVIEW) throw new ToolFailure("概要が長くなりすぎるため、書き足せません。");
        state.setOverview(text);
        return "書き足しました。";
      },
    }),
  ];
}

/** Human-readable descriptions of how the previous agent run ended. */
const ENDED: Record<string, string> = {
  finished: "最後まで終えた",
  stalled: "作業が進まなくなった",
  turn_limit: "やり取りの上限に達した",
  budget: "費用が足りなくなった",
  filtered: "応答が内容制限で止められた",
  stopped: "途中で止められた",
  failed: "エラーで止まった",
  could_not_run: "実行できず、試せないとして閉じた",
};
export const endedText = (ended: string) => (ENDED[ended] ? `${ENDED[ended]} (${clip(ended, 50)})` : "記録がない");

const MAX_SCRIPT_SECONDS = 120;
const OUTPUT_CHARS = 10_000;

/** Languages permitted for repro code; falls back to JS/Python for small experiments when the target has no supported language. */
const usable = (setup: SetupStatus): readonly Language[] => (setup.languages.length > 0 ? setup.languages : ["javascript", "python"]);

/** Shared language and target-placement fields for both runner_exec and evidence_submit. */
export const programInput = (setup: SetupStatus) => ({
  language: z.enum(usable(setup)),
  place: z.string().trim().min(1).max(1_000).optional().describe("rust と go で必ず書く。コードを組み込む対象のファイル(対象のルートからの相対パス)。ほかの言語では書かない"),
});

/** Validates and normalizes `place` to a target-root-relative path so bad paths fail before booting a VM. */
export function checkPlace(language: Language, place: string | undefined, files: readonly { path: string }[]): string | undefined {
  if (!isCompiled(language)) return undefined;
  const path = (place ?? "").replace(/^(\.\/|\/work\/)/, "");
  if (!files.some((f) => f.path === path)) {
    throw new ToolFailure(`${language} では、place に、コードを組み込む対象のファイルを書いてください(例: バグのあるファイル)。${path ? `${showPath(path)} は対象にありません。` : ""}`);
  }
  return path;
}

export function runnerNotes(setup: SetupStatus): string {
  const hasNative = setup.languages.some(isCompiled);
  return [
    "実行環境: 対象は /work にあり、cwd も /work(RustとGoでは、そのパッケージのフォルダ)。Linux で動き、通信はできない。コードは /repro に置かれるので、対象は絶対パスで読み込む。",
    ...(hasNative
      ? [
          "重要: 各言語は専用のVMイメージで動く。python や javascript のVMには cargo / rustc / go は入っていないため、Rust や Go のコードを実行・検証するときは必ず language に rust または go と place を指定すること(python で cargo を探したり /work を探索したりしない)。",
        ]
      : []),
    "コード読取から除外されたバイナリ(.wasm 等)やテスト資産も、実行時の /work にはそのまま存在する。",
    ...usable(setup).map((l) => `- ${l}: ${LANGUAGE[l].notes}`),
  ].join("\n");
}

/** Runs an experiment in a disposable VM. Results are advisory only; only the judge confirms findings. */
export function runnerExec(state: Pick<VerifierHost, "deps" | "track">): Tool {
  const { project } = state.deps;
  return defineTool({
    name: "runner_exec",
    description: "コードを1つ、毎回新しいVMで実行し、終了コードと出力を返す。変更は次の実行に残らない。",
    input: z.strictObject({
      ...programInput(project.setup),
      code: z.string().min(1).max(50_000),
      timeoutSeconds: z.int().min(1).max(MAX_SCRIPT_SECONDS).optional().describe("既定は30"),
    }),
    timeoutMs: 20 * 60_000, // Includes VM queue wait time and native compilation.
    execute: ({ language, place, code, timeoutSeconds = 30 }, { signal }) => {
      const program = { language, code, place: checkPlace(language, place, project.files) };
      return state.track(
        inVm(signal, async () => {
          const vm = await project.newRunner(signal, { language, build: isCompiled(language) });
          try {
            signal.throwIfAborted();
            const r = await experiment(vm, program, { cwd: "/work", timeoutMs: timeoutSeconds * 1000, signal });
            if ("problem" in r) return `実行できなかった\n${untrusted(r.problem)}`;
            const head = r.timedOut ? `${timeoutSeconds}秒で時間切れ` : `終了コード ${r.code}`;
            return `${head}\n${untrusted(`[stdout]\n${ends(r.stdout)}\n[stderr]\n${ends(r.stderr)}`)}`;
          } finally {
            // Even if close fails here, remaining VMs are cleaned up when the project closes.
            await vm.close().catch(() => {});
          }
        }),
      );
    },
  });
}

async function experiment(vm: Vm, program: Program, options: ExecOptions & { signal: AbortSignal }): Promise<ExecResult | { problem: string }> {
  if (isCompiled(program.language)) {
    const built = await build(vm, program, options.signal);
    return "problem" in built ? built : run(vm, built, options);
  }
  const [command, file] =
    program.language === "python"
      ? ["python3", "/repro/experiment.py"]
      : ["node", `/repro/experiment.${isCommonJs(program.code) ? "cts" : "mts"}`];
  await vm.writeFile(file!, program.code);
  return vm.exec(command!, [file!], options);
}

/** Truncates long output from the middle, preserving the start and end where failure clues usually appear. */
export function ends(text: string, max = OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max / 2)}\n…(${text.length - max}文字を省略)…\n${text.slice(-max / 2)}`;
}

export function setupNotes(setup: SetupStatus): string {
  const languages = setup.languages.join(", ") || "なし";
  const notes = [...(setup.limits ?? []), ...setup.notes];
  return `検出した言語: ${languages}。実行の準備: ${setup.ready ? "成功" : "一部が失敗(依存を使うコードや、コンパイルできなかったコードは動かない可能性がある)"}${notes.length > 0 ? `\n${untrusted(clip(notes.join("\n"), 4_000))}` : ""}`;
}

export function overviewSection(state: Pick<VerifierHost, "overview">): string {
  return `# プロジェクト概要\n${state.overview ? untrusted(state.overview) : "まだない。"}`;
}
