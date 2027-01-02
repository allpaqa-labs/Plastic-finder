import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { type EngineEvent, MAX_CALLS_PER_TURN, runAgent } from "../src/engine/agent.ts";
import { Budget, BudgetExceededError } from "../src/engine/budget.ts";
import { agentFinish, Coordinator } from "../src/engine/coordinator.ts";
import { Estimate } from "../src/engine/estimate.ts";
import { Gate } from "../src/engine/gate.ts";
import { defineTool, runToolCall } from "../src/engine/tools.ts";
import { ScriptedModel, type ScriptedReply } from "../src/model/scripted.ts";
import { type Message, ModelError, type ModelRequest, type ModelResponse } from "../src/model/types.ts";
import { deepseekPrices } from "./scan-fakes.ts";

const never = new AbortController().signal;
const finish = (report: string): ScriptedReply => ({ calls: [{ name: "agent_finish", input: { report } }] });
const turnOf = (r: ModelRequest) => r.messages.filter((m) => m.role === "assistant").length;
const isWarning = (m: Message) => m.role === "user" && m.transient === true;
/** Last message kept in the history, skipping warnings attached to this call only. */
const lastText = (r: ModelRequest) => r.messages.findLast((m) => !isWarning(m))!.content;
/** Stage labels of the warnings attached to this call. */
const stages = (r: ModelRequest) => r.messages.filter(isWarning).map((m) => /^\[(\w+)\]/.exec(m.content)?.[1]);
const child = (task: string, budget: Budget) => ({ role: "hunter" as const, subject: task, system: "hunter", task, budget, tools: [agentFinish] });

function solo(script: (r: ModelRequest) => ScriptedReply | Promise<ScriptedReply>, budget = new Budget(1)) {
  const model = new ScriptedModel(script);
  const events: EngineEvent[] = [];
  const echo = defineTool({
    name: "echo",
    description: "",
    input: z.object({ text: z.string() }),
    execute: ({ text }) => text,
  });
  const slow = defineTool({
    name: "slow",
    description: "",
    input: z.object({}),
    timeoutMs: 30,
    execute: () => new Promise<string>(() => {}),
  });
  return {
    model,
    events,
    run: (signal = never, maxTurns = 20) =>
      runAgent(
        { id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [echo, slow, agentFinish], maxTurns },
        { model, onEvent: (e) => events.push(e), retryBaseMs: 1 },
        signal,
      ),
  };
}

/** chief spawns one child per name, waits for all reports, and finishes. */
function team(options: {
  names: string[];
  maxParallel: number;
  budget?: Budget;
  maxCostUsd?: number;
  signal?: AbortSignal;
  child: (r: ModelRequest) => ScriptedReply | Promise<ScriptedReply>;
  chief?: (r: ModelRequest) => ScriptedReply | undefined;
}) {
  const model = new ScriptedModel(
    (r) => {
      if (r.messages[0]!.content === "hunter") return options.child(r);
      const custom = options.chief?.(r);
      if (custom) return custom;
      if (turnOf(r) === 0) return { calls: options.names.map((n) => ({ name: "dispatch", input: { n } })) };
      const last = lastText(r);
      const done = last.includes('"moreUnread":0,"active":[]') || last.includes("待つ相手がいません");
      return done
        ? { calls: [{ name: "scan_finish", input: { summary: "総括" } }] }
        : { calls: [{ name: "agents_wait", input: {} }] };
    },
    { maxCostUsd: options.maxCostUsd },
  );
  const budget = options.budget ?? new Budget(10);
  const coordinator = new Coordinator(
    { model, retryBaseMs: 1 },
    { maxParallel: options.maxParallel, signal: options.signal },
  );
  const dispatch = defineTool({
    name: "dispatch",
    description: "",
    input: z.object({ n: z.string() }),
    execute: ({ n }) => coordinator.spawn(n, { ...child(n, budget), budgetReserve: 0.9 }),
  });
  return { model, budget, run: () => coordinator.run({ role: "chief", subject: "", system: "chief", task: "scan", budget, tools: [dispatch] }) };
}

test("ツールの結果がモデルに戻り、終了ツールで完了する", async () => {
  const s = solo((r) => (turnOf(r) === 0 ? { calls: [{ name: "echo", input: { text: "hi" } }] } : finish(lastText(r))));
  const outcome = await s.run();
  assert.equal(outcome.status, "finished");
  assert.equal(outcome.report, "hi");
  // DeepSeek returns 400 if reasoning_content is not echoed back in the next request.
  const replayed = s.model.requests[1]!.messages.find((m) => m.role === "assistant");
  assert.ok(replayed?.role === "assistant" && replayed.reasoning);
});

test("不正なJSON、型違い、存在しないツールを伝え、全呼び出しに結果を返す", async () => {
  const s = solo((r) =>
    turnOf(r) === 0
      ? { calls: [{ name: "echo", raw: "{bad" }, { name: "echo", input: { text: 1 } }, { name: "nope", input: {} }] }
      : finish("ok"),
  );
  assert.equal((await s.run()).status, "finished");
  const results = s.model.requests[1]!.messages.filter((m) => m.role === "tool");
  assert.equal(results.length, 3);
  assert.match(results[0]!.content, /JSON/);
  assert.match(results[1]!.content, /text/);
  assert.match(results[2]!.content, /nope/);
});

