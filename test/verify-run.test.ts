import assert from "node:assert/strict";
import { test } from "node:test";
import type { Candidate, Finding, JudgeRepro, OpenProject, ScanReport, VerifyEvent } from "../src/contracts.ts";
import { describeCall } from "../src/engine/activity.ts";
import { ScriptedModel, type ScriptedReply } from "../src/model/scripted.ts";
import type { ModelRequest } from "../src/model/types.ts";
import { countChanges, startVerify, unverified } from "../src/verify-run.ts";
import { deepseekPrices, fakeProject, fakeStore, judgeWith, lastResults, linesOf, taskOf, turnOf, verdict } from "./scan-fakes.ts";

const FILES = { "src/a.ts": linesOf(50), "src/b.ts": linesOf(30) };
const EVIDENCE = {
  basis: "README の説明にある上限の定義",
  counterevidence: "README と既存テストを確認したが現行動作を意図する記述はなく、上流ガードもない",
  trigger: "valid",
  severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high",
  explanation: "上限と同じ値で範囲外を読み、目印が出る",
  repro: { language: "javascript", code: "失敗する", control: "成功する", expectedOutput: "BUG_C1 returned 7" },
} as const;
const SUBMIT = { ...EVIDENCE, severity: "high" } as const;

const candidate = (id: string, severity: Candidate["severity"] = "high", file = "src/a.ts"): Candidate => ({
  id, unitId: "u1", title: `候補${id}`, severity, category: "logic", file, startLine: 10, endLine: 12, description: "説明",
});
const waiting = (id: string, severity?: Candidate["severity"], file?: string): Finding => ({
  candidate: candidate(id, severity, file),
  evidence: null,
  verdict: { status: "open", reason: "Not verified.", runs: [] },
});
const settled = (id: string, status: Finding["verdict"]["status"]): Finding => ({ candidate: candidate(id), evidence: null, verdict: verdict(status), settled: true });
function reportOf(findings: Finding[], extra: Partial<ScanReport> = {}): ScanReport {
  const unit = { id: "u1", title: "t", files: Object.keys(FILES), lens: "l", riskWeight: 1, reason: "r" };
  return {
    runId: "r1", target: "/t", startedAt: "s", finishedAt: "f", complete: false, summary: "総括", overview: "概要の本文", plan: null,
    units: [{ unit, status: "done", note: "" }],
    findings,
    coverage: [{ path: "src/a.ts", lines: 50, readLines: 50 }, { path: "src/b.ts", lines: 30, readLines: 30 }],
    excluded: [], setup: { languages: ["javascript"], ready: true, notes: [] }, cost: { limitUsd: 1, spentUsd: 0.5 }, models: ["m"], summarized: true,
    ...extra,
  };
}

type Script = (r: ModelRequest, id: string) => ScriptedReply | Promise<ScriptedReply>;
const use = (name: string, input: unknown = {}): ScriptedReply => ({ calls: [{ name, input }] });
const confirm: Script = (r) => (turnOf(r) === 0 ? use("read_file", { path: "src/a.ts", startLine: 1, endLine: 20 }) : use("evidence_submit", SUBMIT));
const close = (status: string): Script => (r) =>
  turnOf(r) === 0 ? use("read_file", { path: "src/a.ts" }) : use("candidate_close", { status, ...(status === "open" && { openReason: "undecided" }), grounds: "src/b.ts:3 で範囲を確かめている" });

