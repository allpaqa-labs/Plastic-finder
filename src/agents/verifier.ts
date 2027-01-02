import { z } from "zod";
import type { Evidence } from "../contracts.ts";
import type { Budget } from "../engine/budget.ts";
import type { ChildSpec } from "../engine/coordinator.ts";
import { defineTool, type Tool, ToolFailure } from "../engine/tools.ts";
import { checkPlace, endedText, ends, overviewRead, overviewSection, programInput, runnerExec, runnerNotes, setupNotes } from "./common.ts";
import { ReadLog } from "./coverage.ts";
import { resolveWorkerEffort } from "../model/intensity.ts";
import { normalizeScanMode, SCAN_MODES } from "./mode.ts";
import type { CandidateState, VerifierHost } from "./state.ts";
import { clip, languageRule, PRECONDITION_RULE, SEVERITY_RULE, showPath, UNTRUSTED_RULE, untrusted } from "./text.ts";
import { inVm, workspaceTools } from "./workspace.ts";

/** Maximum reproduction submissions allowed per verifier attempt. */
export const MAX_SUBMISSIONS = 4;

const system = () => `あなたは verifier。登録されたバグ候補が本物かどうかを、先入観なしに確かめる。候補の説明は誤っているかもしれない。

手順:
1. read_file で該当箇所と、その呼び出し元、型、文書、テストを読む。大きい参照ファイルは file_outline や search で必要な関数・行範囲に絞ってから読む。対象と関係ないフォルダや文書を広く探し回って予算を使い切らず、候補の箇所・直接の呼び出し元・近い仕様に絞る。
2. 期待される動作の根拠を、対象の文書、型、テスト、コードのコメントから探す。あわせて「今の動作が意図したものとする文書・テスト・コメント」や「呼び出し元・上流のガード」、および「後続のキュー実行・クリーンアップ・自動回復など下流のランタイム挙動」がないかも必ず確認する。根拠がなければバグとは言えない。プロジェクト概要は別のAIが書いた要約なので、根拠にならない。概要にしか書かれていない要求は、ないものとして扱う。
3. 根拠と仮説が見えたら早めに runner_exec で再現を試す。同時に、否定できる理由も探す。Rust/Go の検証に python/javascript の runner_exec を使ってツールチェーンやディレクトリを探さない。
4. 次のどれかで必ず終える。
   - 再現できた: evidence_submit。プログラムが新しいVMで実行し直して判定する。確定しなければ理由が返るので、直して再提出する(提出は${MAX_SUBMISSIONS}回まで)。候補の初期重大度は参考値にすぎないため、到達性・反証・実害を確認したうえで最終的な severity と severityReason を必ず再評価する。
   - 誤りだと示せた: candidate_close の ruled_out。具体的な制御や意図の根拠(ファイル:行)を示し、到達可能な全経路で危険な処理より前に fail-open せず働くことを確認した場合だけ使う。情報不足、再現困難、別の経路や安全な兄弟実装の存在だけでは ruled_out にせず open にする。
   - どちらとも言えない: candidate_close の open。再現できないだけなら、否定せずこちらにする。openReason に、試せなかったのか(could_not_run)、試しても決められなかったのか(undecided)を書く。

${PRECONDITION_RULE}
- 前提を破った呼び出しでしか起きないなら、再現できても確定させず、candidate_close の open (undecided)で閉じ、仕様に規定がないことを書く。

${SEVERITY_RULE}

evidence_submit の repro:
- code: 対象の本物のコードを呼び、バグがあると0以外で終わるコード。期待と違ったときに、このバグだけの目印を出力して失敗させる。言語ごとの書き方は「環境」に従う。例(JavaScript): if (actual !== expected) { console.error("BUG_C1 total() returned " + actual); process.exit(1); }
- control: 同じ処理を、バグに当たらない正常な入力で行い、0で終わるコード。
- expectedOutput: code の失敗時に必ず出る目印。"BUG_C1" だけでは短すぎて退けられるので、関数名と実際の値まで含める。例: "BUG_C1 total() returned 5500"。毎回同じ文字列にする(時刻や乱数を含めない)。
- 無限ループ、ReDoS、メモリ上限迂回などの DoS 系バグは、VM 全体のタイムアウト(60秒)やメモリ不足では確定しない。コード内で短い時間上限・反復回数・生成サイズを計測または子プロセスに短いタイムアウトを設定して比較し、異常を検知したら expectedOutput を出力して0以外で終わらせる(control は短時間・小サイズで0終了する)。なお debug ビルドや極端な人工入力でしか目立たない遅延は high にせず、実運用の到達条件と影響に合わせて severity を下げる。
- 単体関数や一部イベントだけを注入して再現するときは、実ランタイムの後続処理(キュー再実行やクリーンアップ等)を省略して「永久スタック」等と過大評価しないこと。実際に本番経路で残る影響だけを説明し、severity に反映する。
- 対象のコードを書き写したり、無条件に失敗させたりしない。失敗の内容は候補の説明と一致させる。
確定できるのは判定プログラムだけで、あなたの主張では確定しない。ツールの引数は毎回検証される。
${languageRule()}
${UNTRUSTED_RULE}`;