test("終わらないツールは時間切れになり、作業は続く", async () => {
  const s = solo((r) => (turnOf(r) === 0 ? { calls: [{ name: "slow", input: {} }] } : finish(lastText(r))));
  assert.match((await s.run()).report, /時間切れ/);
});

test("途切れた応答のツール呼び出しは実行しない", async () => {
  const s = solo((r) =>
    turnOf(r) === 0 ? { stop: "truncated", calls: [{ name: "agent_finish", input: { report: "途中" } }] } : finish("完全"),
  );
  assert.equal((await s.run()).report, "完全");
});

test("ツールを呼ばないと促され、続かなければ stalled になる", async () => {
  const s = solo(() => ({ text: "終わりました" }));
  assert.equal((await s.run()).status, "stalled");
  assert.match(lastText(s.model.requests[1]!), /agent_finish/);
});

test("回数上限と内容制限を、完了と区別する", async () => {
  assert.equal((await solo(() => ({ calls: [{ name: "echo", input: { text: "x" } }] })).run(never, 5)).status, "turn_limit");
  assert.equal((await solo(() => ({ stop: "filtered" })).run()).status, "filtered");
});

test("一時的なエラーは再試行し、恒久的なエラーはすぐ止める", async () => {
  let n = 0;
  const retry = solo(() => {
    if (++n < 3) throw new ModelError("混雑", { retryable: true, mayBeBilled: false });
    return finish("ok");
  });
  assert.equal((await retry.run()).status, "finished");
  assert.equal(retry.events.filter((e) => e.type === "model_retry").length, 2);

  const fatal = solo(() => {
    throw new ModelError("認証エラー", { retryable: false, mayBeBilled: false });
  });
  const outcome = await fatal.run();
  assert.deepEqual([outcome.status, outcome.costUsd, fatal.model.requests.length], ["failed", 0, 1]);
});

test("課金されたか不明な失敗は、最大額を使ったとみなす", async () => {
  const budget = new Budget(1);
  const s = solo(() => {
    throw new ModelError("切断", { retryable: false, mayBeBilled: true });
  }, budget);
  assert.equal((await s.run()).costUsd, 0.01);
  assert.equal(budget.spentUsd, 0.01);
});

test("上限が近づくと3段階(NOTICE/URGENT/CRITICAL)でまとめを促し、上限に達したら budget で終わる", async () => {
  const budget = new Budget(1);
  const s = solo(() => ({ costUsd: 0.01, calls: [{ name: "echo", input: { text: "x" } }] }), budget);
  const outcome = await s.run(never, 1000);
  assert.equal(outcome.status, "budget");
  assert.ok(budget.spentUsd <= 1 + 1e-9);
  const { requests } = s.model;
  assert.deepEqual([...new Set(requests.map((r) => stages(r).join()))], ["", "NOTICE", "URGENT", "CRITICAL"]);
  // A warning is sent with one call only: what follows never contains it, so the history stays append-only.
  const history = (r: ModelRequest) => r.messages.filter((m) => !isWarning(m));
  assert.deepEqual(requests.at(-1)!.messages.slice(0, -1), history(requests.at(-1)!));
  assert.deepEqual(history(requests.at(-1)!).slice(0, history(requests[75]!).length), history(requests[75]!));
});

test("予算: 並列に確保しても上限を超えず、空きを待ってから進む", async () => {
  const budget = new Budget(1);
  const first = await budget.reserve(0.6, never);
  let started = false;
  const second = budget.reserve(0.6, never).then((settle) => ((started = true), settle));
  await sleep(5);
  assert.equal(started, false);
  first(0.1);
  (await second)(0.6);
  await assert.rejects(budget.reserve(0.6, never), BudgetExceededError);
});

test("予算: 待っている間に停止できる", async () => {
  const budget = new Budget(1);
  await budget.reserve(0.9, never);
  const c = new AbortController();
  const waiting = budget.reserve(0.5, c.signal);
  c.abort(new Error("停止"));
  await assert.rejects(waiting, /停止/);
});

test("予算: 無制限(既定)では待たずに進み、消費額だけを記録する", async () => {
  const budget = new Budget();
  assert.equal(budget.unlimited, true);
  assert.equal(budget.remainingUsd(), Infinity);
  const s1 = await budget.reserve(100, never);
  const s2 = await budget.reserve(100, never);
  s1(0.25);
  s2(0.5);
  assert.ok(Math.abs(budget.spentUsd - 0.75) < 1e-9);
});

test("1回分の確保額より小さい上限でも、固まらずに budget で終わる", async () => {
  const s = solo(() => finish("ok"), new Budget(0.005));
  const outcome = await s.run();
  assert.deepEqual([outcome.status, outcome.costUsd, s.model.requests.length], ["budget", 0, 0]);
});

test("一度に実行するツールの数を抑え、残りにも結果を返す", async () => {
  const total = MAX_CALLS_PER_TURN + 4;
  const s = solo((r) =>
    turnOf(r) === 0
      ? { calls: Array.from({ length: total }, (_, i) => ({ name: "echo", input: { text: `t${i}` } })) }
      : finish("ok"),
  );
  await s.run();
  const results = s.model.requests[1]!.messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.equal(results.length, total);
  assert.equal(results.filter((c) => c.includes("実行していない")).length, 4);
});

