import { rt } from "../i18n/index.ts";
import { z } from "zod";
import type { Candidate, SourceFile } from "../contracts.ts";
import type { Budget } from "../engine/budget.ts";
import type { ChildSpec, Coordinator } from "../engine/coordinator.ts";
import { defineTool, type Tool, ToolFailure } from "../engine/tools.ts";
import { endedText, overviewRead, overviewSection, runnerExec, runnerNotes, setupNotes } from "./common.ts";
import { ReadLog, splitUnexamined } from "./coverage.ts";
import type { ScanMode } from "../contracts.ts";
import type { ScanModeProfile } from "./mode.ts";
import type { ScanState, UnitState } from "./state.ts";
import { clip, languageRule, listSome, PRECONDITION_RULE, SEVERITY_RULE, showPath, UNTRUSTED_RULE, untrusted, writtenIn } from "./text.ts";
import { resolveWorkerEffort } from "../model/intensity.ts";
import { workspaceTools } from "./workspace.ts";

const MAX_CANDIDATES = 20;
const MAX_CANDIDATE_LINES = 200;
/** Max times agent_finish refuses to end early when required read coverage has not been met. */
const MAX_FINISH_REFUSALS = 2;

const depthGuidance = (mode: ScanMode): string =>
  mode === "quick"
    ? "深度ポリシー (quick): 重大度が高い明確なバグや信頼境界の欠陥を優先し、些細な境界条件や遠回しな呼び出し元の深追いは控えてテンポよく終える。"
    : mode === "deep"
      ? "深度ポリシー (deep): 細部の境界値・状態遷移・競合・エラー経路・兄弟実装の横断チェックまで徹底的に確認し、複数ファイルにまたがる連鎖バグも見逃さない。"
      : "深度ポリシー (standard): 主要ロジックと高リスク処理を中心に、再現性の高い本物のバグをバランスよく見つける。";

const system = (mode: ScanMode, profile: ScanModeProfile) => `あなたは hunter。割り当てられたファイルを読み、実際に起きるバグの候補を登録する。

対象: ロジック誤り、境界値、例外処理漏れ、競合状態、リソースリーク、脆弱性(インジェクション、認可漏れ、パストラバーサルなど)。書き方の好みや可読性は対象外。

${depthGuidance(mode)}

手順:
1. read_file で担当ファイルをすべて、最後まで読む。小さいファイルや複数の確認は1回の応答で read_file や search をまとめて呼ぶと、時間と費用が減る。
2. 呼び出し元や型、テスト、文書を file_outline、search、read_file で確かめ、期待される動作を特定する。担当外の大きいファイルは丸読みせず、まず file_outline や search で必要な行範囲だけ絞ってから read_file すると費用を抑えられる。
3. 疑わしい点は runner_exec で小さく試す。VM エラーなど環境都合で失敗した場合は同じ言語で繰り返さず、読んだコードを根拠にして candidate_add へ進む。
4. バグと考える理由があるものを candidate_add で1件ずつ登録する。見つけたらすぐに登録し、最後にまとめない。ガード漏れや不変条件違反を1か所見つけたら、同じ種類の処理(兄弟のフィルタ、タグ、ハンドラ、他の呼び出し元など)も search で横断して確認する。1か所が安全でも、別の兄弟実装や呼び出し元が安全とは限らない。登録した後で、説明や行の誤りに気づいたら、すぐに candidate_update で直す。読み進めてバグではないと分かったら、理由を書いて取り下げる(withdraw)。検証する担当者に届くのは候補の記録だけで、agent_finish の report は届かない。
5. agent_finish で終える。見つからなければ「${rt("No candidates")}」でよい。無理に作らない。

${PRECONDITION_RULE}
- 前提を破った呼び出しにすぎない点は登録せず、気になるものだけ agent_finish の report に短く書く。

${SEVERITY_RULE}

candidate_add の description に書くこと: どんな入力や状態で起きるか、実際の動作、期待される動作とその根拠(文書、型、テスト、コメントの場所。プロジェクト概要は別のAIの要約なので根拠にならない)。別の担当者がこれだけを読んで再現するので、具体的に書く。

規則:
- 実際に読んだ行は記録されている。担当行の${Math.round(profile.minUnitRead * 100)}%以上、かつ各ファイルの${Math.round(profile.minFileRead * 100)}%以上を read_file で読まないと、調査済みにならない。search で見えた行は数えない。read_file を呼んだだけでは足りず、結果を受け取って初めて読んだことになる。
- ツールの引数は毎回検証される。エラーが返ったら、内容を読んで直すこと。
- ${languageRule()}
- ${UNTRUSTED_RULE}`;