interface Options {
  script?: Script;
  judge?: JudgeRepro;
  budgetUsd?: number;
  maxParallel?: number;
  store?: ReturnType<typeof fakeStore>;
  files?: Record<string, string>;
  hashes?: false;
  model?: (script: (r: ModelRequest) => ScriptedReply | Promise<ScriptedReply>) => ScriptedModel;
  openProject?: OpenProject;
  onEvent?: (e: VerifyEvent, stop: () => void) => void;
}
function start(report: ScanReport | undefined, options: Options = {}) {
  const store = options.store ?? fakeStore();
  if (report) store.saved.report = structuredClone(report);
  const fake = fakeProject(options.files ?? FILES);
  if (options.hashes !== false && !store.state.has("files")) {
    store.state.set("files", Object.fromEntries(fake.project.files.map((f) => [f.path, f.hash!])));
  }
  const script = (r: ModelRequest) => (options.script ?? confirm)(r, /# 確かめる候補 (\S+)/.exec(taskOf(r))![1]!);
  const model = options.model?.(script) ?? new ScriptedModel(script);
  const closed = { count: 0 };
  fake.project.close = async () => void closed.count++;
  const events: VerifyEvent[] = [];
  const job = startVerify(
    { store: store.store, model, judge: options.judge ?? judgeWith("confirmed").judge, openProject: options.openProject ?? (async () => fake.project) },
    {
      runId: "r1",
      budgetUsd: options.budgetUsd ?? 1,
      maxParallel: options.maxParallel ?? 2,
      onEvent: (e) => {
        events.push(e);
        options.onEvent?.(e, () => job.stop());
      },
    },
  );
  return { job, store, model, events, closed, runners: fake.runners };
}
const run = async (...args: Parameters<typeof start>) => {
  const started = start(...args);
  return { ...started, report: await started.job.done };
};
const statuses = (r: ScanReport) => r.findings.map((f) => `${f.candidate.id}:${f.settled ? f.verdict.status : "-"}`);
const notes = (events: VerifyEvent[]) => events.flatMap((e) => (e.type === "note" ? [e.message] : [])).join("\n");
const startedIds = (events: VerifyEvent[]) => events.flatMap((e) => (e.type === "started" ? [e.id] : []));

test("結論のない候補だけを、重大な順、元の順に選ぶ", () => {
  const findings = [waiting("c1", "low"), settled("c2", "open"), waiting("c3"), settled("c4", "ruled_out"), waiting("c5", "critical"), waiting("c6")];
  const ids = (f: Finding[], saved?: Finding[] | null) => unverified(reportOf(f), saved).map((x) => x.candidate.id);
  assert.deepEqual(ids(findings), ["c5", "c3", "c6", "c1"]);
  assert.deepEqual(ids(findings, [settled("c2", "open"), settled("c4", "ruled_out")]), ["c5", "c3", "c6", "c1"]);
  assert.deepEqual(ids([]), []);
});

test("未検証の候補を検証し、報告と状態に加え、検証の記録を残す", async () => {
  const before = settled("c1", "confirmed");
  const { report, store, events, model, closed } = await run(reportOf([before, waiting("c2", "low"), waiting("c3")]), {
    script: (r, id) => (id === "c2" ? close("ruled_out") : confirm)(r, id),
  });
  assert.deepEqual(statuses(report), ["c1:confirmed", "c2:ruled_out", "c3:confirmed"]);
  assert.deepEqual(report.findings[2]!.evidence, EVIDENCE);
  assert.deepEqual(store.saved.report, report);
  assert.deepEqual(store.state.get("findings"), report.findings);
  assert.equal(report.complete, true);
  const [v] = report.verifications!;
  assert.deepEqual([v!.settled, v!.limitUsd, v!.models, v!.changedFiles], [["c3", "c2"], 1, ["scripted"], 0]);
  assert.ok(v!.spentUsd > 0 && Math.abs(v!.spentUsd - model.requests.length * 0.001) < 1e-9);
  assert.deepEqual([report.cost, report.models, report.summary, report.finishedAt], [{ limitUsd: 1, spentUsd: 0.5 }, ["m"], "総括", "f"]);
  assert.equal(closed.count, 1);
  // Already-settled candidates must not be sent to the model.
  assert.ok(model.requests.every((r) => !taskOf(r).includes("候補 c1") && taskOf(r).includes("概要の本文")));

  assert.deepEqual(events.find((e) => e.type === "ready"), { type: "ready", ids: ["c3", "c2"] });
  assert.deepEqual(startedIds(events), ["c3", "c2"]);
  const c3 = events.flatMap((e) => (e.type === "activity" && e.id === "c3" ? [e.text] : []));
  assert.deepEqual(c3, ["Thinking", "Reading src/a.ts:1-20", "Thinking", "Re-running the reproduction on new VMs", "Thinking"]);
  const costs = events.flatMap((e) => (e.type === "cost" ? [e.spentUsd] : []));
  assert.equal(costs.at(-1), v!.spentUsd);
  assert.ok(costs.every((c, i) => i === 0 || c > costs[i - 1]!));
  assert.ok(store.events.some((e) => e.agentId === "verify-c3" && e.type === "tool_finished"));
});

test("予算は決して超えず、残りは次の検証で続けられる", async () => {
  const store = fakeStore();
  const model = (script: (r: ModelRequest) => ScriptedReply | Promise<ScriptedReply>) =>
    new ScriptedModel(async (r) => ({ outputTokens: 3_000, ...(await script(r)) }), { prices: deepseekPrices() });
  const ids = Array.from({ length: 12 }, (_, i) => `c${i + 1}`);
  const first = await run(reportOf(ids.map((id) => waiting(id))), { store, model, budgetUsd: 0.1, maxParallel: 1 });
  const done = first.report.findings.filter((f) => f.settled).length;
  assert.ok(first.report.verifications![0]!.spentUsd <= 0.1);
  assert.ok(done > 0 && done < 12, String(done));
  assert.equal(first.report.complete, false);
  assert.match(notes(first.events), /not enough budget/);

  // Unlimited budget finishes every remaining candidate with limitUsd = null.
  const second = await run(undefined, { store, model, budgetUsd: Infinity });
  assert.deepEqual(startedIds(second.events), ids.slice(done));
  assert.equal(second.report.complete, true);
  assert.equal(second.report.verifications!.length, 2);
  assert.equal(second.report.verifications![1]!.limitUsd, null);
  assert.throws(() => start(undefined, { store }), /no candidates left/);
});

test("少ない予算で並列に検証しても共倒れにならず、1件ずつのときと同じくらい結論を出す", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `c${i + 1}`);
  const settledWith = async (maxParallel: number, budgetUsd: number) => {
    const { report } = await run(reportOf(ids.map((id) => waiting(id))), {
      maxParallel,
      budgetUsd,
      // Several reading turns before the submission, as real verifiers do.
      script: (r, id) => (turnOf(r) < 5 ? use("read_file", { path: "src/a.ts", startLine: 1 + turnOf(r), endLine: 20 }) : confirm(r, id)),
      model: (script) => new ScriptedModel(async (r) => ({ outputTokens: 3_000, delayMs: 1, ...(await script(r)) }), { prices: deepseekPrices() }),
    });
    return report.findings.filter((f) => f.settled).length;
  };
  for (const budgetUsd of [0.1, 0.2]) {
    const [serial, parallel] = [await settledWith(1, budgetUsd), await settledWith(6, budgetUsd)];
    assert.ok(serial > 0 && parallel >= serial - 1, `$${budgetUsd}: ${serial} / ${parallel}`);
  }
});