test("chiefが並列に派遣し、並列数の上限を守って全報告を受け取る", async () => {
  let now = 0;
  let peak = 0;
  const t = team({
    names: ["a", "b", "c", "d", "e"],
    maxParallel: 2,
    child: async (r) => {
      peak = Math.max(peak, ++now);
      await sleep(15);
      now--;
      return finish(`done ${r.messages[1]!.content}`);
    },
  });
  const result = await t.run();
  assert.equal(result.chief.status, "finished");
  assert.deepEqual(result.children.map((c) => c.report).sort(), ["a", "b", "c", "d", "e"].map((n) => `done ${n}`));
  assert.equal(peak, 2);
  const chiefSaw = t.model.requests.filter((r) => r.messages[0]!.content === "chief").at(-1)!;
  const all = chiefSaw.messages.map((m) => m.content).join("\n");
  for (const n of ["a", "b", "c", "d", "e"]) assert.equal(all.split(`done ${n}`).length, 2, `${n} の報告はちょうど1回`);
});

test("子が失敗しても全体は続き、失敗としてchiefに伝わる", async () => {
  const t = team({
    names: ["good", "bad"],
    maxParallel: 2,
    child: (r) => {
      if (r.messages[1]!.content === "bad") throw new Error("想定外");
      return finish("ok");
    },
  });
  const result = await t.run();
  assert.equal(result.chief.status, "finished");
  assert.deepEqual(result.children.map((c) => c.status), ["finished", "failed"]);
});

test("子の作業中はchiefが終了できない", async () => {
  let refused = "";
  const t = team({
    names: ["a"],
    maxParallel: 1,
    child: () => ({ delayMs: 30, ...finish("ok") }),
    chief: (r) => {
      if (turnOf(r) === 1) return { calls: [{ name: "scan_finish", input: { summary: "早すぎる" } }] };
      if (turnOf(r) === 2) refused = lastText(r);
      return undefined;
    },
  });
  const result = await t.run();
  assert.match(refused, /まだ作業中/);
  assert.equal(result.chief.report, "総括");
});

test("chiefが実行中の子と順番待ちの子を止められる", async () => {
  const t = team({
    names: ["a", "b"],
    maxParallel: 1,
    child: () => ({ delayMs: 60_000, ...finish("ok") }),
    chief: (r) =>
      turnOf(r) === 1
        ? { calls: ["agent-2", "agent-1"].map((id) => ({ name: "agent_stop", input: { id, reason: "不要" } })) }
        : undefined,
  });
  const result = await t.run();
  assert.equal(result.chief.status, "finished");
  assert.deepEqual(result.children.map((c) => c.status), ["stopped", "stopped"]);
});

test("chiefが途中で終わっても、残った子を止める", async () => {
  const t = team({
    names: ["a", "b"],
    maxParallel: 1,
    child: () => ({ delayMs: 60_000, ...finish("ok") }),
    chief: (r) => (turnOf(r) === 1 ? { stop: "filtered" } : undefined),
  });
  const result = await t.run();
  assert.equal(result.chief.status, "filtered");
  assert.deepEqual(result.children.map((c) => c.status), ["stopped", "stopped"]);
});

test("agents_wait で待っているchiefも、中断に反応する", async () => {
  const c = new AbortController();
  const t = team({
    names: ["a"],
    maxParallel: 1,
    signal: c.signal,
    child: () => ({ delayMs: 60_000, ...finish("ok") }),
  });
  setTimeout(() => c.abort(new Error("利用者が中断")), 30);
  const startedAt = Date.now();
  const result = await t.run();
  assert.deepEqual([result.chief.status, result.chief.report], ["stopped", "利用者が中断"]);
  assert.equal(result.chief.turns, 2); // Stopped mid-agents_wait on the turn after dispatch.
  assert.ok(Date.now() - startedAt < 5_000);
});

test("報告が多くても、切り詰めで欠けずに全件がchiefに届く", async () => {
  const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
  const t = team({ names, maxParallel: 12, child: (r) => finish(`${r.messages[1]!.content}:${"あ".repeat(10_000)}`) });
  const result = await t.run();
  assert.equal(result.chief.status, "finished");
  const seen = t.model.requests.at(-1)!.messages.map((m) => m.content).join("\n");
  for (const n of names) assert.ok(seen.includes(`"report":"${n}:`), n);
});

test("外から中断すると全員が止まる", async () => {
  const c = new AbortController();
  const t = team({
    names: ["a", "b", "c"],
    maxParallel: 2,
    signal: c.signal,
    child: () => ({ delayMs: 60_000, ...finish("ok") }),
  });
  setTimeout(() => c.abort(new Error("利用者が中断")), 30);
  const result = await t.run();
  assert.equal(result.chief.status, "stopped");
  assert.deepEqual(result.children.map((x) => x.status), ["stopped", "stopped", "stopped"]);
});