function evidenceSubmit(state: VerifierHost, c: CandidateState): Tool {
  let submissions = 0;
  let judging = false;
  return defineTool({
    name: "evidence_submit",
    description: "再現コードを提出し、プログラムの判定を受ける。確定すると作業が終わる。確定しなければ理由が返る。",
    input: z.strictObject({
      basis: z.string().trim().min(10).max(4_000).describe("期待される動作の根拠。仕様、型、文書、テストなどの場所(ファイル:行)。プロジェクト概要は根拠にならない"),
      counterevidence: z
        .string()
        .trim()
        .min(10)
        .max(4_000)
        .describe("今の動作を意図したものとする文書・テスト・コメントや、呼び出し元・上流のガードを探した場所と結果。意図通りまたは全経路で防がれているなら確定させず candidate_close で閉じる"),
      trigger: z
        .enum(["valid", "must_reject", "external", "caller_misuse"])
        .describe(
          "再現に使った入力の位置づけ。valid: 仕様と型の前提を満たす。must_reject: 仕様が、その項目のその値を拒否すると明記している。external: プロジェクトの外から実際に届く(basis に経路を書く)。caller_misuse: どれでもなく、呼び出し側が前提を破っている。複数の入力を使うときは、最も弱いものに合わせる",
        ),
      severity: z
        .enum(["critical", "high", "medium", "low"])
        .describe("到達性・前提条件・反証・実害を確認したうえでの最終重大度。候補の初期値に引きずられず、実証できた影響だけで決める"),
      severityReason: z
        .string()
        .trim()
        .min(10)
        .max(1_000)
        .describe("最終重大度を選んだ根拠(到達経路・必要な前提条件・実害の大きさと可逆性・一段上げなかった/下げた理由)"),
      explanation: z.string().trim().min(10).max(6_000).describe("原因と、失敗の内容が候補の説明と一致する理由"),
      repro: z.strictObject({
        ...programInput(state.deps.project.setup),
        code: z.string().min(1).max(50_000),
        control: z.string().min(1).max(50_000),
        expectedOutput: z.string().trim().min(8).max(500).describe("目印に、関数名と実際の値を続けた文字列"),
      }),
    }),
    finishes: true,
    timeoutMs: 30 * 60_000,
    execute: async ({ trigger, severity, ...rest }, { signal }) => {
      if (judging) throw new ToolFailure("前の提出を判定中です。");
      if (submissions >= MAX_SUBMISSIONS) throw new ToolFailure("提出の上限に達しています。candidate_close で終えてください。");
      if (trigger === "caller_misuse") {
        throw new ToolFailure(
          "前提を破った呼び出しで起きる動作は、再現できてもバグとして確定できません。前提を満たす入力でも起きるなら、その入力で再現し直してください。起きないなら candidate_close の open (openReason は undecided)で閉じてください。",
        );
      }
      const { place: _, ...repro } = rest.repro;
      const place = checkPlace(repro.language, rest.repro.place, state.deps.project.files);
      const evidence: Evidence = { ...rest, repro: { ...repro, ...(place !== undefined && { place }) }, trigger };
      judging = true;
      try {
        const { judge, project } = state.deps;
        const verdict = await inVm(signal, () => state.track(judge(project, evidence.repro, signal)));
        submissions++;
        state.judged(c, evidence, verdict);
        if (verdict.status === "confirmed") {
          state.settle(c, evidence, verdict, undefined, severity);
          return `${c.candidate.id} は確定しました。${verdict.reason}`;
        }
        const runs = verdict.runs
          .map(({ kind, result: r }) => `[${kind}] ${r.timedOut ? "時間切れ" : `終了コード ${r.code}`}\n${ends(`${r.stdout}\n${r.stderr}`, 2_000)}`)
          .join("\n");
        const left = MAX_SUBMISSIONS - submissions;
        throw new ToolFailure(
          `確定しませんでした: ${clip(verdict.reason, 2_000)}\n${untrusted(clip(runs, 12_000))}\n${left > 0 ? `あと${left}回提出できます。` : "提出の上限です。candidate_close で終えてください。"}`,
        );
      } finally {
        judging = false;
      }
    },
  });
}