test("1件も終えられない予算では、対象を開く前に断る", () => {
  let opened = 0;
  const store = fakeStore();
  assert.throws(
    () => start(reportOf([waiting("c1")]), {
      store,
      budgetUsd: 0.001,
      model: (s) => new ScriptedModel(s, { prices: deepseekPrices() }),
      openProject: async () => (opened++, fakeProject(FILES).project),
    }),
    /too small/,
  );
  assert.equal(opened, 0);
  assert.throws(() => start(undefined), /no report/);
});

test("共有予算で1件目が予算切れになっても、上限を超えずに終了する", async () => {
  const { report } = await run(reportOf([waiting("c1", "critical"), waiting("c2", "low")]), {
    maxParallel: 1,
    budgetUsd: 0.03,
    script: (r, id) => (id === "c1" ? { ...use("list_files"), costUsd: 0.01 } : confirm(r, id)),
  });
  assert.ok(report.verifications![0]!.spentUsd <= 0.03 + 1e-9);
  assert.match(report.findings[0]!.verdict.reason, /ended early \(budget\)/);
  assert.equal(report.findings[0]!.verdict.status, "open");
  assert.equal(report.complete, false);
});

test("結論が出ずに終わったら、最後の提出と理由を残し、未検証のままにする", async () => {
  const { report, store } = await run(reportOf([waiting("c1")]), {
    judge: judgeWith("open").judge,
    script: (r) => (turnOf(r) === 0 ? use("evidence_submit", SUBMIT) : { stop: "filtered" }),
  });
  const [f] = report.findings;
  assert.equal(f!.settled, undefined);
  assert.deepEqual(f!.evidence, EVIDENCE);
  assert.match(f!.verdict.reason, /ended early. Last verdict: 判定の理由/);
  assert.deepEqual(store.state.get("findings"), []);
  // If the next verification run produces nothing, existing evidence stays intact.
  const again = await run(undefined, { store, script: () => ({ stop: "filtered" }) });
  assert.deepEqual(again.report.findings, report.findings);
});

