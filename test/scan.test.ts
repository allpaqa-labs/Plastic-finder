import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentInfo, JudgeRepro, ProjectSandbox, RunnerVm, ScanEvent, ScanReport } from "../src/contracts.ts";
import { Gate } from "../src/engine/gate.ts";
import { describeCall } from "../src/engine/activity.ts";
import { writingIn } from "../src/i18n/index.ts";
import { ScriptedModel, type ScriptedReply } from "../src/model/scripted.ts";
import type { ModelRequest } from "../src/model/types.ts";
import { type LiveScan, runScan } from "../src/scan.ts";
import {
  assigned,
  deepseekPrices,
  fakeProfile,
  fakeProject,
  fakeStore,
  judgeWith,
  lastResults,
  linesOf,
  type Role,
  roleOf,
  taskOf,
  toolTexts,
  turnOf,
} from "./scan-fakes.ts";

type Script = (r: ModelRequest) => ScriptedReply | Promise<ScriptedReply>;
const use = (name: string, input: unknown = {}): ScriptedReply => ({ calls: [{ name, input }] });

/** Scripted model billed using DeepSeek rates; every reply emits `out` output tokens (including reasoning). */
const priced = (out: number, peak = true) => (script: Script) =>
  new ScriptedModel(async (r) => ({ outputTokens: out, ...(await script(r)) }), { prices: deepseekPrices(peak) });

const PLAN = {
  units: [
    { title: "本体", files: ["src/"], lens: "境界値", riskWeight: 5, reason: "中心の処理" },
    { title: "補助", files: ["lib/util.ts"], lens: "例外処理", riskWeight: 1, reason: "小さい" },
  ],
  exclusions: [{ path: "README.md", reason: "文章だけのファイル" }],
  rationale: "中心の処理に重みを付けた",
};
const FILES = { "src/a.ts": linesOf(50), "src/b.ts": linesOf(30), "lib/util.ts": linesOf(20), "README.md": "# 説明\n" };
const CANDIDATE = {
  title: "上限の判定が1つずれる",
  severity: "high",
  category: "境界値",
  file: "src/a.ts",
  startLine: 10,
  endLine: 12,
  description: "n が上限と同じとき、範囲外を読む。文書では上限を含まない。",
};
const EVIDENCE = {
  basis: "README の説明にある上限の定義",
  counterevidence: "README と既存テスト、呼び出し元を確認したが現行動作を意図する記述や上流ガードはない",
  trigger: "valid",
  severity: "high",
  severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high",
  explanation: "上限と同じ値で範囲外を読み、目印が出る",
  repro: { language: "javascript", code: "失敗する", control: "成功する", expectedOutput: "BUG_C1 returned 7" },
};

/** Chief script: submit plan, dispatch all units and candidates, and finish once nothing remains. */
const chief: Script = (r) => {
  const turn = turnOf(r);
  if (turn === 0) return use("overview_write", { text: "概要の本文" });
  if (turn === 1) return use("plan_submit", PLAN);
  if (turn === 2) return use("unit_dispatch");
  const last = lastResults(r).join("\n");
  if (last.includes("待つ相手がいません")) return use("scan_finish", { summary: "総括" });
  if (last.includes("unit_dispatch が必要")) return use("unit_dispatch");
  if (last.includes("verifier_dispatch が必要")) return use("verifier_dispatch");
  if (last.includes("まだ作業中") || last.includes("未読の報告") || last.includes("を派遣しました")) return use("agents_wait");
  if (last.includes('"active":[]')) return use("scan_finish", { summary: "総括" });
  return use("agents_wait");
};
const readAll = (r: ModelRequest): ScriptedReply => ({ calls: assigned(r).map((path) => ({ name: "read_file", input: { path } })) });
const hunter: Script = (r) => {
  const turn = turnOf(r);
  if (turn === 0) return readAll(r);
  if (turn === 1 && assigned(r).includes("src/a.ts")) return use("candidate_add", CANDIDATE);
  return use("agent_finish", { report: "読み終えた" });
};
const verifier: Script = (r) =>
  turnOf(r) === 0 ? use("read_file", { path: "src/a.ts" }) : use("evidence_submit", EVIDENCE);

async function scan(options: {
  scripts?: Partial<Record<Role, Script>>;
  judge?: JudgeRepro;
  budgetUsd?: number;
  maxParallel?: number;
  signal?: AbortSignal;
  pausable?: boolean;
  gate?: Gate;
  files?: Record<string, string>;
  model?: (script: Script) => ScriptedModel;
  collectProfile?: typeof fakeProfile;
  store?: ReturnType<typeof fakeStore>;
  /** Adjust the fake project before the scan starts. */
  adjust?: (project: ProjectSandbox) => void;
  /** Invoked on every event; `live` is undefined until `ready`. */
  onEvent?: (event: ScanEvent, live: LiveScan | undefined) => void;
} = {}) {
  const scripts: Record<Role, Script> = {
    chief,
    hunter,
    verifier,
    mapper: () => use("agent_finish", { report: "領域の構成" }),
    ...options.scripts,
  };
  const script: Script = (r) => scripts[roleOf(r)](r);
  const model = options.model?.(script) ?? new ScriptedModel(script);
  const fake = fakeProject(options.files ?? FILES);
  options.adjust?.(fake.project);
  const store = options.store ?? fakeStore();
  const progress: string[] = [];
  const events: ScanEvent[] = [];
  let live: LiveScan | undefined;
  const report: ScanReport = await runScan(
    {
      project: fake.project,
      model,
      judge: options.judge ?? judgeWith("confirmed").judge,
      collectProfile: options.collectProfile ?? fakeProfile,
      store: store.store,
    },
    {
      runId: "r1",
      target: "/t",
      budgetUsd: options.budgetUsd ?? 5,
      maxParallel: options.maxParallel ?? 2,
      signal: options.signal ?? new AbortController().signal,
      pausable: options.pausable ?? false,
      ...(options.gate && { gate: options.gate }),
      onProgress: (m) => progress.push(m),
      onReady: (l) => (live = l),
      onEvent(event) {
        events.push(event);
        options.onEvent?.(event, live);
      },
    },
  );
  const requests = (role: Role) => model.requests.filter((r) => roleOf(r) === role);
  return { report, model, store, requests, progress, events, live, ...fake };
}

test("計画、探索、検証、確定、報告まで通る", async () => {
  const { judge, seen } = judgeWith("confirmed");
  const { report, store, requests, project } = await scan({ judge });
  assert.equal(report.complete, true, report.summary);
  assert.equal(report.summary, "総括");
  assert.equal(report.overview, "概要の本文");
  assert.deepEqual(report.units.map((u) => [u.unit.id, u.status]), [["u1", "done"], ["u2", "done"]]);
  assert.deepEqual(report.findings.map((f) => [f.candidate.id, f.candidate.unitId, f.verdict.status]), [["c1", "u1", "confirmed"]]);
  assert.equal(report.findings[0]!.evidence?.basis, EVIDENCE.basis);
  assert.deepEqual(seen, ["失敗する"]);
  assert.deepEqual(report.coverage.find((c) => c.path === "src/a.ts"), { path: "src/a.ts", lines: 50, readLines: 50 });
  assert.equal(report.coverage.find((c) => c.path === "README.md")!.readLines, 0);
  assert.deepEqual(report.plan!.exclusions, PLAN.exclusions);
  assert.deepEqual(report.models, ["scripted"]);
  assert.ok(report.cost.spentUsd > 0 && report.cost.spentUsd <= 5);

  assert.deepEqual([...store.state.keys()].sort(), ["candidates", "files", "findings", "overview", "plan", "units"]);
  assert.deepEqual(store.state.get("files"), Object.fromEntries(project.files.map((f) => [f.path, f.hash])));
  assert.equal(report.summarized, true);
  assert.equal(report.findings[0]!.settled, true);
  assert.deepEqual(store.state.get("units"), report.units);
  assert.deepEqual(store.state.get("findings"), report.findings);
  assert.ok(store.events.some((e) => e.type === "tool_finished"));

  // Verifier receives only the candidate record, never the hunter's prose report
  const task = taskOf(requests("verifier")[0]!);
  assert.ok(task.includes(CANDIDATE.description) && task.includes("概要の本文"));
  assert.ok(!requests("verifier").some((r) => JSON.stringify(r.messages).includes("読み終えた")));
  // Role-inappropriate tools must not be exposed
  const names = (role: Role) => requests(role)[0]!.tools.map((t) => t.name);
  assert.ok(!names("chief").includes("runner_exec") && !names("chief").includes("evidence_submit"));
  assert.ok(!names("hunter").includes("evidence_submit") && !names("verifier").includes("candidate_add"));
});

test("漏れのある計画を差し戻し、足りないファイルを伝える", async () => {
  let refused = "";
  const { report } = await scan({
    scripts: {
      chief: (r) => {
        if (turnOf(r) === 0) return use("plan_submit", { ...PLAN, units: PLAN.units.slice(0, 1) });
        if (turnOf(r) === 1) refused = lastResults(r)[0]!;
        return chief(r);
      },
    },
  });
  assert.match(refused, /1ファイル[\s\S]*lib\/util\.ts/);
  assert.equal(report.complete, true);
});