/** Shared validation schema for both candidate registration and updates. */
const candidateFields = {
  title: z.string().trim().min(1).max(200),
  severity: z.enum(["critical", "high", "medium", "low"]).describe("重大度。システム指示の基準に従い、実害に合わせて選ぶ"),
  category: z.string().trim().min(1).max(100).describe("例: Boundary value, Missing error handling, Injection"),
  startLine: z.int().min(1),
  endLine: z.int().min(1),
  description: z.string().trim().min(20).max(6_000),
};

function checkLines(file: SourceFile, startLine: number, endLine: number, reads: ReadLog) {
  if (endLine < startLine) throw new ToolFailure("endLine は startLine 以上にしてください。");
  if (endLine > file.lines) throw new ToolFailure(`${showPath(file.path)} は全${file.lines}行です。`);
  if (endLine - startLine >= MAX_CANDIDATE_LINES) {
    throw new ToolFailure(`範囲が広すぎます。原因のある${MAX_CANDIDATE_LINES}行以内を指定してください。`);
  }
  if (!reads.includes(file.path, startLine, endLine)) {
    throw new ToolFailure(`${showPath(file.path)} の${startLine}-${endLine}行をまだ読んでいません。read_file の結果を確かめた後の応答で登録してください。`);
  }
}

/** `mine` tracks candidate IDs registered by this hunter so it can only edit/withdraw its own. */
function candidateAdd(state: ScanState, unitId: string, reads: ReadLog, mine: Set<string>): Tool {
  return defineTool({
    name: "candidate_add",
    description: "バグの候補を1件登録する。該当する行を read_file で読んだ後でなければ登録できない。",
    input: z.strictObject({ ...candidateFields, file: z.string() }),
    execute: (input) => {
      const file = state.files.get(input.file);
      checkLines(file, input.startLine, input.endLine, reads);
      if (mine.size >= MAX_CANDIDATES) throw new ToolFailure(`1人が登録できるのは${MAX_CANDIDATES}件までです。`);
      const id = state.addCandidate({ unitId, ...input, file: file.path });
      mine.add(id);
      return `${id} として登録しました。`;
    },
  });
}

function candidateUpdate(state: ScanState, reads: ReadLog, mine: ReadonlySet<string>): Tool {
  return defineTool({
    name: "candidate_update",
    description: "自分が登録した候補を直すか、取り下げる。検証が始まった候補は変えられない。直すときは、変える項目だけを書く。ファイルを変えるときは、取り下げてから登録し直す。",
    input: z.strictObject({
      id: z.string(),
      ...z.object(candidateFields).partial().shape,
      withdraw: z.string().trim().min(10).max(2_000).optional().describe(`取り下げる理由。バグではないと分かったときだけ、ほかの項目を書かずに使う。${writtenIn()}で書く`),
    }),
    execute: ({ id, withdraw, ...rest }) => {
      if (!mine.has(id)) throw new ToolFailure(`${JSON.stringify(clip(id, 50))} は、あなたが登録した候補ではありません。変えられるのは自分が登録したものだけです。`);
      const change = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)) as Partial<Candidate>;
      const changes = Object.keys(change).length;
      if (withdraw !== undefined) {
        if (changes > 0) throw new ToolFailure("取り下げと訂正は同時にできません。どちらかだけを書いてください。");
        state.withdrawCandidate(id, withdraw);
        return `${id} を取り下げました。検証はせず、理由を報告書に残します。`;
      }
      if (changes === 0) throw new ToolFailure("変える項目か、withdraw の理由を書いてください。");
      const { file, startLine, endLine } = { ...state.candidate(id).candidate, ...change };
      checkLines(state.files.get(file), startLine, endLine, reads);
      state.updateCandidate(id, change);
      return `${id} を直しました。`;
    },
  });
}