test("子が予算を使い切っても、chiefは残した分で総括できる", async () => {
  const budget = new Budget(1);
  const t = team({
    names: ["a", "b", "c", "d"],
    maxParallel: 4,
    budget,
    child: () => ({ costUsd: 0.01, calls: [{ name: "agent_finish", raw: "{" }] }),
  });
  const result = await t.run();
  assert.ok(result.children.every((c) => c.status === "budget"), JSON.stringify(result.children));
  assert.equal(result.chief.status, "finished");
  assert.ok(t.budget.spentUsd <= 1, String(t.budget.spentUsd));
  const total = [result.chief, ...result.children].reduce((sum, a) => sum + a.costUsd, 0);
  assert.ok(Math.abs(total - t.budget.spentUsd) < 1e-9);
});

test("ツールの結果は、それを含む要求に応答があって初めて、モデルに届いたとみなす", async () => {
  const seenAt: number[] = [];
  let turns = 0;
  const look = defineTool({
    name: "look",
    description: "",
    input: z.object({}),
    execute: (_, { onSeen }) => (onSeen?.(() => seenAt.push(turns)), "内容"),
  });
  const run = (script: (turn: number) => ScriptedReply, budget = new Budget(1)) => {
    seenAt.length = 0;
    turns = 0;
    const model = new ScriptedModel(() => script(++turns));
    return runAgent({ id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [look, agentFinish] }, { model, retryBaseMs: 1 }, never);
  };
  // If the agent finishes in the same turn, it never saw the tool result.
  await run(() => ({ calls: [{ name: "look", input: {} }, { name: "agent_finish", input: { report: "見た" } }] }));
  assert.deepEqual(seenAt, []);
  await run((turn) => (turn === 1 ? { calls: [{ name: "look", input: {} }] } : finish("ok")));
  assert.deepEqual(seenAt, [2]);
  await run((turn) => (turn === 1 ? { calls: [{ name: "look", input: {} }] } : { stop: "filtered" }));
  assert.deepEqual(seenAt, []);
  // When the next model call is rejected by the budget.
  const outcome = await run(() => ({ costUsd: 0.01, calls: [{ name: "look", input: {} }] }), new Budget(0.015));
  assert.deepEqual([outcome.status, seenAt], ["budget", []]);
});

test("予算: サブエージェントは90%上限で止まり、残り10%をchief用に残す", async () => {
  const budget = new Budget(1);
  const settle = await budget.reserve(0.5, never, { capFraction: 0.9 });
  let started = false;
  const other = budget.reserve(0.5, never, { capFraction: 0.9 }).then((s) => ((started = true), s));
  await sleep(5);
  assert.equal(started, false);
  settle(0.3);
  (await other)(0.55);
  assert.ok(Math.abs(budget.spentUsd - 0.85) < 1e-9);
  // 0.85 + 0.08 = 0.93 > 0.90: subagent is rejected while chief (capFraction = 1) still fits.
  await assert.rejects(budget.reserve(0.08, never, { capFraction: 0.9 }), BudgetExceededError);
  (await budget.reserve(0.08, never))(0.08);
  assert.ok(Math.abs(budget.spentUsd - 0.93) < 1e-9);
});

test("予算: 並列の呼び出しが毎回最大額を使っても、全体の上限は超えない", async () => {
  const budget = new Budget(1);
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (;;) {
        let settle: (usd: number) => void;
        try {
          settle = await budget.reserve(0.09, never);
        } catch {
          return;
        }
        await sleep(1);
        settle(0.09);
        assert.ok(budget.spentUsd <= 1 + 1e-9);
      }
    }),
  );
  assert.ok(budget.spentUsd > 0.8 && budget.spentUsd <= 1 + 1e-9, String(budget.spentUsd));
});

test("見積もり: 実測から学び、最大額は日本語や密なコードでも実際を下回らない", () => {
  const model = new ScriptedModel(() => ({}), { prices: deepseekPrices() });
  const estimate = new Estimate(model, "[]");
  const messages: Message[] = [{ role: "system", content: "x".repeat(7_000) }, { role: "user", content: "t" }];
  const reply = (hit: number, miss: number, out: number): ModelResponse => ({
    message: { role: "assistant", content: "", toolCalls: [] },
    stop: "complete",
    usage: { cacheHitTokens: hit, cacheMissTokens: miss, outputTokens: out },
    costUsd: 0,
    model: "m",
  });
  const first = reply(0, 2_000, 1_000);
  messages.push(first.message);
  estimate.observe(first, messages);
  assert.ok(estimate.rate > 0.3 && estimate.rate < 0.4, String(estimate.rate));
  messages.push({ role: "tool", toolCallId: "1", content: "漢字".repeat(5_000) });
  // Even at 1 token per character, maxUsd stays at or above the actual cost.
  assert.ok(estimate.maxUsd(messages, 100) >= model.maxCostUsd(3_000 + 10_000, 100));
  assert.ok(estimate.expectedUsd(messages, 100) < estimate.maxUsd(messages, 100));
  // Dense input raises the expected rate immediately.
  const dense = reply(3_000, 25_000, 500);
  messages.push(dense.message);
  estimate.observe(dense, messages);
  assert.equal(estimate.rate, 1);
  // Without prompt caching, the prefix is also estimated at full miss price.
  const cachedUsd = estimate.expectedUsd(messages, 100);
  const uncached = reply(0, 28_600, 100);
  messages.push(uncached.message);
  estimate.observe(uncached, messages);
  assert.ok(estimate.expectedUsd(messages, 100) > cachedUsd * 5);
});