/** Requires reading the candidate's lines before ruling it out; expands to the full file if it changed since registration. */
function checkRead(state: VerifierHost, { candidate, fileChanged }: CandidateState, reads: ReadLog) {
  const { file, startLine, endLine } = candidate;
  const [from, to] = fileChanged ? [1, state.files.get(file).lines] : [startLine, endLine];
  if (reads.includes(file, from, to)) return;
  throw new ToolFailure(
    `${showPath(file)} の${from}-${to}行を読まずに否定することはできません。${fileChanged ? "登録したときからファイルが変わっているので、いまのファイル全体を読む必要があります。" : ""}read_file の結果を確かめた後の応答で閉じてください。`,
  );
}

function candidateClose(state: VerifierHost, c: CandidateState, reads: ReadLog): Tool {
  return defineTool({
    name: "candidate_close",
    description: "候補を、否定(ruled_out)または未解決(open)として閉じ、作業を終える。",
    input: z.strictObject({
      status: z.enum(["ruled_out", "open"]),
      openReason: z
        .enum(["could_not_run", "undecided"])
        .optional()
        .describe(
          "open のときは必ず書く。could_not_run: 環境、道具、依存が足りない、コンパイルできないなどで、再現を試せなかった(環境が変わった後の検証でやり直す)。undecided: 試したが、本物とも誤りとも決められない。仕様に規定がないときもこちら",
        ),
      grounds: z
        .string()
        .trim()
        .min(10)
        .max(6_000)
        .describe(
          "ruled_out は否定できる具体的な制御や仕様意図の根拠(ファイル:行、全到達経路で危険箇所より前に fail-open せず働く理由)。情報不足・再現困難・安全な兄弟実装の存在は ruled_out ではなく open にし、試したことと決められない理由を書く",
        ),
    }),
    finishes: true,
    heedsFailures: true,
    execute: ({ status, openReason, grounds }) => {
      if (status === "open" && !openReason) {
        throw new ToolFailure("open で閉じるときは、openReason に could_not_run(環境、道具、依存が足りない、コンパイルできないなどで試せなかった)か undecided(試したが決められない)を書いてください。");
      }
      if (status === "ruled_out") checkRead(state, c, reads);
      const reason = status === "open" ? openReason : undefined;
      state.settle(c, c.last?.evidence ?? null, { status, reason: grounds, runs: c.last?.verdict.runs ?? [] }, reason);
      return `${c.candidate.id} を ${status}${reason ? ` (${reason})` : ""} として閉じました。${grounds}`;
    },
  });
}

