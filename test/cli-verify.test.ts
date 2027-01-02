import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { type CliDeps, run } from "../src/cli/run.ts";
import type { Finding, ScanReport, VerifyEvent, VerifyJob } from "../src/contracts.ts";
import { ScriptedModel, type ScriptedReply } from "../src/model/scripted.ts";
import type { ModelRequest } from "../src/model/types.ts";
import { openStore } from "../src/store/index.ts";
import { fakeProfile, fakeProject, judgeWith, linesOf, taskOf, turnOf } from "./scan-fakes.ts";

const root = mkdtempSync(join(tmpdir(), "plastic-cli-verify-"));
after(() => rmSync(root, { recursive: true, force: true }));
const KEY = "sk-test-0123456789";
const ID = "20260102-000000-abcdef";
const OLDER = "20260101-000000-abcdef";

const waiting = (id: string, severity: Finding["candidate"]["severity"] = "high"): Finding => ({
  candidate: { id, unitId: "u1", title: `候補\x1b[2J${id}`, severity, category: "logic", file: "src/a.ts", startLine: 3, endLine: 4, description: "d" },
  evidence: null,
  verdict: { status: "open", reason: "Not verified.", runs: [] },
});

const use = (name: string, input: unknown): ScriptedReply => ({ calls: [{ name, input }] });
const EVIDENCE = { basis: "README の説明にある定義", counterevidence: "文書・テストと上流呼び出し元を確認し意図動作でないことを確かめた", trigger: "valid", severity: "high", severityReason: "通常経路から上限境界で範囲外読み取りが直接起きるため high", explanation: "上限と同じ値で範囲外を読む", repro: { language: "javascript", code: "x", control: "y", expectedOutput: "BUG_C1 returned 7" } };
/** c1 is confirmed, c2 is ruled out, c3 is undecided; all other candidates stop early without a conclusion. */
const reply = (r: ModelRequest): ScriptedReply => {
  if (turnOf(r) === 0) return use("read_file", { path: "src/a.ts" });
  const id = /# 確かめる候補 (\S+)/.exec(taskOf(r))![1]!;
  if (id === "c1") return use("evidence_submit", EVIDENCE);
  if (id === "c2" || id === "c3") return use("candidate_close", { status: id === "c2" ? "ruled_out" : "open", openReason: "undecided", grounds: `理由の説明の文章 ${KEY}` });
  return { stop: "filtered" };
};

type Show = CliDeps["showResults"];
interface Setup {
  tty?: boolean;
  answer?: string;
  findings?: Finding[];
  show?: Show;
  openProject?: () => Promise<never>;
  reply?: typeof reply;
}
let count = 0;
function setup(options: Setup = {}) {
  const base = join(root, String(count++));
  const target = join(base, "target");
  const home = join(base, "home");
  mkdirSync(target, { recursive: true });
  const state = { out: "", err: "", closed: 0, exits: [] as number[], interrupt: () => {}, released: 0 };
  const stdin = Object.assign(new PassThrough(), { isTTY: options.tty ?? false });
  const stdout = Object.assign(new PassThrough(), { isTTY: options.tty ?? false }).on("data", (d) => (state.out += d));
  const stderr = new PassThrough().on("data", (d) => {
    state.err += d;
    if (String(d).includes("(y/N)")) setImmediate(() => stdin.end(options.answer ?? ""));
  });
  const deps: CliDeps = {
    env: { DEEPSEEK_API_KEY: KEY, PLASTIC_HOME: home, HOME: base, XDG_DATA_HOME: join(base, "xdg-data"), XDG_CONFIG_HOME: join(base, "xdg-config") },
    cwd: base,
    projectRoot: base,
    stdin,
    stdout,
    stderr,
    createModel: () => new ScriptedModel(options.reply ?? reply),
    async loadScanParts() {
      const { project } = fakeProject({ "src/a.ts": linesOf(20) });
      project.close = async () => void state.closed++;
      return {
        openProject: options.openProject ?? (async () => project),
        judge: judgeWith("confirmed").judge,
        collectProfile: fakeProfile,
        runScan: () => Promise.reject(new Error("調査は始めない")),
        downloadRepository: () => Promise.reject(new Error("取得しない")),
      };
    },
    showResults: options.show ?? (() => Promise.reject(new Error("画面は開かない"))),
    openUrl: () => {},
    onInterrupt(handler) {
      state.interrupt = handler;
      return () => void state.released++;
    },
    exit: (code) => void state.exits.push(code),
  };
  const save = (runId: string, findings: Finding[]) => {
    const report: ScanReport = {
      runId, target, startedAt: runId, finishedAt: "f", complete: false, summary: "総括", overview: "", plan: null,
      units: [{ unit: { id: "u1", title: "t", files: ["src/a.ts"], lens: "l", riskWeight: 1, reason: "r" }, status: "done", note: "" }],
      findings, coverage: [{ path: "src/a.ts", lines: 20, readLines: 20 }], excluded: [], setup: { languages: [], ready: true, notes: [] },
      cost: { limitUsd: 1, spentUsd: 0 }, models: [], summarized: true,
    };
    const store = openStore(join(home, "plastic.db"));
    store.createRun({ id: runId, target, startedAt: runId, limitUsd: 1 });
    store.finishRun(runId, report);
    const files = fakeProject({ "src/a.ts": linesOf(20) }).project.files;
    store.saveState(runId, "files", Object.fromEntries(files.map((f) => [f.path, f.hash!])));
    store.close();
  };
  save(ID, options.findings ?? [waiting("c1"), waiting("c2", "low"), waiting("c3")]);
  const cli = (...argv: string[]) => {
    state.out = state.err = "";
    return run(argv, deps);
  };
  const file = (name: string, runId = ID) => readFileSync(join(home, runId, name), "utf8");
  return { base, target, home, state, deps, cli, save, file };
}
/** Instead of opening the interactive UI, start verification and wait until it finishes. */
const untilDone = (events: VerifyEvent[] = []): Show => async (source, opening) => {
  await source.verify(opening!.runId!, opening!.verify!.budgetUsd, (e) => events.push(e)).done.catch(() => {});
};