test("途切れたら上限を上げ、思考を減らし、理由を伝えてやり直す", async () => {
  // Output requires 9k tokens while the initial limit is 8k.
  const s = new ScriptedModel((r) =>
    r.maxTokens < 9_000 ? { stop: "truncated", outputTokens: r.maxTokens } : { ...finish("ok"), outputTokens: 9_000 },
  );
  const spec = { id: "a", role: "hunter" as const, subject: "", budget: new Budget(1), system: "s", task: "t", tools: [agentFinish], maxTokens: 8_192, minTokens: 8_192 };
  const outcome = await runAgent(spec, { model: s }, never);
  assert.equal(outcome.status, "finished");
  assert.deepEqual(s.requests.map((r) => [r.maxTokens, r.intensity]), [[8_192, "high"], [16_384, "medium"]]);
  assert.match(lastText(s.requests[1]!), /思考の分を含む/);
});

test("混雑時は、接続先の指定する時間を待って再試行する。待つ合計には上限があり、中断できる", async () => {
  const busy = (retryAfterMs?: number) => new ModelError("混雑", { retryable: true, mayBeBilled: false, retryAfterMs });
  const start = (script: () => ScriptedReply, deps: { retryBaseMs?: number; maxRetryWaitMs?: number }, signal = never) => {
    const model = new ScriptedModel(script);
    const run = runAgent({ id: "a", role: "hunter", subject: "", budget: new Budget(1), system: "s", task: "t", tools: [agentFinish] }, { model, ...deps }, signal);
    return { model, run };
  };
  let n = 0;
  const startedAt = Date.now();
  const waited = start(() => {
    if (++n === 1) throw busy(60);
    if (n < 9) throw busy();
    return finish("ok");
  }, { retryBaseMs: 1 });
  assert.equal((await waited.run).status, "finished"); // Keeps retrying past 5 attempts.
  assert.ok(Date.now() - startedAt >= 58);

  const tooLong = start(() => { throw busy(10_000); }, { retryBaseMs: 1, maxRetryWaitMs: 100 });
  assert.deepEqual([(await tooLong.run).status, tooLong.model.requests.length], ["failed", 1]);

  const billed = start(() => { throw new ModelError("切断", { retryable: true, mayBeBilled: true }); }, { retryBaseMs: 1 });
  assert.equal((await billed.run).status, "failed");
  assert.equal(billed.model.requests.length, 4); // Potentially billed errors give up sooner.

  const c = new AbortController();
  setTimeout(() => c.abort(new Error("中断")), 20);
  const aborted = start(() => { throw busy(60_000); }, {}, c.signal);
  assert.equal((await aborted.run).status, "stopped");
});

test("順番が来てから作る子: 予算が足りなければ、始めずに budget で終わる", async () => {
  const model = new ScriptedModel(() => finish("ok"));
  const coordinator = new Coordinator({ model }, { maxParallel: 1 });
  const ended: string[] = [];
  const spawn = defineTool({
    name: "go",
    description: "",
    input: z.object({}),
    execute: () => coordinator.spawn("x", () => { throw new BudgetExceededError("足りない"); }, (o) => (ended.push(`${o.status}:${o.report}`), undefined)),
  });
  await runToolCall(new Map([["go", spawn]]), { id: "1", name: "go", arguments: "{}" }, { agentId: "chief", signal: never });
  await sleep(5);
  assert.deepEqual(ended, ["budget:足りない"]);
  assert.equal(model.requests.length, 0);
});

test("予算: 全体の上限を増やすと、待っている呼び出しが進む", async () => {
  const budget = new Budget(1);
  const settle = await budget.reserve(0.8, never);
  let started = false;
  const waiting = budget.reserve(0.8, never).then((s) => ((started = true), s));
  await Promise.resolve();
  assert.equal(started, false);
  budget.raise(1);
  (await waiting)(0.8);
  settle(0.8);
  assert.deepEqual([budget.limitUsd, Number(budget.remainingUsd().toFixed(2))], [2, 0.4]);
  for (const bad of [0, -1, NaN, Infinity]) assert.throws(() => budget.raise(bad));
});

test("対話モード: chiefも上限で待ち、予算が足されたら、会話に何も足さずに同じ呼び出しから続ける", async () => {
  const budget = new Budget(0.05);
  const added = [0.05, 0.03];
  budget.setPauseHandler(async () => {
    const usd = added.shift();
    if (usd) budget.raise(usd);
    return usd !== undefined;
  });
  const model = new ScriptedModel(() => ({ calls: [{ name: "echo", input: { text: "x" } }], costUsd: 0.01 }));
  const outcome = await runAgent({ id: "a", role: "chief", subject: "", budget, system: "s", task: "t", tools: [echo, agentFinish] }, { model }, never);
  assert.deepEqual([outcome.status, model.requests.length, outcome.turns], ["budget", 13, 14]);
  const last = model.requests.at(-1)!.messages;
  assert.deepEqual(last.filter((m) => m.role === "user" && !isWarning(m)).map((m) => m.content), ["t"]);
});