test("計画前、未着手の単位、未検証の候補が残る間は終了を断る", async () => {
  const refusals: string[] = [];
  const early = (): ScriptedReply => use("scan_finish", { summary: "早すぎる" });
  const { report } = await scan({
    scripts: {
      chief: (r) => {
        const last = lastResults(r).join("\n");
        if (/計画がまだありません|予算が残っているので/.test(last)) refusals.push(last);
        if (turnOf(r) === 0) return early();
        if (turnOf(r) === 1) return use("plan_submit", PLAN);
        if (turnOf(r) === 2) return early();
        return chief(r);
      },
    },
  });
  assert.equal(refusals.length, 3);
  assert.match(refusals[0]!, /計画がまだ/);
  assert.match(refusals[1]!, /u1[\s\S]*u2/);
  assert.match(refusals[2]!, /c1/);
  assert.equal(report.summary, "総括");
  assert.equal(report.complete, true);
});

test("読まずに終えた担当分は、やり直しても完了にならず、最後は未完了として受け入れる", async () => {
  const { report, requests } = await scan({ scripts: { hunter: () => use("agent_finish", { report: "問題なし" }) } });
  assert.equal(report.complete, false);
  assert.equal(report.summary, "総括"); // Chief can still finish without deadlocking
  assert.deepEqual(report.units.map((u) => u.status), ["incomplete", "incomplete"]);
  assert.match(report.units[0]!.note, /Not enough of the code was actually read/);
  // 2 units × 2 attempts × (2 rejections + final acceptance)
  assert.equal(requests("hunter").length, 12);
  assert.ok(requests("hunter").some((r) => taskOf(r).includes("# やり直し")));
});

test("途中で終わった担当者の分は、全部読んでいても完了にしない", async () => {
  const { report } = await scan({
    scripts: {
      hunter: (r) => (turnOf(r) === 0 ? readAll(r) : turnOf(r) === 1 ? use("list_files") : { stop: "filtered" }),
    },
  });
  assert.deepEqual(report.units.map((u) => u.status), ["incomplete", "incomplete"]);
  assert.match(report.units[0]!.note, /filtered/);
  assert.equal(report.coverage.find((c) => c.path === "src/a.ts")!.readLines, 50); // Preserve recorded coverage
  assert.equal(report.complete, false);
});

test("候補を否定、または未解決として閉じられる。読まずに否定はできない", async () => {
  for (const status of ["ruled_out", "open"] as const) {
    let refused = "";
    const close = use("candidate_close", { status, ...(status === "open" && { openReason: "undecided" }), grounds: "呼び出し元の src/b.ts:3 で範囲を確かめているため起きない" });
    const { report } = await scan({
      scripts: {
        verifier: (r) => {
          if (turnOf(r) === 0) return close;
          refused = lastResults(r)[0]!;
          return turnOf(r) === 1 ? use("read_file", { path: "src/a.ts", startLine: 5, endLine: 20 }) : close;
        },
      },
      judge: judgeWith("confirmed").judge,
    });
    assert.equal(report.findings[0]!.verdict.status, status);
    assert.match(report.findings[0]!.verdict.reason, /src\/b\.ts:3/);
    assert.equal(report.complete, true);
    assert.equal(refused !== "", status === "ruled_out");
  }
});

test("前提を破った呼び出しでの再現は、判定にかけず、確定もさせない", async () => {
  const { judge, seen } = judgeWith("confirmed");
  const { report, requests } = await scan({
    judge,
    scripts: {
      verifier: (r) =>
        [
          use("read_file", { path: "src/a.ts" }),
          use("evidence_submit", { ...EVIDENCE, trigger: undefined }),
          use("evidence_submit", { ...EVIDENCE, trigger: "caller_misuse" }),
          use("candidate_close", { status: "open", openReason: "undecided", grounds: "仕様に、この値を拒否する規定がない。" }),
        ][turnOf(r)]!,
    },
  });
  assert.deepEqual(seen, []);
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.match(lastResults(requests("verifier").at(-1)!).join(), /前提を破った呼び出し/);
});

test("判定が通らなければ確定しない。直して再提出でき、回数には上限がある", async () => {
  const retry = judgeWith("open", "confirmed");
  const fixed = await scan({ judge: retry.judge });
  assert.equal(retry.seen.length, 2);
  assert.equal(fixed.report.findings[0]!.verdict.status, "confirmed");

  const never = judgeWith("open");
  const { report, requests } = await scan({
    judge: never.judge,
    scripts: {
      verifier: (r) =>
        lastResults(r)[0]?.includes("提出の上限に達して")
          ? use("candidate_close", { status: "open", openReason: "undecided", grounds: "4回試したが、目印が安定して出なかった" })
          : verifier(r),
    },
  });
  assert.equal(never.seen.length, 4);
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.equal(report.findings[0]!.verdict.runs.length, 1); // Keep the last execution record
  assert.ok(toolTexts(requests("verifier").at(-1)!).some((t) => t.includes("判定の理由")));
});

test("verifierが結論を出さずに終わったら、確定にせず未検証として報告する", async () => {
  const { report, requests } = await scan({
    judge: async () => {
      throw new Error("VMが起動しない");
    },
    scripts: { verifier: (r) => (turnOf(r) < 2 ? verifier(r) : { stop: "filtered" }) },
  });
  assert.equal(requests("verifier").filter((r) => turnOf(r) === 0).length, 2);
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.match(report.findings[0]!.verdict.reason, /Not verified/);
  assert.equal(report.findings[0]!.settled, undefined);
  assert.equal(report.summarized, true);
  assert.equal(report.complete, false);
});

test("計画を分け直し、発見の周辺を追加で調べられる", async () => {
  const { report } = await scan({
    scripts: {
      chief: (r) => {
        if (turnOf(r) === 2) {
          return use("plan_revise", {
            replace: ["u1"],
            units: ["src/a.ts", "src/b.ts"].map((f) => ({ title: f, files: [f], lens: "境界値", riskWeight: 3, reason: "分割" })),
            reason: "広すぎるため分けた",
          });
        }
        return turnOf(r) === 3 ? use("unit_dispatch") : chief(r);
      },
    },
  });
  assert.deepEqual(report.units.map((u) => [u.unit.id, u.status]), [["u2", "done"], ["u3", "done"], ["u4", "done"]]);
  assert.match(report.plan!.rationale, /広すぎるため分けた/);
  assert.equal(report.complete, true);
});

test("mapperの報告がchiefに届く", async () => {
  let seen = "";
  const { report } = await scan({
    scripts: {
      chief: (r) => {
        const turn = turnOf(r);
        if (turn === 0) return use("mapper_dispatch", { area: "src/", question: "入力はどこから入るか" });
        if (turn === 1) return use("agents_wait");
        if (turn === 2) {
          seen = lastResults(r)[0]!;
          return use("plan_submit", PLAN);
        }
        return turn === 3 ? use("unit_dispatch") : chief(r);
      },
    },
  });
  assert.match(seen, /領域の構成/);
  assert.equal(report.complete, true);
});

test("予算が尽きたら、上限を超えずに、できなかった分を正直に報告する", async () => {
  const { report } = await scan({
    budgetUsd: 0.2,
    scripts: { hunter: (r) => (turnOf(r) === 0 ? readAll(r) : { ...use("list_files"), costUsd: 0.009 }) },
  });
  assert.ok(report.cost.spentUsd <= 0.2 + 1e-9, String(report.cost.spentUsd));
  assert.equal(report.complete, false);
  assert.ok(report.units.every((u) => u.status === "incomplete" && u.note.includes("budget")), JSON.stringify(report.units));
});

test("chiefの予算が尽きても、固まらずに報告を返す", async () => {
  const { report } = await scan({ budgetUsd: 1, scripts: { chief: () => ({ ...use("project_profile"), costUsd: 0.01 }) } });
  assert.match(report.summary, /ended early[\s\S]*budget/);
  assert.equal(report.summarized, false);
  assert.deepEqual([report.complete, report.plan, report.units.length], [false, null, 0]);
  assert.ok(report.cost.spentUsd <= 1 + 1e-9);
});

test("0.5ドルの予算でも、実際の料金の見積もりで数ファイルの調査が最後まで進む", async () => {
  const { report, model } = await scan({
    budgetUsd: 0.5,
    files: { ...FILES, "src/a.ts": linesOf(800), "src/b.ts": linesOf(400) },
    model: priced(3_000),
  });
  assert.equal(report.complete, true, JSON.stringify([report.summary, report.units.map((u) => u.note)]));
  assert.equal(report.findings[0]!.verdict.status, "confirmed");
  assert.ok(report.cost.spentUsd < 0.5);
  assert.ok(model.requests.every((r) => r.maxTokens >= (roleOf(r) === "chief" ? 4_096 : 8_192) && r.maxTokens <= 24_000));
});

test("ごく小さい予算では、何も呼ばずに未完了として終わる", async () => {
  const { report, model } = await scan({ budgetUsd: 0.001, model: priced(1_000) });
  assert.equal(model.requests.length, 0);
  assert.equal(report.complete, false);
  assert.match(report.summary, /budget/);
});