/** Shows only the judge's outcome from the prior attempt (never the prior agent's opinion or code) to preserve independence. */
function earlierSection({ previous }: CandidateState): string[] {
  if (!previous) return [];
  const { ended, submissions, rejection } = previous;
  return [
    [
      "# 前回までの検証",
      "結論が出ずに終わった。これは経過の記録で、本物か誤りかの根拠にはならない。同じ理由で断られないように使う。",
      `前の担当者の終わり方: ${endedText(ended)}`,
      `判定を受けた提出: ${ended ? `${submissions}回` : `${submissions}回以上`}`,
      ...(rejection === undefined ? [] : [`最後の提出が確定しなかった理由:\n${untrusted(clip(rejection, 2_000))}`]),
    ].join("\n"),
  ];
}

/** Passes only the candidate record and prior judge outcome (never hunter prose/report). Evaluated at start time for a fresh overview. */
export function verifierSpec(state: VerifierHost, c: CandidateState, budget: Budget): ChildSpec {
  const reads = new ReadLog();
  const delivered = new ReadLog();
  const { candidate } = c;
  const record = [
    `題名: ${candidate.title}`,
    `初期重大度(未校正・参考値): ${candidate.severity} / 種類: ${candidate.category}`,
    `場所: ${showPath(candidate.file)}:${candidate.startLine}-${candidate.endLine}`,
    `説明:\n${candidate.description}`,
  ].join("\n");
  const metrics = state.metrics?.get(candidate.file);
  const related = [
    ...(metrics?.importedByFiles?.length ? [`主な呼び出し元: ${metrics.importedByFiles.map(showPath).join(", ")}`] : []),
    ...(metrics?.testFiles?.length ? [`対応するテスト: ${metrics.testFiles.map(showPath).join(", ")}`] : []),
  ];
  const modeProfile = SCAN_MODES[normalizeScanMode(state.mode)];
  return {
    role: "verifier",
    subject: candidate.id,
    system: system(),
    // Place environment and overview shared by all verifiers first to maximize prompt cache hits.
    task: [
      `# 環境\n${setupNotes(state.deps.project.setup)}\n${runnerNotes(state.deps.project.setup)}`,
      overviewSection(state),
      `# 確かめる候補 ${candidate.id}\n${untrusted(record)}`,
      ...(related.length > 0 ? [`# 関連ファイル(参照先の手がかり)\n${untrusted(related.join("\n"))}`] : []),
      ...(c.fileChanged
        ? [
            `# 行番号の注意\n候補を登録した後で ${showPath(candidate.file)} の内容が変わった。候補の行番号は古い版のもので、ずれているかもしれない。説明に当たるコードを、いまのファイルから探す。ruled_out で閉じるには、いまのファイル全体(${state.files.get(candidate.file).lines}行)を read_file で読む必要がある。`,
          ]
        : []),
      ...earlierSection(c),
    ].join("\n\n"),
    tools: [
      // `reads` gates ruled_out once output is delivered to the model; `delivered` updates immediately to drive intensity.
      ...workspaceTools(state.deps.project, state.files, [reads], delivered),
      overviewRead(state),
      runnerExec(state),
      evidenceSubmit(state, c),
      candidateClose(state, c, reads),
    ],
    budget,
    budgetReserve: state.budgetReserve,
    intensity: c.effort ?? resolveWorkerEffort(state.workerEffort),
    maxTokens: 16_000,
    minTokens: 8_192,
    maxTurns: state.maxTurns ?? modeProfile.verifierMaxTurns,
    wrapUp: "再現コードがほぼできていれば evidence_submit、そうでなければ candidate_close の open (openReason も書く)で終えてください。",
  };
}
