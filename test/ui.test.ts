import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Candidate, Finding, ReproRun, ScanReport, UnitResult, UnitStatus, Verdict, ScanEvent, ScanJob, VerifyEvent, VerifyJob } from "../src/contracts.ts";
import { DEFAULT_SETTINGS, type UserSettings } from "../src/cli/settings.ts";
import { type ResultsSource, showResults, type UiStreams } from "../src/ui/index.ts";
import { apply, createState, elapse, fail, finish, identify, isMoving, observe, openStart, press, resize, scan, type State } from "../src/ui/results.ts";
import { clip, createLook, pad, width, wrap } from "../src/ui/screen.ts";
import { KEY, keyReader, runApp } from "../src/ui/terminal.ts";
import { render, summary } from "../src/ui/view.ts";

const SGR = /\x1b\[[\d;]*m/g;
const CONTROL = /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const HOSTILE = "\x1b[2J\x1b]0;evil\x07\x1b[31mred\u202e\x9b5n\r\n\tnext\x00\x1bc";
const SIZES = [[60, 20], [80, 24], [99, 30], [100, 24], [140, 40], [200, 60]] as const;

const ran = (kind: ReproRun["kind"], result: Partial<ReproRun["result"]> = {}): ReproRun => ({ kind, result: { code: 1, stdout: "", stderr: "", timedOut: false, ...result } });
function finding(id: string, status: Verdict["status"], severity: Candidate["severity"], extra: { candidate?: Partial<Candidate>; code?: string; runs?: ReproRun[] } = {}): Finding {
  return {
    candidate: { id, unitId: "u1", title: `title-${id}`, severity, category: "logic", file: "src/a.ts", startLine: 3, endLine: 9, description: `description-${id}`, ...extra.candidate },
    evidence: status === "confirmed" || extra.code ? { basis: "basis-text", explanation: "explanation-text", repro: { language: "javascript", code: extra.code ?? "throw 1", control: "control-code", expectedOutput: "x" } } : null,
    verdict: { status, reason: `reason-${id}`, runs: extra.runs ?? (status === "confirmed" ? [ran("failure", { stderr: "boom" }), ran("failure"), ran("control", { code: 0 })] : []) },
  };
}
const unit = (id: string, status: UnitStatus, files: string[]): UnitResult =>
  ({ unit: { id, title: `unit-${id}`, files, lens: `lens-${id}`, riskWeight: 1, reason: `why-${id}` }, status, note: `note-${id}` });

function report(extra: Partial<ScanReport> = {}): ScanReport {
  const units = [unit("u1", "done", ["src/a.ts"]), unit("u2", "incomplete", ["src/b.ts", "src/c.ts"]), unit("u3", "pending", ["src/d.ts"])];
  return {
    runId: "r1", target: "/tmp/日本語-app", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:12:05.000Z", complete: false,
    summary: "summary-text", overview: "", plan: { units: units.map((u) => u.unit), exclusions: [], rationale: "rationale-text" }, units,
    findings: [finding("c1", "ruled_out", "critical"), finding("c2", "open", "low"), finding("c3", "open", "high"), finding("c4", "confirmed", "medium"), finding("c5", "confirmed", "critical")],
    coverage: [{ path: "src/a.ts", lines: 10, readLines: 10 }, { path: "src/b.ts", lines: 30, readLines: 10 }, { path: "src/c.ts", lines: 10, readLines: 0 }],
    excluded: [], setup: { languages: ["javascript"], ready: true, notes: [] }, cost: { limitUsd: 1, spentUsd: 0.5 }, models: ["model-x"],
    ...extra,
  };
}
const source = (reports: Record<string, ScanReport | undefined>): ResultsSource => ({
  runs: () => Object.entries(reports).map(([id, r]) => ({ id, target: r?.target ?? "/tmp/unfinished", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: r?.finishedAt ?? null })),
  load: (id) => reports[id],
  reportPath: (id) => `/runs/${id}/report.md`,
  openReport: () => { throw new Error("この試験では報告書を開かない"); },
  unverified: (id) => reports[id]!.findings.filter((f) => f.verdict.status === "open" && !f.settled).map((f) => f.candidate.id),
  verify: () => { throw new Error("この試験では検証を始めない"); },
  scan: () => { throw new Error("この試験では調査を始めない"); },
  folder: "/home/me/work/app",
  connection: "model-x via api.example.com",
  resolveFolder: (text) => { if (text.includes("missing")) throw new Error(`Target folder not found: ${text}`); return text.startsWith("/") ? text : `/home/me/work/${text}`; },
  consent: () => undefined,
  agree: () => { throw new Error("この試験では同意を記録しない"); },
});

const PLAIN = { NO_COLOR: "1" };
const start = (r: ScanReport = report(), w = 140, h = 40): State => resize(createState(source({ r1: r }), PLAIN, "r1"), w, h);
function send(state: State, ...keys: string[]): State {
  for (const key of keys) {
    const next = press(state, key);
    assert.ok(next, "終了してしまった");
    state = next;
  }
  return state;
}
const type = (state: State, line: string) => send(state, ...line);
/** State immediately after starting verification. */
const running = (r = report(), w = 140, h = 40) => type(start(r, w, h), "/verify\r1");
const ended = (f: Finding): VerifyEvent => ({ type: "ended", id: f.candidate.id, finding: f });
/** Candidate closed as undecided after investigation. */
const undecided = (id: string, severity: Candidate["severity"] = "low"): Finding => ({ ...finding(id, "open", severity), settled: true });
// ── Mid-scan ──
const joined = (id: string, role: "chief" | "mapper" | "hunter" | "verifier", subject = ""): ScanEvent => ({ type: "agent_started", agent: { id, role, subject } });
const doing = (id: string, text: string): ScanEvent => ({ type: "activity", id, text });
/** In-progress scan report: u1 done, u2 currently running. */
const partial = (extra: Partial<ScanReport> = {}): ScanReport =>
  report({ units: [unit("u1", "done", ["src/a.ts"]), unit("u2", "running", ["src/b.ts", "src/c.ts"]), unit("u3", "pending", ["src/d.ts"])], summary: "", ...extra });
const unplanned = () => partial({ units: [], findings: [], coverage: [], plan: null, models: [] });
const opening = (w = 140, h = 40, env: Record<string, string | undefined> = PLAIN) =>
  identify(scan(resize(createState(source({}), env), w, h), "/tmp/日本語-app", 1), "r1");
const planning = (w = 140, h = 40, env: Record<string, string | undefined> = PLAIN) => observe(apply(opening(w, h, env), { type: "ready" }, joined("a1", "chief")), unplanned());
const scanning = (r = partial(), w = 140, h = 40, env: Record<string, string | undefined> = PLAIN) =>
  apply(observe(planning(w, h, env), r), joined("a2", "hunter", "u2"), joined("a3", "verifier", "c3"), joined("a4", "mapper", "src/lib"), doing("a2", "Reading b.ts"), { type: "cost", spentUsd: 0.34 });
/** Scan paused on budget exhaustion with all agents finished. */
const pausing = (units = 2, candidates = 2, r = partial(), w = 140, h = 40, env: Record<string, string | undefined> = PLAIN) =>
  apply(scanning(r, w, h, env), ...["a1", "a2", "a3", "a4"].map((id): ScanEvent => ({ type: "agent_ended", id })), { type: "cost", spentUsd: 1 }, { type: "paused", units, candidates });
const CONSENT = { host: "api.example.com", details: ["The code being scanned will be sent to api.example.com.", "Nothing is known about how long it is kept. ".repeat(4), "Check the terms of use."] };
const talk = Array.from({ length: 7 }, (_, i) => ({ at: "", text: `指示${i} ${"長い文 ".repeat(60)}`, delivered: i < 6, ...(i < 5 && { reply: `返事${i}\n${"line\n".repeat(30)}` }) }));
const starting = (reports: Record<string, ScanReport | undefined> = { r1: report() }, extra: Partial<ResultsSource> = {}, w = 120, h = 36): State =>
  resize(openStart(createState({ ...source(reports), ...extra }, { ...PLAIN, HOME: "/home/me" })), w, h);
const groups = (text: string) => {
  const names = { "●": "Confirmed", "◐": "Verifying", "○": "Unverified", "?": "Undecided", "–": "Ruled out", "x": "Withdrawn" } as const;
  const seen = new Map<string, string>();
  for (const m of text.matchAll(/([●◐○?–x]) (?:Crit|High|Med|Low)\s+(?:\[(?:acc|dis|fix)\] )?(title-\S+)/g)) seen.set(m[2]!, m[1]!);
  const count = new Map<string, number>();
  for (const mark of seen.values()) count.set(mark, (count.get(mark) ?? 0) + 1);
  return (Object.keys(names) as Array<keyof typeof names>).filter((s) => count.has(s)).map((s) => `${names[s]} ${count.get(s)}`);
};
/** Render state to plain text while asserting exact dimensions, no control chars, and valid cursor bounds. */
function show(state: State): string {
  const { lines, cursor } = render(state);
  assert.equal(lines.length, state.h);
  for (const line of lines) {
    assert.equal(width(line), state.w, JSON.stringify(line));
    assert.doesNotMatch(line.replace(SGR, ""), CONTROL);
  }
  if (cursor) assert.ok(cursor[0] >= 0 && cursor[0] < state.h && cursor[1] >= 0 && cursor[1] < state.w);
  return lines.join("\n").replace(SGR, "");
}

test("文字の幅を数え、指定の幅ちょうどに切り、折り返す", () => {
  assert.deepEqual(["abc", "日本", "a\x1b[1mb\x1b[0m", "✅", "é", "e\u0301", "が"].map(width), [3, 4, 2, 2, 1, 1, 2]);
  assert.equal(pad("日本語", 4), "日… ");
  assert.equal(width(pad("日本語", 5)), 5);
  assert.equal(clip("abc", 3), "abc");
  assert.deepEqual(wrap("one two\n\n  three", 5), ["one", "two", "", "  thr", "ee"]);
  assert.deepEqual(wrap("\tif (a) {\n\t\tb", 8, false), ["    if (", "a) {", "        ", "b"]);
  assert.ok(wrap("日本語の長い文章", 5).every((l) => width(l) <= 5));
});

test("色は渡された環境から決める", () => {
  assert.equal(createLook({ NO_COLOR: "1" }).accent("x"), "x");
  assert.match(createLook({ COLORTERM: "truecolor" }).accent("x"), /38;2;121;197;95/);
  assert.match(createLook({}).accent("x"), /38;5;\d+m/);
  // Paint the base background on OSC 11-capable terminals; leave Apple_Terminal's native background untouched
  assert.match(createLook({ COLORTERM: "truecolor" }).paint(["abc"], 10, 1)[0]!, /48;2;16;17;16/);
  assert.doesNotMatch(createLook({ COLORTERM: "truecolor", TERM_PROGRAM: "Apple_Terminal" }).paint(["abc"], 10, 1)[0]!, /\x1b\[48;/);
});

test("どの大きさと場面でも、画面は必ず指定の行数と桁数になる", () => {
  const scenes: string[][] = [[], ["?"], ["/"], ["\t"], ["\t", "\r"], ["\t", "\t"], ["\t", "\t", "\r"], ["\t", "?"], ["\t", "\t", "/"], [..."/runs\r"], [..."/report\r"], [..."/nope\r"], ["x".repeat(900)], [KEY.cancel]];
  for (const env of [PLAIN, {}, { COLORTERM: "truecolor" }])
    for (const [w, h] of [...SIZES, [59, 30], [80, 19], [5, 3], [1, 1]] as const) {
      for (const keys of scenes) show(send(resize(createState(source({ r1: report() }), env, "r1"), w, h), ...keys));
      const at = (...keys: string[]) => send(resize(createState(source({ r1: report() }), env, "r1"), w, h), ...keys);
      const choosing = at(..."/verify\r");
      for (const keys of [[], [KEY.down], ["9"], [KEY.cancel]]) show(send(choosing, ...keys));
      // Choosing is unavailable on too-small screens, so pick on a larger size then resize down
      const preparing = resize(send(resize(choosing, 80, 24), "4"), w, h);
      show(apply(preparing, { type: "note", message: "長い知らせ".repeat(50) }));
      const live = elapse(apply(preparing, { type: "ready", ids: ["c3", "c2"] }, { type: "started", id: "c3" }, { type: "started", id: "c2" }, { type: "activity", id: "c3", text: "長い動き ".repeat(50) }, ended(undecided("c2")), { type: "cost", spentUsd: 1234.5 }), 36_000);
      for (const s of [live, elapse(live, 36_001), send(live, KEY.cancel, KEY.cancel), send(live, KEY.esc, KEY.esc), finish(live, report({ findings: [undecided("c2")] })), fail(live, new Error("長い理由 ".repeat(200)))])
        for (const keys of scenes.slice(0, -1)) show(send(s, ...keys));
      const busy = elapse(apply(scanning(partial(), w, h, env), doing("a3", "長い動き ".repeat(50)), { type: "note", message: "長い知らせ".repeat(50) }, { type: "cost", spentUsd: 1234.5 }), 36_000);
      for (const s of [opening(w, h, env), planning(w, h, env), busy, send(busy, KEY.cancel, KEY.cancel), send(busy, KEY.esc, KEY.esc), finish(busy, report()), fail(busy, new Error("長い理由 ".repeat(200))), pausing(2, 2, partial(), w, h, env), pausing(0, 0, unplanned(), w, h, env), send(pausing(1234, 5678, partial(), w, h, env), KEY.down, KEY.right), fail(opening(w, h, env), "x")])
        for (const keys of scenes.slice(0, -1)) show(send(s, ...keys));
      show(resize(createState(source({ r1: report(), r2: undefined }), env), w, h));
      for (const reports of [{}, { r1: report(), r2: undefined }]) {
        const first = resize(openStart(createState({ ...source(reports), consent: () => CONSENT, folder: `/x/${"長い場所/".repeat(40)}` }, env)), w, h);
        for (const keys of [[], [KEY.down], ["x".repeat(900)], ["/"], ["/verify", "\r"], ["missing", "\r"], ["\r"], ["\r", "\r"], ["\r", "\r", KEY.pageDown, KEY.up]]) show(send(first, ...keys));
      }
      const told = observe(busy, partial({ instructions: talk }));
      for (const s of [told, send(told, ..."もう1件\r"), send(told, "\t", ..."もう1件\r"), finish(told, report({ instructions: talk }))]) for (const keys of scenes.slice(0, -1)) show(send(s, ...keys));
      show(resize(createState(source({}), env), w, h));
    }
  assert.match(show(start(report(), 59, 30)), /too small \(59×30, needs 60×20\)/);
});

test("最初の画面に、結果、未完了であること、範囲、費用を出す", () => {
  for (const [w, h] of [[140, 60], [80, 60]] as const) {
    const text = show(start(report(), w, h));
    for (const want of ["日本語-app", "[Incomplete]", "$0.50 / $1.00", "40% read", "Stopped early. Bugs may remain in 2 unfinished units.", "/verify  Check 2 candidates",
      "[Findings 4]  (1 ruled out)", "● Crit  title-c5", "12m 05s", "Type / for commands"])
      assert.ok(text.includes(want), `${w}: ${want}`);
    // Collapse ruled-out items to a count and list only actionable findings
    assert.deepEqual(groups(text), ["Confirmed 2", "Unverified 2"]);
    assert.doesNotMatch(text, /title-c1|unit-u1|Coverage|Units done|Confirmed +Unverified/);
    // Full prose lives in the report
    assert.doesNotMatch(text, /summary-text|rationale-text|description-/);
  }
});

test("確定0件はバグなしと読めないように書き、完了した調査を未完了とは書かない", () => {
  const text = show(start(report({ complete: true, findings: [], units: [unit("u1", "done", ["src/a.ts"])] })));
  assert.match(text, /\[Complete\]/);
  assert.match(text, /0 confirmed does not mean bug-free/);
  assert.doesNotMatch(text, /incomplete|unfinished|Stopped early|\/verify/i);
});

test("何も調べられなかった記録も開ける", () => {
  const state = start(report({ units: [], findings: [], coverage: [], plan: null, models: [], startedAt: "x", cost: { limitUsd: 0, spentUsd: 0 } }));
  assert.match(show(state), /Nothing was examined/);
  assert.doesNotMatch(show(send(state, "\r", KEY.down, KEY.right, KEY.pageDown)), /Confirmed 1/);
});

test("読んだ割合は上部の1行バーに数値で出し、作業単位の一覧は出さない", () => {
  const units = [unit("u1", "done", ["a"]), unit("u2", "incomplete", ["b"]), unit("u3", "pending", ["c"])];
  const coverage = [{ path: "a", lines: 60, readLines: 60 }, { path: "b", lines: 30, readLines: 29 }, { path: "c", lines: 10, readLines: 0 }];
  const text = show(start(report({ units, coverage }), 99, 40));
  assert.match(text, /89% read/);
  assert.doesNotMatch(text, /unit-u1|unit-u2|Coverage \d+\//);
  const full = show(start(report({ units, coverage: [coverage[0]!, { ...coverage[1]!, readLines: 30 }, { ...coverage[2]!, readLines: 10 }] }), 99, 40));
  assert.match(full, /100% read/);
});

test("候補は、確定、未確定の順に深刻度の高いものから並び、否定済みは件数に畳む", () => {
  const text = show(send(start(report(), 80, 40), KEY.down));
  const rows = [...text.matchAll(/([●○–]) (Crit|High|Med|Low)\s+title-(c\d)/g)].map((m) => m.slice(1).join(" "));
  assert.deepEqual(rows, ["● Crit c5", "● Med c4", "○ High c3", "○ Low c2"]);
  assert.match(text, /\[Findings 4\]  \(1 ruled out\)[^]*▌ ● Crit  title-c5[^]*● Med   title-c4[^]*○ High  title-c3[^]*○ Low   title-c2/);
  assert.doesNotMatch(text, /title-c1/);
});

test("広い画面では右パネル、狭い画面ではSettingsと同じモーダルで詳細を開閉できる", () => {
  const s = start();
  // On wide screens, Enter and /report / /web do not open a browser; clicking the active finding closes the panel
  const chosen = send(s, KEY.down);
  assert.doesNotMatch(show(chosen), /read in the report/);
  assert.match(show(send(chosen, ..."/report\r")), /Unknown command/);
  assert.match(show(send(chosen, ..."/web\r")), /Unknown command/);
  const chosenLines = show(chosen).split("\n");
  const row = chosenLines.findIndex((l) => l.includes("▌ ●"));
  const col = chosenLines[row]!.indexOf("▌") + 1;
  assert.equal(send(chosen, `\x1b[<0;${col};${row + 1}M`).selected, undefined);
  assert.equal(send(s, KEY.down, KEY.esc).selected, undefined);

  // Narrow screens (<100 cols): arrows select in the list; Enter opens a Settings-style modal
  const narrow = start(report({ findings: [finding("c1", "confirmed", "high", { runs: [ran("failure", { code: 7 }), ran("control", { code: 0 })] }), finding("c2", "open", "low")] }), 80, 30);
  const picked = send(narrow, KEY.down);
  assert.equal(picked.detailModal, false);
  assert.match(show(picked), /▌ ● High  title-c1[^]*enter details/);
  const modal = send(picked, "\r");
  assert.equal(modal.detailModal, true);
  const modalText = show(modal);
  for (const want of ["Details", "esc", "src/a.ts:3-9", "description-c1", "basis-text", "Reproduction code", "esc back"]) {
    assert.ok(modalText.includes(want), want);
  }
  // Scroll inside the modal; Esc closes only the modal while keeping the list selection
  const scrolled = send(modal, KEY.down);
  assert.equal(scrolled.detailModal, true);
  const closedByEsc = send(modal, KEY.esc);
  assert.equal(closedByEsc.detailModal, false);
  assert.deepEqual(closedByEsc.selected, { kind: "finding", index: 0 });
  assert.equal(send(closedByEsc, KEY.esc).selected, undefined);

  // Clicking a finding on narrow screens opens the modal immediately; clicking outside closes it
  const narrowLines = show(narrow).split("\n");
  const fRow = narrowLines.findIndex((l) => l.includes("title-c1"));
  const fCol = narrowLines[fRow]!.indexOf("title-c1") + 1;
  const clicked = send(narrow, `\x1b[<0;${fCol};${fRow + 1}M`);
  assert.equal(clicked.detailModal, true);
  assert.match(show(clicked), /Details[^]*description-c1/);
  // Clicking top-left (outside the modal) closes it
  const closedOutside = send(clicked, "\x1b[<0;1;1M");
  assert.equal(closedOutside.detailModal, false);

  // Clicking "40% read" in the header on narrow screens opens the Coverage modal; clicking top-right "esc" closes it
  const hdrRow = narrowLines.findIndex((l) => l.includes("40% read"));
  const hdrCol = width(narrowLines[hdrRow]!.slice(0, narrowLines[hdrRow]!.indexOf("40% read"))) + 1;
  const covModal = send(narrow, `\x1b[<0;${hdrCol};${hdrRow + 1}M`);
  assert.equal(covModal.detailModal, true);
  const covText = show(covModal);
  for (const want of ["Coverage", "esc", "unit-u1", "unit-u2", "unit-u3"]) assert.ok(covText.includes(want), want);
  const covLines = covText.split("\n");
  const escRow = covLines.findIndex((l) => l.includes("Coverage") && l.includes("esc"));
  const escCol = width(covLines[escRow]!.slice(0, covLines[escRow]!.lastIndexOf("esc"))) + 1;
  const covClosed = send(covModal, `\x1b[<0;${escCol};${escRow + 1}M`);
  assert.equal(covClosed.detailModal, false);
  assert.equal(covClosed.selected, undefined);

  // Widening to 140 cols while the modal is open seamlessly switches to the right side panel
  const widened = resize(clicked, 140, 30);
  assert.equal(widened.detailModal, false);
  assert.deepEqual(widened.selected, { kind: "finding", index: 0 });
  assert.match(show(widened), /Details[^]*description-c1/);
});

test("普段は1列に絞り、候補や読んだ割合をクリックすると右に詳細パネルを開く", () => {
  const limits = Array.from({ length: 50 }, (_, i) => `limit-line-${i}`);
  const s = start(
    report({
      setup: { languages: ["javascript"], ready: true, notes: [], limits },
      findings: [finding("c1", "confirmed", "high", { runs: [ran("failure", { code: 7 }), ran("control", { code: 0 })] }), finding("c2", "open", "low"), finding("c3", "ruled_out", "low")],
    }),
    140,
    40,
  );
  // When nothing is selected, stay single-column with no right panel or detail view
  const idle = show(s);
  assert.match(idle, /日本語-app +\$0\.50 \/ \$1\.00 · 40% read · 12m 05s  \[Incomplete\]/);
  assert.match(idle, /50 areas cannot be confirmed here\. The report has the reasons\./);
  assert.doesNotMatch(idle, /limit-line|Cannot confirm|model-x|unit-u1|Reproduction code|description-c1|Details/);
  // Clicking a finding opens the detail panel on the right
  const idleLines = idle.split("\n");
  const row = idleLines.findIndex((l) => l.includes("title-c1"));
  const col = idleLines[row]!.indexOf("title-c1") + 1;
  const chosen = send(s, `\x1b[<0;${col};${row + 1}M`);
  const text = show(chosen);
  assert.match(text, /▌ ● High  title-c1/);
  for (const want of ["Details", "esc", "src/a.ts:3-9", "description-c1", "basis-text", "Reproduction code", "Exit code 7"]) {
    assert.ok(text.includes(want), want);
  }
  // Clicking "esc" in the right panel closes it and restores the single-column view
  const chosenLines = text.split("\n");
  const escRow = chosenLines.findIndex((l) => l.includes("Details") && l.includes("esc"));
  const escCol = width(chosenLines[escRow]!.slice(0, chosenLines[escRow]!.lastIndexOf("esc"))) + 1;
  assert.equal(show(send(chosen, `\x1b[<0;${escCol};${escRow + 1}M`)), idle);
  // Pressing Esc does the same
  assert.equal(show(send(chosen, KEY.esc)), idle);
  // Clicking "40% read" in the header opens coverage details on the right; clicking again closes it
  const hdrRow = idleLines.findIndex((l) => l.includes("40% read"));
  const hdrCol = width(idleLines[hdrRow]!.slice(0, idleLines[hdrRow]!.indexOf("40% read"))) + 1;
  const cov = send(s, `\x1b[<0;${hdrCol};${hdrRow + 1}M`);
  assert.equal(cov.selected?.kind, "coverage");
  const covText = show(cov);
  for (const want of ["Coverage 1/3", "unit-u1", "unit-u2", "unit-u3"]) assert.ok(covText.includes(want), want);
  const covLines = covText.split("\n");
  const covHdrCol = width(covLines[hdrRow]!.slice(0, covLines[hdrRow]!.indexOf("40% read"))) + 1;
  assert.equal(show(send(cov, `\x1b[<0;${covHdrCol};${hdrRow + 1}M`)), idle);
  assert.equal(show(send(cov, KEY.esc)), idle);
  // On narrow screens (<100 cols), arrows stay single-column; Enter or click opens the detail modal
  const narrow = send(resize(s, 80, 40), KEY.down);
  const narrowText = show(narrow);
  assert.match(narrowText, /▌ ● High  title-c1/);
  assert.doesNotMatch(narrowText, /Reproduction code|description-c1|Details/);
  assert.match(show(send(narrow, "\r")), /Details[^]*description-c1[^]*Reproduction code/);
});

test("調査中に選んだ候補は途中経過が変わっても選んだ状態を保ち、Agentクリックで詳細パネルを開ける", () => {
  const many = Array.from({ length: 30 }, (_, i) => joined(`m${i}`, "mapper", `src/mod-${i}`));
  const base = apply(scanning(partial({ units: [unit("u1", "done", ["src/a.ts"]), unit("u2", "running", ["src/b.ts"]), unit("u3", "pending", ["src/d.ts"])] })), ...many);
  assert.match(show(base), /chief +Starting/);
  assert.doesNotMatch(show(base), /Agents/);
  // Clicking a running agent (hunter u2 / chief / verifier c3) opens its details and activity history in the right panel
  const live = elapse(apply(scanning(partial({ overview: "Core architecture overview" })), doing("a1", "Waiting for reports"), doing("a2", "Listing files"), doing("a2", "Reading src/b.ts:1-40"), doing("a3", "Running an experiment")), 42);
  const liveLines = show(live).split("\n");
  const click = (s: State, lines: string[], needle: string) => {
    const r = lines.findIndex((l) => l.includes(needle));
    assert.ok(r >= 0, `missing ${needle}`);
    const c = width(lines[r]!.slice(0, lines[r]!.indexOf(needle))) + 1;
    return send(s, `\x1b[<0;${c};${r + 1}M`);
  };
  const hunterOpen = click(live, liveLines, "unit-u2");
  assert.deepEqual(hunterOpen.selected, { kind: "agent", id: "a2" });
  const hunterText = show(hunterOpen);
  for (const want of ["Agent", "esc", "unit-u2", "hunter  ·  u2", "Running", "lens-u2", "why-u2", "src/b.ts", "Activity", "Reading src/b.ts:1-40", "Listing files"]) {
    assert.ok(hunterText.includes(want), want);
  }
  // Clicking again closes the panel
  assert.equal(click(hunterOpen, hunterText.split("\n"), "▌ u2").selected, undefined);
  // On narrow screens (80 cols), clicking an agent opens the modal; Esc closes it
  const narrowLive = resize(live, 80, 36);
  const narrowHunter = click(narrowLive, show(narrowLive).split("\n"), "unit-u2");
  assert.equal(narrowHunter.detailModal, true);
  assert.match(show(narrowHunter), /Agent[^]*hunter  ·  u2[^]*Reading src\/b\.ts:1-40/);
  assert.deepEqual([send(narrowHunter, KEY.esc).detailModal, send(narrowHunter, KEY.esc).selected], [false, undefined]);
  // Clicking chief shows overview and current status
  const chiefOpen = click(live, liveLines, "chief");
  assert.deepEqual(chiefOpen.selected, { kind: "agent", id: "a1" });
  assert.match(show(chiefOpen), /Overview[^]*Core architecture overview[^]*Activity[^]*Waiting for reports/);
  // Clicking verifier shows the candidate details
  const verifierOpen = click(live, liveLines, "c3");
  assert.deepEqual(verifierOpen.selected, { kind: "agent", id: "a3" });
  assert.match(show(verifierOpen), /verifier  ·  c3[^]*description-c3[^]*Running an experiment/);
  // Agent selection closes automatically when the scan finishes
  assert.equal(finish(hunterOpen, report()).selected, undefined);
  // Select a finding under verification and verify live activity updates
  const checking = send(scanning(), KEY.down, KEY.down, KEY.down);
  const checkText = show(checking);
  assert.match(checkText, /c3 +title-c3 +Starting/);
  assert.match(checkText, /▌ ◐ High +title-c3/);
  const later = observe(apply(checking, doing("a3", "Running it")), partial({ findings: [finding("new", "confirmed", "critical"), ...partial().findings], units: checking.run!.units.map((u) => u.data) }));
  assert.equal(later.selected?.kind, "finding");
  assert.equal(later.run!.findings[later.selected!.index]!.id, "c3");
});

test("長い一覧は最後まで送れ、行き過ぎてもすぐに戻れる", () => {
  const r = report({ findings: Array.from({ length: 200 }, (_, i) => finding(`c${i}`, "confirmed", "high")) });
  const narrow = start(r, 80, 40);
  const end = send(narrow, ...Array<string>(100).fill(KEY.pageDown));
  assert.match(show(end), /title-c199/);
  assert.notEqual(show(send(end, KEY.ctrlU)), show(end));
  const grown = resize(end, 80, 60);
  assert.notEqual(show(send(grown, KEY.ctrlU)), show(grown));
  const s = start(r, 140, 40);
  assert.deepEqual(send(s, KEY.down, KEY.pageDown).selected, { kind: "finding", index: 10 });
  assert.match(show(send(s, KEY.down, KEY.pageDown)), /▌ ● High +title-c10/);
  assert.deepEqual(send(resize(s, 80, 40), KEY.down, KEY.ctrlD).selected, { kind: "finding", index: 10 });
  assert.deepEqual(send(s, KEY.down, KEY.pageDown, KEY.pageUp).selected, { kind: "finding", index: 0 });
});

test("/ の一覧から選び、補い、実行できる", () => {
  const s = type(start(), "/");
  const text = show(s);
  for (const c of ["/filter", "/group", "/triage", "/copy", "/verify", "/setting", "/runs", "/new", "/quit"]) assert.match(text, new RegExp(`${c} `));
  // OpenCode-style AutocompleteRail (left rail ┃ / ▌) + panel surface attached to the input; arrows wrap, click runs
  assert.match(text, /▌ \/filter /);
  const colored = render(type(resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), 140, 40), "/")).lines;
  assert.ok(colored.some((l) => l.includes("┃") && l.includes("48;2;30;30;32") && l.includes("/group")), "OpenCode AutocompleteRail + panel surface");
  assert.equal(send(s, KEY.up, "\t").input, "/quit");
  const lines = text.split("\n");
  const settingRow = lines.findIndex((l) => l.includes("/setting"));
  const settingCol = lines[settingRow]!.indexOf("/setting") + 1;
  assert.ok(send(s, `\x1b[<0;${settingCol};${settingRow + 1}M`).configuring);
  // /filter completes with a trailing space
  assert.equal(send(s, "\t").input, "/filter ");
  assert.equal(send(s, KEY.down, "\t").input, "/group");
  assert.match(show(type(start(), "/nope\r")), /Unknown command: \/nope/);
  assert.match(show(type(start(), "hello\r")), /Only commands work here/);
  assert.equal(press(type(start(), "/quit"), "\r"), undefined);
  assert.equal(send(s, KEY.esc).input, "");
});

test("? でキーの一覧、Ctrl+C は入力を消し、2回続けると終わる", () => {
  assert.match(show(send(start(), "?")), /Press twice to quit/);
  assert.equal(type(start(), "a?").input, "a?");
  const s = send(type(start(), "abc"), KEY.cancel);
  assert.equal(s.input, "");
  const armed = send(s, KEY.cancel);
  assert.match(show(armed), /ctrl\+c again to quit/);
  assert.equal(press(armed, KEY.cancel), undefined);
  assert.ok(press(send(armed, KEY.up), KEY.cancel));
});

test("カーソルは入力位置にあり、全角文字と末尾の空白を数える", () => {
  // Input grows from 1 to 4 lines with 1 blank padding row above/below (omitted on short screens); centered 100 cols at width 140 (left margin 20)
  assert.deepEqual(render(start(report(), 140, 24)).cursor, [22, 22]);
  assert.deepEqual(render(start()).cursor, [37, 22]);
  assert.deepEqual(render(type(start(), "境界 ")).cursor, [37, 27]);
  assert.deepEqual(render(send(start(), "\t")).cursor, [37, 22]);
  for (const [size, rows, row] of [[0, 1, 37], [10, 1, 37], [140, 2, 37], [210, 3, 37], [2000, 4, 37]] as const) {
    const s = send(start(), ...(size ? ["x".repeat(size)] : []));
    const { lines, cursor } = render(s);
    assert.equal(lines.slice(-8).filter((l) => l.trimStart().startsWith("▌")).length, rows + 2);
    assert.equal(cursor![0], row);
  }
  const colored = render(resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), 140, 40));
  assert.equal(colored.lines.slice(-4, -1).filter((l) => l.includes("38;2;121;197;95m┃") && l.includes("48;2;30;30;32")).length, 3);
  assert.equal(send(type(start(), "境界"), KEY.erase).input, "境");
});

