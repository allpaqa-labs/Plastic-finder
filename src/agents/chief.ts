import { z } from "zod";
import type { Budget } from "../engine/budget.ts";
import type { ChildSpec, Coordinator } from "../engine/coordinator.ts";
import { defineTool, ToolFailure } from "../engine/tools.ts";
import { overviewTools, setupNotes } from "./common.ts";
import { dispatchHunter } from "./hunter.ts";
import { mapperSpec } from "./mapper.ts";
import { renderProfile } from "./profile.ts";
import {
  exclusionInput,
  MAX_UNIT_FILES,
  MAX_UNIT_LINES,
  type ScanState,
  severityRank,
  unitInput,
  type UnitState,
} from "./state.ts";
import { clip, languageRule, page, showPath, UNTRUSTED_RULE, untrusted } from "./text.ts";
import { cap } from "../report/text.ts";
import { verifierSpec } from "./verifier.ts";
import { workspaceTools } from "./workspace.ts";
import { CHIEF_INTENSITY, resolveWorkerEffort, type Intensity } from "../model/intensity.ts";

const effortField = z.enum(["medium", "high", "max"]).optional().describe("auto のとき、この作業の推論の強さ。省略すると high");

const system = () => `あなたは chief。対象プロジェクトのバグ調査を指揮する。自分ではバグを探さず、対象のコードも実行しない。目標は、予算内で全体を漏れなく調べ、本物のバグを確定させること。

進め方:
1. project_profile で規模とリスクを把握し、README、設定、入口だけを read_file で読む。大きなプロジェクトなら mapper_dispatch で領域ごとに調べさせ、agents_wait で報告を受け取る。
2. overview_write で概要(構成、信頼境界、常に成り立つべき条件)を書く。全担当者がこれを読む。文書にある前提と、文書が検証やエラーを求めている項目は分けて書き、書かれていない要求を足さない。信頼境界には、外からの入力が実際に入る場所だけを書く。
3. plan_submit で計画を出す。全ファイルが、作業単位か除外のどちらかに入っていなければ差し戻される。
4. unit_dispatch で hunter を派遣する。unitIds を省略すると、残り全部を派遣する。
5. agents_wait で報告を受け取る。候補が出ていれば、hunter が動いている間でも、すぐに verifier_dispatch で重大度順(critical → high → medium → low)に検証する(引数を省略すると自動で重大度順に派遣する)。verifier の枠は hunter と別なので、互いに待たせない。待っている間に、ほかの担当者は並行して進む。
作業者の推論の強さは調査の条件に書いてある。auto のときだけ、派遣の effort で medium / high / max を選ぶ。範囲が狭く読み方がはっきりしている作業は medium、通常の調査と検証は high、信頼境界・認証・複雑な状態・重大な候補・やり直しは max。省略すると high。固定のときは effort を渡さなくてよい。作業者はその作業のあいだ、決めた強さを保つ。
6. 報告のたびに coverage_status を確かめる。incomplete の単位は unit_dispatch でやり直すか、plan_revise で別の単位に分け直す。一度調査を始めたファイルは除外できない。バグが見つかったら、同じ書き方の箇所や周辺を plan_revise で追加する。
7. 残りがなくなったら scan_finish。予算があるのに未調査の単位や未検証の候補が残っていると差し戻される。

plan_submit の作り方:
- 一緒に読むべきファイル(機能のまとまり)で分ける。1単位は${MAX_UNIT_FILES}ファイル、${MAX_UNIT_LINES}行まで。
- files には相対パスを書く。"src/api/" のように "/" で終えると、その下の全ファイルになる。フォルダで書けば短く済み、漏れにくい。
- 自動生成物、ロックファイル、画像の定義、文章などは exclusions に理由付きで入れる。"docs/" や "*.svg" も使える。
- 単位の数は、作業の条件にある目安に合わせる。関係の薄い小さなファイルも、近いもの同士でまとめる。
- riskWeight は0から10。規模、複雑さ、読み込まれている数、テストの有無、目印(input, auth, database など)から決める。0でも最低限の予算は配られる。
- 例: {"units":[{"title":"API input","files":["src/api/","src/validate.ts"],"lens":"Input validation and authorization","riskWeight":8,"reason":"Handles external input and has no tests"}],"exclusions":[{"path":"package-lock.json","reason":"Auto-generated lock file"}],"rationale":"Weighted by closeness to external input"}

規則:
- 予算、並列数、確定の判定はプログラムが管理し、変更できない。hunter や verifier の主張だけでは確定しない。
- ツールの引数は毎回検証される。エラーが返ったら、内容を読んで直すこと。
- scan_finish の summary には、重要な発見、重複していた候補、調べられなかった範囲を正直に書く。
- ${languageRule()}
- ${UNTRUSTED_RULE}`;