/** Defers spec construction until the hunter leaves the queue so it receives up-to-date overview and candidate context. */
export function dispatchHunter(state: ScanState, coordinator: Coordinator, unit: UnitState): string {
  const reads = new ReadLog();
  let started = false;
  state.queueUnit(unit);
  return coordinator.spawn(
    `hunter ${unit.unit.id}`,
    () => {
      const budget = state.startUnit(unit);
      started = true;
      return hunterSpec(state, unit, reads, budget);
    },
    (outcome) => state.endUnit(unit, outcome, reads, started),
  );
}

/** Summarizes why the previous hunter stopped and separates delivered-but-unfinished lines from never-delivered ones. */
function retrySection({ files, reads, received, stopped }: UnitState): string {
  const left = splitUnexamined(files, reads, received);
  const list = (items: string[]) => (items.length > 0 ? untrusted(listSome(items, 80)) : "なし。");
  const reason = stopped?.status === "finished" ? "最後まで終えたが、実際に読んだ量が足りなかった" : endedText(stopped?.status ?? "");
  const detail =
    stopped && stopped.report && stopped.status !== "finished"
      ? `\n前回の最終メモ:\n${untrusted(clip(stopped.report, 600))}`
      : "";
  return [
    `# やり直し\n前の担当者が止まった理由: ${reason}${detail}`,
    `受け取ったが、調べ終えていない範囲(コードは前の担当者に届いたが、調べ終える前に止まった。読んだことになっていないので、登録済み候補と重複しない点を中心に read_file で確認する):\n${list(left.received)}`,
    `まだ誰も受け取っていない範囲(優先して読む):\n${list(left.never)}`,
  ].join("\n\n");
}