test("検証して結果を表示し、報告書を書き直す。キーも制御文字も出さない", async () => {
  const s = setup();
  assert.equal(await s.cli("verify", ID, "--yes"), 1);
  assert.match(s.state.err, /3 candidates to verify/);
  assert.match(s.state.err, /Model: deepseek-flash/);
  assert.match(s.state.err, /Verifying c1: \[high\] 候補c1 \(src\/a\.ts:3\)[\s\S]*Verdict for c1: confirmed/);
  assert.match(s.state.out, /^Newly confirmed: 1\n  - \[high\] 候補c1 \(src\/a\.ts:3\)\nRuled out: 1\nUndecided: 1\nRemaining: 0\nCost: \$0\.0060\nReport: .*report\.md\n$/);
  const report = JSON.parse(s.file("report.json")) as ScanReport;
  assert.equal(report.complete, true);
  assert.equal(report.verifications!.length, 1);
  assert.match(s.file("report.md"), /## Later verification/);
  assert.deepEqual(readdirSync(join(s.home, ID)).sort(), ["report.html", "report.json", "report.md"]);
  assert.equal(statSync(join(s.home, ID, "report.md")).mode & 0o777, 0o600);
  assert.deepEqual([s.state.closed, s.state.released], [1, 1]);

  assert.equal(await s.cli("report", ID, "--format", "json"), 0);
  assert.equal(JSON.parse(s.state.out).findings[1].verdict.status, "ruled_out");
  for (const name of readdirSync(s.home, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) {
    assert.ok(!readFileSync(join(name.parentPath, name.name)).includes(KEY), name.name);
  }
  assert.doesNotMatch(s.state.out + s.state.err, /\x1b|sk-test/);
  assert.equal(await s.cli("verify", ID), 0);
  assert.match(s.state.out, /no candidates left to verify in run/);
});

test("終了コード: 残りがあれば3、全部に結論が出れば0", async () => {
  const left = setup({ findings: [waiting("c2"), waiting("c9")] });
  assert.equal(await left.cli("verify", ID, "--yes"), 3);
  assert.match(left.state.out, /Remaining: 1\n[\s\S]*plastic verify 20260102-000000-abcdef\n$/);
  assert.match(left.state.err, /No conclusion for c9: Verification ended early \(filtered\)/);
  const none = setup({ findings: [waiting("c2"), waiting("c3")] });
  assert.equal(await none.cli("verify", ID, "--yes"), 0);
});

test("試せなかった候補は、結論なしとして3で終わり、次の検証の対象に残る", async () => {
  const s = setup({
    findings: [waiting("c3")],
    reply: (r) => (turnOf(r) === 0 ? reply(r) : use("candidate_close", { status: "open", openReason: "could_not_run", grounds: "The compiler is missing here." })),
  });
  assert.equal(await s.cli("verify", ID, "--yes"), 3);
  assert.match(s.state.err, /Could not be run here for c3: The compiler is missing here\./);
  assert.match(s.state.out, /Undecided: 0\nRemaining: 1/);
  assert.match(s.file("report.md"), /could not be run here/);
  assert.equal(await s.cli("verify", "--yes"), 3); // Still picked up as remaining even when run ID is omitted
});

test("調査IDを省くと、候補の残る最新の調査を選ぶ", async () => {
  const s = setup({ findings: [] });
  s.save(OLDER, [waiting("c2")]);
  assert.equal(await s.cli("verify", "--yes"), 0);
  assert.match(s.state.err, new RegExp(`Run ID: ${OLDER}`));
  assert.equal(await s.cli("verify", "--yes"), 0);
  assert.match(s.state.out, /There are no candidates left to verify\.\n/);
});

test("--id と --severity で検証対象を絞り、無効な重大度は断る", async () => {
  const s = setup();
  assert.equal(await s.cli("verify", ID, "--yes", "--severity", "crit"), 2);
  assert.match(s.state.err, /--severity must be a comma-separated list of critical, high, medium, low/);
  assert.equal(await s.cli("verify", ID, "--yes", "--severity", "low"), 3);
  assert.match(s.state.err, /1 candidate to verify/);
  assert.match(s.state.err, /Verifying c2:/);
  assert.doesNotMatch(s.state.err, /Verifying c1:|Verifying c3:/);
  assert.match(s.state.out, /Ruled out: 1/);

  const high = setup();
  assert.equal(await high.cli("verify", ID, "--yes", "--severity", "HIGH"), 1);
  assert.match(high.state.err, /2 candidates to verify/);
  assert.match(high.state.err, /Verifying c1:/);
  assert.match(high.state.err, /Verifying c3:/);
  assert.doesNotMatch(high.state.err, /Verifying c2:/);

  const ids = setup();
  assert.equal(await ids.cli("verify", ID, "--yes", "--id", "c2, c3"), 3);
  assert.match(ids.state.err, /2 candidates to verify/);
  assert.match(ids.state.err, /Verifying c2:/);
  assert.match(ids.state.err, /Verifying c3:/);
  assert.doesNotMatch(ids.state.err, /Verifying c1:/);

  const none = setup();
  assert.equal(await none.cli("verify", ID, "--yes", "--id", "c9"), 0);
  assert.match(none.state.out, /There are no matching unverified candidates in run/);
});

test("始められない理由は2で伝え、何も変えない", async () => {
  const s = setup();
  for (const [argv, reason] of [
    [["../x"], /Invalid run ID/],
    [[OLDER], /no report for run/],
    [[ID, "--budget", "0"], /--budget/],
    [[ID, "--parallel", "17"], /--parallel/],
    [[ID, "--model", "other"], /--prices/],
    [[ID, "--budget", "0.0001"], /too small/],
    [[ID, "--severity", ""], /--severity/],
    [[ID, "--severity", " , "], /--severity/],
    [[ID, "--id", ""], /--id/],
    [[ID, "--id", " , "], /--id/],
  ] as const) {
    assert.equal(await s.cli("verify", ...argv, "--yes"), 2, argv.join(" "));
    assert.match(s.state.err, reason);
  }
  s.deps.env.DEEPSEEK_API_KEY = "";
  assert.equal(await s.cli("verify", ID, "--yes"), 2);
  assert.match(s.state.err, /DEEPSEEK_API_KEY/);
  s.deps.env.DEEPSEEK_API_KEY = KEY;
  rmSync(s.target, { recursive: true });
  assert.equal(await s.cli("verify", ID, "--yes"), 2);
  assert.match(s.state.err, /Target folder not found/);
  assert.ok(!existsSync(join(s.home, ID)));

  const failed = setup({ openProject: () => Promise.reject(new Error(`起動失敗 ${KEY}`)) });
  assert.equal(await failed.cli("verify", ID, "--yes"), 2);
  assert.match(failed.state.err, /起動失敗 \*\*\*/);
  assert.equal(failed.state.released, 1);
  assert.ok(!existsSync(join(failed.home, ID)));

  const empty = setup();
  empty.deps.env.PLASTIC_HOME = join(empty.base, "none");
  for (const argv of [[], [ID]]) assert.equal(await empty.cli("verify", ...argv, "--yes"), 2);
  assert.ok(!existsSync(join(empty.base, "none")));
});

test("同意: なければ始めず、端末では画面を開く前に尋ねる", async () => {
  const s = setup();
  assert.equal(await s.cli("verify", ID), 2);
  assert.match(s.state.err, /Add --yes to consent/);
  const no = setup({ tty: true, answer: "n\n" });
  assert.equal(await no.cli("verify", ID), 2);
  assert.match(no.state.err, /No consent given/);
  const yes = setup({ tty: true, answer: "y\n", show: untilDone() });
  assert.equal(await yes.cli("verify", ID), 1);
});

test("画面を開いている間は端末に何も書かず、出来事からもキーを除く", async () => {
  const events: VerifyEvent[] = [];
  const seen: unknown[] = [];
  const s = setup({
    tty: true,
    show: async (source, opening) => {
      const { runId, verify } = opening!;
      const before = s.state.out + s.state.err;
      seen.push(runId, verify, source.unverified(runId!), source.unverified("20260101-000000-000000"));
      await untilDone(events)(source, opening);
      seen.push(source.unverified(runId!), source.load(runId!)!.complete);
      assert.equal(s.state.out + s.state.err, before);
    },
  });
  assert.equal(await s.cli("verify", ID, "--yes", "--budget", "2"), 1);
  assert.deepEqual(seen, [ID, { budgetUsd: 2 }, ["c1", "c3", "c2"], [], [], true]);
  assert.deepEqual(["ready", "started", "activity", "ended", "cost"].filter((t) => !events.some((e) => e.type === t)), []);
  assert.ok(!JSON.stringify(events).includes(KEY) && JSON.stringify(events).includes("***"));
  assert.ok(existsSync(join(s.home, ID, "report.md")));
  assert.equal(s.state.out, "");
});

test("画面で始められなければ2。report と runs の画面からは、同意があるときだけ始められ、終了コードは0", async () => {
  const failed = setup({ tty: true, show: untilDone(), openProject: () => Promise.reject(new Error("起動失敗")) });
  assert.equal(await failed.cli("verify", ID, "--yes"), 2);
  assert.match(failed.state.err, /Error: 起動失敗/);

  let refused = "";
  const s = setup({
    tty: true,
    show: async (source) => {
      try {
        await source.verify(ID, 1, () => {}).done;
      } catch (error) {
        refused = (error as Error).message;
      }
    },
  });
  // --yes is rejected as an invalid option on report; normal report refuses to start verification without saved consent
  assert.equal(await s.cli("report", ID, "--yes"), 2);
  s.state.err = "";
  assert.equal(await s.cli("report", ID), 0);
  assert.match(refused, new RegExp(`api\\.deepseek\\.com[\\s\\S]*plastic verify ${ID} --plain`));
  assert.equal(s.state.out + s.state.err, "");
  writeFileSync(join(s.home, "consent.json"), JSON.stringify({ hosts: ["api.deepseek.com"] }));
  refused = "";
  assert.equal(await s.cli("runs"), 0);
  assert.equal(refused, "");
  assert.equal((JSON.parse(s.file("report.json")) as ScanReport).verifications!.length, 1);
});

test("画面が閉じたときに動いている検証は、止めて後片付けを待つ。同時には1つだけ", async () => {
  let job: VerifyJob | undefined;
  let second = "";
  const s = setup({
    tty: true,
    reply: (r) => (/候補 c1/.test(taskOf(r)) ? { ...use("list_files", {}), delayMs: 60_000 } : reply(r)),
    show: async (source, opening) => {
      const { runId, verify } = opening!;
      const settled = Promise.withResolvers<void>();
      let ended = 0;
      job = source.verify(runId!, verify!.budgetUsd, (e) => {
        if (e.type === "ended" && ++ended === 2) settled.resolve();
      });
      try {
        source.verify(runId!, 1, () => {});
      } catch (error) {
        second = (error as Error).message;
      }
      await settled.promise;
    },
  });
  assert.equal(await s.cli("verify", ID, "--yes"), 3);
  assert.match(second, /already running/);
  assert.match(s.state.err, /Stopping and cleaning up/);
  assert.deepEqual([s.state.closed, s.state.released], [1, 1]);
  const report = await job!.done;
  assert.deepEqual(report.findings.map((f) => f.settled === true), [false, true, true]);
  assert.deepEqual(JSON.parse(s.file("report.json")).verifications[0].settled, ["c3", "c2"]);
});

test("Ctrl-C は1回目で止めて結果を残し、2回目ですぐ終える", async () => {
  const s = setup({
    findings: [waiting("c2"), waiting("c1")],
    reply: (r) => {
      if (/候補 c1/.test(taskOf(r)) && turnOf(r) === 1) {
        s.state.interrupt();
        s.state.interrupt();
      }
      return reply(r);
    },
  });
  assert.equal(await s.cli("verify", ID, "--yes", "--parallel", "1"), 3);
  assert.deepEqual(s.state.exits, [130]);
  assert.match(s.state.err, /press Ctrl-C again to exit immediately/);
  assert.match(s.state.out, /Ruled out: 1\nUndecided: 0\nRemaining: 1/);
  assert.equal(JSON.parse(s.file("report.json")).findings[0].verdict.status, "ruled_out");
  assert.equal(s.state.closed, 1);
});

test("報告書を書けなければ、内容を画面に出す", async () => {
  const s = setup();
  writeFileSync(join(s.home, ID), "フォルダを作れないようにする");
  assert.equal(await s.cli("verify", ID, "--yes"), 1);
  assert.match(s.state.err, /Warning: could not save the report:/);
  assert.match(s.state.out, /# Scan report[\s\S]*## Later verification/);
});