test("過去の調査の一覧から開き、報告がない調査では説明する", () => {
  const all = source({ r2: undefined, r1: report() });
  const s = resize(createState(all, PLAIN), 100, 30);
  assert.match(show(s), /▌  1  unfinished .*no report[^]*2  日本語-app .*\d{4}-\d\d-\d\d \d\d:\d\d +2 confirmed +2 unverified +\$0\.50 +incomplete/);
  assert.match(show(send(s, "\r")), /r2 has no report/);
  assert.match(show(send(s, KEY.down, "\r")), /\[Incomplete\]/);
  assert.match(show(send(s, KEY.down, "\r")), /12m 05s/);
  assert.equal(send(s, "2").picking, false);
  assert.match(show(resize(createState(all, PLAIN, "r2"), 100, 30)), /r2 has no report/);
  const again = type(send(s, "2"), "/runs\r");
  assert.match(show(again), /Past runs/);
  assert.equal(send(again, KEY.esc).picking, false);
});

test("動いている調査の件数は2秒だけ覚え、終わればその結果に変わる。大きな報告をキーごとに読まない", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-01-01T01:00:00Z") });
  let now = report({ findings: [finding("c1", "confirmed", "high")] });
  let state: "running" | undefined = "running";
  let loads = 0;
  const live: ResultsSource = {
    ...source({}),
    runs: () => [{ id: "r1", target: now.target, startedAt: now.startedAt, finishedAt: state ? null : now.finishedAt, state }],
    load: () => (loads++, now),
  };
  let s = resize(openStart(createState(live, PLAIN)), 120, 36);
  assert.match(show(s), /1 confirmed +0 unverified +\$0\.50 +running/);
  now = report();
  for (let i = 0; i < 5; i++) show((s = send(s, KEY.down)));
  assert.equal(loads, 1);
  t.mock.timers.tick(2_000);
  assert.match(show(s), /2 confirmed +2 unverified +\$0\.50 +running/);
  [now, state] = [report({ interrupted: true, findings: [undecided("c1")] }), undefined];
  t.mock.timers.tick(2_000);
  const after = show(s);
  assert.match(after, /0 confirmed +0 unverified +\$0\.50 +interrupted +1 undecided/);
  t.mock.timers.tick(60_000);
  assert.equal(show(s), after);
  assert.equal(loads, 3);
});

test("状態の長さが違っても、一覧の列は揃う", () => {
  const settled = [undecided("c1")];
  const s = starting({ r1: report({ findings: settled }), r2: report({ findings: settled, interrupted: true }), r3: report({ findings: settled, complete: true }) }, {}, 104);
  const at = show(s).split("\n").filter((l) => l.includes("undecided")).map((l) => l.indexOf("undecided"));
  assert.equal(at.length, 3);
  assert.equal(new Set(at).size, 1);
});

test("ほかで動いている調査は途中の結果として開き、終わるまで検証を始めない", () => {
  let state: "running" | undefined = "running";
  const all: ResultsSource = { ...source({ r1: partial() }), runs: () => [{ id: "r1", target: "/t", startedAt: "", finishedAt: state ? null : "f", state }], load: () => (state ? partial() : report({ findings: [finding("c9", "open", "high")] })), unverified: () => ["c9"] };
  const s = resize(createState(all, PLAIN, "r1"), 140, 40);
  assert.match(show(s), /日本語-app/);
  assert.match(show(s), /Still running in another process/);
  assert.match(show(s), /\[Running\]/);
  assert.doesNotMatch(show(s), /incomplete|Interrupted|Type \/verify/);
  assert.match(summary(s).at(-1)!, /still running/);
  const refused = type(s, "/verify\r");
  assert.match(show(refused), /This scan is still running/);
  assert.equal(refused.choosing, undefined);
  state = undefined;
  const ready = type(s, "/verify\r");
  assert.ok(ready.choosing);
  assert.deepEqual(ready.run!.findings.map((f) => f.id), ["c9"]);
});

test("調査が多いときは送って選び、あいまいな数字では選ばない。ないときは終了できる", () => {
  const many = source(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`r${i}`, report({ target: `/t/app-${i}` })])));
  const s = resize(createState(many, PLAIN), 80, 24);
  assert.equal(send(s, "1").picking, true);
  assert.match(show(send(s, ...Array<string>(40).fill(KEY.down))), /▌ +30  app-29/);
  const none = resize(createState(source({}), PLAIN), 80, 24);
  assert.match(show(none), /No runs yet/);
  assert.equal(press(send(none, "\r", KEY.down, KEY.cancel), KEY.cancel), undefined);
});

test("読めない報告があっても、一覧は動き続ける", () => {
  const broken: ResultsSource = { ...source({ r1: report() }), load: () => { throw new Error(`bad ${HOSTILE}`); } };
  const s = resize(createState(broken, PLAIN), 80, 24);
  assert.match(show(s), /report could not be read/);
  assert.match(show(send(s, "\r")), /could not be read[^]*bad red/);
});