test("一時停止: 始めた呼び出しとツールは終わらせ、全部終わってから知らせ、次は再開するまで呼ばない", async () => {
  const log: string[] = [];
  const gate = new Gate(() => log.push("held"));
  const work = defineTool({ name: "work", description: "", input: z.object({}), execute: async () => (log.push("tool"), await sleep(20), log.push("tool done"), "ok") });
  const model = new ScriptedModel(async (r) => {
    log.push(`call ${turnOf(r)}`);
    if (turnOf(r) > 0) return finish("ok");
    gate.close();
    gate.close();
    await sleep(20);
    log.push("reply");
    return { calls: [{ name: "work", input: {} }] };
  });
  const budget = new Budget(1);
  const done = runAgent({ id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [work, agentFinish] }, { model, gate }, never);
  await sleep(100);
  assert.deepEqual(log, ["call 0", "reply", "tool", "tool done", "held"]);
  gate.open();
  assert.deepEqual([(await done).status, log.slice(5)], ["finished", ["call 1"]]);
  // Does not notify again while open; closing again fires a fresh notification.
  gate.close();
  await sleep(5);
  assert.deepEqual(log.slice(6), ["held"]);
});

test("一時停止: 再試行を待つ間に止めると、再開するまで呼ばず、止まったまま中断しても費用は増えない", async () => {
  for (const resume of [true, false]) {
    const gate = new Gate();
    const c = new AbortController();
    const budget = new Budget(1);
    let calls = 0;
    const model = new ScriptedModel(() => {
      if (calls++ > 0) return finish("ok");
      gate.close();
      throw new ModelError("混雑", { retryable: true, mayBeBilled: false });
    });
    const done = runAgent({ id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [agentFinish] }, { model, gate, retryBaseMs: 1 }, c.signal);
    await sleep(40);
    assert.equal(calls, 1);
    if (resume) gate.open();
    else c.abort(new Error("止めた"));
    const outcome = await done;
    assert.deepEqual([outcome.status, calls], resume ? ["finished", 2] : ["stopped", 1]);
    if (!resume) assert.deepEqual([outcome.costUsd, budget.spentUsd], [0, 0]);
  }
});

test("予算: 待つ間に他の呼び出しが予算を使ったら、出力の上限を残りに合わせて決め直す", async () => {
  const budget = new Budget(1);
  const other = await budget.reserve(0.9, never);
  const model = new ScriptedModel(() => finish("ok"), { prices: { cost: () => 0, max: (_, output) => output * 1e-5 } });
  const done = runAgent({ id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [agentFinish], maxTokens: 32_000, minTokens: 1_000 }, { model }, never);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(model.requests.length, 0);
  other(0.9);
  assert.equal((await done).status, "finished");
  assert.deepEqual(model.requests.map((r) => r.maxTokens), [8_000]);
});

test("対話モード: 足さずに終えると、子は止まり、chiefだけが残りの予算で総括する", async () => {
  const log: string[] = [];
  const budget = new Budget(0.1);
  budget.setPauseHandler(async () => (log.push("ask"), false));
  const model = new ScriptedModel(() => ({ calls: [{ name: "echo", input: { text: "x" } }], costUsd: 0.025 }), { maxCostUsd: 0.025 });
  const chief = new ScriptedModel((r) => {
    if (turnOf(r) === 0) return { calls: [{ name: "dispatch", input: {} }], costUsd: 0.005 };
    return { calls: [lastText(r).includes('"active":[]') ? { name: "scan_finish", input: { summary: "総括" } } : { name: "agents_wait", input: {} }], costUsd: 0.005 };
  }, { maxCostUsd: 0.005 });
  const coordinator: Coordinator = new Coordinator(
    { model, roleModels: { chief }, onEvent: (e) => e.type === "agent_ended" && log.push(`${e.agentId} ${e.outcome.status}`) },
    { maxParallel: 1 },
  );
  const dispatch = defineTool({ name: "dispatch", description: "", input: z.object({}), execute: () => coordinator.spawn("x", { ...child("x", budget), tools: [echo, agentFinish] }) });
  await coordinator.run({ role: "chief", subject: "", system: "chief", task: "t", budget, tools: [dispatch] });
  assert.deepEqual(log, ["ask", "agent-1 budget", "chief finished"]);
  assert.ok(budget.spentUsd > 0.085 && budget.spentUsd <= 0.1 + 1e-9, String(budget.spentUsd));
});