test("中断すると、すぐに途中までの報告を返し、VMを閉じる", async () => {
  const c = new AbortController();
  const startedAt = Date.now();
  const { report, runners } = await scan({
    signal: c.signal,
    scripts: {
      hunter: (r) => {
        if (turnOf(r) === 0) return readAll(r);
        if (assigned(r).includes("lib/util.ts")) return use("agent_finish", { report: "ok" });
        if (turnOf(r) === 1) return use("candidate_add", CANDIDATE);
        setTimeout(() => c.abort(new Error("利用者が中断")), 20);
        return { delayMs: 60_000, ...use("agent_finish", { report: "x" }) };
      },
    },
  });
  assert.ok(Date.now() - startedAt < 5_000);
  assert.equal(report.complete, false);
  assert.match(report.summary, /Interrupted[\s\S]*利用者が中断/);
  assert.deepEqual(report.units.map((u) => u.status), ["incomplete", "done"]);
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.equal(runners.opened, runners.closed);
});

test("判定中に中断したら、後から確定が届いても採用しない", async () => {
  const c = new AbortController();
  const { report } = await scan({
    signal: c.signal,
    judge: async () => {
      c.abort(new Error("中断"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { status: "confirmed", reason: "遅れて届いた", runs: [] };
    },
  });
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.equal(report.complete, false);
});

test("始める前の中断、対象なし、集計の失敗、記録の失敗でも報告を返す", async () => {
  const aborted = await scan({ signal: AbortSignal.abort(new Error("利用者が中断")) });
  assert.match(aborted.report.summary, /利用者が中断/);
  assert.equal(aborted.model.requests.length, 0);

  const empty = await scan({ files: {} });
  assert.equal(empty.report.complete, false);
  assert.equal(empty.model.requests.length, 0);

  const profile = await scan({ collectProfile: () => Promise.reject(new Error("集計エラー")) });
  assert.equal(profile.report.complete, true);
  assert.match(profile.report.summary, /集計エラー/);

  const store = fakeStore();
  store.store.appendEvent = () => {
    throw new Error("ディスクがいっぱい");
  };
  const broken = await scan({ store });
  assert.equal(broken.report.complete, true);
  assert.equal(broken.report.summary.split("ディスクがいっぱい").length, 2);
});

test("候補の登録では、行の範囲、読んだかどうか、重複を確かめる", async () => {
  const results: string[] = [];
  await scan({
    scripts: {
      hunter: (r) => {
        if (!assigned(r).includes("src/a.ts")) return hunter(r);
        // Adding a candidate in the same turn as read_file fails because the read result has not been seen yet
        if (turnOf(r) === 0) return { calls: [...readAll(r).calls!.slice(0, 1), { name: "candidate_add", input: CANDIDATE }] };
        if (turnOf(r) === 1) return (results.push(lastResults(r)[1]!), readAll(r));
        if (turnOf(r) === 2) {
          return {
            calls: [{ ...CANDIDATE, endLine: 999 }, { ...CANDIDATE, file: "../x" }, CANDIDATE, CANDIDATE].map((input) => ({ name: "candidate_add", input })),
          };
        }
        if (turnOf(r) === 3) results.push(...lastResults(r));
        return use("agent_finish", { report: "ok" });
      },
    },
  });
  assert.match(results[0]!, /まだ読んでいません/);
  assert.match(results[1]!, /全50行/);
  assert.match(results[2]!, /対象にありません/);
  assert.match(results[3]!, /c1 として登録/);
  assert.match(results[4]!, /登録済み/);
});

test("読むのと同時に終えても、調査済みや否定にはならない", async () => {
  const refused: string[] = [];
  const { report, requests } = await scan({
    scripts: {
      hunter: (r) => {
        refused.push(...lastResults(r).filter((t) => t.includes("まだ終えられません")));
        if (!assigned(r).includes("src/a.ts")) return hunter(r);
        const calls = [...readAll(r).calls!, { name: "agent_finish", input: { report: "問題なし" } }];
        return turnOf(r) === 1 ? { calls: [{ name: "candidate_add", input: CANDIDATE }, calls.at(-1)!] } : { calls };
      },
      verifier: (r) => {
        refused.push(...lastResults(r).filter((t) => t.includes("読まずに否定")));
        const close = { name: "candidate_close", input: { status: "ruled_out", grounds: "呼び出し元で範囲を確かめている" } };
        return { calls: [...(turnOf(r) === 0 ? [{ name: "read_file", input: { path: "src/a.ts" } }] : []), close] };
      },
    },
  });
  assert.equal(refused.length, 2);
  assert.match(refused[0]!, /担当行の0%[\s\S]*次の応答では read_file だけ/);
  assert.equal(requests("verifier").length, 2);
  assert.equal(report.complete, true);
});

test("未完了の単位を除外で隠すことはできない", async () => {
  let refused = "";
  const { report } = await scan({
    scripts: {
      hunter: (r) => (assigned(r).includes("lib/util.ts") ? { stop: "filtered" } : hunter(r)),
      chief: (r) => {
        const last = lastResults(r).join("\n");
        if (last.includes("一度調査を始めた")) refused = last;
        if (!refused && last.includes('"active":[]')) {
          return use("plan_revise", { units: [], replace: ["u2"], exclusions: [{ path: "lib/util.ts", reason: "完了できなかったため" }], reason: "除外" });
        }
        return refused && last === refused ? use("scan_finish", { summary: "x" }) : chief(r);
      },
    },
  });
  assert.match(refused, /lib\/util\.ts/);
  assert.equal(report.complete, false);
  assert.deepEqual(report.units.map((u) => u.status), ["done", "incomplete"]);
});

test("とても長い行のあるファイルも、案内に従えば調査済みになる", async () => {
  const { report } = await scan({
    files: { ...FILES, "lib/util.ts": "x".repeat(60_000) + "\n" },
    scripts: {
      hunter: (r) => {
        const next = /続きは startLine=(\d+), startColumn=(\d+)/.exec(lastResults(r).join("\n"));
        if (next) return use("read_file", { path: "lib/util.ts", startLine: Number(next[1]), startColumn: Number(next[2]) });
        return assigned(r).includes("lib/util.ts") && turnOf(r) > 0 ? use("agent_finish", { report: "ok" }) : hunter(r);
      },
    },
  });
  assert.equal(report.complete, true, JSON.stringify(report.units));
  assert.equal(report.coverage.find((c) => c.path === "lib/util.ts")!.readLines, 1);
});

// ───── Scale and budget simulations ─────
// Assumptions: 3.5 bytes/token, 1,500 or 3,000 output tokens per turn (including reasoning), prompt caching across turns.
// Pricing reflects DeepSeek rates as of 2026-12-28. Each file has 100 lines of 42 bytes.

const LINE = "  const value = compute(input, index);  //";
const sized = (files: number, dirs: number) =>
  Object.fromEntries(Array.from({ length: files }, (_, i) => [`d${i % dirs}/f${i}.ts`, `${LINE}\n`.repeat(100)]));

/** Read assigned files 1 or 16 at a time; comply with wrap-up nudges and keep reading after rejections. */
const reader = (perTurn: number): Script => (r) => {
  const refused = lastResults(r).some((t) => t.includes("まだ終えられません"));
  if (!refused && r.messages.some((m) => m.role === "user" && m.content.includes("上限が近づいています"))) return use("agent_finish", { report: "途中" });
  const texts = toolTexts(r).join("\n");
  const todo = assigned(r).flatMap((path) => {
    const at = [...texts.matchAll(new RegExp(`\\n${path} の\\d+-(\\d+)行`, "g"))].map((m) => Number(m[1]));
    const read = Math.max(0, ...at);
    return read < 100 ? [{ path, startLine: read + 1 }] : [];
  });
  if (todo.length === 0) return use("agent_finish", { report: "ok" });
  return { calls: todo.slice(0, perTurn).map((input) => ({ name: "read_file", input })) };
};

async function simulate(files: number, dirs: number, perTurn: number, peak: boolean, budgetUsd = 1) {
  const units = Array.from({ length: dirs }, (_, i) => ({ title: `d${i}`, files: [`d${i}/`], lens: "l", riskWeight: 5, reason: "r" }));
  const { report, requests, progress } = await scan({
    budgetUsd,
    files: sized(files, dirs),
    model: priced(1_500, peak),
    scripts: { hunter: reader(perTurn), chief: (r) => (turnOf(r) === 1 ? use("plan_submit", { units, rationale: "r" }) : chief(r)) },
  });
  // Every line counted as read must actually have appeared in a model request's tool outputs
  const sent = new Set(requests("hunter").flatMap((r) => toolTexts(r).flatMap((t) => [...t.matchAll(/\n(\S+) の\d+-\d+行/g)].map((m) => m[1]!))));
  for (const c of report.coverage) if (c.readLines > 0) assert.ok(sent.has(c.path), c.path);
  assert.ok(report.cost.spentUsd <= budgetUsd + 1e-9, String(report.cost.spentUsd));
  return { report, progress, done: report.units.filter((u) => u.status === "done").length };
}

test("1ドルで100ファイル: 1つずつ読んでも、まとめて読んでも、混雑時でも最後まで終わる", async () => {
  for (const perTurn of [1, 16]) {
    for (const peak of [false, true]) {
      const { report } = await simulate(100, 5, perTurn, peak);
      assert.equal(report.complete, true, `${perTurn} ${peak} ${JSON.stringify(report.units.map((u) => u.note))}`);
    }
  }
});

test("1ドルで1,000ファイル: まとめて読めば混雑時でも終わり、1つずつでも費用に見合う数の単位が終わる", async () => {
  for (const peak of [false, true]) {
    const { report } = await simulate(1_000, 20, 16, peak);
    assert.equal(report.complete, true, `${peak} ${JSON.stringify(report.units.map((u) => [u.status, u.note]))}`);
  }
  // Reading 1 file at a time would cost ~$1.40 off-peak and ~$2.80 at peak for all 1,000 files
  const off = await simulate(1_000, 20, 1, false);
  const peak = await simulate(1_000, 20, 1, true);
  assert.ok(off.done >= 8, String(off.done));
  assert.ok(peak.done >= 3, String(peak.done));
  assert.equal(off.report.complete, false);
  assert.ok(off.report.units.filter((u) => u.status === "pending").every((u) => u.note.includes("Not started: not enough budget")));
});

test("予算を無制限にすると上限なしで最後まで完了し、limitUsd は null になる", async () => {
  const { report } = await scan({ budgetUsd: Infinity });
  assert.equal(report.complete, true);
  assert.equal(report.cost.limitUsd, null);
  assert.ok(report.cost.spentUsd > 0);
});

test("1ドルで候補が1件、6件、16件: どれも結論が出る", async () => {
  for (const count of [1, 6, 16]) {
    const { report, requests } = await scan({
      budgetUsd: 1,
      files: { "src/a.ts": `${LINE}\n`.repeat(500), "src/b.ts": `${LINE}\n`.repeat(500), "lib/util.ts": "x\n", "README.md": "x\n" },
      model: priced(3_000),
      scripts: {
        hunter: (r) => {
          if (turnOf(r) !== 1 || !assigned(r).includes("src/a.ts")) return hunter(r);
          return { calls: Array.from({ length: count }, (_, i) => ({ name: "candidate_add", input: { ...CANDIDATE, startLine: i + 1, endLine: i + 1 } })) };
        },
        // Read 2 files and run 3 experiments before submitting evidence
        verifier: (r) => {
          const turn = turnOf(r);
          if (turn < 2) return use("read_file", { path: ["src/a.ts", "src/b.ts"][turn] });
          return turn < 5 ? use("runner_exec", { language: "javascript", code: "x".repeat(800) }) : use("evidence_submit", EVIDENCE);
        },
      },
    });
    assert.equal(report.complete, true, `${count} ${JSON.stringify(report.findings.map((f) => f.verdict.reason))}`);
    assert.equal(report.findings.filter((f) => f.verdict.status === "confirmed").length, count);
    assert.ok(requests("verifier").every((r) => r.maxTokens >= 8_192));
  }
});

// ───── Events for the UI ─────

/** Verify balanced agent_started/activity/agent_ended lifecycle events and return agents in start order plus peak concurrency. */
function staffOf(events: readonly ScanEvent[]) {
  const agents: AgentInfo[] = [];
  const active = new Set<string>();
  let most = 0;
  for (const e of events) {
    if (e.type === "agent_started") {
      assert.ok(!agents.some((a) => a.id === e.agent.id));
      agents.push(e.agent);
      active.add(e.agent.id);
    }
    if (e.type === "activity") assert.ok(active.has(e.id), `${e.id}: ${e.text}`);
    if (e.type === "agent_ended") assert.ok(active.delete(e.id));
    most = Math.max(most, active.size);
  }
  assert.deepEqual([...active], []);
  return { agents, most };
}

test("担当者の出入り、していること、費用を、起きた順に伝える", async () => {
  const files = { "a.ts": linesOf(20), "b.ts": linesOf(20), "c.ts": linesOf(20), "d.ts": linesOf(20) };
  const units = Object.keys(files).map((path) => ({ ...PLAN.units[0]!, title: path, files: [path] }));
  const { events, report } = await scan({
    files,
    model: priced(500),
    scripts: {
      chief: (r) => (turnOf(r) === 0 ? use("mapper_dispatch", { area: "src/", question: "構成" }) : turnOf(r) === 1 ? use("plan_submit", { ...PLAN, units, exclusions: [] }) : chief(r)),
      hunter: (r) => (turnOf(r) === 0 ? readAll(r) : turnOf(r) === 1 && assigned(r)[0] === "a.ts" ? use("candidate_add", { ...CANDIDATE, file: "a.ts" }) : use("agent_finish", { report: "ok" })),
      verifier: (r) => (turnOf(r) === 0 ? use("read_file", { path: "a.ts" }) : use("evidence_submit", EVIDENCE)),
    },
  });
  assert.equal(report.complete, true);
  assert.equal(events[0]!.type, "ready");
  const { agents, most } = staffOf(events);
  assert.deepEqual(agents[0], { id: "chief", role: "chief", subject: "" });
  assert.deepEqual(agents.slice(1).map((a) => `${a.role} ${a.subject}`).sort(), ["hunter u1", "hunter u2", "hunter u3", "hunter u4", "mapper src/", "verifier c1"]);
  assert.equal(most, 3); // Chief + 2 concurrent slots; queued agents are not emitted until started
  const doing = events.flatMap((e) => (e.type === "activity" && e.id === "chief" ? [e.text] : []));
  for (const text of ["Thinking", "Sending a mapper to src/", "Submitting the plan", "Assigning the work units", "Waiting for reports", "Sending the candidates to verification", "Finishing the scan"]) {
    assert.ok(doing.includes(text), text);
  }
  const costs = events.flatMap((e) => (e.type === "cost" ? [e.spentUsd] : []));
  assert.deepEqual(costs, [...new Set(costs)].sort((a, b) => a - b));
  assert.equal(costs.at(-1), report.cost.spentUsd);
});

test("途中経過はいつでも取り出せ、作業中にも読んだ行が増え、後から変わらない", async () => {
  const taken: Array<[ScanReport, ScanReport]> = [];
  const { report, live, events } = await scan({
    onEvent(event, live) {
      if (event.type === "ready") assert.ok(live);
      if (event.type !== "ready" && event.type !== "changed") return;
      const now = live!.snapshot();
      taken.push([now, structuredClone(now)]);
    },
    scripts: {
      hunter: (r) => {
        if (!assigned(r).includes("src/a.ts")) return hunter(r);
        const turn = turnOf(r);
        if (turn === 0) return use("read_file", { path: "src/a.ts", startLine: 1, endLine: 20 });
        if (turn === 1) return use("read_file", { path: "src/a.ts", startLine: 21, endLine: 50 });
        if (turn === 2) return use("read_file", { path: "src/b.ts" });
        return turn === 3 ? use("candidate_add", CANDIDATE) : use("agent_finish", { report: "ok" });
      },
    },
  });
  for (const [now, copy] of taken) {
    assert.deepEqual(now, copy);
    assert.deepEqual([now.runId, now.complete, now.summary, "summarized" in now && now.summarized], ["r1", false, "", false]);
  }
  const shots = taken.map(([now]) => now);
  assert.equal(shots[0]!.plan, null);
  assert.equal(shots.find((s) => s.overview)!.overview, "概要の本文");
  const steps = <T>(values: T[]) => values.filter((v, i) => v !== values[i - 1]);
  assert.deepEqual(steps(shots.flatMap((s) => s.units[0]?.status ?? [])), ["pending", "running", "done"]);
  const running = shots.filter((s) => s.units[0]?.status === "running");
  assert.deepEqual(steps(running.map((s) => s.coverage.find((c) => c.path === "src/a.ts")!.readLines)), [0, 20, 50]);
  assert.deepEqual(steps(shots.flatMap((s) => s.findings[0]?.verdict.status ?? [])), ["open", "confirmed"]);

  // Snapshot remains usable even after chief ends
  assert.ok(events.some((e) => e.type === "agent_ended" && e.id === "chief"));
  const last = live!.snapshot();
  for (const key of ["plan", "units", "findings", "coverage", "cost", "models"] as const) assert.deepEqual(last[key], report[key], key);
  assert.equal(last.complete, false);
});

test("途中で止めても、始まった担当者は全員終わり、待っていた人は出てこない", async () => {
  const c = new AbortController();
  const { events, report, live } = await scan({
    signal: c.signal,
    files: { ...FILES, "src/c.ts": linesOf(10) },
    scripts: {
      chief: (r) => (turnOf(r) === 1 ? use("plan_submit", { ...PLAN, units: ["src/a.ts", "src/b.ts", "src/c.ts", "lib/util.ts"].map((path) => ({ ...PLAN.units[0]!, title: path, files: [path] })) }) : chief(r)),
      hunter: async () => {
        setImmediate(() => c.abort(new Error("中断")));
        return { delayMs: 60_000 };
      },
    },
  });
  assert.equal(staffOf(events).agents.length, 3);
  assert.deepEqual(live!.snapshot().units.map((u) => u.status), report.units.map((u) => u.status));
});

test("始められなければ ready を出さず、準備中の警告は ready の後に出す", async () => {
  const stopped = await scan({ signal: AbortSignal.abort(new Error("中断")) });
  const empty = await scan({ files: {} });
  for (const { events, live } of [stopped, empty]) {
    assert.equal(live, undefined);
    assert.ok(!events.some((e) => e.type === "ready" || e.type === "agent_started"));
  }
  const { events, progress } = await scan({ collectProfile: () => Promise.reject(new Error("集計の失敗")) });
  assert.equal(events[0]!.type, "ready");
  const note = events.find((e) => e.type === "note")!;
  assert.match(note.message, /集計の失敗/);
  assert.ok(progress.includes(note.message));
});

test("どの担当者のどのツールにも、していることの文がある", async () => {
  const { model } = await scan({
    scripts: { chief: (r) => (turnOf(r) === 0 ? use("mapper_dispatch", { area: "src/", question: "構成" }) : turnOf(r) === 1 ? use("plan_submit", PLAN) : chief(r)) },
  });
  const seen = new Map(model.requests.map((r) => [roleOf(r), r.tools.map((t) => t.name)]));
  assert.deepEqual([...seen.keys()].sort(), ["chief", "hunter", "mapper", "verifier"]);
  assert.ok(seen.get("chief")!.length >= 16);
  for (const name of new Set([...seen.values()].flat())) assert.doesNotMatch(describeCall(name, "{}"), /^Using /, name);
  assert.equal(describeCall("unit_dispatch", '{"unitIds":["u1","u2",3]}'), "Assigning u1, u2");
  assert.equal(describeCall("agent_stop", '{"id":"agent-2"}'), "Stopping agent-2");
});

// ───── Pausing on budget exhaustion ─────

const SMALL = { "a.ts": linesOf(40), "b.ts": linesOf(40), "c.ts": linesOf(40), "d.ts": linesOf(40) };
/** Scan that exhausts its budget across all units with 3 candidates left; `decide` runs on each pause. */
async function tight(decide: (live: LiveScan, pause: number) => void, options: Parameters<typeof scan>[0] = {}) {
  const active = new Set<string>();
  let calls = 0;
  const callsAtPause: number[] = [];
  const result = await scan({
    budgetUsd: 0.15,
    files: SMALL,
    pausable: true,
    model: (script) => new ScriptedModel(async (r) => (calls++, { outputTokens: { chief: 500, mapper: 500, hunter: 6_000, verifier: 5_000 }[roleOf(r)], ...(await script(r)) }), { prices: deepseekPrices() }),
    ...options,
    scripts: {
      chief: (r) => (turnOf(r) === 0 ? use("plan_submit", { ...PLAN, units: Object.keys(SMALL).map((path) => ({ ...PLAN.units[0]!, title: path, files: [path] })), exclusions: [] }) : turnOf(r) === 1 ? use("unit_dispatch") : chief(r)),
      hunter: (r) => (turnOf(r) === 0 ? readAll(r) : turnOf(r) === 1 ? use("candidate_add", { ...CANDIDATE, file: assigned(r)[0] }) : use("agent_finish", { report: "ok" })),
      verifier: (r) => (turnOf(r) === 0 ? use("read_file", { path: "a.ts" }) : use("candidate_close", { status: "open", openReason: "undecided", grounds: "どちらとも決められなかった理由" })),
      ...options.scripts,
    },
    onEvent(event, live) {
      if (event.type === "agent_started") active.add(event.agent.id);
      if (event.type === "agent_ended") active.delete(event.id);
      if (event.type === "paused") {
        // Under Strix-style context-preserving pause, subagents may stay parked in `active` with their context intact.
        assert.ok(active.has("chief"));
        const { cost } = live!.snapshot();
        assert.ok(cost.limitUsd !== null && cost.spentUsd <= cost.limitUsd + 1e-9);
        decide(live!, callsAtPause.push(calls));
      }
      options.onEvent?.(event, live);
    },
  });
  assert.ok(result.report.cost.limitUsd !== null && result.report.cost.spentUsd <= result.report.cost.limitUsd + 1e-9);
  const decisions = result.events.filter((e) => e.type === "paused" || e.type === "resumed");
  return { ...result, decisions, callsAtPause };
}

test("予算が尽きたらコンテキストを保持したまま判断を待ち、足されたら残りを調べて完了する", async () => {
  const limits: number[] = [];
  const { report, decisions } = await tight(
    (live) => {
      for (const bad of [0, -1, NaN, Infinity]) live.resume(bad);
      live.resume(0.1);
      // Only the first decision takes effect
      live.resume(5);
      live.finish();
    },
    {
      onEvent(event, live) {
        // No-op when not currently paused
        if (event.type === "ready" || event.type === "resumed") (live!.resume(3), live!.finish());
        if (event.type === "resumed") limits.push(live!.snapshot().cost.limitUsd!);
      },
    },
  );
  assert.equal(decisions.filter((e) => e.type === "paused").length, 1);
  assert.deepEqual([limits, report.cost.limitUsd], [[0.25], 0.25]);
  assert.equal(report.complete, true);
  assert.equal(report.summary, "総括");
});

test("待っているときに終えると、追加の予算を要求せず、そこまでの結果を残して終わる", async () => {
  const { report, decisions } = await tight((live) => (live.finish(), live.resume(1)));
  assert.equal(decisions.length, 1);
  assert.deepEqual([report.summarized, report.complete, report.cost.limitUsd], [false, false, 0.15]);
  assert.match(report.summary, /^The scan ended early\. .*cost limit/);
  assert.ok(report.units.some((u) => u.status === "done"));
  assert.ok(report.cost.spentUsd <= 0.15 + 1e-9);

  // A run that cannot pause keeps 10% for the chief, so it still gets a summary.
  const plain = await tight(() => assert.fail("待たない"), { pausable: false });
  assert.deepEqual(plain.decisions, []);
  assert.deepEqual([plain.report.summarized, plain.report.complete], [true, false]);
});

test("chiefの費用が作業中に尽きても待ち、足されたら続ける", async () => {
  let burned = false;
  const { report, decisions } = await tight((live) => ((burned = true), live.resume(0.3)), {
    scripts: {
      // Immediately after dispatching, only chief burns through budget by over-thinking
      chief: (r) => {
        if (turnOf(r) === 0) return use("plan_submit", { ...PLAN, units: Object.keys(SMALL).map((path) => ({ ...PLAN.units[0]!, title: path, files: [path] })), exclusions: [] });
        if (turnOf(r) === 1) return use("unit_dispatch");
        return burned ? chief(r) : { ...use("coverage_status"), outputTokens: 4_000 };
      },
    },
  });
  assert.equal(burned, true);
  assert.equal(decisions[0]!.type, "paused");
  assert.equal(report.complete, true, report.summary);
});

test("計画の前に費用が尽きても待ち、足されたら計画から続け、終えれば予算切れとして終わる", async () => {
  let funded = false;
  const plan = use("plan_submit", { ...PLAN, units: [{ ...PLAN.units[0]!, files: ["a.ts", "b.ts", "c.ts", "d.ts"] }], exclusions: [] });
  const script = (r: ModelRequest) => {
    if (!funded) return { ...use("project_profile"), outputTokens: 3_000 };
    if (!r.messages.some((m) => m.role === "tool" && m.content.startsWith("計画を受け付けました"))) return plan;
    return lastResults(r)[0]!.startsWith("計画を受け付けました") ? use("unit_dispatch") : chief(r);
  };
  const more = await tight((live) => ((funded = true), live.resume(0.5)), { scripts: { chief: script } });
  assert.deepEqual(more.decisions, [{ type: "paused", units: 0, candidates: 0 }, { type: "resumed", limitUsd: 0.65 }]);
  assert.equal(more.report.complete, true, more.report.summary);
  funded = false;
  const over = await tight((live) => live.finish(), { scripts: { chief: script } });
  assert.match(over.report.summary, /ended early\. Chief status budget/);
  assert.deepEqual([over.decisions.length, over.report.plan], [1, null]);
});

test("何度でも待って再開でき、足した額が最低限でも、毎回誰かが動く", async () => {
  // ~1x and ~2x the minimum resume top-up; paused subagents keep context and make progress on each top-up
  for (const extraUsd of [0.0205, 0.04]) {
    let modelCalls = 0;
    const { decisions } = await tight(
      (live, pause) => {
        if (pause > 1) assert.ok(modelCalls > 0, `${pause}回目`);
        modelCalls = 0;
        if (pause < 5) live.resume(extraUsd);
        else live.finish();
      },
      {
        onEvent: (e) => e.type === "cost" && modelCalls++,
        // Each verifier keeps running so every top-up is spent before the next pause
        scripts: { verifier: () => ({ ...use("read_file", { path: "a.ts" }), outputTokens: 6_000 }) },
      },
    );
    assert.equal(decisions.filter((e) => e.type === "paused").length, 5);
  }
});

test("待っている間に止めると、すぐに終わり、そこまでの報告が残る", async () => {
  const outOfPlan: Script = () => ({ ...use("project_profile"), outputTokens: 3_000 });
  for (const scripts of [{}, { chief: outOfPlan }]) {
    const c = new AbortController();
    const { report, decisions, live } = await tight(() => setImmediate(() => c.abort(new Error("利用者が中断"))), { signal: c.signal, scripts });
    live!.resume(1);
    assert.equal(decisions.length, 1);
    assert.match(report.summary, /Interrupted: 利用者が中断/);
    assert.deepEqual([report.complete, report.cost.limitUsd], [false, 0.15]);
  }
});

test("一時停止: どの時点で止めても、止まっている間は1度もモデルを呼ばず、再開すれば止めないときと同じ結果になる", async () => {
  const result = ({ report }: Awaited<ReturnType<typeof scan>>) => [report.complete, report.summary, report.units.map((u) => u.status), report.findings.map((f) => f.verdict.status), report.cost.limitUsd];
  const plain = await scan();
  const total = plain.model.requests.length;
  for (let at = 0; at <= total; at++) {
    let calls = 0;
    let holds = 0;
    const gate: Gate = new Gate(() => {
      holds++;
      const before = calls;
      setTimeout(() => {
        assert.equal(calls, before, `${at}回目で止めた後`);
        gate.open();
      }, 8);
    });
    if (at === 0) gate.close();
    const paused = await scan({
      gate,
      model: (script) => new ScriptedModel((r) => {
        if (++calls === at) gate.close();
        return script(r);
      }),
    });
    assert.deepEqual(result(paused), result(plain));
    // Pausing during the very last call lets the scan finish immediately
    if (at < total) assert.equal(holds, 1);
  }
});

test("一時停止: 止まったまま再開しても終えてもそこまでの報告が残る", async () => {
  for (const resume of [true, false]) {
    const c = new AbortController();
    let calls = 0;
    let before = 0;
    const gate: Gate = new Gate(() => {
      before = calls;
      setTimeout(() => (resume ? gate.open() : c.abort(new Error("利用者が中断"))), 8);
    });
    const { report } = await scan({
      gate, signal: c.signal,
      model: (script) => new ScriptedModel((r) => {
        if (++calls === 4) gate.close();
        return script(r);
      }),
    });
    assert.equal(report.units.length, PLAN.units.length);
    if (resume) assert.equal(report.complete, true);
    else assert.deepEqual([calls, report.complete, /Interrupted: 利用者が中断/.test(report.summary)], [before, false, true]);
  }
});

test("一時停止: 止めている間に予算が尽きても、再開してから尋ねる", async () => {
  const log: string[] = [];
  const gate: Gate = new Gate(() => (log.push("held"), setTimeout(() => (log.push("open"), gate.open()), 20)));
  await tight((live) => (log.push("paused"), live.finish()), { gate, onEvent: (e) => void (e.type === "activity" && e.text === "Finishing the scan" && !log.length && gate.close()) });
  assert.deepEqual(log, ["held", "open", "paused"]);
});

test("予算を足しても進まないときは待たない", async () => {
  const none = () => assert.fail("待たない");
  // Units rejected twice for not reading, and candidates terminated twice by content filter
  await tight(none, { budgetUsd: 5, scripts: { hunter: () => use("agent_finish", { report: "問題なし" }) } });
  const { report } = await tight(none, { budgetUsd: 5, scripts: { verifier: () => ({ stop: "filtered" }) } });
  assert.ok(report.findings.every((f) => !f.settled));
  // When chief itself is stuck
  await tight(none, { scripts: { chief: () => ({ text: "考え中" }) } });
  await tight(none, { budgetUsd: 5 });
});

// ───── Handoffs between agents ─────

const toolNames = (r: ModelRequest) => r.tools.map((t) => t.name);
/** Read all files on turn 0, add candidates on turn 1, then follow `then`. Other units just read and finish. */
const hunterThen = (then: Script, calls = [{ name: "candidate_add", input: CANDIDATE as unknown }]): Script => (r) =>
  !assigned(r).includes("src/a.ts") || turnOf(r) === 0 ? hunter(r) : turnOf(r) === 1 ? { calls } : then(r);
const close = (openReason: string) => use("candidate_close", { status: "open", openReason, grounds: "The compiler is missing here." });

test("検証担当は、調査担当の枠が空くのを待たずに始まる", async () => {
  const verified = Promise.withResolvers<void>();
  let overlapped = false;
  let note = "";
  const { report } = await scan({
    maxParallel: 1,
    scripts: {
      chief: (r) => {
        const last = lastResults(r).join("\n");
        if (last.includes("いま検証を始められる候補")) {
          note ||= last;
          return use("verifier_dispatch");
        }
        return chief(r);
      },
      hunter: async (r) => {
        if (assigned(r).includes("src/a.ts") || turnOf(r) === 0) return hunter(r);
        // The remaining hunter holds its slot until verification finishes
        overlapped = await Promise.race([verified.promise.then(() => true), new Promise<false>((resolve) => setTimeout(resolve, 1_000, false))]);
        return hunter(r);
      },
    },
    onEvent: (e) => e.type === "agent_ended" && live.get(e.id) === "verifier" ? verified.resolve() : e.type === "agent_started" && live.set(e.agent.id, e.agent.role),
  });
  assert.equal(overlapped, true);
  assert.match(note, /いま検証を始められる候補: c1。/);
  assert.equal(report.complete, true);
});
const live = new Map<string, string>();

test("試せずに閉じた候補は、同じ調査ではやり直さず、未検証として残す。理由のない open は断る", async () => {
  const { report, store, requests } = await scan({
    scripts: { verifier: (r) => (turnOf(r) === 0 ? use("candidate_close", { status: "open", grounds: "環境に道具がなく試せない" }) : close("could_not_run")) },
  });
  assert.equal(requests("verifier").length, 2);
  assert.match(lastResults(requests("verifier")[1]!)[0]!, /openReason に could_not_run/);
  const [f] = report.findings;
  assert.deepEqual([f!.verdict.status, f!.openReason, f!.settled], ["open", "could_not_run", undefined]);
  assert.deepEqual([report.summarized, report.complete], [true, false]);
  assert.deepEqual(store.state.get("findings"), []);
});

test("やり直しの検証には前回の判定を伝え、前の担当者のコードを新しい結論の証拠にしない", async () => {
  const attempts: string[] = [];
  const { report } = await scan({
    judge: judgeWith("open").judge,
    scripts: {
      verifier: (r) => {
        if (turnOf(r) === 0) attempts.push(taskOf(r));
        if (attempts.length === 1) return turnOf(r) === 0 ? use("evidence_submit", EVIDENCE) : { stop: "filtered" };
        return close("undecided");
      },
    },
  });
  assert.equal(attempts.length, 2);
  assert.ok(!attempts[0]!.includes("前回までの検証"));
  const section = /# 前回までの検証[\s\S]*?(?=\n\n# |$)/.exec(attempts[1]!)![0];
  assert.match(section, /応答が内容制限で止められた \(filtered\)[\s\S]*提出: 1回[\s\S]*<target-data[^>]*>\n判定の理由/);
  assert.ok(!section.includes(EVIDENCE.explanation) && !section.includes(EVIDENCE.repro.code));
  const [f] = report.findings;
  assert.deepEqual([f!.openReason, f!.settled, f!.evidence, f!.verdict.runs], ["undecided", true, null, []]);
});

test("2回目が提出せずに終わっても、前の判定を報告に残し、試したことを隠さない", async () => {
  let attempt = 0;
  const twice = await scan({
    judge: judgeWith("open").judge,
    scripts: { verifier: (r) => (turnOf(r) === 0 && attempt++ === 0 ? use("evidence_submit", EVIDENCE) : { stop: "filtered" }) },
  });
  const [f] = twice.report.findings;
  assert.equal(f!.verdict.reason, "Verification ended early. Last verdict, from an earlier attempt: 判定の理由");
  assert.equal(f!.evidence?.repro.code, EVIDENCE.repro.code);
  assert.deepEqual(f!.attempt, { ended: "filtered", submissions: 1, rejection: "判定の理由" });

  const never = await scan({ scripts: { verifier: () => ({ stop: "filtered" }) } });
  assert.match(never.report.findings[0]!.verdict.reason, /^Not verified\. The verification ended early \(filtered\): /);
  assert.deepEqual(never.report.findings[0]!.attempt, { ended: "filtered", submissions: 0 });
});

test("登録した調査担当は、検証の前なら候補を直せる。検証には直した記録が届く", async () => {
  const results: string[] = [];
  const change = (input: object) => ({ name: "candidate_update", input: { id: "c1", ...input } });
  const { report, requests, store } = await scan({
    scripts: {
      hunter: hunterThen((r) => {
        if (turnOf(r) === 2) {
          return {
            calls: [
              change({ startLine: 20, endLine: 999 }), change({ startLine: 13 }), change({}), change({ id: "c9", title: "x" }), change({ file: "src/b.ts" }),
              change({ title: "x", withdraw: "Not a bug after all." }), change({ startLine: 5, endLine: 5 }),
              change({ title: "直した題名", startLine: 20, endLine: 21, description: "読み進めて分かった、正しい説明の文章をここに書く。" }),
            ],
          };
        }
        if (turnOf(r) === 3) results.push(...lastResults(r));
        return use("agent_finish", { report: "ok" });
      }, [{ name: "candidate_add", input: CANDIDATE }, { name: "candidate_add", input: { ...CANDIDATE, startLine: 5, endLine: 5 } }]),
    },
  });
  const expected = [/全50行/, /startLine 以上/, /変える項目/, /あなたが登録した候補ではありません/, /file/, /同時にできません/, /c2.*登録済み/, /c1 を直しました/];
  expected.forEach((pattern, i) => assert.match(results[i]!, pattern));
  const c1 = report.findings.find((f) => f.candidate.id === "c1")!.candidate;
  assert.deepEqual([c1.title, c1.startLine, c1.endLine, c1.severity, c1.file, c1.unitId], ["直した題名", 20, 21, "high", "src/a.ts", "u1"]);
  assert.ok(requests("verifier").some((r) => taskOf(r).includes("直した題名") && taskOf(r).includes("src/a.ts:20-21")));
  assert.ok((store.state.get("candidates") as Array<{ title: string }>).some((c) => c.title === "直した題名"));
});

test("取り下げた候補は検証せず、理由と一緒に残し、完了や未検証の数には影響しない", async () => {
  const { report, requests, store } = await scan({
    scripts: { hunter: hunterThen((r) => (turnOf(r) === 2 ? use("candidate_update", { id: "c1", withdraw: "The caller already checks the limit." }) : use("agent_finish", { report: "ok" }))) },
  });
  assert.equal(requests("verifier").length, 0);
  const [f] = report.findings;
  assert.deepEqual([f!.withdrawn, f!.settled, f!.verdict, f!.evidence], [true, true, { status: "ruled_out", reason: "The caller already checks the limit.", runs: [] }, null]);
  assert.equal(report.complete, true);
  assert.deepEqual(store.state.get("findings"), report.findings);
});

test("ほかの担当者の候補や、検証の始まった候補は、直すことも取り下げることもできない", async () => {
  const started = Promise.withResolvers<void>();
  const results: string[] = [];
  const { report } = await scan({
    maxParallel: 2,
    scripts: {
      chief: (r) => (turnOf(r) === 3 ? started.promise.then(() => use("verifier_dispatch")) : chief(r)),
      hunter: async (r) => {
        if (!assigned(r).includes("src/a.ts")) {
          if (turnOf(r) === 1) await started.promise;
          if (turnOf(r) === 1) return use("candidate_update", { id: "c1", withdraw: "I do not agree with this." });
          if (turnOf(r) === 2) results[0] = lastResults(r)[0]!;
          return hunter(r);
        }
        if (turnOf(r) < 2) return hunter(r);
        if (turnOf(r) === 2) {
          started.resolve();
          await verifying.promise;
          return use("candidate_update", { id: "c1", withdraw: "I changed my mind now." });
        }
        results[1] ??= lastResults(r)[0]!;
        return use("agent_finish", { report: "ok" });
      },
      verifier: (r) => (verifying.resolve(), verifier(r)),
    },
  });
  assert.match(results[0]!, /あなたが登録した候補ではありません/);
  assert.match(results[1]!, /検証が始まっている/);
  assert.equal(report.findings[0]!.verdict.status, "confirmed");
});
const verifying = Promise.withResolvers<void>();

test("やり直す調査担当には、止まった理由、受け取っただけの範囲、まだ届いていない範囲を分けて伝える", async () => {
  const tasks: string[] = [];
  const { report } = await scan({
    scripts: {
      hunter: (r) => {
        if (!assigned(r).includes("src/a.ts")) return hunter(r);
        if (turnOf(r) === 0) tasks.push(taskOf(r));
        if (tasks.length > 1) return hunter(r);
        // Stop after receiving lines 1-30
        return turnOf(r) === 0 ? use("read_file", { path: "src/a.ts", startLine: 1, endLine: 30 }) : turnOf(r) === 1 ? use("list_files") : { stop: "filtered" };
      },
    },
  });
  assert.equal(tasks.length, 2);
  const section = /# やり直し[\s\S]*?(?=\n\n# |$)/.exec(tasks[1]!)![0];
  const [reason, received, never] = section.split("\n\n");
  assert.match(reason!, /止まった理由: 応答が内容制限で止められた \(filtered\)/);
  assert.match(received!, /^受け取ったが、調べ終えていない範囲[\s\S]*src\/a\.ts: 1-30行/);
  assert.match(never!, /^まだ誰も受け取っていない範囲[\s\S]*src\/a\.ts: 31-50行[\s\S]*src\/b\.ts: 1-30行/);
  assert.ok(!never!.includes("src/a.ts: 1-") && !received!.includes("src/b.ts"));
  assert.equal(report.units[0]!.status, "done");
});

test("判定で断られた提出と同時に閉じようとしたら、1回だけ断り、判定の結果を見てから決めさせる", async () => {
  const closing = { name: "candidate_close", input: { status: "open", openReason: "undecided", grounds: "試したが決められなかった理由" } };
  const refusals: string[] = [];
  const { report, requests } = await scan({
    judge: judgeWith("open").judge,
    scripts: {
      verifier: (r) => {
        if (turnOf(r) === 1) refusals.push(...lastResults(r));
        return turnOf(r) === 0 ? { calls: [closing, { name: "evidence_submit", input: EVIDENCE }] } : { calls: [closing] };
      },
    },
  });
  assert.match(refusals[0]!, /evidence_submit が失敗したので、まだ終えていません/);
  assert.match(refusals[1]!, /確定しませんでした/);
  assert.equal(requests("verifier").length, 2);
  assert.equal(report.findings[0]!.evidence?.repro.code, EVIDENCE.repro.code);
  // If evidence_submit succeeds, the finding is confirmed even though close was called alongside it
  const good = await scan({ scripts: { verifier: () => ({ calls: [closing, { name: "evidence_submit", input: EVIDENCE }] }) } });
  assert.equal(good.report.findings[0]!.verdict.status, "confirmed");
});

test("登録に失敗したのと同時に終えようとしたら、直して登録し直す機会がある", async () => {
  const { report } = await scan({
    scripts: {
      hunter: (r) => {
        if (!assigned(r).includes("src/a.ts") || turnOf(r) === 0) return hunter(r);
        const add = { name: "candidate_add", input: turnOf(r) === 1 ? { ...CANDIDATE, endLine: 999 } : CANDIDATE };
        return { calls: [...(turnOf(r) < 3 ? [add] : []), { name: "agent_finish", input: { report: "ok" } }] };
      },
    },
  });
  assert.equal(report.findings.length, 1);
  assert.equal(report.complete, true);
});

test("順番を待っていた検証担当には、始まるときの最新の概要を渡す。概要に書き足せるのはchiefとmapperだけ", async () => {
  const release = Promise.withResolvers<void>();
  const { report, requests } = await scan({
    maxParallel: 1,
    scripts: {
      hunter: hunterThen(hunter, [1, 2].map((n) => ({ name: "candidate_add", input: { ...CANDIDATE, startLine: n, endLine: n } }))),
      chief: async (r) => {
        const last = lastResults(r).join("\n");
        if (/agent-\d+[\s\S]*c2 → /.test(last)) return use("overview_write", { text: "新しい概要" });
        if (last.includes("概要を保存しました") && turnOf(r) > 1) release.resolve();
        return chief(r);
      },
      verifier: async (r) => (await release.promise, verifier(r)),
      mapper: () => use("agent_finish", { report: "x" }),
    },
  });
  assert.equal(report.complete, true);
  const first = requests("verifier").filter((r) => turnOf(r) === 0).map(taskOf);
  assert.deepEqual(first.map((t) => [t.includes("概要の本文"), t.includes("新しい概要")]), [[true, false], [false, true]]);
  for (const role of ["hunter", "verifier"] as const) {
    const names = toolNames(requests(role)[0]!);
    assert.ok(names.includes("overview_read") && !names.includes("overview_amend"), role);
  }
  assert.ok(toolNames(requests("chief")[0]!).includes("overview_amend"));
  assert.doesNotMatch(requests("hunter")[0]!.messages[0]!.content, /overview_amend|書き足し/);
});

test("順番を待つ間に止められた検証は、試したことにならず、予算を返す", async () => {
  const release = Promise.withResolvers<void>();
  let stops = 0;
  const { report } = await scan({
    maxParallel: 1,
    scripts: {
      hunter: hunterThen(hunter, [1, 2].map((n) => ({ name: "candidate_add", input: { ...CANDIDATE, startLine: n, endLine: n } }))),
      chief: async (r) => {
        const last = lastResults(r).join("\n");
        const queued = /c2 → (agent-\d+)/.exec(last);
        if (last.includes("を停止しました") && stops === 1) return use("verifier_dispatch", { candidateIds: ["c2"] });
        // Cancel while queued as many times as the attempt limit (2)
        if (queued && stops < 2) {
          stops++;
          return use("agent_stop", { id: queued[1], reason: "後にする" });
        }
        if (last.includes("を停止しました")) release.resolve();
        return chief(r);
      },
      verifier: async (r) => (await release.promise, verifier(r)),
    },
  });
  assert.equal(stops, 2);
  assert.deepEqual(report.findings.map((f) => f.verdict.status), ["confirmed", "confirmed"]);
  assert.ok(report.findings.every((f) => f.attempt === undefined));
  assert.equal(report.complete, true);
});

test("少ない予算で調査担当6人と検証担当が同時に動いても、上限を超えず、固まらず、最後まで終わる", { timeout: 30_000 }, async () => {
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`m${i}.ts`, linesOf(60)]));
  for (const [budgetUsd, pausable] of [[0.12, false], [0.3, false], [0.12, true], [1, false]] as const) {
    // Without the 10% reserve, a call started on the last funds can end past the limit, by less than its full reply.
    const slack = pausable ? 0.012 : 1e-9;
    const active = new Map<string, string>();
    const most: Record<string, number> = {};
    let both = 0;
    let over = 0;
    let pauses = 0;
    let turn = 0;
    const { report, events } = await scan({
      budgetUsd,
      pausable,
      maxParallel: 6,
      files,
      model: (script) => new ScriptedModel(async (r) => ({ outputTokens: roleOf(r) === "chief" ? 500 : 3_000, ...(await script(r)) }), { prices: deepseekPrices() }),
      // Judging also runs concurrently
      judge: async (...args) => (await new Promise((resolve) => setTimeout(resolve, 2)), judgeWith("confirmed").judge(...args)),
      scripts: {
        chief: (r) => {
          const last = lastResults(r).join("\n");
          if (turnOf(r) === 0) return use("plan_submit", { ...PLAN, units: Object.keys(files).map((path) => ({ ...PLAN.units[0]!, title: path, files: [path] })), exclusions: [] });
          if (turnOf(r) === 1) return use("unit_dispatch");
          return last.includes("いま検証を始められる候補") ? use("verifier_dispatch") : chief(r);
        },
        hunter: async (r) => {
          await new Promise((resolve) => setTimeout(resolve, (turn++ * 7) % 5));
          if (turnOf(r) === 0) return readAll(r);
          if (turnOf(r) === 1) return { calls: [1, 2].map((n) => ({ name: "candidate_add", input: { ...CANDIDATE, file: assigned(r)[0], startLine: n, endLine: n } })) };
          return use("agent_finish", { report: "ok" });
        },
        verifier: async (r) => {
          await new Promise((resolve) => setTimeout(resolve, (turn++ * 5) % 7));
          return turnOf(r) === 0 ? use("read_file", { path: "m0.ts" }) : use("evidence_submit", EVIDENCE);
        },
      },
      onEvent(e, scanning) {
        if (e.type === "agent_started") active.set(e.agent.id, e.agent.role);
        if (e.type === "agent_ended") active.delete(e.id);
        const count = (role: string) => [...active.values()].filter((x) => x === role).length;
        for (const role of ["hunter", "verifier"]) most[role] = Math.max(most[role] ?? 0, count(role));
        both = Math.max(both, Math.min(count("hunter"), count("verifier")));
        if (e.type === "cost" || e.type === "agent_ended") {
          const { cost } = scanning!.snapshot();
          if (cost.limitUsd !== null && cost.spentUsd > cost.limitUsd + slack) over++;
        }
        if (e.type === "paused") void (++pauses < 6 ? scanning!.resume(0.2) : scanning!.finish());
      },
    });
    const label = JSON.stringify([budgetUsd, pausable, most, both, report.summary]);
    assert.equal(over, 0, label);
    assert.ok(report.cost.limitUsd !== null && report.cost.spentUsd <= report.cost.limitUsd + slack, label);
    assert.ok(most.hunter! <= 6 && most.verifier! <= 6, label);
    staffOf(events);
    assert.ok(report.units.every((u) => u.status !== "running"), label);
    if (budgetUsd === 1) {
      assert.deepEqual([report.complete, most.hunter, report.findings.length], [true, 6, 24], label);
      assert.ok(both >= 2, label); // Both hunter and verifier queues genuinely run concurrently
    }
    if (pausable) assert.ok(pauses > 0 && report.cost.limitUsd !== null && report.cost.limitUsd > budgetUsd, label);
  }
});