function hunterSpec(state: ScanState, unit: UnitState, own: ReadLog, budget: Budget): ChildSpec {
  let refusals = 0;
  const finish = defineTool({
    name: "agent_finish",
    description: "担当分の調査を終え、chiefに報告する。確認できなかったことも書くこと。",
    input: z.strictObject({ report: z.string().trim().min(1).max(6_000) }),
    finishes: true,
    heedsFailures: true,
    execute: ({ report }) => {
      const { enough, ratio, missing } = state.checkUnit(unit, own);
      // Do not refuse termination if the global subagent reserve is exhausted.
      const canRead = state.canDispatchSubagent();
      if (!enough && canRead && refusals < MAX_FINISH_REFUSALS) {
        refusals++;
        throw new ToolFailure(
          `まだ終えられません。結果を受け取った範囲は、担当行の${Math.floor(ratio * 100)}%です。次の応答では read_file だけを呼び、その内容を調べた後の応答で agent_finish を呼んでください。\n${untrusted(listSome(missing, 30))}`,
        );
      }
      return report;
    },
  });

  const mine = new Set<string>();
  const delivered = new ReadLog();
  const known = [...state.candidates.values()].filter((c) => unit.unit.files.includes(c.candidate.file));
  const sevRank = (s: Candidate["severity"]) => ["critical", "high", "medium", "low"].indexOf(s);
  const seenPattern = new Set<string>();
  const otherPatterns = [...state.candidates.values()]
    .filter((c) => !unit.unit.files.includes(c.candidate.file) && !c.finding?.withdrawn && c.finding?.verdict.status !== "ruled_out")
    .sort(
      (a, b) =>
        Number(b.finding?.verdict.status === "confirmed") - Number(a.finding?.verdict.status === "confirmed") ||
        sevRank(a.candidate.severity) - sevRank(b.candidate.severity),
    )
    .filter((c) => {
      const key = `${c.candidate.category}\0${c.candidate.title}`;
      if (seenPattern.has(key)) return false;
      seenPattern.add(key);
      return true;
    })
    .slice(0, 15);
  const unitMetrics = unit.files.map((f) => state.metrics.get(f.path)).filter((m) => m !== undefined);
  const lintLines: string[] = [];
  for (const m of unitMetrics) {
    if (!m.lintSamples?.length) continue;
    for (const sample of m.lintSamples) {
      if (lintLines.length >= 30) break;
      lintLines.push(`- ${showPath(m.path)}: ${clip(sample, 160)}`);
    }
    if (lintLines.length >= 30) break;
  }
  const relatedLines: string[] = [];
  for (const m of unitMetrics) {
    const callers = m.importedByFiles?.slice(0, 5) ?? [];
    const tests = m.testFiles?.slice(0, 3) ?? [];
    if (!callers.length && !tests.length) continue;
    const parts = [
      ...(callers.length ? [`呼び出し元: ${callers.map(showPath).join(", ")}`] : []),
      ...(tests.length ? [`テスト: ${tests.map(showPath).join(", ")}`] : []),
    ];
    relatedLines.push(`- ${showPath(m.path)} — ${parts.join(" / ")}`);
    if (relatedLines.length >= 20) break;
  }
  // Place environment and overview shared by all hunters first to maximize prompt cache hits.
  const task = [
    `# 環境\n${setupNotes(state.deps.project.setup)}\n${runnerNotes(state.deps.project.setup)}`,
    overviewSection(state),
    `# 作業単位 ${unit.unit.id}: ${unit.unit.title}`,
    `観点: ${unit.unit.lens}\n割り当ての理由: ${unit.unit.reason}`,
    `# 担当ファイル\n${untrusted(unit.files.map((f) => `${showPath(f.path)} (${f.lines}行)`).join("\n"))}`,
    ...(lintLines.length > 0
      ? [`# 静的解析の指摘(起点の参考。誤検知もあり得るのでコードで確認する)\n${untrusted(lintLines.join("\n"))}`]
      : []),
    ...(relatedLines.length > 0
      ? [`# 担当ファイルの関連ファイル(主な呼び出し元・対応テスト)\n${untrusted(relatedLines.join("\n"))}`]
      : []),
    ...(unit.attempts > 1 || unit.stopped || !unit.received.isEmpty() ? [retrySection(unit)] : []),
    ...(known.length > 0
      ? [`# 登録済みの候補(重ねて登録しない)\n${untrusted(known.slice(0, 40).map(({ candidate: c, finding }) => `${c.id} [${c.severity}${finding ? `, ${finding.withdrawn ? "取り下げ済み" : finding.verdict.status}` : ", 未検証"}] ${showPath(c.file)}:${c.startLine}-${c.endLine} ${clip(c.title, 150)}${finding?.withdrawn ? ` (理由: ${clip(finding.verdict.reason, 300)})` : ""}`).join("\n"))}`]
      : []),
    ...(otherPatterns.length > 0
      ? [
          `# 他領域で見つかっている問題(担当ファイルにも同じ原因・ガード漏れがないか確認。担当外のファイルは登録しない)\n${untrusted(
            otherPatterns
              .map(
                ({ candidate: c, finding }) =>
                  `- [${finding?.verdict.status === "confirmed" ? "確定" : "候補"}, ${c.severity}] ${clip(c.category, 60)}: ${clip(c.title, 120)} (${showPath(c.file)})`,
              )
              .join("\n"),
          )}`,
        ]
      : []),
  ].join("\n\n");

  return {
    role: "hunter",
    subject: unit.unit.id,
    system: system(state.mode, state.modeProfile),
    task,
    tools: [
      // `own` gates candidate_add/agent_finish once the model sees tool output; `delivered` updates immediately to drive intensity.
      ...workspaceTools(state.deps.project, state.files, [own, unit.received, state.reads], delivered),
      overviewRead(state),
      runnerExec(state),
      candidateAdd(state, unit.unit.id, own, mine),
      candidateUpdate(state, own, mine),
      finish,
    ],
    budget,
    budgetReserve: state.budgetReserve,
    intensity: unit.effort ?? resolveWorkerEffort(state.workerEffort),
    maxTokens: 16_000,
    minTokens: 8_192,
    maxTurns: state.maxTurns ?? state.modeProfile.hunterMaxTurns(unit.files.length),
    shouldWrapUp: () =>
      state.shouldWrapUpHunter()
        ? "全体予算の80%に達したため、未検証候補の検証を優先します。新しい調査は始めず、見つけた候補を candidate_add で登録してすぐに agent_finish を呼んでください。"
        : undefined,
    wrapUp: "新しい調査は始めず、未読の担当ファイルがわずかならまとめて読み、まだ登録していない候補を candidate_add で登録してから agent_finish を呼んでください。",
  };
}