test("検証の列は別に数え、調査の列が埋まっていても待たない。どちらの列も上限を守る", { timeout: 5_000 }, async () => {
  const running = { work: 0, verify: 0 };
  const most = { work: 0, verify: 0 };
  const verified = Promise.withResolvers<void>();
  let left = 5;
  const model = new ScriptedModel(async (r) => {
    if (r.messages[0]!.content === "chief") {
      if (turnOf(r) === 0) return { calls: [{ name: "dispatch", input: {} }] };
      return lastText(r).includes('"moreUnread":0,"active":[]') ? { calls: [{ name: "scan_finish", input: { summary: "総括" } }] } : { calls: [{ name: "agents_wait", input: {} }] };
    }
    const lane = r.messages[1]!.content as "work" | "verify";
    most[lane] = Math.max(most[lane], ++running[lane]);
    if (lane === "work") await verified.promise; // Work lane stays full until every verify task finishes.
    else await sleep(5);
    running[lane]--;
    if (lane === "verify" && --left === 0) verified.resolve();
    return finish("ok");
  });
  const budget = new Budget(10);
  const coordinator = new Coordinator({ model }, { maxParallel: 2 });
  const dispatch = defineTool({
    name: "dispatch",
    description: "",
    input: z.object({}),
    execute: () => {
      for (let i = 0; i < 5; i++) coordinator.spawn(`w${i}`, child("work", budget));
      for (let i = 0; i < 5; i++) coordinator.spawn(`v${i}`, child("verify", budget), undefined, "verify");
      return "ok";
    },
  });
  const result = await coordinator.run({ role: "chief", subject: "", system: "chief", task: "scan", budget, tools: [dispatch] });
  assert.equal(result.chief.status, "finished");
  assert.deepEqual(result.children.map((c) => c.status), Array(10).fill("finished"));
  assert.deepEqual(most, { work: 2, verify: 2 });
});

// ───── Failure concurrent with agent_finish ─────

const failing = { name: "echo", input: { text: 1 } };
const done = (report: string) => ({ name: "agent_finish", input: { report } });

test("同じ応答のほかのツールが失敗したら、終了を1回だけ断り、2回目は受け入れる", async () => {
  const refusals: string[] = [];
  const s = solo((r) => {
    refusals.push(...r.messages.filter((m) => m.role === "tool" && m.content.includes("まだ終えていません")).map((m) => m.content));
    return { calls: [failing, done(`${turnOf(r)}`)] }; // Even if it keeps failing, it must still terminate.
  });
  const outcome = await s.run();
  assert.deepEqual([outcome.status, outcome.report, outcome.turns], ["finished", "1", 2]);
  assert.equal(refusals.length, 1);
  assert.match(refusals[0]!, /echo が失敗した/);
  // Succeeding sibling tools allow finishing in the same response.
  const good = solo(() => ({ calls: [{ name: "echo", input: { text: "x" } }, done("ok")] }));
  assert.equal((await good.run()).turns, 1);
});

test("終了を断った後に続けられなくなったら、断った終了で終える", async () => {
  // Turn limit.
  const last = await solo(() => ({ calls: [failing, done("最後の報告")] })).run(never, 1);
  assert.deepEqual([last.status, last.report], ["finished", "最後の報告"]);
  // Budget limit.
  const poor = await solo(() => ({ calls: [failing, done("費用の終わり")], costUsd: 0.99 }), new Budget(1)).run();
  assert.deepEqual([poor.status, poor.report], ["finished", "費用の終わり"]);
  // Provider failure and stalled conversation.
  for (const next of [{ stop: "filtered" as const }, { content: "考え中" }]) {
    const s = solo((r) => (turnOf(r) === 0 ? { calls: [failing, done("報告")] } : next));
    assert.deepEqual([(await s.run()).status, (await s.run()).report], ["finished", "報告"]);
  }
  // User-initiated abort must not be treated as finished.
  const c = new AbortController();
  const stopped = solo((r) => {
    if (turnOf(r) === 0) return { calls: [failing, done("報告")] };
    setTimeout(() => c.abort(new Error("中断")), 5);
    return { delayMs: 60_000 };
  });
  assert.equal((await stopped.run(c.signal)).status, "stopped");
});

test("やり取りの上限が近づくと段階的に警告を出し、残り2ターンでCRITICALを出す", async () => {
  const s = solo(() => ({ calls: [{ name: "echo", input: { text: "x" } }] }));
  const outcome = await s.run(never, 10);
  assert.equal(outcome.status, "turn_limit");
  assert.deepEqual(s.model.requests.map((r) => stages(r).join()), ["", "", "", "", "", "", "NOTICE", "NOTICE", "CRITICAL", "CRITICAL"]);
  assert.match(s.model.requests.at(-1)!.messages.at(-1)!.content, /やり取りの上限[\s\S]*次の応答が最後になる見込みです/);
});

test("予算: サブエージェントはポーズハンドラでコンテキストを保持したまま待機し、予算追加で続きから再開する", async () => {
  const budget = new Budget(0.1);
  let prompts = 0;
  budget.setPauseHandler(async () => {
    prompts++;
    budget.raise(0.1);
    return true;
  });
  const first = await budget.reserve(0.08, never, { capFraction: 0.9 });
  first(0.08);
  // 0.08 + 0.05 > 0.09 -> parks until pause handler raises the limit to 0.2 (cap 0.18), then succeeds without throwing.
  const second = await budget.reserve(0.05, never, { capFraction: 0.9 });
  second(0.05);
  assert.equal(prompts, 1);
  assert.ok(Math.abs(budget.spentUsd - 0.13) < 1e-9);
});

test("予算: expectedUsd を使うとキャッシュ前提の並列呼び出しが最悪見積もり(maxUsd)で過剰に弾かれない", async () => {
  const budget = new Budget(0.1);
  // Worst-case maxUsd is 0.08 each (0.16 > 0.10), but expectedUsd (cached) is 0.02 each (0.04 <= 0.09).
  const [r1, r2] = await Promise.all([
    budget.reserve(0.08, never, { capFraction: 0.9, expectedUsd: 0.02 }),
    budget.reserve(0.08, never, { capFraction: 0.9, expectedUsd: 0.02 }),
  ]);
  r1(0.02);
  r2(0.02);
  assert.ok(Math.abs(budget.spentUsd - 0.04) < 1e-9);
});