test("報告の言語指定は全員の指示に入る", async () => {
  const { report, model } = await writingIn("en", () => scan({ judge: judgeWith("open", "confirmed").judge, budgetUsd: 5 }));
  assert.equal(report.language, "en");
  const systems = new Map(model.requests.map((r) => [roleOf(r), r.messages[0]!.content]));
  assert.deepEqual([...systems.keys()].sort(), ["chief", "hunter", "verifier"]);
  for (const [role, text] of systems) {
    assert.ok(text.includes("すべて英語で書く") && !text.includes("すべて日本語で書く"), role);
  }
  const add = model.requests.flatMap((r) => r.tools).find((tool) => tool.name === "candidate_update")!;
  assert.ok(JSON.stringify(add).includes("英語で書く"));
});

test("hunter と verifier は共通の環境・概要を先頭に置き、後発 hunter に他領域の発見パターンを伝える", async () => {
  const { report, requests } = await scan({
    maxParallel: 1,
    scripts: {
      hunter: (r) => {
        const turn = turnOf(r);
        if (turn === 0) return readAll(r);
        if (turn === 1 && assigned(r).includes("src/a.ts")) {
          return {
            calls: [
              { name: "candidate_add", input: { ...CANDIDATE, title: "ownPropertyOnly バイパス", severity: "high" } },
              { name: "candidate_add", input: { ...CANDIDATE, startLine: 20, endLine: 22, title: "取り下げる候補" } },
            ],
          };
        }
        if (turn === 2 && assigned(r).includes("src/a.ts")) {
          return use("candidate_update", { id: "c2", withdraw: "読み直したら仕様どおりだった" });
        }
        return use("agent_finish", { report: "読み終えた" });
      },
    },
  });
  assert.equal(report.complete, true);
  const hTasks = [...new Set(requests("hunter").map(taskOf))];
  const vTask = taskOf(requests("verifier")[0]!);
  // Shared environment and overview precede variable unit/candidate sections (for prompt caching)
  for (const task of hTasks) {
    assert.ok(task.indexOf("# 環境") < task.indexOf("# プロジェクト概要"));
    assert.ok(task.indexOf("# プロジェクト概要") < task.indexOf("# 作業単位"));
  }
  assert.ok(vTask.indexOf("# 環境") < vTask.indexOf("# プロジェクト概要"));
  assert.ok(vTask.indexOf("# プロジェクト概要") < vTask.indexOf("# 確かめる候補"));
  // The second hunter receives only active candidates from other units, excluding withdrawn ones
  const second = hTasks.find((t) => t.includes("lib/util.ts"))!;
  assert.match(second, /他領域で見つかっている問題[\s\S]*ownPropertyOnly バイパス/);
  assert.doesNotMatch(second, /取り下げる候補/);
});