test("失敗が続いたら、残りの候補を始めない", async () => {
  const ids = Array.from({ length: 10 }, (_, i) => `c${i + 1}`);
  const { report, events } = await run(reportOf(ids.map((id) => waiting(id))), {
    maxParallel: 1,
    script: () => {
      throw new Error("認証エラー");
    },
  });
  assert.equal(startedIds(events).length, 3);
  assert.match(notes(events), /3 failures in a row/);
  assert.match(report.findings[0]!.verdict.reason, /認証エラー/);
});

test("途中で止めても、そこまでの結果と記録が残る", async () => {
  const { report, store, events, closed, runners } = await run(reportOf([waiting("c1"), waiting("c2"), waiting("c3")]), {
    maxParallel: 1,
    script: (r, id) => (id === "c2" ? use("runner_exec", { language: "javascript", code: "x" }) : confirm(r, id)),
    onEvent: (e, stop) => {
      if (e.type === "activity" && e.id === "c2" && e.text === "Running an experiment") stop();
    },
  });
  assert.deepEqual(statuses(report), ["c1:confirmed", "c2:-", "c3:-"]);
  assert.equal(report.findings[1]!.verdict.reason, "Not verified.");
  assert.deepEqual(report.verifications![0]!.settled, ["c1"]);
  assert.deepEqual(store.saved.report, report);
  assert.deepEqual(startedIds(events), ["c1", "c2"]);
  assert.equal(closed.count, 1);
  assert.equal(runners.opened, runners.closed);
});

test("結論はすぐに保存する。途中で異常終了しても失われない", async () => {
  const seen: string[][] = [];
  const store = fakeStore();
  await run(reportOf([waiting("c1"), waiting("c2")]), {
    store,
    maxParallel: 1,
    onEvent: (e) => {
      if (e.type === "ended") seen.push(statuses(store.saved.report!));
    },
  });
  assert.deepEqual(seen, [["c1:confirmed", "c2:-"], ["c1:confirmed", "c2:confirmed"]]);
});