const echo = defineTool({ name: "echo", description: "", input: z.object({ text: z.string() }), execute: ({ text }) => text });
const parkedHunter = async (raiseUsd: number) => {
  const budget = new Budget(1);
  budget.setPauseHandler(async () => (budget.raise(raiseUsd), true));
  const model = new ScriptedModel((r) => (turnOf(r) < 7 ? { calls: [{ name: "echo", input: { text: "x" } }], costUsd: 0.14 } : finish("ok")), { maxCostUsd: 0.1 });
  const outcome = await runAgent({ id: "a", role: "hunter", subject: "", budget, system: "s", task: "t", tools: [echo, agentFinish] }, { model }, never);
  assert.equal(outcome.status, "finished");
  return model.requests;
};

test("対話モード: 予算が足されたら、次の呼び出しから警告が消える。わずかなら残る", async () => {
  // 0.14 per call: the eighth call no longer fits and waits for funds.
  const before = ["", "", "", "", "", "NOTICE", "NOTICE"];
  const plenty = await parkedHunter(9);
  assert.deepEqual(plenty.map((r) => stages(r).join()), [...before, ""]);
  assert.match(plenty[6]!.messages.at(-1)!.content, /利用者が続けるかを決めるまで全員が一時停止します/);
  assert.deepEqual((await parkedHunter(0.12)).map((r) => stages(r).join()), [...before, "URGENT"]);
});

test("予算: 上振れの見込み(riskUsd)が収まる間だけ並列に進み、収まらなくても1件だけなら進む", async () => {
  const budget = new Budget(1);
  const options = { expectedUsd: 0.1, riskUsd: 0.45 };
  const first = await budget.reserve(2, never, options);
  const second = await budget.reserve(2, never, options);
  let started = false;
  const third = budget.reserve(2, never, options).then((settle) => ((started = true), settle));
  await sleep(5);
  assert.equal(started, false);
  first(0.45);
  await sleep(5);
  assert.equal(started, false); // 0.45 spent + 0.45 in flight + 0.45 > 1.
  second(0.45);
  (await third)(0.05);
  assert.equal(budget.inFlightUsd, 0);
});

test("予算: 並列のエージェントが出力の上限まで使っても、上限を超えない", async () => {
  const budget = new Budget(0.1);
  const model = new ScriptedModel(
    (r) => ({ calls: [{ name: "echo", input: { text: "x" } }], outputTokens: turnOf(r) % 3 === 2 ? 64_000 : 500, delayMs: 1 }),
    { prices: deepseekPrices() },
  );
  const outcomes = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      runAgent({ id: `a${i}`, role: "hunter", subject: "", budget, system: "s", task: "t", tools: [echo, agentFinish], maxTokens: 16_000, minTokens: 8_192 }, { model }, never),
    ),
  );
  assert.deepEqual(new Set(outcomes.map((o) => o.status)), new Set(["budget"]));
  const overrun = model.maxCostUsd(0, 8_192);
  assert.ok(budget.spentUsd > 0.08 && budget.spentUsd <= 0.1 + overrun, String(budget.spentUsd));
});

test("ツール出力上限(outputLimitBytes)は残り予算が少なくても予算連動で縮小しない", async () => {
  const seenLimits: number[] = [];
  const probe = defineTool({
    name: "probe",
    description: "",
    input: z.object({}),
    execute: (_input, ctx) => {
      seenLimits.push(ctx.output?.totalBytes ?? -1);
      return "ok";
    },
  });
  const model = new ScriptedModel((r) => (turnOf(r) === 0 ? { calls: [{ name: "probe", input: {} }], costUsd: 0.005 } : finish("ok")));
  // Tiny finite budget ($0.02) vs unlimited budget should yield the exact same outputLimitBytes.
  await runAgent({ id: "a1", role: "hunter", subject: "", budget: new Budget(0.02), system: "s", task: "t", tools: [probe, agentFinish] }, { model }, never);
  await runAgent({ id: "a2", role: "hunter", subject: "", budget: new Budget(Infinity), system: "s", task: "t", tools: [probe, agentFinish] }, { model }, never);
  assert.equal(seenLimits.length, 2);
  assert.ok(seenLimits[0]! > 0);
  assert.equal(seenLimits[0], seenLimits[1]);
});

test("ツール出力の切り詰め時にサロゲートペアを分断しない", async () => {
  const half = 15_000;
  // Place 2-code-unit emoji right across both the head and tail cut boundaries.
  const payload = `${"a".repeat(half - 1)}😀${"b".repeat(100)}😀${"c".repeat(half - 1)}`;
  const tool = defineTool({ name: "big", description: "", input: z.object({}), execute: () => payload });
  const result = await tool.run("{}", { agentId: "a1", signal: never });
  assert.equal(result.ok, true);
  assert.equal(result.content.isWellFormed(), true);
  assert.match(result.content, /文字を省略/);
});