export function chiefSpec(state: ScanState, coordinator: () => Coordinator): ChildSpec {
  const { project, profile, budget, progress } = state.deps;
  const lines = project.files.reduce((sum, f) => sum + f.lines, 0);
  const resumeLines = (() => {
    if (!state.resumed) return [];
    const done = [...state.units.values()].filter((u) => u.status === "done").length;
    const leftUnits = [...state.units.values()].filter((u) => u.status !== "done").length;
    const settled = [...state.candidates.values()].filter((c) => c.finding?.settled || c.finding?.withdrawn).length;
    const leftCands = [...state.candidates.values()].filter((c) => !c.finding).length;
    if (state.plan) {
      return [
        `# 再開した調査\n前回の調査を途中から再開しています。概要・計画・完了済みの作業単位(${done}件)・結論済みの候補(${settled}件)はすでに復元済みです。\n残り: 未完了の作業単位 ${leftUnits}件、未検証の候補 ${leftCands}件。\noverview_write や plan_submit はやり直さず、coverage_status で状況を確認して、残りの作業単位を unit_dispatch、未検証の候補を verifier_dispatch で進めてください。`,
      ];
    }
    return [
      `# 再開した調査\n前回は計画の確定前に停止しました。${state.overview ? "概要は復元済みなので overview_read で確認し、" : ""}project_profile から計画を完了して調査を進めてください。`,
    ];
  })();
  const modeLines =
    state.mode === "quick"
      ? [
          `# スキャン深度: quick (素早い重点確認)\n全体網羅ではなく、信頼境界・外部入力・認証/認可・サンドボックス・永続化・中核ロジックなど最もリスクの高い領域だけに絞って素早く確認します。\n- UI・表示整形・定型ボイラープレート・周辺ユーティリティ等の低リスクファイルは exclusions に理由付きで除外してよい(処理コードの${Math.round(state.modeProfile.maxExcludedCode * 100)}%まで除外可)。\n- 作業単位は目安(${state.suggestedUnits}個前後)に収め、見つかった重大な候補は hunter の完了を待たず速やかに verifier_dispatch で確定まで進める。`,
        ]
      : state.mode === "standard"
        ? [
            `# スキャン深度: standard (標準・バランス)\n中核ロジックと高リスク領域(信頼境界・外部入力・状態遷移・データ処理・セキュリティ境界)を中心に、バランスよく調査・検証します。\n- 明らかにリスクの低い周辺ファイル・表示整形・定型コードは exclusions に理由付きで除外してよい(処理コードの${Math.round(state.modeProfile.maxExcludedCode * 100)}%まで除外可)。\n- 作業単位は目安(${state.suggestedUnits}個前後)に収め、重要な候補から順に verifier_dispatch で確実に検証する。`,
          ]
        : [
            `# スキャン深度: deep (徹底・網羅)\n自動生成物などを除き、プロジェクト全体のコードを漏れなく網羅し、エッジケース・兄弟実装の抜け漏れ・複数箇所にまたがる連鎖バグまで徹底的に調査・検証します。\n- 除外は自動生成物・ロックファイル・文書などに限定する(処理コードの${Math.round(state.modeProfile.maxExcludedCode * 100)}%以下)。\n- バグが見つかったら、関連領域や類似パターンの追加調査も plan_revise で積極的に行う。`,
          ];
  return {
    role: "chief",
    subject: "",
    system: system(),
    task: [
      `# 調査の条件\n対象: ${project.files.length}ファイル、${lines}行。予算: $${budget.limitUsd.toFixed(2)}。深度: ${state.mode}。作業者の推論: ${state.workerEffort}。\n作業単位の数の目安: ${state.suggestedUnits}個前後(上限${state.maxUnits}個)。単位を細かくするほど、同じ予算で読める量は減る。${state.budgetWarning ? `\n注意: ${state.budgetWarning}単位は大きめにまとめ、重要な領域の riskWeight を上げること。` : ""}`,
      ...modeLines,
      `# 環境\n${setupNotes(project.setup)}`,
      ...resumeLines,
      state.resumed && state.plan ? "coverage_status から始めてください。" : "project_profile から始めてください。",
    ].join("\n\n"),
    tools: [
      defineTool({
        name: "project_profile",
        description: "コードが集計した指標。フォルダごとの合計と、ファイルの一覧を返す。大きいときは dir や offset で絞る。",
        input: z.strictObject({
          dir: z.string().optional().describe("このフォルダの下だけを見る"),
          sort: z.enum(["risk", "lines", "path"]).optional().describe("既定は risk"),
          offset: z.int().min(0).optional(),
          limit: z.int().min(1).max(150).optional().describe("既定は60"),
        }),
        execute: ({ dir = "", sort = "risk", offset = 0, limit = 60 }) => {
          if (state.files.under(dir).length === 0) throw new ToolFailure("その場所に対象のファイルはありません。");
          return untrusted(renderProfile(profile.files, { dir, sort, offset, limit }));
        },
      }),
      ...workspaceTools(project, state.files, []),
      ...overviewTools(state),
      defineTool({
        name: "overview_write",
        description: "プロジェクト概要を書く。前の内容は置き換わる。書き足すだけなら overview_amend を使う。",
        input: z.strictObject({ text: z.string().trim().min(1).max(12_000) }),
        execute: ({ text }) => {
          state.setOverview(text);
          return "概要を保存しました。";
        },
      }),
      defineTool({
        name: "mapper_dispatch",
        description: "領域の構成と前提を調べる mapper を派遣する。報告は agents_wait で受け取る。",
        input: z.strictObject({
          area: z.string().trim().min(1).max(500).describe("調べるフォルダやファイル"),
          question: z.string().trim().min(1).max(1_000),
          effort: effortField,
        }),
        execute: mapperDispatcher(state, coordinator),
      }),
      defineTool({
        name: "plan_submit",
        description: "最初の計画を出す。漏れや誤りがあれば、足りないものの一覧とともに差し戻される。",
        input: z.strictObject({
          units: z.array(unitInput).min(1),
          exclusions: z.array(exclusionInput).optional(),
          rationale: z.string().trim().min(1).max(4_000).describe("配分の理由。報告書に載る"),
        }),
        execute: ({ units, exclusions = [], rationale }) => {
          const accepted = state.submitPlan({ units, exclusions, rationale });
          const warning = state.budgetWarning ? `\n注意: ${state.budgetWarning}重みの大きい単位から始めます。` : "";
          const ignored =
            state.lastIgnoredExclusions.length > 0
              ? `\n補足: 該当ファイルがなかった除外パターンは無視しました: ${state.lastIgnoredExclusions.join(", ")}`
              : "";
          return `計画を受け付けました。unit_dispatch で派遣してください。\n${unitList(accepted)}${warning}${ignored}`;
        },
      }),
      defineTool({
        name: "plan_revise",
        description:
          "計画を変える。units で作業単位を追加し、replace で pending か incomplete の単位を取り除いて置き換える。取り除いた単位のファイルは、units か exclusions に入れ直すこと。",
        input: z.strictObject({
          units: z.array(unitInput),
          replace: z.array(z.string()).optional().describe('例: ["u3"]'),
          exclusions: z.array(exclusionInput).optional(),
          reason: z.string().trim().min(1).max(1_000),
        }),
        execute: ({ units, replace = [], exclusions = [], reason }) => {
          const added = state.revisePlan({ units, replace, exclusions, reason });
          const ignored =
            state.lastIgnoredExclusions.length > 0
              ? `\n補足: 該当ファイルがなかった除外パターンは無視しました: ${state.lastIgnoredExclusions.join(", ")}`
              : "";
          return `計画を変えました。${added.length > 0 ? `追加した単位は unit_dispatch で派遣してください。\n${unitList(added)}` : ""}${ignored}`;
        },
      }),
      defineTool({
        name: "unit_dispatch",
        description: "作業単位に hunter を派遣する。すぐに戻り、報告は agents_wait で受け取る。hunter の並列数を超えた分は順番を待つ。",
        input: z.strictObject({
          unitIds: z.array(z.string()).optional().describe("省略すると、派遣できる単位すべてを重みの大きい順に派遣する"),
          effort: effortField,
        }),
        execute: ({ unitIds, effort }) => {
          if (!state.plan) throw new ToolFailure("計画がまだありません。先に plan_submit を呼んでください。");
          const units = unitIds
            ? [...new Set(unitIds)].map((id) => state.unit(id))
            : [...state.units.values()].sort((a, b) => b.unit.riskWeight - a.unit.riskWeight);
          const level = resolveWorkerEffort(state.workerEffort, effort);
          return dispatchAll(
            units,
            (u) => u.unit.id,
            (u) => state.dispatchable(u),
            (u) => `状態は${u.status}、試行${u.attempts}回(上限${state.maxAttempts}回)。未完了なら予算が足りない`,
            (u) => {
              u.effort = level;
              return dispatchHunter(state, coordinator(), u);
            },
            unitIds !== undefined ? "all" : "none",
          );
        },
      }),
      defineTool({
        name: "verifier_dispatch",
        description: "バグの候補に verifier を派遣し、再現か否定を試みさせる。報告は agents_wait で受け取る。予算の都合で一度に始められない分は、報告を受け取った後にもう一度呼ぶ。",
        input: z.strictObject({
          candidateIds: z.array(z.string()).optional().describe("省略すると、検証できる候補すべてを重大な順に派遣する"),
          effort: effortField,
        }),
        execute: ({ candidateIds, effort }) => {
          const level = resolveWorkerEffort(state.workerEffort, effort);
          const candidates = (candidateIds
            ? [...new Set(candidateIds)].map((id) => state.candidate(id))
            : [...state.candidates.values()]
          ).sort((a, b) => severityRank(a.candidate.severity) - severityRank(b.candidate.severity));
          const autoSettled = state.settleUnrunnable(candidates);
          const settledNote =
            autoSettled.length > 0
              ? `\n実行不能な環境のため verifier を起動せず open (could_not_run) として処理しました:\n${clip(autoSettled.join("\n"), 4_000)}`
              : "";
          const remaining = candidates.filter((c) => !c.finding);
          if (remaining.length === 0 && autoSettled.length > 0) {
            return `0件を派遣しました。${settledNote}`;
          }
          try {
            const dispatched = dispatchAll(
              remaining.length > 0 ? remaining : candidates,
              (c) => c.candidate.id,
              (c) => state.verifiable(c),
              (c) => state.whyNotVerifiable(c),
              (c) => {
                // Defer carving the budget until execution actually starts in startVerify so running verifiers can borrow while this candidate waits in the queue.
                c.effort = level;
                state.queueVerify(c);
                let allowance: Budget | undefined;
                const start = () => {
                  allowance = state.startVerify(c);
                  state.beginVerify(c);
                  return verifierSpec(state, c, allowance);
                };
                return coordinator().spawn(
                  `verifier ${c.candidate.id}`,
                  start,
                  (outcome) => state.endVerify(c, outcome, allowance),
                  "verify",
                  severityRank(c.candidate.severity),
                );
              },
              candidateIds !== undefined ? "all" : (c) => !c.finding && !c.running,
            );
            return `${dispatched}${settledNote}`;
          } catch (error) {
            if (autoSettled.length > 0 && error instanceof ToolFailure) {
              return `0件を派遣しました。${settledNote}\n${error.message}`;
            }
            throw error;
          }
        },
      }),
      defineTool({
        name: "coverage_status",
        description: "作業単位の状態、実際に読まれた割合、候補と検証の状況、残りの予算を返す。",
        input: z.strictObject({ offset: z.int().min(0).optional() }),
        execute: ({ offset = 0 }) => {
          const unfinishedFirst = [...state.units.values()].sort(
            (a, b) => Number(a.status === "done") - Number(b.status === "done"),
          );
          const candidatesOrdered = [...state.candidates.values()].sort(
            (a, b) => Number(Boolean(a.finding)) - Number(Boolean(b.finding)) || severityRank(a.candidate.severity) - severityRank(b.candidate.severity),
          );
          const rows = [
            ...unfinishedFirst.map((u) => describeUnit(state, u)),
            ...candidatesOrdered.map(({ candidate: c, finding, running }) => {
              const status = finding ? (finding.withdrawn ? "取り下げ" : `${finding.verdict.status}${finding.openReason ? ` (${finding.openReason})` : ""}`) : running ? "検証中" : "未検証";
              return `${c.id}\t${status}\t${c.severity}\t${showPath(c.file)}:${c.startLine}\t${clip(c.title, 150)}`;
            }),
          ];
          const count = (status: string) => unfinishedFirst.filter((u) => u.status === status).length;
          const vcap = state.verifyCapacity();
          const { text, next } = page(rows, offset, 200);
          return [
            `単位: done ${count("done")}、running ${count("running")}、pending ${count("pending")}、incomplete ${count("incomplete")}。検証枠: 派遣可能 ${vcap.dispatchable}件 / 検証中 ${vcap.running}件 / 予算待ち ${vcap.waitingBudget}件 (検証残高 $${vcap.fundsUsd.toFixed(3)})。費用: $${budget.spentUsd.toFixed(3)} / $${budget.limitUsd.toFixed(2)}`,
            untrusted(text || "計画も候補もまだありません。"),
            next === null ? "" : `続きは offset=${next}`,
          ].join("\n");
        },
      }),
    ],
    budget: state.reserve,
    // Chief stays at the vendor's literal high in every mode and phase.
    intensity: CHIEF_INTENSITY,
    maxTokens: 16_000,
    maxTurns: 200,
    wrapUp:
      "自分で読む調査はやめ、残りを片付けてください。計画がまだなら今ある情報で plan_submit、未着手の単位は unit_dispatch、未検証の候補は verifier_dispatch でまとめて派遣し、agents_wait で受け取ってから scan_finish を呼んでください。",
  };

  function mapperDispatcher(s: ScanState, c: () => Coordinator) {
    let count = 0;
    const limit = s.modeProfile.maxMappers;
    return (input: { area: string; question: string; effort?: Intensity }) => {
      if (count >= limit) throw new ToolFailure(`mapperは${limit}人までです。`);
      const allowance = s.startMapper();
      const id = c().spawn(`mapper ${clip(input.area, 100)}`, mapperSpec(s, input, allowance), () => {
        allowance.close();
        return undefined;
      });
      count++;
      progress(`Dispatched mapper: ${cap(input.area, 100)}`);
      return `${id} を派遣しました。agents_wait で報告を受け取ってください。`;
    };
  }
}

