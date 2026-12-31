import type { Budget } from "../engine/budget.ts";
import { agentFinish, type ChildSpec } from "../engine/coordinator.ts";
import { overviewTools, overviewSection } from "./common.ts";
import type { ScanState } from "./state.ts";
import { languageRule, UNTRUSTED_RULE } from "./text.ts";
import { ReadLog } from "./coverage.ts";
import { workerIntensity } from "./effort.ts";
import { workspaceTools } from "./workspace.ts";

const mapperReady = (delivered: ReadLog) => !delivered.isEmpty();

const system = () => `あなたは mapper。バグ調査の前に、担当領域の構成を調べて chief に報告する。読み取りだけを行い、バグ探しはしない。

報告に入れること(agent_finish の report、2,000字以内):
1. 主なファイルの役割と、処理の流れ
2. 外部からの入力が入る場所と、信頼境界
3. 常に成り立つべき条件(不変条件)と、その根拠のある場所(ファイル:行)
4. 壊れやすそうな場所と、確認できなかったこと

list_files、file_outline、search で当たりを付け、重要な箇所を read_file で読む。確かめていないことを事実として書かない。
ツールの引数は毎回検証される。エラーが返ったら、内容を読んで直すこと。
${languageRule()}
${UNTRUSTED_RULE}`;

/** Read-only scouting agent that maps an area before planning; shares overviewTools so findings aren't mixed with bug claims. */
export function mapperSpec(state: ScanState, input: { area: string; question: string }, budget: Budget): ChildSpec {
  const delivered = new ReadLog();
  return {
    role: "mapper",
    subject: input.area,
    system: system(),
    task: `# 担当領域\n${input.area}\n\n# 知りたいこと\n${input.question}\n\n${overviewSection(state)}`,
    tools: [...workspaceTools(state.deps.project, state.files, [], delivered), ...overviewTools(state), agentFinish],
    budget,
    intensity: workerIntensity({
      mode: state.mode,
      riskWeight: 5,
      readyToJudge: () => mapperReady(delivered),
      progress: () => state.deps.project.files.reduce((sum, file) => sum + delivered.readLines(file), 0),
    }),
    maxTokens: 12_000,
    maxTurns: 30,
  };
}