test("報告やパスの制御文字と改行は、画面にも要約にも出ない", () => {
  // Replace every string in the report with a hostile payload
  const keep = new Set(["status", "severity", "kind", "language"]);
  const infect = (value: unknown, key = ""): unknown =>
    typeof value === "string" ? (keep.has(key) ? value : `${value}${HOSTILE}`) : Array.isArray(value) ? value.map((v) => infect(v)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, infect(v, k)])) : value;
  const bad = infect(report()) as ScanReport;
  const hostile: ResultsSource = { ...source({}), unverified: () => [bad.findings[1]!.candidate.id, bad.findings[2]!.candidate.id], runs: () => [{ id: `r1${HOSTILE}`, target: bad.target, startedAt: HOSTILE, finishedAt: HOSTILE }], load: () => bad, reportPath: () => `/p${HOSTILE}` };
  const scenes: string[][] = [[], ["\t"], ["\t", KEY.down, "\r"], ["\t", "\t"], ["\t", "\t", "\r"], ["\t", "\t", "\r", KEY.pageDown], ["\t", KEY.pageDown], [..."/report\r"], [..."/runs\r"], [`/x${HOSTILE}`], [`/x${HOSTILE}`, "\r"]];
  for (const [w, h] of SIZES) {
    show(resize(createState(hostile, PLAIN), w, h));
    for (const keys of scenes) {
      const s = send(resize(createState(hostile, PLAIN, "r1"), w, h), ...keys);
      const text = render(s).lines.join("");
      assert.doesNotMatch(text, CONTROL);
      assert.doesNotMatch(show(s), /\[2J|evil|\[31m/);
    }
  }
  const [one, two] = hostile.unverified("r1") as [string, string];
  const events: VerifyEvent[] = [{ type: "note", message: `note${HOSTILE}` }, { type: "ready", ids: [one, two] }, { type: "started", id: one }, { type: "activity", id: one, text: `doing${HOSTILE}` }, { type: "started", id: two }, { type: "started", id: HOSTILE },
    ended(infect({ ...finding("c3", "ruled_out", "high"), candidate: { ...bad.findings[2]!.candidate } }) as Finding), { ...ended(infect(finding("x", "confirmed", "high")) as Finding), id: two } as VerifyEvent, { type: "cost", spentUsd: HOSTILE as unknown as number }];
  for (const [w, h] of SIZES) {
    const live = apply(send(resize(createState(hostile, PLAIN, "r1"), w, h), ..."/verify\r1"), ...events);
    for (const s of [live, fail(live, new Error(`why${HOSTILE}`)), fail(live, HOSTILE), finish(live, bad)])
      for (const keys of [[], ["\t"], ["\t", KEY.down, KEY.down, "\r"]]) assert.doesNotMatch(show(send(s, ...keys)), /\[2J|evil|\[31m/);
    for (const line of summary(fail(live, new Error(HOSTILE)))) assert.doesNotMatch(line, CONTROL);
    assert.match(show(live), /doingred5n next/);
  }
  const spies: ScanEvent[] = [joined("a1", "chief", HOSTILE), joined("a2", "hunter", bad.units[1]!.unit.id), joined("a3", "verifier", two), joined("a4", "mapper", `area${HOSTILE}`), joined("a5", "hunter", `lost${HOSTILE}`), doing("a2", `hunting${HOSTILE}`), doing("a3", `checking${HOSTILE}`), { type: "note", message: `note${HOSTILE}` }, { type: "cost", spentUsd: HOSTILE as unknown as number }, { type: "paused", units: HOSTILE as unknown as number, candidates: HOSTILE as unknown as number }];
  for (const [w, h] of SIZES) {
    const early = apply(identify(scan(resize(createState(hostile, PLAIN), w, h), `/t/app${HOSTILE}`, 1), `r1${HOSTILE}`), { type: "note", message: `prepare${HOSTILE}` });
    const live = apply(observe(apply(early, { type: "ready" }), bad), ...spies);
    for (const s of [early, live, fail(early, HOSTILE), fail(live, HOSTILE), finish(live, bad)]) {
      for (const keys of [[], ["\t"], ["\t", KEY.down, KEY.down, "\r"], ["\t", "\t", KEY.down], ["\t", "\t", KEY.down, "\r"], [..."/report\r"], [..."/verify\r"]]) assert.doesNotMatch(show(send(s, ...keys)), /\[2J|evil|\[31m/);
      for (const line of summary(s)) assert.doesNotMatch(line, CONTROL);
    }
    if (h >= 24) assert.match(show(apply(live, { type: "resumed", limitUsd: 2 })), /huntingred5n next/);
  }
  const wicked: ResultsSource = { ...hostile, folder: `/f${HOSTILE}`, resolveFolder: (x) => { if (x === "no") throw new Error(HOSTILE); return `/f${HOSTILE}`; }, consent: () => ({ host: HOSTILE, details: [HOSTILE, `d${HOSTILE}`] }) };
  const said = [{ at: HOSTILE, text: `ask${HOSTILE}`, delivered: true, reply: `reply${HOSTILE}` }, { at: "", text: HOSTILE, delivered: false }];
  for (const [w, h] of SIZES) {
    const first = resize(openStart(createState(wicked, PLAIN)), w, h);
    for (const keys of [[], ["no", "\r"], ["\r"], ["\r", "1"], [HOSTILE], [`/${HOSTILE}`, "\r", "1"]]) assert.doesNotMatch(show(send(first, ...keys)), /\[2J|evil|\[31m/);
    const live = observe(scanning(partial(), w, h), partial({ instructions: said }));
    for (const s of [live, send(live, HOSTILE, "\r"), finish(live, report({ instructions: said }))]) assert.doesNotMatch(show(s), /\[2J|evil|\[31m/);
  }
  const text = summary(createState(hostile, PLAIN, "r1"));
  for (const line of text) assert.doesNotMatch(line, CONTROL);
});

test("候補が500件あり文が長くても、キーの反応は遅くならない", () => {
  const long = "日本語の長い文 and words\n".repeat(20_000);
  const s = start(report({ summary: long, findings: Array.from({ length: 500 }, (_, i) => finding(`c${i}`, i % 2 ? "open" : "confirmed", "high", i ? {} : { code: long, candidate: { description: long } })) }));
  const from = performance.now();
  show(send(s, ...Array<string>(20).fill(KEY.down), "\t", ...Array<string>(20).fill(KEY.down), "\r", ...Array<string>(20).fill(KEY.down)));
  // Takes ~0.3s locally; catches quadratic regressions like re-wrapping everything per keystroke
  assert.ok(performance.now() - from < 3000);
});

// ───── Start screen ─────

test("開始画面は、いまのフォルダを先頭に、過去の調査を並べ、Enterで開く", () => {
  const s = starting({ r1: report(), r2: undefined });
  const text = show(s);
  // Folder and hints appear directly below the input; quit hint sits at the bottom; endpoint is hidden
  assert.doesNotMatch(text, /model-x via/);
  assert.match(text, /▌ Type a folder or paste a GitHub URL, \/ for commands *\n +▌ *\n +~\/work\/app +↑↓ select   enter scan   \/ commands *\n *\n +▌ Scan this folder *\n *\n +Past runs 2[^]*日本語-app +2026-01-01 \d\d:\d\d +2 confirmed[^]*unfinished[^]*no report[^]*ctrl\+c twice to quit/);
  assert.match(show(send(s, KEY.down)), /enter open[^]*▌ 日本語-app/);
  assert.match(show(send(s, KEY.down, "\r")), /\/verify  Check 2 candidates/);
  assert.match(show(send(s, KEY.down, KEY.down, "\r")), /r2 has no report[^]*▌ unfinished/);
  // Even at narrow widths, the non-complete status is never truncated
  for (const x of [starting({ r1: report() }, {}, 60, 24), resize(createState(source({ r1: report() }), PLAIN), 60, 24)]) assert.match(show(x), /日本語-app  2026-01-01 +2 confirmed +incomplete *(?:\n|$)/);
  // Even with no past runs, explain what the tool does
  const none = show(starting({}));
  assert.match(none, /▌ Scan this folder[^]*confirmed only after it is\s+reproduced[^]*Nothing is written to your folder/);
  assert.doesNotMatch(none, /Past runs/);
  // Long paths preserve the trailing end
  assert.match(show(starting({}, { folder: `/very/${"long/".repeat(30)}app` }, 60, 20)), /Scan this folder  ….*long\/app *\n/);
  assert.match(show(starting({}, { folder: "/home/me" }, 60, 20)), /  ~ *\n/);
  assert.match(show(starting({}, { folder: "/home/me2/x" }, 60, 20)), /  \/home\/me2\/x *\n/);
});

test("開始画面の上部にロゴを出し、低い画面では1行にまとめる", () => {
  const dots = (s: State) => show(s).split("\n").filter((l) => /[\u2801-\u28ff]/.test(l));
  const big = starting({}, {}, 80, 24);
  assert.equal(dots(big).length, 7);
  // When height has no bottom row, place the folder on the list row and the quit hint with the controls
  assert.match(show(big), /ctrl\+c twice to quit *\n *\n +▌ Scan this folder  ~\/work\/app/);
  // While choosing a budget on short screens, both the list and selector stay visible
  for (const x of [starting({}, {}, 60, 20), send(big, "\r")]) assert.equal(dots(x).length, 0);
  assert.match(show(starting({}, {}, 60, 20)), /plastic  New scan *\n *\n +▌ *\n +▌ Type a folder or paste a GitHub URL, \/ for commands *\n +▌ *\n +↑↓ select   enter scan   \/ commands *\n *\n +▌ Scan this folder  ~\/work\/app/);
  assert.doesNotMatch(show(starting({}, { connection: HOSTILE })), /\[2J|evil|\[31m/);
});

test("開始画面の入力欄は、画面の高さの中央に来る", () => {
  const boxed = (s: State) => {
    const lines = show(s).split("\n");
    const edges = lines.flatMap((l, i) => (/^ *▌ *$/.test(l) ? [i] : []));
    assert.equal(edges.length, 2);
    return edges as [number, number];
  };
  for (const [w, h] of [...SIZES, [80, 25], [120, 36], [120, 41]] as const) {
    for (const reports of [{}, { r1: report() }, Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`r${i}`, report()]))]) {
      const home = starting(reports, {}, w, h);
      const [first, last] = boxed(home);
      const [above, below] = [first, h - 1 - last];
      assert.ok(Math.abs(above - below) <= 1, `${w}×${h}: 上${above} 下${below}`);
      // The input top edge stays fixed even with command palette, messages, or long text
      for (const keys of [["/"], ["missing", "\r"], ["x".repeat(200)]]) assert.equal(render(send(home, ...keys)).lines.findIndex((l) => /^ *▌ *$/.test(l)), first, `${w}×${h} ${keys[0]!.slice(0, 8)}`);
    }
  }
});

test("GitHubのURLは、専用の行を選ばず、入力欄に貼るだけで調べられる", () => {
  const asked: string[] = [];
  const s = starting({ r1: report() }, { resolveFolder: (text) => (asked.push(text), "https://github.com/a/b") });
  assert.doesNotMatch(show(s), /Scan a GitHub repository|paste its URL/);
  for (const text of ["github.com/a/b", "https://github.com/a/b/tree/x", "git@github.com:a/b.git"]) {
    // Works regardless of which row is selected
    for (const at of [s, send(s, KEY.down)]) assert.deepEqual([send(at, text, "\r").choosing?.plan.kind, asked.pop()], ["scan", text]);
  }
  // Mouse can select either the folder row or past runs
  const line = show(s).split("\n").findIndex((l) => l.includes("Scan this folder")) + 1;
  const at = (n: number) => `\x1b[<0;20;${n}M`;
  assert.equal(send(s, at(line)).choosing?.plan.kind, "scan");
  assert.equal(send(s, at(line + 1), at(line + 2)).row, 0);
  assert.equal(send(s, at(line + 3)).row, 1);
  assert.equal(send(s, at(line + 3), at(line)).row, 0);
  assert.match(show(send(s, at(line + 3), at(line + 3))), /\/verify  Check 2 candidates/);
});

test("打っても貼り付けても、コマンドでなければフォルダとして扱う", () => {
  const s = starting();
  const plan = (x: State) => (x.choosing?.plan.kind === "scan" ? x.choosing.plan.target : undefined);
  assert.equal(plan(send(s, "\r")), "/home/me/work/app");
  for (const keys of [["/Users/me/app"], [..."/Users/me/app"], ["/Users/me/app "]]) assert.equal(plan(send(s, ...keys, "\r")), "/Users/me/app");
  assert.equal(plan(send(s, ..."2024 app\r")), "/home/me/work/2024 app");
  // Full-width spaces are part of the name and must be preserved
  assert.equal(plan(send(s, "/私の\u3000資料", "\r")), "/私の\u3000資料");
  assert.equal(plan(send(s, "/runsheet", "\r")), "/runsheet");
  // Typed text takes priority over the highlighted row
  assert.equal(plan(send(s, KEY.down, "/srv/x", "\r")), "/srv/x");
  assert.doesNotMatch(show(send(s, KEY.down, "/srv/x")), /▌ (Scan|日本語)/);
  assert.match(show(send(s, "/srv/x")), /▌ \/srv\/x[^]*enter scan this /);
  assert.match(show(send(starting({}, { resolveFolder: (t) => t }), "https://github.com/a/b", "\r")), /How deeply should plastic scan\?[^]*https:\/\/github\.com\/a\/b/);
  assert.equal(send(s, ..."/ru\r").picking, true);
  assert.equal(send(s, "/runs", "\r").picking, true);
  assert.equal(press(send(s, "/quit"), "\r"), undefined);
  assert.match(show(send(s, "/verify", "\r")), /No run is open/);
  const failed = send(s, "missing", "\r");
  assert.match(show(failed), /▌ missing[^]*This cannot be scanned[^]*Target folder not found: missing/);
  assert.deepEqual([failed.input, failed.choosing], ["missing", undefined]);
  assert.equal(send(failed, KEY.esc).input, "");
});

test("フォルダを決めると深度・上限を尋ね、同意がまだなら続けて尋ねる", () => {
  let savedSettings: UserSettings = { allowInternet: false, animations: true, mouse: true, scrollSpeed: 3, shortcutHints: true, scanMode: "standard", workerEffort: "auto" };
  const s = send(
    starting({}, { settings: () => savedSettings, setSettings: (next) => (savedSettings = next) }),
    "/home/me/x",
    "\r",
  );
  const depthView = show(s);
  assert.match(depthView, /\[1 Depth\]\s+2 Effort\s+3 Budget\s+\[1\/3\][^]*How deeply should plastic scan\?[^]*~\/x[^]*1  Quick[^]*▌ 2  Standard[^]*3  Deep[^]*4  Cancel/);
  assert.doesNotMatch(depthView, /Past runs|Scan this folder/);
  // Canceling keeps the typed text
  for (const keys of [["4"], [KEY.esc], [KEY.cancel]]) assert.deepEqual([send(s, ...keys).choosing, send(s, ...keys).input], [undefined, "/home/me/x"]);
  // Choosing Quick(1) persists the setting and advances to worker effort
  const atEffortQuick = send(s, "1");
  assert.equal(savedSettings.scanMode, "quick");
  assert.match(show(atEffortQuick), /✓ Depth\s+\[2 Effort\]\s+3 Budget\s+\[2\/3\][^]*How hard should workers think\?[^]*~\/x · Quick[^]*▌ 1  Auto[^]*2  Medium[^]*3  High[^]*4  Max[^]*5  Cancel/);
  // Auto keeps the default and advances to budget, pre-selecting $1.00
  const atBudgetQuick = send(atEffortQuick, "\r");
  assert.equal(savedSettings.workerEffort, "auto");
  const choosingView = show(atBudgetQuick);
  assert.match(choosingView, /✓ Depth\s+✓ Effort\s+\[3 Budget\]\s+\[3\/3\][^]*How much may this scan cost\?[^]*~\/x · Quick · Auto[^]*▌ 1  \$1\.00[^]*2  \$5\.00[^]*3  \$10\.00[^]*4  \$50\.00[^]*5  Custom amount[^]*6  Cancel[^]*pauses when it is used up/);
  assert.doesNotMatch(choosingView, /Past runs|Scan this folder/);
  assert.doesNotMatch(choosingView, /about|probably|candidate/);
  // Shift+Tab returns to effort, then to depth
  assert.match(show(send(atBudgetQuick, KEY.back)), /How hard should workers think\?[^]*▌ 1  Auto/);
  assert.match(show(send(atBudgetQuick, KEY.back, KEY.back)), /How deeply should plastic scan\?[^]*▌ 1  Quick/);
  // Canceling keeps the typed text
  for (const keys of [["6"], [KEY.esc], [KEY.cancel]]) assert.deepEqual([send(atBudgetQuick, ...keys).choosing, send(atBudgetQuick, ...keys).input], [undefined, "/home/me/x"]);
  const live = send(atBudgetQuick, "\r").live!;
  assert.ok(live.kind === "scan");
  assert.deepEqual([live.target, live.limitUsd, live.mode], ["/home/me/x", 1, "quick"]);
  // Standard(2) pre-selects $5.00; Deep(3) pre-selects $10.00
  assert.deepEqual([send(s, "2", "\r", "\r").live?.limitUsd, (send(s, "2", "\r", "\r").live as { mode?: string })?.mode], [5, "standard"]);
  assert.deepEqual([send(s, "3", "\r", "\r").live?.limitUsd, (send(s, "3", "\r", "\r").live as { mode?: string })?.mode], [10, "deep"]);
  assert.equal(send(atBudgetQuick, "4").live?.limitUsd, 50);
  assert.equal(send(atBudgetQuick, "5", ..."25", "\r").live?.limitUsd, 25);
  const asked = send(starting({}, { consent: () => CONSENT }), "\r", "1", "\r", "1");
  assert.match(show(asked), /Send the code to api\.example\.com\?[^]*will be sent to[^]*Nothing is known[^]*Check the terms[^]*  Agree and start[^]*▌ Cancel/);
  // Rapid Enter or digit presses do not accidentally grant consent
  for (const key of ["\r", KEY.esc, KEY.cancel]) assert.deepEqual([send(asked, key).choosing, send(asked, key).live, send(asked, key).starting], [undefined, undefined, true]);
  assert.deepEqual(send(asked, "1", "2", "y"), asked);
  const agreed = send(asked, KEY.up, "\r");
  assert.deepEqual([agreed.live?.limitUsd, agreed.agreed], [1, "api.example.com"]);
  // If consent details overflow, they can be paged through to the end
  const long = send(starting({}, { consent: () => ({ host: "h", details: Array.from({ length: 30 }, (_, i) => `detail-${i}.`) }) }, 60, 20), "\r", "1", "\r", "1");
  assert.match(show(long), /detail-0\.[^]*more lines \(pgdn\)[^]*Agree and start[^]*▌ Cancel/);
  assert.match(show(send(long, ...Array<string>(12).fill(KEY.pageDown))), /detail-29\.[^]*pgup[^]*▌ Cancel/);
  const wrong = send(starting({}, { consent: () => { throw new Error("bad --base-url"); } }), "\r", "\r", "\r", "\r");
  assert.match(show(wrong), /The scan could not start[^]*bad --base-url/);
  assert.equal(send(resize(s, 50, 10), "\r", "2").live, undefined);
});

test("/verify と、予算切れの後の検証も、同意がまだなら尋ねる", () => {
  const consent = () => CONSENT;
  const s = send({ ...start(), source: { ...source({ r1: report() }), consent } }, ..."/verify\r1");
  assert.match(show(s), /Send the code to api\.example\.com/);
  assert.equal(s.live, undefined);
  assert.equal(send(s, "\r").choosing, undefined);
  const live = send(s, KEY.up, "\r");
  assert.deepEqual([live.live?.kind, live.live?.limitUsd, live.agreed], ["verify", 0.25, "api.example.com"]);
  const after = finish({ ...send(pausing(), KEY.down, KEY.enter), source: { ...source({ r1: report() }), consent } }, report());
  assert.match(show(after), /Scan finished[^]*Send the code to/);
  assert.equal(send(after, KEY.up, "\r").live?.limitUsd, 0.5);
  const broken = finish({ ...send(pausing(), KEY.down, KEY.enter), source: { ...source({ r1: report() }), consent: () => { throw new Error("bad url"); } } }, report());
  assert.match(show(broken), /Scan finished[^]*could not start[^]*bad url/);
});

test("/new は、動いているものがなければ、どこからでも開始画面を開き、Escで戻る", () => {
  const s = send(start(), KEY.down, KEY.down, ..."/new\r");
  assert.match(show(s), /esc back[^]*Scan this folder/);
  const back = send(s, KEY.esc);
  assert.deepEqual([back.selected, back.starting], [{ kind: "finding", index: 1 }, false]);
  assert.equal(send(s, ..."/verify\r").choosing?.plan.kind, "verify");
  const list = createState(source({ r1: report() }), PLAIN);
  assert.equal(send(list, ..."/new\r").starting, true);
  assert.equal(send(list, KEY.esc).starting, true);
  assert.match(show(send(scanning(), ..."/new\r")), /A scan is running[^]*start another scan/);
  assert.match(show(send(running(), ..."/new\r")), /A verification is running/);
});

// ───── Command-only input behavior ─────

test("調査中もコマンド専用で、自由文を打つと案内を出し、長すぎる文は切り詰める", () => {
  const s = scanning();
  assert.match(show(s), /Type \/ for commands/);
  assert.match(show(send(s, "/")), /↑↓ select   enter run   esc clear/);
  assert.match(show(send(s, ..."hello\r")), /Only commands work here/);
  for (const x of [start(), running()]) assert.match(show(send(x, ..."hello\r")), /Only commands work here/);
  const cut = send(scanning(), "x".repeat(3000));
  assert.equal(cut.input.length, 2000);
  assert.match(show(cut), /Only the first 2000 characters/);
});

test("キーの一覧や入力中に知らせが届いても、入力欄は画面に残る", () => {
  for (const keys of [["?"], ["/"]]) {
    const s = finish(send(scanning(partial(), 60, 20), ...keys), report());
    assert.match(show(s), /esc|\? keys/);
    assert.ok(render(s).cursor![0] < 20);
    assert.match(show(send(s, "?", KEY.esc)), /./);
  }
  assert.match(show(send(finish(send(scanning(partial(), 60, 20), "?"), report()), "x")), /Scan finished/);
});

// ───── During a scan ─────

test("調査の準備中と計画中は、何もない画面でも、していることが分かる", () => {
  let s = elapse(apply(opening(), { type: "note", message: "Opening the target" }), 5);
  const text = show(s);
  assert.match(text, /日本語-app/);
  assert.match(text, /\$0\.00 \/ \$1\.00 · 5s/);
  assert.match(text, /\[Preparing\]/);
  assert.match(text, /Preparing to scan/);
  assert.match(text, /Opening the target/);
  assert.doesNotMatch(text, /╭─ Log|│|╰─|● 0s/);
  assert.doesNotMatch(text, /confirmed|incomplete|unknown|\/verify|0\/0/i);
  assert.deepEqual(summary(s), ["The scan of 日本語-app was stopped before it started."]);
  s = apply(planning(), joined("a2", "mapper", "src/lib"), doing("a1", "Reading the overview"));
  const plan = show(s);
  assert.match(plan, /日本語-app +\$0\.00 \/ \$1\.00 · 0s  \[Planning\]/);
  assert.match(plan, /Planning the work/);
  assert.doesNotMatch(plan, /Agents/);
  assert.match(plan, /\$0\.00 \/ \$1\.00/);
  assert.match(plan, /chief +Reading +the overview/);
  assert.match(plan, /map +src\/lib +Starting/);
  assert.match(plan, /No confirmed bugs yet/);
  assert.doesNotMatch(plan, /Opening the target|incomplete|does not mean/i);
});

test("調査中は、稼働中の担当者と見るべき候補だけ出し、経過ログや未完了の注意は出さない", () => {
  const s = elapse(apply(scanning(), { type: "note", message: "Unit u1 is done" }), 723);
  for (const w of [80, 140]) {
    const text = show(resize(s, w, 60));
    assert.doesNotMatch(text, /Agents|Unit u1 is done|● 0s|╭─ Log|╰─|unit-u1/);
    assert.match(text, /\$0\.34 \/ \$1\.00 · 40% read · 12m 03s/);
    assert.match(text, /chief +Starting/);
    assert.match(text, /u2 +unit-u2 +Reading +b\.ts/);
    assert.match(text, /c3 +title-c3 +Starting/);
    assert.match(text, /map +src\/lib +Starting/);
    assert.match(text, /\[Findings 4\]  \(1 ruled out\)[^]*● Crit  title-c5[^]*● Med   title-c4[^]*◐ High  title-c3[^]*○ Low   title-c2/);
    // Do not repeat progress already shown by the status badge
    assert.doesNotMatch(text, /Scanning 1 of 3 units/);
    assert.match(text, /\[Scanning 1\/3\]/);
    assert.doesNotMatch(text, /incomplete|does not mean|\/verify|Interrupted|Not started|Not done|Work left|report\.md/i);
  }
  const list = show(resize(s, 140, 60));
  assert.deepEqual(groups(list), ["Confirmed 2", "Verifying 1", "Unverified 1"]);
  const selected = show(send(apply(s, doing("a3", "Running it")), KEY.down, KEY.down, KEY.down));
  assert.match(selected, /▌ ◐ High +title-c3/);
  assert.match(selected, /c3 +title-c3 +Running +it/);
  const later = apply(s, { type: "agent_ended", id: "a2" }, { type: "agent_ended", id: "a3" }, doing("a3", "late"));
  assert.deepEqual(groups(show(resize(later, 140, 60))), ["Confirmed 2", "Unverified 2"]);
  assert.doesNotMatch(show(later), /Reading +b\.ts|late/);
});

test("担当者が多くて入りきらなくても、費用は先頭に見え、送れば全員を見られる", () => {
  const many = Array.from({ length: 12 }, (_, i) => joined(`m${i}`, "mapper", `src/part-${i}`));
  for (const h of [20, 21, 24, 30, 45, 70]) {
    const s = apply(scanning(partial(), 120, h), ...many);
    assert.match(show(s), /\$0\.34 \/ \$1\.00/, String(h));
    let x = s;
    const seen = new Set<string>();
    for (let i = 0; i < 12; i++, x = send(x, KEY.ctrlD)) for (const m of show(x).matchAll(/src\/part-\d+/g)) seen.add(m[0]);
    assert.equal(seen.size, 12, String(h));
  }
});

test("調査担当と検証担当が6人ずつ動いても、どの大きさでも崩れず、費用と全員の行を出せる", () => {
  const ids = Array.from({ length: 6 }, (_, i) => i + 1);
  const r = partial({ units: ids.map((i) => unit(`u${i}`, "running", [`src/${i}.ts`])), findings: ids.map((i) => finding(`c${i}`, "open", "high")), coverage: [] });
  const staff = ids.flatMap((i) => [joined(`h${i}`, "hunter", `u${i}`), doing(`h${i}`, `Reading src/${i}.ts:1-200`), joined(`v${i}`, "verifier", `c${i}`), doing(`v${i}`, "Re-running the reproduction on new VMs")]);
  for (const [w, h] of [...SIZES, [60, 60]] as const) {
    let s = apply(observe(planning(w, h), r), ...staff);
    assert.match(show(s), /\$0\.00 ?\/ ?\$1\.00/, `${w}x${h}`);
    if (h >= 60) for (const i of ids) for (const id of [`u${i}`, `c${i}`]) assert.match(show(s), new RegExp(` ${id} `), `${w}x${h} ${id}`);
    for (let i = 0; i < 6; i++) show((s = send(s, KEY.down)));
    show(apply(s, ...ids.slice(1).flatMap((i): ScanEvent[] => [{ type: "agent_ended", id: `h${i}` }, { type: "agent_ended", id: `v${i}` }])));
  }
});

test("取り下げた候補と否定済みは通常は件数に畳み、フィルタで見られ、試せなかった候補は未検証に入れる", () => {
  const withdrawn: Finding = { ...finding("c7", "ruled_out", "high"), settled: true, withdrawn: true };
  const blocked: Finding = { ...finding("c8", "open", "high"), openReason: "could_not_run" };
  const s = start(report({ findings: [finding("c1", "ruled_out", "low"), withdrawn, blocked] }), 140, 60);
  const text = show(s);
  assert.match(text, /\[Findings 1\]  \(1 ruled out, 1 withdrawn\)[^]*○ High +title-c8/);
  assert.doesNotMatch(text, /title-c1|title-c7/);
  assert.match(show(type(s, "/filter status:withdrawn\r")), /x High +title-c7/);
  assert.match(show(type(s, "/filter status:ruled_out\r")), /– Low +title-c1/);
});

test("chiefは先に始まっていなくても先頭に出し、終わった担当者は一覧から外す", () => {
  const s = apply(opening(), { type: "ready" }, joined("m", "mapper", "lib"), joined("c", "chief"));
  assert.match(show(s), /chief[^]*map +lib/);
  const busy = scanning();
  const quiet = apply(busy, { type: "agent_ended", id: "a2" }, { type: "agent_ended", id: "a3" });
  assert.doesNotMatch(show(quiet), /Reading +b\.ts/);
  assert.match(show(quiet), /\[Findings 4\]/);
  const early = apply(planning(), joined("v", "verifier", "c3"), doing("v", "Early"));
  assert.match(show(early), /c3 +Early/);
  assert.match(show(observe(early, partial())), /\[Findings 4\][^]*◐ High +title-c3/);
});

test("読んだ割合は、調査中は控えめな色、調べ残して終わると黄色にする", () => {
  const units = [unit("u1", "done", ["a"]), unit("u2", "running", ["b"]), unit("u3", "pending", ["c"]), unit("u4", "incomplete", ["d"])];
  const coverage = ["a", "b", "c", "d"].map((path, i) => ({ path, lines: 100, readLines: [100, 50, 0, 50][i]! }));
  const covLine = (s: State) => render(resize(s, 140, 60)).lines.find((l) => l.includes("50% read"))!;
  const live = observe(planning(140, 60, { COLORTERM: "truecolor" }), partial({ units, coverage }));
  assert.match(covLine(live), /\x1b\[38;2;148;156;148m50% read/);
  assert.match(covLine(finish(live, report({ units, coverage }))), /\x1b\[38;2;232;176;75m50% read/);
  const all = units.map((u) => ({ ...u, status: "done" as const }));
  assert.match(covLine(finish(live, report({ units: all, coverage }))), /\x1b\[38;2;148;156;148m50% read/);
});

test("途中経過が新しくなっても、選んでいるものと見ている所は変わらず、同じ候補の行は作り直さない", () => {
  const found = (n: number) => Array.from({ length: n }, (_, i) => finding(`c${i}`, "open", "high", { candidate: { description: "text\n".repeat(100) } }));
  const plan = (n: number) => ({ units: Array.from({ length: n }, (_, i) => unit(`u${i}`, "running", ["src/a.ts"])), exclusions: [], rationale: Array.from({ length: 200 }, (_, i) => `line-${i}.`).join("\n") });
  const shot = (n: number, extra: Finding[] = []) => partial({ findings: [...found(n), ...extra], units: plan(5).units, plan: { ...plan(5), units: plan(5).units.map((u) => u.unit) } });
  const live = observe(planning(), shot(40));
  const chosen = (s: State) => (s.selected?.kind === "finding" ? s.run!.findings[s.selected.index]! : undefined);
  let s = send(live, ...Array<string>(21).fill(KEY.down));
  const before = chosen(s)!;
  s = observe(s, structuredClone(shot(45, [finding("new", "confirmed", "critical")])));
  assert.equal(chosen(s)!.id, "c20");
  assert.equal(chosen(s), before);
  s = finish(s, structuredClone(shot(45)));
  assert.deepEqual([chosen(s), s.selected?.kind], [before, "finding"]);
  const top = (x: State) => /title-c\d+/.exec(show(x))?.[0];
  const narrow = resize(live, 80, 40);
  const reading = send(narrow, KEY.pageDown, KEY.pageDown);
  assert.notEqual(top(reading), top(narrow));
  const grown = observe(apply(reading, joined("v", "verifier", "c1")), shot(45, [finding("new", "confirmed", "critical")]));
  assert.equal(top(grown), top(reading));
});

test("調査中の停止と終了は検証中と同じで、ほかの調査と検証は始められない", () => {
  const live = elapse(scanning(), 30);
  assert.match(show(send(live, KEY.esc)), /esc again to stop/);
  const stopping = send(live, KEY.esc, KEY.esc);
  assert.match(show(stopping), /\[Stopping…\]/);
  assert.match(show(stopping), /Stopping… {2}1 of 3 units done, results so far are kept/);
  assert.match(show(send(opening(), KEY.esc, KEY.esc)), /Stopping… {2}nothing was planned yet/);
  assert.equal(press(stopping, KEY.cancel), undefined);
  for (const s of [send(live, KEY.cancel, KEY.cancel), type(live, "/quit\r")]) assert.deepEqual([s.live?.stopping, s.live?.leaving], [true, true]);
  assert.match(show(type(live, "/verify\r")), /A scan is already running/);
  assert.match(show(type(live, "/runs\r")), /A scan is running[^]*stop it first/);
  const text = summary(live).join("\n");
  assert.match(text, /^日本語-app  INCOMPLETE  30s  \$0\.34 \/ \$1\.00\n[^]*Confirmed bugs: 2\n[^]*Unverified candidates: 2\n[^]*closed before its report was saved/);
  assert.doesNotMatch(text, /Report:|Later verification/);
});

test("調査が終わると同じ画面が結果になり、終わり方を知らせる", () => {
  const live = send(scanning(), KEY.down, KEY.down);
  const s = finish(live, report());
  assert.deepEqual([s.selected, s.live], [{ kind: "finding", index: 1 }, undefined]);
  assert.match(show(s), /\[Incomplete\]/);
  assert.match(show(s), /Scan finished: 2 confirmed, 2 unverified/);
  assert.match(show(s), /Not all of the work was done/);
  assert.match(show(send(s, KEY.esc)), /Stopped early\. Bugs may remain[^]*\/verify  Check 2 candidates/);
  assert.doesNotMatch(show(finish(live, report({ complete: true }))), /Not all of the work/);
  assert.match(show(finish(send(scanning(), KEY.esc, KEY.esc), report({ findings: [undecided("c1")] }))), /Scan stopped: 0 confirmed, 0 unverified, 1 undecided/);
  assert.match(summary(s).join("\n"), /Report: \/runs\/r1\/report\.md$/);
});

test("調査が失敗すると理由を出し、別の調査を開いた後でも、閉じるときに残す", () => {
  const all = { ...source({ old: report() }) };
  const early = fail(scan(resize(createState(all, PLAIN), 100, 30), "/t/x", 1), new Error("no such folder"));
  assert.match(show(early), /The scan could not start[^]*no such folder[^]*Past runs[^]*日本語-app/);
  assert.deepEqual(summary(early), ["The scan could not start: no such folder"]);
  const opened = send(early, KEY.down, "\r");
  assert.match(show(opened), /\[Incomplete\]/);
  assert.match(show(opened), /12m 05s/);
  assert.match(summary(opened).at(-1)!, /The scan could not start: no such folder/);
  // Once started, keep already-visible results and use any saved report
  const late = fail(scanning(), new Error("gone"));
  assert.match(show(late), /The scan failed[^]*gone/);
  assert.deepEqual(groups(show(send(late, KEY.esc))), ["Confirmed 2", "Unverified 2"]);
  assert.match(summary(late).join("\n"), /Report: \(not saved\)\nThe scan failed: gone$/);
  const saved = fail({ ...scanning(), source: source({ r1: report({ findings: [] }) }) }, new Error("gone"));
  assert.match(show(saved), /Bugs may remain/);
  assert.match(show(saved), /40% read/);
  // The persisted progress snapshot is older than what is currently on screen
  const half: ResultsSource = { ...source({ r1: report({ findings: [] }) }), runs: () => [{ id: "r1", target: "/t", startedAt: "", finishedAt: null }] };
  const stale = show(fail({ ...scanning(), source: half }, new Error("gone")));
  assert.match(stale, /\[Findings 4\]/);
  assert.match(stale, /The scan failed/);
});

test("単位が200個、候補が1000件あっても、途中経過の反映は遅くならない", () => {
  const big = partial({
    units: Array.from({ length: 200 }, (_, i) => unit(`u${i}`, i % 2 ? "running" : "done", ["src/a.ts", "src/b.ts"])),
    findings: Array.from({ length: 1000 }, (_, i) => finding(`c${i}`, i % 3 ? "open" : "confirmed", "high", { candidate: { description: "日本語の長い文 and words\n".repeat(500) } })),
  });
  const views = [[], ["\t"], ["\t", "\t"], [KEY.pageDown]].map((keys) => send(observe(planning(), big), ...keys));
  const next = structuredClone(big);
  const from = performance.now();
  for (let s of views) for (let i = 0; i < 10; i++) show((s = apply(observe(s, next), joined(`v${i}`, "verifier", `c${i}`), doing(`v${i}`, "x"))));
  // Takes ~0.5s locally
  assert.ok(performance.now() - from < 4000);
});

// ───── When budget is exhausted ─────

const chosen = (s: State) => /▌ (\S.*?) *$/m.exec(show(s))?.[1];
const orderOf = (s: State) => (s.live?.kind === "scan" ? s.live.order : undefined);

test("予算を使い切ると、残りと、待つ間は費用がかからないことを示し、続け方を選べる", () => {
  const s = elapse(pausing(3, 12), 723);
  const text = show(s);
  assert.match(text, /\[Paused\]/);
  assert.match(text, /\$1\.00 \/ \$1\.00 · 40% read · 12m 03s/);
  assert.match(text, /Paused, 1 of 3 units done/);
  assert.match(text, /The \$1\.00 budget is used up\. 3 units and 12 candidates are left\.\s+Nothing is spent while this waits\./);
  assert.match(text, /▌ Continue the scan +\+\$0\.50   new limit \$1\.50/);
  assert.match(text, /  Verify the candidates only   \+\$0\.50/);
  assert.match(text, /  Finish here  you can still use \/verify later/);
  assert.doesNotMatch(text, /Running|Type \/ for commands/);
  assert.match(show(send(s, KEY.down)), /▌ Verify the candidates only   \+\$0\.50   up to \$0\.50 more/);
  assert.match(show(send(s, KEY.down, KEY.down, KEY.down)), /▌ Finish here/);
  // Amount clamps at the bounds (max $10.00; "$" opens custom amount input)
  assert.match(show(send(s, KEY.left, KEY.left, KEY.left)), /\+\$0\.25   new limit \$1\.25/);
  assert.match(show(send(s, ...Array<string>(9).fill(KEY.right))), /\+\$10\.00   new limit \$11\.00/);
  assert.deepEqual(orderOf(send(s, "$", ..."15", KEY.enter)), { addUsd: 15 });
  assert.match(show(pausing(1, 0)), /1 unit is left/);
  assert.match(show(pausing(0, 1)), /1 candidate is left/);
  // Adjust wording when nothing remains; hide verify option if there are no candidates
  const early = pausing(0, 0, unplanned());
  assert.match(show(early), /The \$1\.00 budget is not enough to plan the scan\./);
  assert.match(show(early), /▌ Continue the scan/);
  assert.match(show(early), /  Finish here/);
  assert.doesNotMatch(show(early), /Verify the candidates|\/verify/);
  assert.equal(orderOf(send(early, KEY.down, KEY.enter)), "finish");
  assert.match(show(pausing(0, 0)), /used up, and the scan is not finished/);
});

test("待っている間は、札を注意の色にし、動かさない", () => {
  const s = pausing(2, 2, partial(), 140, 40, { COLORTERM: "truecolor" });
  const line = (n: number) => render(elapse(s, 1, n)).lines.find((l) => l.includes("90;63;12"))!;
  assert.match(line(1), /48;2;90;63;12;38;2;255;217;138m Paused \x1b\[0m/);
  for (let n = 2; n < 20; n++) assert.equal(line(n), line(1));
  assert.equal(isMoving(s), false);
});

test("進んでいる間は、状態の札と、動いている担当者のステータス(Listing や Thinking など)をシャイニーテキストで動かし、状況表示の列を揃える", () => {
  const active = (env: Record<string, string>, w = 140) => apply(scanning(partial(), w, 40, env), doing("a1", "Waiting for reports"), doing("a3", "Listing files"), doing("a2", "Searching for \"fn\""), doing("a4", "Thinking"));
  const plain = (l: string) => l.replace(/\x1b\[[\d;]*m/g, "");
  for (const env of [{ COLORTERM: "truecolor" }, {}]) {
    const s = active(env as Record<string, string>);
    assert.equal(isMoving(s), true);
    const frames = Array.from({ length: 24 }, (_, n) => render(elapse(s, 1, n)).lines);
    // Only colors change; text and column positions remain identical
    for (const f of frames) assert.deepEqual(f.map(plain), frames[0]!.map(plain));
    const moved = frames[0]!.flatMap((l, i) => (frames.some((f) => f[i] !== l) ? [plain(l)] : []));
    const wants = [/Thinking/, /Listing +files/, /Searching +"fn"/, ...(env.COLORTERM ? [/ Scanning 1\/3 /] : [])];
    for (const want of wants) {
      assert.ok(moved.some((l) => want.test(l)), `missing animated line for ${want}\n${moved.join("\n")}`);
    }
    // "Waiting" stays static (no shimmer)
    assert.ok(!moved.some((l) => /Waiting +for reports/.test(l)), moved.join("\n"));
    assert.ok(moved.every((l) => /Thinking|Listing +files|Searching +"fn"| Scanning 1\/3 /.test(l)), moved.join("\n"));
  }
  // Status verbs and detail columns stay left-aligned
  const lines = show(active(PLAIN)).split("\n");
  const col = (needle: string) => lines.find((l) => l.includes(needle))!.indexOf(needle);
  assert.equal(col("for reports"), col("files"));
  assert.equal(col('"fn"'), col("files"));
  // Do not animate while paused, stopping, or colorless
  assert.equal(isMoving(send(active({ COLORTERM: "truecolor" }), KEY.esc, KEY.esc)), false);
  const paused = apply(type(active({ COLORTERM: "truecolor" }), "/stop\r"), { type: "held" });
  assert.deepEqual(render(elapse(paused, 1, 5)), render(elapse(paused, 1, 0)));
  const still = active(PLAIN);
  assert.equal(isMoving(still), false);
  assert.match(show(still), /\[Scanning 1\/3\]/);
  assert.match(show(still), /chief +Waiting +for reports/);
  assert.deepEqual(render(elapse(still, 1, 5)), render(elapse(still, 1, 0)));
});

test("続ける、検証だけする、終える、のどれでも、頼む内容と画面が合う", () => {
  const s = pausing();
  for (const x of [send(s, KEY.enter)]) {
    assert.deepEqual(orderOf(x), { addUsd: 0.5 });
    assert.match(show(x), /\[Scanning 1\/3\]/);
    assert.match(show(x), /\$1\.00 \/ \$1\.50 · 40% read · \d+s/);
    assert.match(show(x), /Type \/ for commands/);
    // Incoming resumed event does not change appearance
    assert.equal(show(apply(x, { type: "resumed", limitUsd: 1.5 })), show(x));
  }
  assert.deepEqual(orderOf(send(s, KEY.right, KEY.enter)), { addUsd: 1 });
  const verifying = send(s, KEY.down, KEY.right, KEY.enter);
  const ending = send(s, KEY.down, KEY.down, KEY.enter);
  for (const x of [verifying, ending]) {
    assert.equal(orderOf(x), "finish");
    assert.match(show(x), /\[Finishing…\]/);
    assert.match(show(x), /Finishing… {2}1 of 3 units done, results so far are kept/);
  }
  const over = finish(ending, report());
  assert.equal(over.live, undefined);
  assert.match(show(over), /Scan finished: 2 confirmed, 2 unverified/);
  // Verification starts with the chosen limit once the final report arrives
  const saved = (r: ScanReport): State => ({ ...verifying, source: source({ r1: r }) });
  const next = finish(saved(report()), report());
  assert.deepEqual([next.live?.kind, next.live?.limitUsd], ["verify", 1]);
  assert.match(show(next), /Preparing to verify 2 candidates[^]*Scan finished: 2 confirmed, 2 unverified/);
  // Returns to idle state when no candidates remain, report cannot be read, stopped, or failed
  const none = report({ findings: [finding("c4", "confirmed", "medium")] });
  assert.match(show(finish(saved(none), none)), /Scan finished: 1 confirmed, 0 unverified[^]*No unverified candidates are left/);
  const broken = finish({ ...verifying, source: { ...source({}), unverified: () => { throw new Error("disk"); } } }, report());
  assert.match(show(broken), /Scan finished[^]*could not be read[^]*disk/);
  const halted = finish(send(saved(report()), KEY.esc, KEY.esc), report());
  assert.match(show(halted), /Scan stopped/);
  const failed = fail(saved(report()), new Error("gone"));
  assert.match(show(failed), /The scan failed[^]*gone/);
  for (const x of [broken, halted, failed, finish(saved(none), none)]) assert.equal(x.live, undefined);
});

test("文を打っている間や項目を選んでいる間は選ばせず、いつでも選ぶ欄に戻れる", () => {
  const PANEL = /Continue the scan/;
  const paused: ScanEvent = { type: "paused", units: 2, candidates: 2 };
  // Draft text stays intact; Enter does not confirm the pause choice
  const typing = apply(type(scanning(), "focus"), paused);
  assert.match(show(typing), /▌ focus[^]*esc back to the choice/);
  assert.doesNotMatch(show(typing), PANEL);
  const sent = send(typing, KEY.enter);
  assert.equal(orderOf(sent), undefined);
  assert.match(show(sent), /Only commands work here/);
  assert.match(show(send(typing, KEY.esc)), PANEL);
  const text = send(apply(type(scanning(), "hello"), paused), KEY.enter);
  // Enter dismissing a notice does not confirm the choice either
  assert.deepEqual([orderOf(text), orderOf(send(text, KEY.enter))], [undefined, undefined]);
  assert.match(show(text), PANEL);
  // Enter or digits while browsing the findings list do not confirm the pause choice
  const reading = send(apply(send(scanning(), KEY.down), paused), KEY.enter);
  assert.equal(orderOf(reading), undefined);
  assert.match(show(reading), /\[Paused\]/);
  assert.match(show(reading), /Paused: budget used up\. Press Esc to choose\./);
  assert.equal(orderOf(send(reading, KEY.esc, "1")), undefined);
  // Running /verify from the pause menu focuses the Verify option
  const s = send(pausing(), KEY.right, KEY.down);
  assert.match(chosen(send(pausing(), ..."/verify\r"))!, /^Verify the candidates only/);
  assert.match(chosen(send(pausing(2, 0), ..."/verify\r"))!, /^Continue/);
  assert.equal(orderOf(send(s, ..."/verify\r")), undefined);
  // Dismissing the help overlay does not confirm; notices do not hide the choice panel
  const help = send(s, "?");
  assert.doesNotMatch(show(help), PANEL);
  assert.equal(orderOf(send(help, KEY.enter)), undefined);
  assert.match(show(send(help, KEY.enter)), PANEL);
  for (const line of ["/runs", "/nope"]) assert.match(show(send(pausing(2, 2, partial(), 60, 20), ...line, KEY.enter)), /  Finish here/);
  // Disabled when viewport is too small to display the choice panel
  for (const [w, h] of [[40, 30], [80, 12]] as const) assert.equal(orderOf(send(resize(s, w, h), KEY.enter)), undefined);
});

test("待っている間も、止めて終えられる。止まると選ぶ欄を閉じ、次に使い切ればまた選べる", () => {
  const s = pausing();
  assert.match(show(send(s, KEY.esc)), /esc again to stop/);
  for (const x of [send(s, KEY.esc, KEY.esc), send(s, KEY.cancel, KEY.cancel), send(s, ..."/quit\r")]) {
    assert.deepEqual([x.live?.stopping, orderOf(x)], [true, undefined]);
    assert.match(show(x), /\[Stopping…\]/);
    assert.doesNotMatch(show(x), /Continue the scan/);
    assert.equal(orderOf(send(x, KEY.enter)), undefined);
  }
  for (const x of [finish(s, report()), fail(s, new Error("gone"))]) assert.doesNotMatch(show(x), /Continue the scan|Paused/);
  const again = apply(send(s, KEY.right, KEY.enter), { type: "resumed", limitUsd: 2 }, { type: "cost", spentUsd: 2 }, { type: "paused", units: 1, candidates: 0 });
  assert.match(show(again), /\[Paused\]/);
  assert.match(show(again), /\$2\.00 \/ \$2\.00 · 40% read · \d+s/);
  assert.match(show(again), /The \$2\.00 budget is used up\. 1 unit is left/);
  assert.match(show(again), /▌ Continue the scan +\+\$0\.50   new limit \$2\.50/);
});

test("/stop で一時停止し、全部止まるまでは経過を、止まれば費用がかからないことを示し、続けるか終えるかを選べる", () => {
  const s = type(send(scanning(), KEY.down), "/stop\r");
  assert.deepEqual([orderOf(s), s.selected], ["pause", undefined]);
  const text = show(s);
  assert.match(text, /\[Paused\]/);
  assert.match(text, /Paused, 1 of 3 units done/);
  assert.match(text, /The scan is paused\. 2 units and 2 candidates are left\.\s+Finishing the steps already started\. Nothing new will start\./);
  assert.match(text, /▌ Continue the scan/);
  assert.match(text, /  End the scan here  results so far are kept/);
  assert.match(text, /u2 +unit-u2 +Reading +b\.ts/);
  const held = apply(s, { type: "held" });
  assert.match(show(held), /Nothing is spent while this waits\./);
  assert.match(show(held), /u2 +unit-u2 +Paused/);
  // Pressing Up from the top enters the list; Esc returns to the choice panel
  const at = (title: string) => {
    let x = send(held, KEY.up);
    for (let i = 0; i < 20 && !new RegExp(`▌ .*${title}`).test(show(x)); i++) x = send(x, KEY.up);
    assert.match(show(x), /Paused\. Press Esc to choose\./);
    assert.equal(show(send(x, KEY.esc)), show(held));
    return show(x);
  };
  assert.match(at("title-c3"), /▌ ◐ High +title-c3/);
  assert.doesNotMatch(show(held), /Finishing the steps|Reading +b\.ts|budget is used up|amount|Verify the candidates/);
  for (const x of [s, held]) {
    const on = send(x, KEY.left, KEY.right, KEY.enter);
    assert.deepEqual([orderOf(on), on.live!.limitUsd, on.live!.stopping], [{ addUsd: 0 }, 1, false]);
    assert.match(show(on), /\[Scanning 1\/3\]/);
    // A late "held" event must not revert the resumed UI back to paused
    assert.equal(show(apply(on, { type: "held" })), show(on));
    const over = send(x, KEY.down, KEY.down, KEY.enter);
    assert.deepEqual([orderOf(over), over.live!.stopping], [undefined, true]);
    assert.match(show(over), /\[Stopping…\]/);
    assert.equal(send(x, KEY.esc, KEY.esc).live!.stopping, true);
    assert.match(show(type(x, "/stop\r")), /already paused/);
    assert.match(show(type(x, "/verify\r")), /scan is paused[^]*when it ends/);
    assert.match(show(send(x, KEY.down, KEY.up)), /▌ Continue the scan/);
    assert.match(show(type(x, "hi")), /enter run +esc back to the choice/);
  }
  const colored = type(scanning(partial(), 140, 40, { COLORTERM: "truecolor" }), "/stop\r");
  assert.deepEqual([isMoving(colored), isMoving(send(colored, KEY.enter))], [false, true]);
  // If budget runs out after resuming, show the standard budget-exhausted menu
  const spent = apply(send(held, KEY.enter), { type: "paused", units: 2, candidates: 2 });
  assert.match(show(spent), /budget is used up[^]*\+\$0\.50/);
  assert.match(show(type(spent, "/stop\r")), /already paused/);
  assert.equal(show(apply(spent, { type: "held" })), show(spent));
  for (const [w, h] of SIZES) assert.match(show(type(scanning(partial(), w, h), "/stop\r")), /The scan is paused\.[^]*▌ Continue the scan[^]*End the scan here/);
});

test("/stop は調査中だけ候補に出し、使えないときは理由を出す", () => {
  assert.match(show(type(scanning(), "/")), /\/stop +Pause the scan/);
  for (const s of [start(), running()]) assert.doesNotMatch(show(type(s, "/")), /\/stop/);
  assert.match(show(type(start(), "/stop\r")), /No scan is running/);
  const verifying = type(running(), "/stop\r");
  assert.match(show(verifying), /A verification cannot be paused[^]*Esc twice/);
  assert.equal(verifying.live!.stopping, false);
  assert.match(show(type(send(scanning(), KEY.esc, KEY.esc), "/stop\r")), /already ending/);
  // Allowed even during preparation
  assert.match(show(type(opening(), "/stop\r")), /Paused before the plan was ready[^]*The scan is paused\.[^]*▌ Continue/);
});

test("選ぶ欄は、狭くても金額が切れない", () => {
  for (const w of [60, 80, 120])
    for (const h of [20, 24, 36]) {
      const s = pausing(3, 12, partial(), w, h);
      const text = show(s);
      for (const part of [/The \$1\.00 budget is used up/, /Nothing is spent while this waits\./, /new limit \$1\.50/, /Finish here  you can still use \/verify later/, /enter choose/, /\[Paused\]/]) assert.match(text, part);
      assert.match(show(send(s, KEY.down)), /up to \$0\.50 more/);
      assert.match(show(send(s, KEY.pageDown)), /Continue the scan/);
    }
});

// ───── Verification ─────

test("/verify で上限を選んでから始め、選ばなければ始めない", () => {
  const ids = Array.from({ length: 58 }, (_, i) => finding(`c${i}`, "open", "low"));
  const s = type(start(report({ findings: ids }), 80, 30), "/verify\r");
  const text = show(s);
  for (const want of ["Verify 58 candidates. How much may it cost?", "▌ 1  $0.25   about 14 candidates", "  2  $0.50   about 28 candidates", "$1.00   about 56", "$2.00   probably all 58", "5  Custom amount", "6  Cancel", "estimates", "enter start"]) assert.ok(text.includes(want), want);
  assert.doesNotMatch(text, /Type \/ for commands/);
  assert.equal(render(s).cursor, undefined);
  assert.equal(send(s, KEY.down, KEY.down, "\r").live?.limitUsd, 1);
  assert.equal(send(s, "4").live?.limitUsd, 2);
  for (const keys of [[KEY.esc], ["6"], [KEY.cancel], Array<string>(9).fill(KEY.down).concat("\r")]) {
    const back = send(s, ...keys);
    assert.deepEqual([back.live, back.choosing], [undefined, undefined]);
    assert.match(show(back), /Type \/ for commands/);
  }
  assert.ok(send(s, "9", "x", "\t", "12").choosing);
  assert.match(show(type(start(report({ findings: [finding("c1", "open", "low")] })), "/verify\r")), /Verify 1 candidate\. [^]*probably enough/);
  const none = type(start(report({ findings: [undecided("c1")] })), "/verify\r");
  assert.equal(none.choosing, undefined);
  assert.match(show(none), /No unverified candidates are left/);
});

test("検証が進むと、候補が組を移り、要約に経過が出る", () => {
  let s = running();
  assert.equal(s.selected, undefined);
  s = elapse(apply(s, { type: "note", message: "Opening the target" }), 5);
  assert.match(show(s), /\[Preparing\]/);
  assert.match(show(s), /\$0\.00 \/ \$0\.25 · 40% read · 5s/);
  assert.match(show(s), /Preparing to verify 2 candidates/);
  assert.match(show(s), /Opening the target/);
  assert.doesNotMatch(show(s), /╭─ Log|╰─|● 0s/);
  s = elapse(apply(s, { type: "ready", ids: ["c3", "c2"] }, { type: "started", id: "c3" }, { type: "activity", id: "c3", text: "Reading a.ts" }, { type: "cost", spentUsd: 0.05 }, { type: "note", message: "ignored-in-tui" }), 65);
  const text = show(resize(s, 140, 60));
  for (const want of ["[Verifying 0/2]", "$0.05 / $0.25 · 40% read · 1m 05s", "So far: 0 confirmed, 0 ruled out, 0 undecided"]) assert.ok(text.includes(want), want);
  assert.ok(!text.includes("Opening the target"), "準備中の知らせは、始まったら消す");
  assert.ok(!text.includes("ignored-in-tui"), "開始後の経過ログはTUIに出さない");
  assert.match(text, /◐ High +title-c3 +Reading +a\.ts/);
  assert.doesNotMatch(text, /Agents|Verifying 0 of 2/);
  assert.deepEqual(groups(text), ["Confirmed 2", "Verifying 1", "Unverified 1"]);
  s = apply(s, { type: "started", id: "c2" }, ended(finding("c3", "confirmed", "high")), ended(undecided("c2")), { type: "activity", id: "c3", text: "late" }, { type: "started", id: "nobody" });
  assert.deepEqual(groups(show(resize(s, 140, 60))), ["Confirmed 3", "Undecided 1"]);
  const second = show(resize(s, 140, 60));
  assert.match(second, /\[Verifying 2\/2\]/);
  assert.match(second, /So far: 1 confirmed, 0 ruled out, 1 undecided/);
  assert.match(second, /Findings 4/);
  // Candidates that end without a conclusion return to unverified
  const back = apply(running(), { type: "ready", ids: ["c3", "c2"] }, { type: "started", id: "c3" }, ended(finding("c3", "open", "high")));
  assert.deepEqual(groups(show(resize(back, 140, 60))), ["Confirmed 2", "Unverified 2"]);
  assert.match(show(back), /\[Verifying 0\/2\]/);
});

test("幅が狭くても、検証中であることと時間を出す", () => {
  for (const target of ["/t/app", "/t/とても長い名前の対象のフォルダとても長い名前の対象"]) {
    const s = elapse(apply(running(report({ target }), 60, 20), { type: "ready", ids: ["c3", "c2"] }, { type: "cost", spentUsd: 0.12 }), 80);
    for (const keys of [[], ["\t"], ["\t", "\r"], ["\t", "\t"]]) {
      const text = show(send(s, ...keys));
      assert.match(text, /\[Verifying 0\/2\]/);
      assert.match(text, /1m 20s/);
    }
  }
});

test("選んだ行が見えている間は、一覧を動かさない", () => {
  const many = report({ plan: null, summary: "", findings: Array.from({ length: 60 }, (_, i) => finding(`c${i}`, "open", "high")) });
  for (const [w, h] of [[140, 30], [80, 24]] as const) {
    let s = start(many, w, h);
    const rows = (x: State) => show(x).split("\n").map((l) => /[○] High +(title-c\d+)/.exec(l)?.[1]);
    const first = (x: State) => rows(x).find(Boolean);
    const line = (x: State) => show(x).split("\n").findIndex((l) => l.includes("▌ ○"));
    s = send(s, KEY.down);
    // Until reaching the edge, only the selection bar moves row by row; after that the list scrolls
    let edge = 0;
    for (let i = 0; i < 40; i++) {
      const next = send(s, KEY.down);
      const moved = line(next) - line(s);
      if (moved === 0) edge++;
      else assert.deepEqual([moved, edge, first(next)], [1, 0, first(s)]);
      s = next;
    }
    assert.ok(edge > 10);
    // Scrolling back up does not move the list until hitting the top edge
    const top = first(s);
    for (let i = 0; i < 5; i++) s = send(s, KEY.up);
    assert.equal(first(s), top);
    // Clicking a visible row keeps it stationary (on narrow screens it opens the detail modal; Esc restores position)
    const at = line(s) - 3;
    const target = rows(s)[at];
    const targetLine = show(s).split("\n")[at]!;
    const col = targetLine.indexOf("○ High") + 1;
    const clicked = send(s, `\x1b[<0;${col};${at + 1}M`);
    const back = w < 100 ? send(clicked, KEY.esc) : clicked;
    assert.deepEqual([line(back), rows(back)[at], first(back)], [at, target, top]);
    if (w >= 100) assert.equal(show(send(clicked, "\r")), show(clicked));
  }
  // On narrow screens, start selecting from the scrolled viewport position
  const scrolled = send(start(many, 80, 30), KEY.pageDown, KEY.pageDown);
  const seen = /○ High +(title-c\d+)/.exec(show(scrolled))![1]!;
  assert.notEqual(seen, "title-c0");
  assert.match(show(send(scrolled, KEY.down)), new RegExp(`▌ ○ High +${seen} `));
});

test("確定できない範囲があれば数を書き、長い理由は CLI に出さず報告書と Web に任せる", () => {
  const setup = { languages: [], ready: false, notes: [], limits: ["Bugs in Ruby (90% of the code) can be found but not confirmed.", "x".repeat(900)] };
  const text = show(start(report({ setup })));
  assert.match(text, /2 areas cannot be confirmed here\. The report has the reasons\./);
  assert.doesNotMatch(text, /Cannot confirm|Bugs in Ruby|xxx/);
  assert.doesNotMatch(show(resize(start(report({ setup })), 80, 40)), /Ruby|xxx/);
  assert.doesNotMatch(show(start()), /cannot be confirmed/);
});

test("一覧の見出しは、背景を塗らずに題名だけを太字にする", () => {
  for (const [w, h] of [[140, 60], [80, 60]] as const) {
    const s = resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), w, h);
    const bold = `\x1b[1;38;2;232;234;232mFindings 4\x1b[0m`;
    const line = render(s).lines.find((l) => l.includes(bold));
    assert.ok(line, `Findings 4 ${w}`);
    // Section heading text sits directly on the base background without its own fill
    assert.doesNotMatch(bold, /48;/);
    const backgrounds = new Set([...line.matchAll(/48;2;(\d+;\d+;\d+)/g)].map((m) => m[1]));
    assert.ok(backgrounds.has("16;17;16"), `Findings 4 ${w}`);
    assert.ok(!backgrounds.has("30;30;32"), `Findings 4 ${w}`);
  }
});

test("入力欄とモーダルはパネル面、本文は下地にする", () => {
  const surface = "48;2;30;30;32";
  const base = "48;2;16;17;16";
  for (const [w, h] of [[140, 40], [80, 40], [80, 24]] as const) {
    const s = resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), w, h);
    const { lines } = render(s);
    const input = lines.find((l) => l.includes("Type / for commands"))!;
    assert.ok(input.includes(surface), `${w}×${h}: input surface`);
    assert.ok(input.includes("38;2;121;197;95m┃"), `${w}×${h}: input left stripe`);
    const body = lines.find((l) => l.replace(SGR, "").includes("Stopped early."))!;
    assert.ok(body.includes(base), `${w}×${h}: body on base surface`);
    assert.ok(!body.includes(surface), `${w}×${h}: no sidebar`);
    // Past runs uses the same surface for its header band; /setting uses it for its centered modal
    assert.ok(render(type(s, "/runs\r")).lines.slice(0, 3).every((l) => l.includes(surface)), "/runs");
    const modal = render(type(s, "/setting\r")).lines;
    assert.ok(modal.some((l) => l.includes(surface) && l.includes("Settings") && l.includes("esc")), "/setting modal");
    assert.ok(!modal[0]!.includes(surface), "/setting floats over dimmed background");
  }
});

test("広い画面でも中央1列に寄り、クリックの位置も合う", () => {
  const wide = start(report(), 200, 60);
  const wideLines = show(wide).split("\n");
  const at = wideLines.findIndex((l) => l.includes("title-c5"));
  // Clicking in the outer left margin does not select; clicking inside the centered column does
  assert.equal(send(wide, `\x1b[<0;5;${at + 1}M`).selected, undefined);
  const col = wideLines[at]!.indexOf("title-c5") + 1;
  assert.deepEqual(send(wide, `\x1b[<0;${col};${at + 1}M`).selected, { kind: "finding", index: 0 });
  for (const [w, h] of [[80, 24], [120, 36], [200, 60]] as const) {
    const home = starting({ r1: report(), r2: report() }, {}, w, h);
    const lines = show(home).split("\n");
    const [first, last] = [lines.findIndex((l) => l.trim()), lines.findLastIndex((l) => l.trim())];
    assert.ok(first >= 0 && last < h && first > 0, `${w}x${h}: ${first} ${last}`);
    const shown = lines.filter((l) => l.includes("日本語-app")).length;
    const run = lines.findLastIndex((l) => l.includes("日本語-app"));
    assert.equal(send(home, `\x1b[<0;${Math.floor(w / 2)};${run + 1}M`).row, shown);
    // Opening the command palette does not shift the input box
    if (h >= 36) assert.deepEqual(render(send(home, "/")).cursor![0], render(home).cursor![0]);
  }
});

test("↑↓は、上下どちらの向きにも一周できる", () => {
  for (const [w, h] of [[140, 24], [80, 24]] as const) {
    const s = start(report(), w, h);
    const last = send(s, KEY.up);
    assert.match(show(last), /▌ ○ Low   title-c2/);
    assert.equal(show(send(last, KEY.down)), show(s));
    assert.equal(show(send(last, KEY.down, KEY.down)), show(send(s, KEY.down)));
    assert.equal(show(send(s, KEY.down, KEY.up, KEY.up)), show(last));
    assert.equal(show(send(last, "\x1b[<65;10;10M", "\x1b[<65;10;10M")), show(last));
  }
});

test("選んでいる行は、行全体を塗って入力欄と見分け、色がなければ印を付ける", () => {
  const s = send(resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), 140, 40), KEY.down);
  const lines = render(s).lines;
  const row = lines.find((l) => l.replace(SGR, "").includes("● Crit"))!;
  // Fill the entire selected row with green and use a single foreground color
  assert.match(row, /\x1b\[1;48;2;121;197;95;38;2;16;17;16m {2}● Crit  title-c5 +\x1b\[0m/);
  assert.equal(lines.filter((l) => l.includes("48;2;121;197;95")).length, 1);
  assert.match(show(send(start(), KEY.down)), /▌ ● Crit/);
});

test("並びが変わっても、選んでいる候補と見ている所は変わらない", () => {
  const many = report({ plan: null, summary: Array.from({ length: 200 }, (_, i) => `line-${i}.`).join("\n"), findings: Array.from({ length: 60 }, (_, i) => finding(`c${i}`, "open", "high", { candidate: { description: "text\n".repeat(100) } })) });
  const ids = many.findings.map((f) => f.candidate.id);
  const chosen = (s: State) => (s.selected?.kind === "finding" ? s.run!.findings[s.selected.index]!.id : undefined);
  const live = apply(running(many), { type: "ready", ids });
  let s = send(live, ...Array<string>(31).fill(KEY.down));
  s = apply(s, { type: "started", id: "c0" }, { type: "started", id: "c40" }, ended(finding("c0", "confirmed", "high")), ended(finding("c1", "ruled_out", "high")));
  assert.equal(chosen(s), "c30");
  assert.match(show(s), /▌ ○ High +title-c30/);
  // Track the selected finding even when its own status moves
  s = apply(s, { type: "started", id: "c30" });
  assert.equal(chosen(s), "c30");
  s = finish(s, { ...many, findings: many.findings.map((f, i) => (i === 30 ? undecided("c30", "high") : f)) });
  assert.deepEqual([chosen(s), s.selected?.kind], ["c30", "finding"]);
  const top = (x: State) => /○ High +(title-c\d+)/.exec(show(x))?.[1];
  const narrow = resize(live, 80, 40);
  const reading = send(narrow, KEY.pageDown, KEY.pageDown);
  assert.notEqual(top(reading), top(narrow));
  const grown = apply(reading, { type: "started", id: "c2" }, { type: "started", id: "c3" }, { type: "note", message: "n" }, ended(finding("c4", "confirmed", "high")));
  assert.equal(top(grown), top(reading));
});

test("Escは、入力と選択を戻した後に、2回で検証を止める", () => {
  const live = apply(running(), { type: "ready", ids: ["c3", "c2"] });
  let s = send(live, KEY.down, "x", KEY.esc);
  assert.deepEqual([s.input, s.selected], ["", { kind: "finding", index: 0 }]);
  s = send(s, KEY.esc);
  assert.deepEqual([s.selected, s.armed], [undefined, ""]);
  s = send(s, KEY.esc);
  assert.match(show(s), /esc again to stop/);
  assert.equal(send(s, KEY.up, KEY.esc).live?.stopping, false);
  // Even if events or ticks intervene, the next Esc counts as the second press
  s = send(elapse(apply(s, { type: "cost", spentUsd: 0.1 }), 9), KEY.esc);
  assert.deepEqual([s.live?.stopping, s.live?.leaving], [true, false]);
  assert.match(show(s), /\[Stopping…\]/);
  assert.match(show(s), /Stopping… {2}0 of 2 verified, results so far are kept/);
  assert.equal(press(s, KEY.cancel), undefined);
  assert.equal(type(s, "/quit\r").live?.leaving, true);
});

test("検証中のCtrl+C2回と /quit は止めてから終え、もう1度で待たずに終える", () => {
  const live = running();
  const armed = send(live, KEY.cancel);
  assert.match(show(armed), /ctrl\+c again to stop and quit/);
  for (const s of [send(armed, KEY.cancel), type(live, "/quit\r")]) {
    assert.deepEqual([s.live?.stopping, s.live?.leaving], [true, true]);
    assert.match(show(s), /Stopping… {3}ctrl\+c quit now/);
    assert.equal(press(s, KEY.cancel), undefined);
  }
  assert.match(show(type(live, "/verify\r")), /A verification is already running/);
  const runs = type(live, "/runs\r");
  assert.equal(runs.picking, false);
  assert.match(show(runs), /A verification is running/);
});

test("検証が終わると、返された報告に入れ替え、結果と費用を出す", () => {
  const after = report({
    findings: [finding("c1", "ruled_out", "critical"), undecided("c2"), finding("c3", "confirmed", "high"), finding("c4", "confirmed", "medium"), finding("c5", "confirmed", "critical")],
    verifications: [{ startedAt: "", finishedAt: "", limitUsd: 1, spentUsd: 0.2, models: [], settled: [], changedFiles: 0 }, { startedAt: "", finishedAt: "", limitUsd: 1, spentUsd: 0.05, models: [], settled: ["c2", "c3"], changedFiles: 2 }],
  });
  const s = finish(apply(running(), { type: "ready", ids: ["c3", "c2"] }), after);
  const text = show(s);
  for (const want of ["Verification finished: 1 confirmed, 0 ruled out, 1 undecided, 0 left", "2 files changed after the scan.", "[Findings 4]  (1 ruled out)", "$0.50 / $1.00"]) assert.ok(text.includes(want), want);
  assert.match(text, /Later verification: \$0\.25/);
  assert.doesNotMatch(text, /◐|\/verify/);
  assert.match(show(send(s, KEY.esc)), /Last verification: 1 confirmed, 0 ruled out, 1 undecided, 0 left/);
  const list = show(send(s, ...Array<string>(4).fill(KEY.down)));
  assert.match(list, /▌ \? Low +title-c2/);
  assert.match(summary(s).join("\n"), /Confirmed bugs: 3[^]*Unverified candidates: 0\nUndecided candidates: 1 [^]*Later verification: \$0\.25\nLast verification: 1 confirmed, 0 ruled out, 1 undecided, 0 left\nReport/);
  assert.match(show(finish(send(apply(running(), { type: "ready", ids: ["c3", "c2"] }), KEY.esc, KEY.esc), report())), /Verification stopped: 0 confirmed, 0 ruled out, 0 undecided, 2 left/);
  // Picker counts also refresh
  const picker = resize(createState(source({ r1: after }), PLAIN), 100, 30);
  assert.match(show(picker), /3 confirmed +0 unverified +\$0\.75 +incomplete +1 undecided/);
});

test("検証が失敗すると、理由を出して元に戻り、保存された結果だけを残す", () => {
  const early = fail(apply(running(), { type: "started", id: "c3" }), new Error("no key"));
  assert.match(show(early), /The verification could not start[^]*no key/);
  assert.equal(early.live, undefined);
  assert.deepEqual(groups(show(send(early, KEY.esc))), ["Confirmed 2", "Unverified 2"]);
  // Even if reloading the report fails, do not stay stuck in verifying state
  const broken = { ...running(), source: { ...source({ r1: report() }), load: () => { throw new Error("x"); } } };
  const late = fail(apply(broken, { type: "ready", ids: ["c3"] }, { type: "started", id: "c3" }), "gone");
  assert.match(show(late), /The verification failed[^]*gone/);
  assert.deepEqual(groups(show(send(late, KEY.esc))), ["Confirmed 2", "Unverified 2"]);
  assert.match(summary(late).join("\n"), /The last verification failed: gone/);
  assert.ok(type(late, "/verify\r").choosing);
});

test("単位がすべて済んだ未完了の調査では、分かっている理由だけを書く", () => {
  const units = [unit("u1", "done", ["src/a.ts"])];
  const say = (extra: Partial<ScanReport>) => show(start(report({ units, ...extra }), 80, 40)).replace(/\s+/g, " ");
  assert.match(say({}), /The final summary did not finish/);
  assert.match(say({ summarized: false }), /The final summary did not finish/);
  assert.match(say({ summarized: true }), /Not every candidate was verified\./);
  assert.match(say({ summarized: true, findings: [] }), /the last candidates were verified later/);
});

test("キーの列は、まとめて届いても分かれて届いても同じに読む", () => {
  const read = (...chunks: string[]) => {
    const got: string[] = [];
    const keys = keyReader((k) => got.push(k));
    for (const c of chunks) keys.feed(c);
    keys.flush();
    return got;
  };
  assert.deepEqual(read("a\x1b[A境\r"), ["a", KEY.up, "境", "\r"]);
  assert.deepEqual(read("\x1b", "[", "B"), [KEY.down]);
  assert.deepEqual(read("\x1bOA\b"), [KEY.up, KEY.erase]);
  assert.deepEqual(read("\x1b"), [KEY.esc]);
  assert.deepEqual(read("\x1b\x1b"), [KEY.esc, KEY.esc]);
  assert.deepEqual(read("\x1b[200~one\r\ntwo\x1b[20", "1~x"), ["one two", "x"]);
  assert.deepEqual(read("\x1b[200~a\r", "b\x1b[2J\x1b[201~\r"), ["a ", "b [2J", "\r"]);
  // SGR mouse input: pass wheel up/down and left press; ignore release and horizontal scroll
  assert.deepEqual(read("\x1b[<64;10;5M\x1b[<65;10;5M\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<66;10;5M"), ["\x1b[<64;10;5M", "\x1b[<65;10;5M", "\x1b[<0;10;5M"]);
});

test("入力欄のカーソル編集、フォルダ補完、フィルタ、コピー、マウス操作、自由予算入力が動く", () => {
  // Cursor movement and editing (←→, Home/End, Delete, Ctrl+W/U/K)
  let s = type(start(), "hello world");
  s = send(s, KEY.left, KEY.left, KEY.left, KEY.left, KEY.left, KEY.del);
  assert.equal(s.input, "hello orld");
  s = send(s, KEY.home, "X", KEY.end, "!");
  assert.equal(s.input, "Xhello orld!");
  s = send(s, KEY.ctrlW);
  assert.equal(s.input, "Xhello ");
  s = send(s, KEY.ctrlA, KEY.right, KEY.ctrlK);
  assert.equal(s.input, "X");
  s = send(type(s, "abc"), KEY.ctrlU);
  assert.equal(s.input, "");

  // Folder Tab completion on the start screen
  const completed = send(starting({ r1: report() }, { completeFolder: (t) => (t === "ev" ? "evals/" : undefined) }), ..."ev", KEY.tab);
  assert.equal(completed.input, "evals/");

  // Filtering Findings via /filter and clearing with Esc
  const filtered = type(start(), "/filter high\r");
  assert.deepEqual(filtered.selected, { kind: "finding", index: 0 });
  assert.match(show(filtered), /Filter: high \(1\/5\)[^]*title-c3/);
  assert.doesNotMatch(show(filtered), /title-c5/);
  const cleared = send(filtered, KEY.esc, KEY.esc);
  assert.equal(cleared.filter, "");
  assert.equal(cleared.selected, undefined);

  // Copy selected finding via /copy
  const copied = type(send(start(), KEY.down), "/copy\r");
  assert.match(copied.pendingCopy ?? "", /\[CRITICAL\] title-c5 \(c5\)[^]*Location: src\/a\.ts:3-9/);
  assert.match(show(copied), /Copied finding to clipboard/);

  // Wheel scrolls selection and list
  assert.deepEqual(send(start(), KEY.down, "\x1b[<65;50;10M").selected, { kind: "finding", index: 1 });
  assert.deepEqual(send(start(report(), 80, 20), KEY.down, "\x1b[<65;50;10M").selected, { kind: "finding", index: 1 });
  assert.ok(send(start(report({ findings: Array.from({ length: 20 }, (_, i) => finding(`c${i}`, "confirmed", "high")) }), 80, 20), "\x1b[<65;50;10M").scroll > 0);

  // Custom budget entry with "$"
  const custom = type(start(), "/verify\r$0.35");
  assert.match(show(custom), /Custom budget to verify[^]*\$0\.35/);
  const started = send(custom, "\r");
  assert.equal(started.live?.kind, "verify");
  assert.equal(started.live?.limitUsd, 0.35);

  // /setting opens an OpenCode-style modal settings dialog; toggles reflect on the start screen
  let allowInternet = false;
  const withSettings = starting(
    { r1: report() },
    {
      settings: () => ({ ...DEFAULT_SETTINGS, allowInternet }),
      setSettings: (next) => ({ ...next, allowInternet: (allowInternet = next.allowInternet) }),
    },
  );
  const opened = type(withSettings, "/setting\r");
  const openedText = show(opened);
  assert.match(openedText, /Settings\s+esc[^]*\[Sandbox\][^]*▌ Allow internet access in sandbox VMs\s+‹ Disabled ›/);
  const toggled = send(opened, " ");
  assert.equal(allowInternet, true);
  assert.match(show(toggled), /▌ Allow internet access in sandbox VMs\s+‹ Enabled ›/);
  assert.doesNotMatch(show(toggled), /Enabled: prepare and runner VMs can connect/);
  const closed = send(toggled, KEY.esc);
  assert.equal(closed.configuring, undefined);
  assert.match(show(closed), /Sandbox internet: allowed \(\/setting\)/);
});

test("/settings は、どの画面でも /setting と同じに働き、一覧の行は増えない", () => {
  const typedPath: string[] = [];
  const extra: Partial<ResultsSource> = { resolveFolder: (text) => (typedPath.push(text), text), completeFolder: () => undefined };
  const screens: Array<[string, State]> = [
    ["開始画面", starting({ r1: report() }, extra)],
    ["開始画面の過去の調査の行", send(starting({ r1: report() }, extra), KEY.down)],
    ["結果", start()],
    ["調査中", scanning()],
    ["過去の調査の一覧", resize(createState(source({ r1: report() }), PLAIN), 140, 40)],
  ];
  const rows = (s: State) => show(s).match(/^.*Configure sandbox settings/gm)?.length ?? 0;
  for (const [where, s] of screens) {
    for (const input of ["/s", "/set", "/setting", "/settings"]) assert.equal(rows(type(s, input)), 1, `${where} ${input}`);
    for (const line of ["/settings", "/settings  ", "/setting", "/setting  "]) assert.ok(type(s, `${line}\r`).configuring, `${where} ${JSON.stringify(line)}`);
    // Same after bracketed paste or Tab completion
    assert.ok(send(s, "/settings", KEY.enter).configuring, where);
    const completed = send(type(s, "/settings"), KEY.tab);
    assert.equal(completed.input, "/setting", where);
    assert.ok(send(completed, KEY.enter).configuring, where);
  }
  assert.deepEqual(typedPath, []);
  // Strings with trailing path segments are still treated as folder paths
  const first = screens[0]![1];
  for (const path of ["/settings/app", "/settings/", "/settingsx", "/setting/app", "/srv/settings"]) {
    assert.equal(rows(type(first, path)), 0, path);
    assert.ok(type(first, `${path}\r`).choosing, path);
  }
  assert.deepEqual(typedPath, ["/settings/app", "/settings/", "/settingsx", "/setting/app", "/srv/settings"]);
});

// ───── Terminal cleanup ─────

const SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
class FakeIn extends EventEmitter {
  raw = false;
  paused = true;
  setRawMode(on: boolean) { this.raw = on; }
  resume() { this.paused = false; return this; }
  pause() { this.paused = true; return this; }
}
class FakeOut extends EventEmitter {
  columns: number | undefined = 100;
  rows: number | undefined = 30;
  text = "";
  writes = 0;
  write(text: string, done?: (error?: Error) => void) { this.text += text; this.writes++; done?.(); return true; }
}
/** Fake terminal that asynchronously reports write errors on every write once disconnected. */
class LostOut extends FakeOut {
  lost = false;
  failures = 0;
  override write(text: string, done?: (error?: Error) => void) {
    if (!this.lost) return super.write(text, done);
    const error = new Error("write EIO");
    setImmediate(() => {
      this.failures++;
      done?.(error);
      this.emit("error", error);
    });
    return true;
  }
}
function terminal() {
  const [stdin, stdout] = [new FakeIn(), new FakeOut()];
  const listeners = () => [...["data", "end", "error"].map((e) => stdin.listenerCount(e)), ...["resize", "error"].map((e) => stdout.listenerCount(e)), ...["exit", ...SIGNALS].map((e) => process.listenerCount(e))];
  const before = listeners();
  return {
    stdin, stdout, streams: { stdin, stdout, env: PLAIN } as unknown as UiStreams,
    keys: (...keys: string[]) => { for (const k of keys) stdin.emit("data", Buffer.from(k)); },
    restored() {
      assert.deepEqual(listeners(), before, "受け取る処理が残っている");
      assert.equal(stdin.raw, false);
      assert.equal(stdin.paused, true);
      for (const code of ["\x1b[?1049l", "\x1b[?25h", "\x1b[?2004l", "\x1b[?1000l", "\x1b[?1006l", "\x1b[?7h"]) assert.equal(stdout.text.split(code).length - 1 >= 1, true, JSON.stringify(code));
      assert.equal(stdout.text.split("\x1b[?1049l").length, 2);
    },
  };
}

test("終了すると端末を元に戻し、開いた調査の要約を残す", async () => {
  const t = terminal();
  const done = showResults(t.streams, source({ r1: report() }), { runId: "r1" });
  assert.equal(t.stdin.raw, true);
  assert.ok(t.stdout.text.startsWith("\x1b[?1049h"));
  t.keys("/quit", "\r");
  await done;
  t.restored();
  const rest = t.stdout.text.split("\x1b[?1049l")[1]!;
  assert.equal(rest, `日本語-app  INCOMPLETE  12m 05s  $0.50 / $1.00

Confirmed bugs: 2
  ● Crit  c5  title-c5
      src/a.ts:3-9
  ● Med   c4  title-c4
      src/a.ts:3-9
Unverified candidates: 2
Work units not done: 2 of 3
Report: /runs/r1/report.md
`);
});

test("何も開かずに終えたときは、要約を出さない", async () => {
  const t = terminal();
  const done = showResults(t.streams, source({ r1: report() }));
  t.keys("\x03\x03");
  await done;
  t.restored();
  assert.ok(t.stdout.text.endsWith("\x1b[?1049l"));
});

test("OSC 11 対応端末では起動時にウィンドウ背景を合わせ、終了時に戻す", async () => {
  for (const [env, want] of [[{ COLORTERM: "truecolor" }, "\x1b]11;#101110\x07"], [{}, "\x1b]11;#121212\x07"], [{ COLORTERM: "truecolor", TERM_PROGRAM: "Apple_Terminal" }, ""]] as const) {
    const t = terminal();
    t.streams.env = env;
    const done = runApp(t.streams, { draw: () => ({ lines: [] }), key: () => false });
    t.keys("q");
    await done;
    t.restored();
    assert.equal(t.stdout.text.includes("\x1b]11;"), Boolean(want));
    assert.equal(t.stdout.text.includes("\x1b]111\x07"), Boolean(want));
    if (want) assert.ok(t.stdout.text.includes(want));
  }
});

test("処理中の例外は、端末を元に戻してから伝える", async () => {
  for (const where of ["draw", "key"] as const) {
    const t = terminal();
    const app = { draw: () => ({ lines: [] }), key: () => true, [where]: () => { throw new Error("故障"); } };
    const done = runApp(t.streams, app);
    if (where === "key") t.keys("a");
    await assert.rejects(done, /故障/);
    t.restored();
  }
});

test("シグナル、プロセスの終了、入力の終わりでも端末を元に戻す", async () => {
  const app = { draw: () => ({ lines: [] }), key: () => true };
  for (const signal of SIGNALS) {
    const other = () => {};
    process.on(signal, other);
    const t = terminal();
    const done = runApp(t.streams, app);
    process.emit(signal, signal);
    await done;
    t.restored();
    process.off(signal, other);
  }
  const ended = terminal();
  const done = runApp(ended.streams, app);
  ended.stdin.emit("end");
  await done;
  ended.restored();
  const t = terminal();
  void runApp(t.streams, app);
  // process.emit("exit") would also trigger the test runner's own handlers, so invoke only the newly registered listener
  (process.listeners("exit").at(-1) as () => void)();
  t.restored();
});

test("端末が切れて書き込みに失敗すると終了し、その後の失敗ではプロセスを落とさない", async () => {
  const later = () => new Promise((resolve) => setTimeout(resolve, 20));
  const stdout = new LostOut();
  // Error listeners do not accumulate across repeated open/close cycles
  for (let i = 0; i < 3; i++) {
    const t = terminal();
    t.streams.stdout = stdout as unknown as UiStreams["stdout"];
    stdout.lost = false;
    stdout.failures = 0;
    const done = showResults(t.streams, source({ r1: report() }), { runId: "r1" });
    stdout.lost = true;
    // Ends on the render write failure; subsequent cleanup and summary writes also fail
    t.keys(KEY.down);
    await done;
    await later();
    assert.equal(stdout.failures, 3);
    assert.equal(t.stdin.raw, false);
    assert.equal(stdout.listenerCount("error"), 1);
  }
  // When the terminal stays healthy and closes normally, no error listener is left behind
  stdout.lost = false;
  const t = terminal();
  t.streams.stdout = stdout as unknown as UiStreams["stdout"];
  const done = runApp(t.streams, { draw: () => ({ lines: [] }), key: () => false });
  t.keys("q");
  await done;
  assert.equal(stdout.listenerCount("error"), 0);
});

test("同じ画面は描き直さず、大きさが変わると描き直す", async () => {
  const t = terminal();
  t.stdout.columns = t.stdout.rows = undefined;
  const done = showResults(t.streams, source({ r1: report() }), { runId: "r1" });
  assert.match(t.stdout.text, /\x1b\[24;1H/);
  assert.doesNotMatch(t.stdout.text, /\x1b\[25;1H/);
  const count = t.stdout.writes;
  t.keys(KEY.left);
  assert.equal(t.stdout.writes, count);
  t.stdout.columns = 120;
  t.stdout.rows = 40;
  t.stdout.emit("resize");
  assert.match(t.stdout.text, /\x1b\[40;1H/);
  // Handles multi-byte UTF-8 characters split across chunks
  const bytes = Buffer.from("境");
  t.stdin.emit("data", bytes.subarray(0, 1));
  t.stdin.emit("data", bytes.subarray(1));
  assert.match(t.stdout.text, /▌ 境/);
  t.keys("\x03", "\x03", "\x03");
  await done;
  t.restored();
});

test("Escは続きが来ないと分かってから効き、貼り付けた改行では送信しない", async (c) => {
  c.mock.timers.enable({ apis: ["setTimeout"] });
  const t = terminal();
  const done = showResults(t.streams, source({ r1: report() }), { runId: "r1" });
  t.keys("\x1b[200~/quit\r\n\x1b[201~");
  assert.equal(t.stdin.raw, true);
  assert.match(t.stdout.text, /▌ \/quit /);
  t.keys("\x1b");
  const before = t.stdout.writes;
  c.mock.timers.tick(100);
  assert.equal(t.stdout.writes, before + 1);
  assert.match(t.stdout.text.slice(t.stdout.text.lastIndexOf("\x1b[?2026h")), /Type \/ for commands/);
  t.keys("\x1b");
  t.keys("[A", "\x03", "\x03");
  await done;
  t.restored();
});

// ───── Starting and stopping verification ─────

/** Test-controlled verification job double. */
function fakeJob(before: ScanReport = report()) {
  const { promise, resolve, reject } = Promise.withResolvers<ScanReport>();
  const job = { started: [] as Array<[string, number]>, stops: 0, emit: (_: VerifyEvent) => {}, resolve, reject };
  const verify: ResultsSource["verify"] = (id, budgetUsd, onEvent): VerifyJob => {
    job.started.push([id, budgetUsd]);
    job.emit = onEvent;
    return { stop: () => void job.stops++, done: promise };
  };
  return { job, source: { ...source({ r1: before }), verify } };
}
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Reconstruct visible terminal screen by keeping the last update written to each row (diff rendering). */
function lastFrame(t: ReturnType<typeof terminal>): string {
  const rows: string[] = [];
  for (const [, n, text] of t.stdout.text.matchAll(/\x1b\[(\d+);1H([^]*?)(?=\x1b\[\d+;\d+H|\x1b\[\?|$)/g)) rows[Number(n)] = text!;
  return rows.join("\n");
}
const READY: VerifyEvent = { type: "ready", ids: ["c3", "c2"] };

test("検証を指定すると、開いてすぐに始め、終わると結果を出す", async () => {
  const t = terminal();
  const { job, source } = fakeJob();
  const done = showResults(t.streams, source, { runId: "r1", verify: { budgetUsd: 0.7 } });
  assert.deepEqual(job.started, [["r1", 0.7]]);
  assert.match(lastFrame(t), /\[Preparing\]/);
  assert.match(lastFrame(t), /\$0\.00 \/ \$0\.70 · 40% read · 0s/);
  job.emit(READY);
  job.emit({ type: "started", id: "c3" });
  await settled();
  assert.match(lastFrame(t), /\[Verifying 0\/2\]/);
  job.resolve(report({ findings: [finding("c3", "confirmed", "high"), finding("c2", "open", "low")] }));
  await settled();
  await settled();
  assert.match(lastFrame(t), /Verification finished: 1 confirmed, 0 ruled out, 0 [^]*undecided, 1 left/);
  // Ignore events emitted after completion and start fresh on the next /verify
  job.emit({ type: "started", id: "c2" });
  t.keys("/verify", "\r", "2");
  assert.equal(job.started.length, 2);
  t.keys("\x03", "\x03", "\x03");
  await done;
  t.restored();
  assert.equal(job.stops, 1);
  // Do not start verification on a run that cannot be loaded
  const none = terminal();
  const other = fakeJob();
  const closed = showResults(none.streams, { ...other.source, load: () => undefined }, { runId: "r1", verify: { budgetUsd: 1 } });
  none.keys("\x03", "\x03");
  await closed;
  assert.deepEqual(other.job.started, []);
});

test("狭い端末で Enter を押すと詳細モーダルが開き、Esc で閉じて続けて使える", async () => {
  const t = terminal();
  t.stdout.columns = 80;
  t.stdout.rows = 30;
  const done = showResults(t.streams, source({ r1: report() }), { runId: "r1" });
  t.keys(KEY.down, "\r");
  assert.match(lastFrame(t), /Details[^]*description-c5/);
  t.keys(KEY.esc);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.doesNotMatch(lastFrame(t), /description-c5/);
  t.keys("\x03", "\x03");
  await done;
  t.restored();
});

test("続けて届いた出来事は、1回にまとめて描く", async () => {
  const t = terminal();
  const { job, source } = fakeJob();
  const done = showResults(t.streams, source, { runId: "r1", verify: { budgetUsd: 1 } });
  const count = t.stdout.writes;
  for (let i = 0; i < 500; i++) job.emit({ type: "note", message: `n${i}` });
  assert.equal(t.stdout.writes, count);
  await settled();
  assert.equal(t.stdout.writes, count + 1);
  assert.match(lastFrame(t), /n499/);
  // Do not re-render on events that leave visible output unchanged
  job.emit({ type: "note", message: "n498" });
  job.emit({ type: "note", message: "n499" });
  await settled();
  const same = t.stdout.writes;
  job.emit({ type: "cost", spentUsd: 0 });
  await settled();
  assert.equal(t.stdout.writes, same);
  t.keys("\x03", "\x03", "\x03");
  await done;
  t.restored();
});

test("Ctrl+C2回では止まるのを待ち、最新の結果を残して終える", async () => {
  const t = terminal();
  const { job, source } = fakeJob();
  let over = false;
  const done = showResults(t.streams, source, { runId: "r1", verify: { budgetUsd: 1 } }).then(() => { over = true; });
  job.emit(READY);
  t.keys("\x03", "\x03");
  assert.equal(job.stops, 1);
  assert.match(lastFrame(t), /Stopping…/);
  await settled();
  assert.equal(over, false);
  job.resolve(report({ findings: [finding("c3", "confirmed", "high"), finding("c2", "open", "low")] }));
  await done;
  t.restored();
  assert.equal(job.stops, 1);
  assert.match(t.stdout.text.split("\x1b[?1049l")[1]!, /Confirmed bugs: 1\n[^]*Unverified candidates: 1/);
});

test("待たずに終えても、届いていた結果を要約に含め、後の失敗は無視する", async () => {
  const t = terminal();
  const { job, source } = fakeJob();
  const done = showResults(t.streams, source, { runId: "r1", verify: { budgetUsd: 1 } });
  job.emit(READY);
  job.emit({ type: "started", id: "c2" });
  job.emit(ended(finding("c3", "confirmed", "high")));
  job.emit({ type: "cost", spentUsd: 0.04 });
  t.keys("\x03", "\x03", "\x03");
  await done;
  t.restored();
  const size = t.stdout.text.length;
  assert.match(t.stdout.text.split("\x1b[?1049l")[1]!, /Confirmed bugs: 3\n[^]*Unverified candidates: 1\n[^]*Later verification: \$0\.04/);
  job.emit({ type: "note", message: "late" });
  job.reject(new Error("late"));
  await settled();
  assert.equal(t.stdout.text.length, size);
});

test("検証を始められない理由と、途中の失敗を画面に出し、続けて使える", async () => {
  const t = terminal();
  const { job, source: ok } = fakeJob();
  let refuse = true;
  const done = showResults(t.streams, { ...ok, verify: (...args) => { if (refuse) throw new Error("no API key"); return ok.verify(...args); } }, { runId: "r1", verify: { budgetUsd: 1 } });
  await settled();
  assert.match(lastFrame(t), /The verification could not start[^]*no API key/);
  refuse = false;
  t.keys("/verify", "\r", "\r");
  job.emit(READY);
  job.reject(new Error("the VM is gone"));
  await settled();
  await settled();
  assert.match(lastFrame(t), /The verification failed[^]*the VM is gone/);
  t.keys("/quit", "\r");
  await done;
  t.restored();
  assert.equal(job.stops, 0);
});

test("報告を画面にできないときは、端末を戻してから例外を伝える", async () => {
  const t = terminal();
  const { job, source } = fakeJob();
  const done = showResults(t.streams, source, { runId: "r1", verify: { budgetUsd: 1 } });
  job.resolve({} as ScanReport);
  await assert.rejects(done, TypeError);
  t.restored();
});

test("動きのコマは、変わった行だけを書く", async (c) => {
  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  for (const color of [true, false]) {
    const t = terminal();
    if (color) t.streams.env = { ...PLAIN, NO_COLOR: undefined, COLORTERM: "truecolor" };
    const { job, source } = fakeScan();
    const done = showResults(t.streams, source, SCAN);
    job.emit({ type: "ready" });
    job.emit(joined("a1", "chief"));
    job.emit(doing("a1", "Thinking"));
    await settled();
    const before = t.stdout.text.length;
    const writes = t.stdout.writes;
    for (let i = 0; i < 6; i++) {
      c.mock.timers.tick(120);
      await settled();
    }
    const rows = [...t.stdout.text.slice(before).matchAll(/\x1b\[(\d+);1H/g)].map((m) => Number(m[1]));
    if (color) {
      assert.equal(t.stdout.writes, writes + 6);
      // Only the header status badge (row 2) and chief's row changed
      assert.equal(new Set(rows).size, 2, String(rows));
      assert.ok(rows.includes(2));
    } else assert.equal(t.stdout.writes, writes);
    // On key input, redraw the full screen to recover from any external terminal corruption
    const typed = t.stdout.text.length;
    t.keys("x");
    assert.equal([...t.stdout.text.slice(typed).matchAll(/\x1b\[\d+;1H/g)].length, t.stdout.rows);
    t.stdin.emit("end");
    await done;
    const closed = t.stdout.writes;
    c.mock.timers.tick(2000);
    await settled();
    assert.equal(t.stdout.writes, closed);
  }
});

test("1秒ごとの描き直しは検証中だけ動き、どの終わり方でも残らない", async (c) => {
  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const t = terminal();
  const { job, source } = fakeJob();
  const done = showResults(t.streams, source, { runId: "r1" });
  const idle = t.stdout.writes;
  c.mock.timers.tick(5000);
  await settled();
  assert.equal(t.stdout.writes, idle);
  t.keys("/verify", "\r", "1");
  c.mock.timers.tick(3000);
  await settled();
  assert.match(lastFrame(t), /\[Preparing\]/);
  assert.match(lastFrame(t), /· 3s/);
  job.resolve(report());
  await settled();
  await settled();
  const quiet = t.stdout.writes;
  c.mock.timers.tick(5000);
  await settled();
  assert.equal(t.stdout.writes, quiet);
  t.keys("\x03", "\x03");
  await done;
  t.restored();
  // Also stop verification and timers on stdin end or termination signals
  for (const close of [(x: ReturnType<typeof terminal>) => x.stdin.emit("end"), (_: ReturnType<typeof terminal>) => process.emit("SIGTERM", "SIGTERM")]) {
    const other = () => {};
    process.on("SIGTERM", other);
    const x = terminal();
    const y = fakeJob();
    const finished = showResults(x.streams, y.source, { runId: "r1", verify: { budgetUsd: 1 } });
    close(x);
    await finished;
    x.restored();
    process.off("SIGTERM", other);
    assert.equal(y.job.stops, 1);
    const size = x.stdout.text.length;
    c.mock.timers.tick(5000);
    await settled();
    assert.equal(x.stdout.text.length, size);
  }
});

/** Test-controlled scan job double; `snapshot()` returns `shot` and counts invocations. */
function fakeScan(after: ScanReport = report()) {
  const { promise, resolve, reject } = Promise.withResolvers<ScanReport>();
  const job = { started: [] as Array<[string, number]>, stops: 0, pauses: 0, resumed: [] as number[], finishes: 0, taken: 0, shot: unplanned() as ScanReport | undefined, emit: (_: ScanEvent) => {}, resolve: () => resolve(after), reject };
  const reports: Record<string, ScanReport | undefined> = { r1: undefined };
  void promise.then((r) => { reports.r1 = r; }, () => {});
  const scan: ResultsSource["scan"] = (target, budgetUsd, onEvent): ScanJob => {
    job.started.push([target, budgetUsd]);
    job.emit = onEvent;
    return { runId: "r1", stop: () => void job.stops++, pause: () => void job.pauses++, resume: (usd) => void job.resumed.push(usd), finish: () => void job.finishes++, snapshot: () => (job.taken++, job.shot), done: promise };
  };
  const verify = fakeJob(after);
  return { job, verify: verify.job, source: { ...source(reports), scan, verify: verify.source.verify } };
}
const SCAN = { scan: { target: "/tmp/日本語-app", budgetUsd: 1 } };

test("調査を始め、途中経過を見せ、終わった後に同じ画面から検証できる", async (c) => {
  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const t = terminal();
  const { job, verify, source } = fakeScan();
  const done = showResults(t.streams, source, SCAN);
  assert.deepEqual(job.started, [["/tmp/日本語-app", 1]]);
  assert.match(lastFrame(t), /\[Preparing\]/);
  assert.match(lastFrame(t), /\$0\.00 \/ \$1\.00 · 0s/);
  job.emit({ type: "note", message: "Opening" });
  await settled();
  assert.equal(job.taken, 0);
  job.emit({ type: "ready" });
  job.emit(joined("a1", "chief"));
  await settled();
  assert.match(lastFrame(t), /Planning the work/);
  assert.equal(job.taken, 1);
  // Coalesce bursty `changed` events: fetch snapshot at most once per draw and respect the throttle interval
  job.shot = partial();
  for (let i = 0; i < 100; i++) job.emit({ type: "changed" });
  await settled();
  job.emit({ type: "changed" });
  t.keys(KEY.down);
  await settled();
  assert.equal(job.taken, 1);
  assert.match(lastFrame(t), /Planning the work/);
  // Even if events go quiet, the 1s tick picks up the latest snapshot
  c.mock.timers.tick(1000);
  await settled();
  assert.equal(job.taken, 2);
  assert.match(lastFrame(t), /\[Scanning 1\/3\]/);
  assert.match(lastFrame(t), /· 1s/);
  // Skip snapshot() when nothing has changed
  c.mock.timers.tick(3000);
  job.emit(doing("a1", "Waiting"));
  await settled();
  assert.equal(job.taken, 2);
  job.resolve();
  await settled();
  await settled();
  assert.match(lastFrame(t), /Scan finished: 2 confirmed, 2 unverified/);
  t.keys("/verify", "\r", "2");
  assert.deepEqual(verify.started, [["r1", 0.5]]);
  verify.emit(READY);
  verify.emit({ type: "started", id: "c3" });
  await settled();
  assert.match(lastFrame(t), /\[Verifying 0\/2\]/);
  verify.resolve(report());
  await settled();
  await settled();
  const quiet = t.stdout.writes;
  c.mock.timers.tick(5000);
  await settled();
  assert.equal(t.stdout.writes, quiet);
  t.keys("\x03", "\x03");
  await done;
  t.restored();
  assert.deepEqual([job.stops, verify.stops], [0, 0]);
});

test("調査中のCtrl+C2回では報告を待ち、3回目では最後の途中経過を残して閉じる", async () => {
  const t = terminal();
  const { job, source } = fakeScan();
  let over = false;
  const done = showResults(t.streams, source, SCAN).then(() => { over = true; });
  job.emit({ type: "ready" });
  t.keys("\x03", "\x03");
  await settled();
  assert.deepEqual([job.stops, over], [1, false]);
  assert.match(lastFrame(t), /Stopping…/);
  job.resolve();
  await done;
  t.restored();
  assert.match(t.stdout.text.split("\x1b[?1049l")[1]!, /Confirmed bugs: 2\n[^]*Report: \/runs\/r1\/report\.md\n$/);

  const u = terminal();
  const other = fakeScan();
  const closed = showResults(u.streams, other.source, SCAN);
  other.job.emit({ type: "ready" });
  await settled();
  // Flush the latest snapshot on exit even before the throttle interval elapses
  other.job.shot = partial();
  other.job.emit({ type: "changed" });
  other.job.emit({ type: "cost", spentUsd: 0.2 });
  u.keys("\x03", "\x03", "\x03");
  await closed;
  u.restored();
  const rest = u.stdout.text.split("\x1b[?1049l")[1]!;
  assert.match(rest, /INCOMPLETE  \d+s  \$0\.20 \/ \$1\.00\n[^]*Confirmed bugs: 2\n[^]*closed before its report was saved\.\n$/);
  other.job.reject(new Error("late"));
  await settled();
  assert.ok(u.stdout.text.endsWith(rest));
});

test("調査を始められない理由は、画面と、閉じた後の両方に出す", async () => {
  for (const how of ["throw", "reject", "leave"] as const) {
    const t = terminal();
    const { job, source } = fakeScan();
    const done = showResults(t.streams, how === "throw" ? { ...source, scan: () => { throw new Error("no API key"); } } : source, SCAN);
    if (how === "leave") t.keys("\x03", "\x03");
    job.reject(new Error("no API key"));
    await settled();
    await settled();
    if (how !== "leave") {
      assert.match(lastFrame(t), /The scan could not start[^]*no API key[^]*Past runs/);
      t.keys("\x03", "\x03");
    }
    await done;
    t.restored();
    assert.match(t.stdout.text.split("\x1b[?1049l")[1]!, /^The scan could not start: no API key\n$/);
  }
});

test("待つ時間は経過に数えず、頼みは1度だけ伝え、終わると検証まで続ける", async (c) => {
  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const paused: ScanEvent = { type: "paused", units: 2, candidates: 2 };
  for (const how of ["ok", "reject", "throw"] as const) {
    const t = terminal();
    const { job, verify, source } = fakeScan();
    const done = showResults(t.streams, how === "throw" ? { ...source, verify: () => { throw new Error("no API key"); } } : source, SCAN);
    job.shot = partial();
    job.emit({ type: "ready" });
    c.mock.timers.tick(5000);
    job.emit(paused);
    await settled();
    assert.match(lastFrame(t), /\[Paused\]/);
    assert.match(lastFrame(t), /· 5s/);
    const quiet = t.stdout.writes;
    c.mock.timers.tick(60_000);
    await settled();
    assert.equal(t.stdout.writes, quiet);
    t.keys("\r");
    assert.deepEqual(job.resumed, [0.5]);
    assert.match(lastFrame(t), /\[Scanning 1\/3\]/);
    assert.match(lastFrame(t), /\$0\.00 \/ \$1\.50 · 40% read · 5s/);
    job.emit({ type: "resumed", limitUsd: 1.5 });
    c.mock.timers.tick(2000);
    await settled();
    assert.match(lastFrame(t), /\[Scanning 1\/3\]/);
    assert.match(lastFrame(t), /· 7s/);
    job.emit(paused);
    await settled();
    t.keys(KEY.down);
    t.keys("\r");
    assert.deepEqual([job.resumed, job.finishes, job.stops], [[0.5], 1, 0]);
    assert.deepEqual(verify.started, []);
    if (how === "reject") job.reject(new Error("gone"));
    else job.resolve();
    await settled();
    await settled();
    assert.deepEqual(verify.started, how === "ok" ? [["r1", 0.5]] : []);
    if (how === "ok") {
      assert.match(lastFrame(t), /\[Preparing\]/);
      assert.match(lastFrame(t), /\$0\.00 \/ \$0\.50 · 40% read · 0s/);
    } else assert.match(lastFrame(t), { reject: /The scan failed[^]*gone/, throw: /The verification could not start[^]*no API key/ }[how]);
    if (how === "ok") verify.resolve(report());
    await settled();
    await settled();
    t.keys("\x03", "\x03");
    await done;
    t.restored();
  }
});

test("/stop の間は経過を数えず、停止と再開を1度ずつ伝える", async (c) => {
  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const t = terminal();
  const { job, source } = fakeScan();
  const done = showResults(t.streams, source, SCAN);
  job.shot = partial();
  job.emit({ type: "ready" });
  c.mock.timers.tick(5000);
  t.keys("/stop", "\r");
  assert.equal(job.pauses, 1);
  job.emit({ type: "held" });
  await settled();
  c.mock.timers.tick(60_000);
  await settled();
  assert.match(lastFrame(t), /\[Paused\]/);
  assert.match(lastFrame(t), /· 5s/);
  assert.match(lastFrame(t), /Nothing is spent/);
  t.keys("\r");
  assert.deepEqual(job.resumed, [0]);
  c.mock.timers.tick(2000);
  await settled();
  assert.match(lastFrame(t), /\[Scanning 1\/3\]/);
  assert.match(lastFrame(t), /· 7s/);
  t.keys("/stop", "\r");
  t.keys(KEY.down);
  t.keys("\r");
  assert.deepEqual([job.pauses, job.resumed.length, job.stops], [2, 1, 1]);
  job.resolve();
  await settled();
  await settled();
  assert.match(lastFrame(t), /Scan stopped: 2 confirmed/);
  t.keys("\x03", "\x03");
  await done;
  t.restored();
});

test("開始画面から続けて2回調べられ、始められなければ理由を出して開始画面に戻る", async () => {
  const t = terminal();
  const started: string[] = [];
  const agreed: string[] = [];
  const jobs: Array<ReturnType<typeof fakeScan>["job"]> = [];
  let refuse = true;
  const base = fakeScan().source;
  const src: ResultsSource = {
    ...base,
    consent: () => (agreed.length ? undefined : CONSENT),
    agree: (host) => void agreed.push(host),
    scan: (target, usd, onEvent, mode) => {
      if (refuse) throw new Error("no API key");
      const { job, source } = fakeScan();
      jobs.push(job);
      started.push(`${target} ${usd} ${mode ?? ""}`.trim());
      return source.scan(target, usd, onEvent, mode);
    },
  };
  const done = showResults(t.streams, src, { start: true });
  assert.match(lastFrame(t), /Scan this folder/);
  t.keys("\r", "\r", "\r", "\r", "\r");
  assert.deepEqual(agreed, []);
  t.keys("\r", "\r", "\r", "\r", KEY.up, "\r");
  await settled();
  assert.deepEqual(agreed, ["api.example.com"]);
  assert.match(lastFrame(t), /The scan could not start[^]*no API key/);
  refuse = false;
  for (const [i, [path, depthKey, depthName]] of ([["/t/one", "1", "quick"], ["/t/two", "3", "deep"]] as const).entries()) {
    t.keys(`\x1b[200~${path}\x1b[201~`, "\r", depthKey, "\r", "1");
    assert.equal(started[i], `${path} 1 ${depthName}`);
    jobs[i]!.emit({ type: "ready" });
    await settled();
    jobs[i]!.resolve();
    await settled();
    await settled();
    assert.match(lastFrame(t), /Scan finished/);
    t.keys("/new", "\r");
    assert.match(lastFrame(t), /Scan this folder/);
  }
  t.keys("\x03", "\x03");
  await done;
  t.restored();
  assert.doesNotMatch(t.stdout.text.split("\x1b[?1049l")[1]!, /could not start/);
});

test("/setting で説明行を押しても項目は切り替わらず、モーダル外クリックで閉じ、どの大きさでも崩れない", () => {
  let saved: UserSettings = { ...DEFAULT_SETTINGS };
  const settingsSource = { settings: () => saved, setSettings: (next: UserSettings) => (saved = next) };
  let at = type(starting({ r1: report() }, settingsSource), "/setting\r");
  assert.match(show(at), /Settings\s+esc[^]*▌ Allow internet access in sandbox VMs\s+‹ Disabled ›/);
  // Clicking description rows or headers inside the modal neither toggles items nor closes it
  const rows = show(at).split("\n");
  const centerCol = Math.floor(at.w / 2);
  for (const [y, line] of rows.entries()) {
      if (line.includes("│") && !/Allow internet|Animations|Mouse|Scroll speed|Shortcut hints|Scan mode|Worker effort|esc/.test(line)) {
      at = send(at, `\x1b[<0;${centerCol};${y + 1}M`);
      assert.ok(at.configuring, `row ${y} should not close modal`);
    }
  }
  assert.deepEqual(saved, DEFAULT_SETTINGS);
  // Clicking an option row toggles it; clicking outside the modal closes it
  const toggleRow = rows.findIndex((l) => l.includes("Allow internet"));
  at = send(at, `\x1b[<0;${centerCol};${toggleRow + 1}M`);
  assert.equal(saved.allowInternet, true);
  at = send(at, `\x1b[<0;1;1M`);
  assert.equal(at.configuring, undefined);

  // Four UI options mirrored from OpenCode (Animations / Mouse / Scroll speed / Shortcut hints)
  let cfg: UserSettings = { ...DEFAULT_SETTINGS };
  const cfgSource = { settings: () => cfg, setSettings: (next: UserSettings) => (cfg = next) };
  const coloredHome = resize(openStart(createState({ ...source({ r1: report() }), ...cfgSource }, { COLORTERM: "truecolor", HOME: "/home/me" })), 120, 36);
  assert.equal(isMoving(coloredHome), true);
  let m = type(coloredHome, "/setting\r");
  // Animations: on -> off
  m = send(m, KEY.down, KEY.right);
  assert.equal(cfg.animations, false);
  assert.equal(isMoving(send(m, KEY.esc)), false);
  // Mouse: on -> off
  m = send(m, KEY.down, KEY.left);
  assert.equal(cfg.mouse, false);
  assert.equal(m.mouseCapture, false);
  // Scroll speed: 3 -> 4 -> 3
  m = send(m, KEY.down, KEY.right);
  assert.equal(cfg.scrollSpeed, 4);
  m = send(m, KEY.left);
  assert.equal(cfg.scrollSpeed, 3);
  // Shortcut hints: on -> off (hides start-screen hints while keeping the double Ctrl+C quit prompt)
  m = send(m, KEY.down, KEY.right);
  assert.equal(cfg.shortcutHints, false);
  // Scan mode: standard -> deep -> quick (wraps on Enter) -> standard
  m = send(m, KEY.down);
  assert.equal(cfg.scanMode, "standard");
  m = send(m, KEY.right);
  assert.equal(cfg.scanMode, "deep");
  m = send(m, KEY.enter);
  assert.equal(cfg.scanMode, "quick");
  m = send(m, KEY.right);
  assert.equal(cfg.scanMode, "standard");
  m = send(m, KEY.esc);
  assert.doesNotMatch(show(m), /\/ commands/);
  assert.match(show(send(m, KEY.cancel)), /again to quit/);
  // Scroll speed controls wheel step size
  cfg = { ...DEFAULT_SETTINGS, scrollSpeed: 6 };
  const many = report({ findings: Array.from({ length: 40 }, (_, i) => finding(`c${i}`, "confirmed", "high")) });
  const scrolled = send(resize(createState({ ...source({ r1: many }), ...cfgSource }, PLAIN, "r1"), 80, 24), "\x1b[<65;5;10M");
  assert.equal(scrolled.scroll, 6);

  for (const [w, h] of SIZES) {
    const states = [start(report(), w, h), running(report(), w, h), scanning(partial(), w, h), pausing(2, 2, partial(), w, h), starting({ r1: report() }, settingsSource, w, h)];
    for (const s of states) for (const keys of [[], ["/"], ["?"], [KEY.down], [KEY.down, "\r"], [..."/runs\r"], [..."/setting\r"], [..."/verify\r"]]) show(send(s, ...keys));
    assert.match(show(start(report(), w, h)), /Findings 4/);
    assert.match(show(type(start(report(), w, h), "/filter Ruled\r")), /title-c1/);
  }
  assert.match(summary(start())[0]!, /INCOMPLETE/);
});

test("グループ切替、トリアージ、コピー形式、マウス切替が動作する", () => {
  const triaged: Array<[string, string, string | undefined]> = [];
  const baseReport = report({ overview: "Trust boundary: external HTTP -> parser." });
  let current = baseReport;
  const s0 = resize(
    createState(
      {
        ...source({ r1: baseReport }),
        load: () => current,
        triage: (_runId, fid, status, note) => {
          triaged.push([fid, status, note]);
          current = {
            ...current,
            findings: current.findings.map((f) => (f.candidate.id === fid ? { ...f, triage: { status, updatedAt: "2026-12-29T10:00:00Z", ...(note ? { note } : {}) } } : f)),
          };
          return current;
        },
      },
      PLAIN,
      "r1",
    ),
    140,
    36,
  );

  let s = send(s0, KEY.down);

  // 2) /triage saves status and updates the list immediately
  s = type(s, "/triage accepted fix before release\r");
  assert.deepEqual(triaged, [["c5", "accepted", "fix before release"]]);
  assert.match(show(s), /\[acc\] title-c5[^]*Triage updated: c5/);

  // 3) /copy modes (path / repro / md / all)
  assert.equal(type(s, "/copy path\r").pendingCopy, "src/a.ts:3-9");
  assert.equal(type(s, "/copy repro\r").pendingCopy, "throw 1");
  assert.match(type(s, "/copy md\r").pendingCopy ?? "", /^### \[CRITICAL\] title-c5/);

  // 4) /group and `g` toggle between file / unit / status grouping
  const byFile = send(send(s, KEY.esc), "g");
  assert.equal(byFile.groupBy, "file");
  assert.match(show(byFile), /Group by: file[^]*\[src\/a\.ts 4\]/);

  // 5) Structured filter (severity:high status:open)
  const filt = type(s0, "/filter severity:high status:open\r");
  assert.match(show(filt), /Filter: severity:high status:open/);
  assert.match(show(filt), /\(1\/5\)/);
  assert.match(show(filt), /title-c3/);

  // 6) Single-candidate verification (/verify this)
  const single = type(send(filt, KEY.esc, KEY.esc, KEY.down, KEY.down, KEY.down), "/verify this\r");
  assert.deepEqual(single.choosing?.plan, { kind: "verify", ids: ["c3"], targeted: true });

  // 7) /mouse toggles mouse capture
  const mouseOff = type(s0, "/mouse\r");
  assert.equal(mouseOff.mouseCapture, false);
  assert.equal(render(mouseOff).mouse, false);
  assert.match(show(mouseOff), /mouse:off/);
});

test("操作性改善: 予算自由入力のカーソルと貼付、ページ送り、グループ選択保持、固定フィルタバー、引数Tab補完、/runs内コマンド", () => {
  // 1) Help key column keeps spacing (pgup / pgdn does not collide with description)
  assert.match(show(send(start(), "?")), /pgup \/ pgdn  Move by a page/);

  // 2) Custom budget input positions the hardware cursor, supports paste and Ctrl+U
  const askCustom = send(type(start(), "/verify\r$"), "$2.50");
  assert.equal(askCustom.choosing?.custom, "2.50");
  assert.ok(render(askCustom).cursor, "ask custom budget should show cursor");
  assert.equal(send(askCustom, KEY.ctrlU).choosing?.custom, "");
  const pauseCustom = send(pausing(), "$", "1.75");
  assert.equal(pauseCustom.live?.kind === "scan" && pauseCustom.live.paused?.custom, "1.75");
  assert.ok(render(pauseCustom).cursor, "pause custom budget should show cursor");

  // 3) Long details scroll via Ctrl+D and wheel over the right panel, resetting when switching findings; list uses PageDown / Home
  const longFindings = Array.from({ length: 40 }, (_, i) => finding(`c${i}`, "confirmed", "high", { code: Array.from({ length: 30 }, (_, k) => `line-${k}`).join("\n") }));
  const sLong = start(report({ findings: longFindings }), 140, 30);
  const detailScrolled = send(sLong, KEY.down, KEY.ctrlD);
  assert.ok(detailScrolled.detail.at > 0);
  const wheelScrolled = send(send(sLong, KEY.down), "\x1b[<65;120;10M");
  assert.ok(wheelScrolled.detail.at > 0);
  assert.equal(send(detailScrolled, KEY.down).detail.at, 0);
  const paged = send(sLong, KEY.down, KEY.pageDown);
  assert.deepEqual(paged.selected, { kind: "finding", index: 10 });
  const returned = send(paged, KEY.home);
  assert.deepEqual(returned.selected, { kind: "finding", index: 0 });
  assert.match(show(returned), /▌ ● High +title-c0/);

  // 4) Pressing g (/group) keeps the currently selected finding selected
  const multi = start(report({
    findings: [
      finding("c1", "confirmed", "high", { candidate: { file: "src/b.ts" } }),
      finding("c2", "open", "low", { candidate: { file: "src/a.ts" } }),
      finding("c3", "confirmed", "medium", { candidate: { file: "src/a.ts" } }),
    ],
  }), 140, 35);
  const pickedC3 = send(multi, KEY.down, KEY.down); // c3 (confirmed, med)
  const grouped = send(pickedC3, "g");
  assert.equal(grouped.groupBy, "file");
  assert.equal(grouped.selected?.kind, "finding");
  assert.match(show(grouped), /▌ ● Med +title-c3/);

  // 5) Filter/group bar stays pinned at the top while scrolling
  const manyFindings = Array.from({ length: 40 }, (_, i) => finding(`c${i}`, "confirmed", "high"));
  const sMany = type(start(report({ findings: manyFindings }), 140, 24), "/filter high\r");
  const deep = send(sMany, KEY.pageDown, KEY.pageDown);
  assert.match(show(deep), /Filter: high \(40\/40\)/);

  // 6) Tab completion and argument hints for slash commands
  const sRun = send(start(), KEY.down);
  const triageTyped = type(sRun, "/triage ");
  assert.match(show(triageTyped), /Triage: open \| accepted \| dismissed \| fixed/);
  assert.equal(send(triageTyped, KEY.tab).input, "/triage open");
  assert.equal(send(triageTyped, KEY.tab, KEY.tab).input, "/triage accepted");
  assert.equal(send(type(sRun, "/copy "), KEY.tab, KEY.tab).input, "/copy repro");
  assert.equal(send(type(sRun, "/group "), KEY.tab, KEY.tab).input, "/group file");
  assert.equal(send(type(sRun, "/filter "), KEY.tab).input, "/filter status:");
  assert.equal(send(type(sRun, "/filter status:"), KEY.tab).input, "/filter status:confirmed");
  assert.equal(send(type(sRun, "/verify "), KEY.tab).input, "/verify this");

  // 7) Lists matching directories when multiple folders match on the start screen
  const homeState = starting({ r1: report() }, { completeFolder: () => undefined, completeFolderMatches: () => ["humaneval", "oss", "samples"] });
  const hinted = send(type(homeState, "evals/"), KEY.tab);
  assert.match(show(hinted), /Folders: humaneval\/  oss\/  samples\//);

  // 8) Typing / on /runs keeps you on /runs for in-place commands and Esc clears it
  const onRuns = type(start(), "/runs\r");
  const slashInRuns = send(onRuns, "/");
  assert.equal(slashInRuns.picking, true);
  assert.equal(slashInRuns.starting, false);
  const slashText = show(slashInRuns);
  assert.match(slashText, /Past runs[^]*\/setting/);
  assert.doesNotMatch(slashText, /\/filter|\/triage/);
  assert.equal(send(slashInRuns, KEY.esc).picking, true);
  assert.equal(send(slashInRuns, KEY.esc).input, "");

  // 9) Word movement (Alt/Ctrl+←→) in input and Home / End list jumping when input is empty
  let ed = type(start(), "foo/bar baz");
  ed = send(ed, KEY.wordLeft);
  assert.equal(ed.cursor, 8);
  ed = send(ed, KEY.wordLeft);
  assert.equal(ed.cursor, 4);
  ed = send(ed, KEY.wordRight);
  assert.equal(ed.cursor, 7);
  const atEnd = send(start(), KEY.end);
  assert.deepEqual(atEnd.selected, { kind: "finding", index: 3 });
  assert.deepEqual(send(atEnd, KEY.home).selected, { kind: "finding", index: 0 });
});

test("開始画面のロゴのグラデーションは色があるときだけ動き、ロゴの7行だけが変わる", async (c) => {
  const plain = (l: string) => l.replace(SGR, "");
  for (const env of [{ COLORTERM: "truecolor" }, {}]) {
    const s = resize(openStart(createState(source({ r1: report() }), env)), 120, 36);
    assert.equal(isMoving(s), true);
    const frames = Array.from({ length: 49 }, (_, n) => render(elapse(s, 0, n)).lines);
    // Only colors of the 7 logo rows animate smoothly; characters and positions stay fixed
    for (const f of frames) assert.deepEqual(f.map(plain), frames[0]!.map(plain));
    const moved = frames[0]!.flatMap((l, i) => (frames.some((f) => f[i] !== l) ? [plain(l)] : []));
    assert.equal(moved.length, 7);
    assert.ok(moved.every((l) => /[\u2801-\u28ff]/.test(l)));
    // Loops seamlessly back to frame 0 after 48 frames
    assert.deepEqual(frames[0], frames[48]);
    // Do not animate when the logo is hidden
    assert.equal(isMoving(resize(s, 80, 20)), false);
    assert.equal(isMoving(send(resize(s, 80, 24), "\r")), false);
    assert.equal(isMoving(send(s, ..."/setting\r")), false);
    assert.equal(isMoving(send(s, ..."/runs\r")), false);
  }
  const still = starting({ r1: report() });
  assert.equal(isMoving(still), false);
  assert.deepEqual(render(elapse(still, 0, 5)), render(elapse(still, 0, 0)));

  c.mock.timers.enable({ apis: ["setInterval", "Date"] });
  for (const color of [true, false]) {
    const t = terminal();
    t.stdout.columns = 120;
    t.stdout.rows = 36;
    if (color) t.streams.env = { ...PLAIN, NO_COLOR: undefined, COLORTERM: "truecolor" };
    const done = showResults(t.streams, source({ r1: report() }), { start: true });
    await settled();
    const before = t.stdout.text.length;
    const writes = t.stdout.writes;
    for (let i = 0; i < 6; i++) {
      c.mock.timers.tick(120);
      await settled();
    }
    const rows = [...t.stdout.text.slice(before).matchAll(/\x1b\[(\d+);1H/g)].map((m) => Number(m[1]));
    if (color) {
      assert.equal(t.stdout.writes, writes + 6);
      assert.equal(new Set(rows).size, 7, String(rows));
      // Stops on /runs and resumes when returning via /new
      t.keys("/runs", "\r");
      await settled();
      const onRuns = t.stdout.writes;
      c.mock.timers.tick(600);
      await settled();
      assert.equal(t.stdout.writes, onRuns);
      t.keys("/new", "\r");
      await settled();
      const back = t.stdout.writes;
      c.mock.timers.tick(240);
      await settled();
      assert.ok(t.stdout.writes > back);
    } else assert.equal(t.stdout.writes, writes);
    t.stdin.emit("end");
    await done;
    const closed = t.stdout.writes;
    c.mock.timers.tick(2000);
    await settled();
    assert.equal(t.stdout.writes, closed);
  }
});


test("ヘッダー・本文・見出し・候補・入力欄の文字の左端が揃う", () => {
  for (const [w, h] of [[140, 40], [80, 40]] as const) {
    const state = resize(createState(source({ r1: report() }), { COLORTERM: "truecolor" }, "r1"), w, h);
    const lines = show(state).split("\n");
    const colOf = (needle: string) => {
      const line = lines.find((l) => l.includes(needle));
      assert.ok(line, `${w}x${h}: missing ${needle}`);
      return width(line.slice(0, line.indexOf(needle)));
    };
    const bodyCol = colOf("日本語-app");
    for (const needle of ["Stopped early.", "/verify  Check 2 candidates", "Findings 4", "● Crit  title-c5", "Type / for commands"]) {
      assert.equal(colOf(needle), bodyCol, `${w}x${h}: ${needle}`);
    }
  }
});