/** Dispatches ready items and reports why others were skipped. Fails if nothing could be dispatched. */
function dispatchAll<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  ready: (item: T) => boolean,
  whyNot: (item: T) => string,
  start: (item: T) => string,
  explain: "all" | "none" | ((item: T) => boolean),
): string {
  const started: string[] = [];
  const refused: string[] = [];
  for (const item of items) {
    // Re-check readiness before each item because every dispatch reduces the remaining budget.
    if (ready(item)) started.push(`${idOf(item)} → ${start(item)}`);
    else if (explain === "all" || (explain !== "none" && explain(item))) refused.push(`${idOf(item)}: ${whyNot(item)}`);
  }
  const reasons = refused.length > 0 ? `\n派遣できなかったもの:\n${clip(refused.join("\n"), 4_000)}` : "";
  if (started.length === 0) throw new ToolFailure(`派遣できるものがありません。${reasons}`);
  return `${started.length}件を派遣しました。\n${clip(started.join("\n"), 10_000)}${reasons}`;
}

function describeUnit(state: ScanState, u: UnitState): string {
  const read = Math.floor(state.checkUnit(u).ratio * 100);
  const retry = u.status === "incomplete" && state.dispatchable(u) ? "やり直し可" : "-";
  return `${u.unit.id}\t${u.status}\t読了${read}%\t${retry}\t重み${u.unit.riskWeight}\t${u.unit.files.length}ファイル\t${clip(u.unit.title, 100)}\t${clip(u.note.replaceAll("\n", " "), 200)}`;
}

function unitList(units: readonly UnitState[]): string {
  const { text, next } = page(
    units.map((u) => `${u.unit.id}\t${u.unit.files.length}ファイル\t${u.files.reduce((n, f) => n + f.lines, 0)}行\t${u.unit.title}`),
    0,
    300,
  );
  return next === null ? text : `${text}\nほか${units.length - next}単位`;
}