test("verifier は counterevidence と重大度校正(severity/severityReason)を必須とし、確定時のみ反映する", async () => {
  const { judge } = judgeWith("open", "confirmed");
  const { report, requests } = await scan({
    judge,
    scripts: {
      verifier: (r) => {
        const turn = turnOf(r);
        if (turn === 0) return use("read_file", { path: "src/a.ts" });
        if (turn === 1) return use("evidence_submit", { ...EVIDENCE, counterevidence: undefined }); // Rejected: missing required field
        if (turn === 2) return use("evidence_submit", { ...EVIDENCE, severity: undefined }); // Rejected: missing required field
        if (turn === 3) return use("evidence_submit", { ...EVIDENCE, severityReason: undefined }); // Rejected: missing required field
        if (turn === 4) return use("evidence_submit", { ...EVIDENCE, severity: "low" }); // Not applied when verdict is open
        return use("evidence_submit", { ...EVIDENCE, severity: "medium", severityReason: "特定条件でのみ起き、操作で回復できるため medium に引き下げた" }); // Applied once confirmed
      },
    },
  });
  assert.equal(report.complete, true);
  assert.equal(report.findings[0]!.verdict.status, "confirmed");
  assert.equal(report.findings[0]!.candidate.severity, "medium");
  assert.equal(report.findings[0]!.evidence?.counterevidence, EVIDENCE.counterevidence);
  assert.equal(report.findings[0]!.evidence?.severityReason, "特定条件でのみ起き、操作で回復できるため medium に引き下げた");
  const vTools = toolTexts(requests("verifier").at(-1)!);
  assert.match(vTools[1]!, /counterevidence/);
  assert.match(vTools[2]!, /severity/);
  assert.match(vTools[3]!, /severityReason/);
});