test("対象を開けなければ失敗し、何も変えない。開く途中で止めたら元の報告を返す", async () => {
  const report = reportOf([waiting("c1")]);
  const failed = start(report, { openProject: () => Promise.reject(new Error("起動失敗")) });
  await assert.rejects(failed.job.done, /起動失敗/);
  assert.deepEqual(failed.store.saved.report, report);
  assert.deepEqual([...failed.store.state.keys()], ["files"]);

  const stopped = start(report, {
    openProject: (_, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
  });
  stopped.job.stop();
  assert.deepEqual(await stopped.job.done, report);
  assert.deepEqual(stopped.store.saved.report, report);
});

test("別の処理が先に出した結論は上書きせず、まだ始めていなければ省く", async () => {
  const store = fakeStore();
  const { report, events } = await run(reportOf([waiting("c1"), waiting("c2"), waiting("c3")]), {
    store,
    maxParallel: 1,
    onEvent: (e) => {
      if (e.type !== "started" || e.id !== "c1") return;
      store.store.updateReport("r1", (r) => ({
        ...r,
        findings: [settled("c1", "ruled_out"), settled("c2", "open"), r.findings[2]!],
        verifications: [{ startedAt: "", finishedAt: "", limitUsd: 1, spentUsd: 0, models: [], settled: ["c1", "c2"], changedFiles: 0 }],
      }));
    },
  });
  assert.deepEqual(startedIds(events), ["c1", "c3"]);
  assert.deepEqual(statuses(report), ["c1:ruled_out", "c2:open", "c3:confirmed"]);
  assert.equal(report.verifications!.length, 2);
});

test("保存に失敗したら1度だけ知らせ、結果は返す。直ったら次の保存で取り戻す", async () => {
  const store = fakeStore();
  const { updateReport } = store.store;
  store.store.updateReport = store.store.appendEvent = () => {
    throw new Error("ディスクがいっぱい");
  };
  const broken = await run(reportOf([waiting("c1"), waiting("c2")]), { store });
  assert.deepEqual(statuses(broken.report), ["c1:confirmed", "c2:confirmed"]);
  assert.equal(broken.report.verifications!.length, 1);
  assert.equal(notes(broken.events).split("ディスクがいっぱい").length, 2);
  assert.deepEqual(statuses(store.saved.report!), ["c1:-", "c2:-"]);

  let failures = 1;
  store.store.updateReport = (...args) => {
    if (failures-- > 0) throw new Error("一時的な失敗");
    return updateReport(...args);
  };
  await run(undefined, { store, maxParallel: 1 });
  assert.deepEqual(statuses(store.saved.report!), ["c1:confirmed", "c2:confirmed"]);
});

test("全候補の結論が出ても、総括か作業単位が済んでいなければ完了にしない", async () => {
  const cases: Array<[Partial<ScanReport>, boolean]> = [
    [{}, true],
    [{ summarized: false }, false],
    [{ units: [] }, false],
    [{ units: [{ ...reportOf([]).units[0]!, status: "incomplete" }] }, false],
  ];
  for (const [extra, complete] of cases) {
    const { report } = await run(reportOf([waiting("c1")], extra), { script: close("open") });
    assert.deepEqual(statuses(report), ["c1:open"]);
    assert.equal(report.complete, complete, JSON.stringify(extra));
  }
});

test("settled のない open は、保存状態の ID だけでは結論済みにしない", async () => {
  const store = fakeStore();
  const open = { ...settled("c1", "open"), settled: undefined };
  store.state.set("findings", [open]);
  const { report, events } = await run(reportOf([open, waiting("c2")]), { store });
  assert.deepEqual(startedIds(events), ["c2"]);
  assert.equal(report.findings[0]!.settled, undefined);
});

test("変わったファイルをハッシュで数える", async () => {
  const { files } = fakeProject(FILES).project;
  const hashes = Object.fromEntries(files.map((f) => [f.path, f.hash!]));
  assert.equal(countChanges(files, hashes), 0);
  // Rewrite a.ts with the same line count, delete b.ts, and add c.ts and d.ts.
  const now = fakeProject({ "src/a.ts": linesOf(50, "let y = 2;"), "src/c.ts": "", "src/d.ts": "" }).project.files;
  assert.equal(countChanges(now, hashes), 4);

  const store = fakeStore();
  store.state.set("files", { ...hashes, "src/a.ts": "別の内容" });
  const { report, events } = await run(reportOf([waiting("c1")]), { store });
  assert.match(notes(events), /^1 file has changed since the scan\. Candidates are checked against the current code\.$/m);
  assert.equal(report.verifications![0]!.changedFiles, 1);
  const missing = fakeStore();
  missing.saved.report = reportOf([waiting("c1")]);
  await assert.rejects(() => run(undefined, { store: missing, hashes: false }).then((r) => r.report), /did not record file contents/);
});

test("なくなったファイルの候補は始めず、理由を書いて未検証のまま残す", async () => {
  const { report, events } = await run(reportOf([waiting("c1", "critical", "src/gone.ts"), waiting("c2")]));
  assert.deepEqual(startedIds(events), ["c2"]);
  assert.deepEqual(statuses(report), ["c1:-", "c2:confirmed"]);
  assert.match(report.findings[0]!.verdict.reason, /src\/gone\.ts no longer exists/);
  assert.equal(report.complete, false);

  const none = await run(reportOf([waiting("c1", "high", "src/gone.ts")]));
  assert.equal(none.model.requests.length, 0);
  assert.equal(none.report.verifications, undefined);
  assert.match(none.store.saved.report!.findings[0]!.verdict.reason, /no longer exists/);
});

test("担当者は概要を読めるが、書き足せない", async () => {
  const { model } = await run(reportOf([waiting("c1")]));
  const names = model.requests[0]!.tools.map((t) => t.name);
  assert.ok(names.includes("overview_read") && !names.includes("overview_amend"));
});

test("同時に動かすVMの数は指定せず、部品に任せる", async () => {
  let given: object | undefined;
  await run(reportOf([waiting("c1")]), { openProject: async (_, options) => ((given = options), fakeProject(FILES).project) });
  assert.ok(given && !("maxRunners" in given));
});

test("試せずに閉じた候補は未検証のまま残し、同じ検証ではやり直さず、次の検証で前回の結果を伝える", async () => {
  const store = fakeStore();
  const giveUp: Script = (r) =>
    turnOf(r) === 0 ? use("candidate_close", { status: "open", grounds: "環境に道具がなく試せない" }) : use("candidate_close", { status: "open", openReason: "could_not_run", grounds: "The compiler is missing here." });
  const first = await run(reportOf([waiting("c1")]), { store, script: giveUp });
  assert.match(lastResults(first.model.requests[1]!)[0]!, /openReason に could_not_run/);
  assert.deepEqual(startedIds(first.events), ["c1"]);
  const [f] = first.report.findings;
  assert.deepEqual([f!.verdict.status, f!.openReason, f!.settled, f!.verdict.reason], ["open", "could_not_run", undefined, "The compiler is missing here."]);
  assert.deepEqual([first.report.complete, first.report.verifications![0]!.settled, store.state.get("findings")], [false, [], []]);
  assert.match(notes(first.events), /^1 candidate could not be run here/m);
  assert.doesNotMatch(notes(first.events), /not enough budget/);
  assert.deepEqual(unverified(first.report, store.state.get("findings") as Finding[]).map((x) => x.candidate.id), ["c1"]);

  const second = await run(undefined, { store, script: close("open") });
  const task = taskOf(second.model.requests[0]!);
  assert.match(task, /# 前回までの検証[\s\S]*試せないとして閉じた \(could_not_run\)[\s\S]*判定を受けた提出: 0回/);
  assert.ok(!task.includes("The compiler is missing here.")); // Previous verifier's opinion is not passed along.
  assert.deepEqual([second.report.findings[0]!.openReason, second.report.findings[0]!.settled, second.report.complete], ["undecided", true, true]);
  assert.throws(() => start(undefined, { store }), /no candidates left/);
});

test("後からの検証には、保存した前回の終わり方、提出の回数、断られた理由だけを伝える", async () => {
  const store = fakeStore();
  await run(reportOf([waiting("c1")]), {
    store,
    judge: judgeWith("open").judge,
    script: (r) => (turnOf(r) === 0 ? use("evidence_submit", SUBMIT) : { stop: "filtered" }),
  });
  assert.deepEqual(store.saved.report!.findings[0]!.attempt, { ended: "filtered", submissions: 2, rejection: "判定の理由" });
  const { model, report } = await run(undefined, { store, script: close("ruled_out") });
  const section = /# 前回までの検証[\s\S]*?(?=\n\n# |$)/.exec(taskOf(model.requests[0]!))![0];
  assert.match(section, /\(filtered\)[\s\S]*提出: 2回[\s\S]*<target-data[^>]*>\n判定の理由/);
  assert.ok(!section.includes(EVIDENCE.explanation) && !section.includes(EVIDENCE.repro.code));
  // Previous verifier's code must not become evidence for the new verdict.
  assert.deepEqual([report.findings[0]!.evidence, report.findings[0]!.verdict.runs], [null, []]);

  const withoutAttempt = await run(reportOf([{ ...waiting("c1"), evidence: EVIDENCE, verdict: { status: "open", reason: "Verification ended early. Last verdict: 目印がない", runs: [] } }]));
  assert.ok(!taskOf(withoutAttempt.model.requests[0]!).includes("前回までの検証"));
});

test("提出せずに終わった試行も、試したことが次の検証に伝わる", async () => {
  const store = fakeStore();
  const first = await run(reportOf([waiting("c1")]), { store, script: () => ({ stop: "filtered" }) });
  assert.match(first.report.findings[0]!.verdict.reason, /ended early \(filtered\)/);
  assert.deepEqual(first.report.findings[0]!.attempt, { ended: "filtered", submissions: 0 });
  const second = await run(undefined, { store });
  assert.match(taskOf(second.model.requests[0]!), /# 前回までの検証[\s\S]*提出: 0回/);
});

test("候補のファイルが変わっていたら、行番号がずれていることを伝え、否定にはいまの全体を読ませる", async () => {
  const hashes = Object.fromEntries(fakeProject(FILES).project.files.map((f) => [f.path, f.hash!]));
  const old = { path: "src/a.ts", startLine: 5, endLine: 20 }; // Covers only candidate lines 10-12.
  const ruleOut: Script = (r) => (turnOf(r) === 0 ? use("read_file", old) : turnOf(r) === 1 || turnOf(r) === 3 ? use("candidate_close", { status: "ruled_out", grounds: "src/b.ts:3 で範囲を確かめている" }) : use("read_file", { path: "src/a.ts" }));
  const check = async (state: Record<string, string> | undefined, lines = 50) => {
    const store = fakeStore();
    if (state) store.state.set("files", state);
    const base = reportOf([waiting("c1")]);
    const { model, report } = await run({ ...base, coverage: [{ path: "src/a.ts", lines, readLines: lines }] }, { store, script: ruleOut });
    assert.deepEqual(statuses(report), ["c1:ruled_out"]);
    return { warned: taskOf(model.requests[0]!).includes("# 行番号の注意"), turns: model.requests.length, refusal: model.requests[2] && lastResults(model.requests[2])[0]! };
  };
  const changed = await check({ ...hashes, "src/a.ts": "別の内容" });
  assert.deepEqual([changed.warned, changed.turns], [true, 4]);
  assert.match(changed.refusal!, /1-50行を読まずに/);
  // Unchanged files behave as before.
  assert.deepEqual(await check(hashes), { warned: false, turns: 2, refusal: undefined });
  assert.deepEqual(await check({ ...hashes, "src/b.ts": "別の内容" }), { warned: false, turns: 2, refusal: undefined });
  const missing = fakeStore();
  missing.saved.report = reportOf([waiting("c1")]);
  await assert.rejects(() => run(undefined, { store: missing, hashes: false }).then((r) => r.report), /did not record file contents/);
});

test("ツールの呼び出しを短い英文にする。引数が壊れていてもよい", () => {
  const cases: Array<[string, string, string]> = [
    ["read_file", '{"path":"src/a.ts","startLine":10,"endLine":80}', "Reading src/a.ts:10-80"],
    ["read_file", '{"path":"src/a.ts","endLine":80}', "Reading src/a.ts:1-80"],
    ["read_file", '{"path":"src/a.ts","startLine":10}', "Reading src/a.ts from line 10"],
    ["read_file", '{"path":"src/a.ts"}', "Reading src/a.ts"],
    ["read_file", '{"path":"src/a', "Reading a file"],
    ["read_file", '{"path":{"x":1},"startLine":"\\u001b[2J"}', "Reading a file"],
    ["read_file", "null", "Reading a file"],
    ["search", '{"pattern":"foo\\n\\u001b[31mbar"}', 'Searching for "foo bar"'],
    ["search", "[]", "Searching"],
    ["runner_exec", "", "Running an experiment"],
    ["evidence_submit", "{}", "Re-running the reproduction on new VMs"],
    ["\x1b[2J変な名前", "{}", "Using 変な名前"],
    ["", "{}", "Using a tool"],
  ];
  for (const [tool, args, expected] of cases) assert.equal(describeCall(tool, args), expected, `${tool} ${args}`);
  assert.ok(describeCall("search", JSON.stringify({ pattern: "😀".repeat(100_000) })).length < 200);
});