test("静的解析は、JavaScriptは計画の前に、Rustは計画を待たせずに届き、終わらなければ調査の終わりに止める", async () => {
  const clippy = `${JSON.stringify({ reason: "compiler-message", message: { level: "warning", code: { code: "clippy::eq_op" }, message: "equal operands", spans: [{ file_name: "src/lib.rs", line_start: 3, is_primary: true }] } })}\n`;
  const lintScan = async (finishes: boolean) => {
    const planning = Promise.withResolvers<void>();
    let open = 0;
    const result = await scan({
      files: { "src/a.ts": linesOf(50), "src/lib.rs": linesOf(20), "Cargo.toml": "[package]\n" },
      adjust(project) {
        project.setup.languages = ["javascript", "rust"];
        project.newRunner = async (signal, use_ = {}) => {
          open++;
          return {
            exec: async () => {
              if (use_.language !== "rust") return { code: 1, stdout: "src/a.ts:7:1: always false [Warning/eslint(use-isnan)]\n", stderr: "", timedOut: false };
              await planning.promise; // Deadlocks if planning waited for it.
              if (!finishes) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
              return { code: 0, stdout: clippy, stderr: "", timedOut: false };
            },
            writeFile: async () => {},
            close: async () => void open--,
          } as Partial<RunnerVm> as RunnerVm;
        };
      },
      scripts: {
        chief: (r) => {
          if (turnOf(r) === 0) return use("project_profile", { dir: "", sort: "risk", offset: 0, limit: 20 });
          if (turnOf(r) > 1) return use("scan_finish", { summary: "総括" });
          planning.resolve();
          return { delayMs: 20, ...use("project_profile", { dir: "", sort: "risk", offset: 0, limit: 20 }) };
        },
      },
    });
    assert.equal(open, 0);
    return toolTexts(result.requests("chief").at(-1)!);
  };
  const [before, after] = await lintScan(true);
  assert.match(before!, /oxlint:eslint\(use-isnan\) L7 always false/);
  assert.doesNotMatch(before!, /clippy/);
  assert.match(after!, /clippy::eq_op L3 equal operands/);
  assert.doesNotMatch((await lintScan(false))[1]!, /clippy/);
});
