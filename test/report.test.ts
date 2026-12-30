import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Candidate, Finding, ScanReport, Verdict } from "../src/contracts.ts";
import { renderJson, renderMarkdown, renderSarif } from "../src/report/index.ts";
import { findingAnchor, HTML_POLICY, renderHtml, unitAnchor } from "../src/report/html.ts";
import { clean, oneLine } from "../src/report/text.ts";

const HOSTILE =
  '![x](http://evil.example/p.png) [c](javascript:alert(1)) <img src=x onerror=a> www.evil.example a@evil.example | \x1b[31mred\x1b]8;;http://evil.example\x07 \u202e\x00 ```';

const candidate = (title: string, severity: Candidate["severity"] = "high"): Candidate => ({
  id: title,
  unitId: "u",
  title,
  severity,
  category: "logic",
  file: "src/a.ts",
  startLine: 3,
  endLine: 4,
  description: "説明",
});

function finding(title: string, status: Verdict["status"], severity?: Candidate["severity"], stderr = "boom"): Finding {
  return {
    candidate: candidate(title, severity),
    evidence: { basis: "仕様", explanation: "解説", repro: { language: "javascript", code: "throw 1", control: "console.log('control-ok')", expectedOutput: "x" } },
    verdict: {
      status,
      reason: `${title}の理由`,
      runs: [{ kind: "failure", result: { code: 1, stdout: "", stderr, timedOut: false } }],
    },
  };
}

function report(extra: Partial<ScanReport> = {}): ScanReport {
  return {
    runId: "20260101-000000-abcdef",
    target: "/t",
    startedAt: "s",
    finishedAt: "f",
    complete: true,
    summary: "総括文",
    overview: "概要",
    plan: null,
    units: [],
    findings: [],
    coverage: [],
    excluded: [],
    setup: { languages: ["javascript"], ready: true, notes: [] },
    cost: { limitUsd: 1, spentUsd: 0.5 },
    models: ["m"],
    ...extra,
  };
}

test("確定0件はバグなしと読めないように書く", () => {
  const md = renderMarkdown(report());
  assert.match(md, /Confirmed bugs: \*\*0\*\*/);
  assert.match(md, /does not mean there are no bugs/);
  assert.doesNotMatch(md, /incomplete/i);
});

test("未完了なら冒頭で調査できていない単位を示す", () => {
  const unit = { id: "u", title: "認証まわり", files: ["a.ts"], lens: "l", riskWeight: 1, reason: "理由R" };
  const md = renderMarkdown(report({ complete: false, units: [{ unit, status: "incomplete", note: "予算切れ" }] }));
  const head = md.slice(0, md.indexOf("## Confirmed bugs"));
  assert.match(head, /Incomplete: this scan did not finish/);
  assert.match(head, /認証まわり \(incomplete\): 予算切れ/);
  assert.match(md, /Reason for allocation: 理由R/);
});

test("確定は重大な順に、未確定と否定は別欄に載せる", () => {
  const md = renderMarkdown(
    report({
      findings: [
        finding("低いもの", "confirmed", "low"),
        finding("重いもの", "confirmed", "critical"),
        finding("保留", "open"),
        finding("否定済み", "ruled_out"),
      ],
      coverage: [
        { path: "full.ts", lines: 10, readLines: 10 },
        { path: "none.ts", lines: 10, readLines: 0 },
      ],
    }),
  );
  assert.ok(md.indexOf("重いもの") < md.indexOf("低いもの"));
  assert.ok(md.indexOf("保留") > md.indexOf("## Unverified candidates"));
  assert.match(md, /Reason: 保留の理由/);
  assert.match(md, /throw 1/);
  assert.match(md, /#### Control code[^\n]*\n\n```text\nconsole\.log\('control-ok'\)/);
  assert.match(md, /boom/);
  assert.ok(md.indexOf("| none.ts |") < md.indexOf("| full.ts |"));
  assert.match(md, /Overall: 10 \/ 20 lines \(50%\)/);
});

test("敵対的な文字列でリンク、画像、HTML、表を壊せない", () => {
  const f = finding(HOSTILE, "confirmed", "high", `a\n\`\`\`\`\`\n# 偽の見出し\n\x1b[2J`);
  f.candidate.description = `${HOSTILE}\n# 偽\n---\n===`;
  const md = renderMarkdown(
    report({
      summary: HOSTILE,
      findings: [f],
      coverage: [{ path: HOSTILE, lines: 1, readLines: 0 }],
      excluded: [{ path: HOSTILE, reason: "secret" }],
      setup: { languages: [], ready: false, notes: [HOSTILE] },
    }),
  );
  assert.doesNotMatch(md, /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202e]/);
  // Fences longer than the content keep embedded backticks and markup as plain text
  const outside = md.replace(/^(`{3,})text\n[\s\S]*?\n\1$/gm, "").replaceAll("[high]", "");
  assert.notEqual(outside, md);
  assert.doesNotMatch(outside, /(?<!\\)\[|(?<!\\)\]|<img|:\/\/|www\.|@evil|```|^# 偽|^===|^---$/m);
  assert.match(md, /^``````text$/m);
  const row = md.split("\n").find((l) => l.startsWith("| \\!"))!;
  assert.equal(row.match(/(?<!\\)\|/g)!.length, 4);
});

test("chiefへの指示は、あるときだけ、届かなかったことと返事を添えて載せる", () => {
  assert.doesNotMatch(renderMarkdown(report()), /Instructions to the chief/);
  const md = renderMarkdown(
    report({
      instructions: [
        { at: "s", text: `認証を先に\n# 偽の見出し ${HOSTILE}`, delivered: true, reply: `Checking auth.\n${HOSTILE}` },
        { at: "s", text: "もう1つ", delivered: false },
      ],
    }),
  );
  const section = md.split("## Instructions to the chief\n\n")[1]!.split("\n\n## ")[0]!;
  assert.match(section, /^- 認証を先に \\# 偽の見出し .*\n {2}- Reply: Checking auth\. .*\n- もう1つ\n {2}- Not delivered$/);
  assert.doesNotMatch(section, /<img|\]\(http|\x1b|\u202e/);
});

test("長い出力は切り詰める", () => {
  const md = renderMarkdown(report({ findings: [finding("t", "confirmed", "high", "z".repeat(100_000))] }));
  assert.ok(md.length < 10_000);
  assert.match(md, /more characters omitted/);
});

test("JSONは内容を保ったまま危険な文字を符号化する", () => {
  const summary = "a\u202e\x9b\x7f\x1bb";
  const json = renderJson(report({ summary }));
  assert.doesNotMatch(json, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
  assert.equal(JSON.parse(json).summary, summary);
});

test("端末向けの掃除", () => {
  assert.equal(oneLine("a\x1b[31m\r\nb\x1b]0;title\x07\tc\x08"), "a b c");
  assert.equal(clean("\x9b2Jx"), "2Jx");
});

const doneUnit = { unit: { id: "u", title: "t", files: ["a.ts"], lens: "l", riskWeight: 1, reason: "r" }, status: "done" as const, note: "" };

test("未完了の理由は、分かっていることだけを書く", () => {
  const summaryFailed = /the final summary did not finish normally/;
  const head = (extra: Partial<ScanReport>) => {
    const md = renderMarkdown(report({ complete: false, units: [doneUnit], ...extra }));
    return md.slice(0, md.indexOf("### Summary"));
  };
  const open = finding("保留", "open");
  const waiting = head({ summarized: true, findings: [open, { ...open, settled: true }] });
  assert.match(waiting, /1 candidate has not been verified yet/);
  assert.match(waiting, /Not verified yet: 1 \/ undecided after verification: 1/);
  assert.doesNotMatch(waiting, summaryFailed);
  assert.match(head({ summarized: false }), summaryFailed);
  assert.doesNotMatch(head({ summarized: false }), /not been verified/);

  // For legacy records lacking `summarized`, do not claim either cause definitively when unverified candidates exist
  assert.match(head({}), summaryFailed);
  const older = head({ findings: [open] });
  assert.match(older, /may not have been verified, or the final summary may not have finished/);
  assert.match(older, /Unverified candidates: 1/);
});

test("後からの検証を、費用を分けて載せる", () => {
  const verification = {
    startedAt: "2026-01-02", finishedAt: "2026-01-03", limitUsd: 1, spentUsd: 0.25, models: ["m2"], settled: ["c1", "c2"], changedFiles: 3,
  };
  const md = renderMarkdown(
    report({
      findings: [finding("待ち", "open"), { ...finding("決められず", "open"), settled: true }],
      verifications: [verification, { ...verification, settled: [], changedFiles: 0 }],
    }),
  );
  const section = md.slice(md.indexOf("## Later verification"), md.indexOf("## Work units"));
  assert.match(section, /Started: 2026-01-02 \/ finished: 2026-01-03\n  - Candidates concluded: 2 \(c1, c2\)\n  - Cost: \$0\.2500 \(limit \$1\.00\)\n  - Models that responded: m2\n  - Files changed since the scan: 3 /);
  assert.match(section, /Candidates concluded: 0\n/);
  assert.match(md, /Cost of the scan: \$0\.5000 \(limit \$1\.00\)\n- Cost of later verification: \$0\.5000\n- Total cost: \$1\.0000/);
  assert.match(md, /### Summary\n\nThis summary was written at the end of the scan/);
  assert.match(md, /### Not verified yet\n\n- \[high\] \*\*待ち[\s\S]*### Undecided after verification\n\n- \[high\] \*\*決められず/);
  assert.doesNotMatch(renderMarkdown(report()), /Later verification|Total cost|written at the end/);
});

test("取り下げた候補は否定と分けて載せ、試せなかった候補は未検証の中でそう書く", () => {
  const withdrawn: Finding = { ...finding("取り下げ", "ruled_out"), evidence: null, settled: true, withdrawn: true };
  const blocked: Finding = { ...finding("実行不可", "open"), openReason: "could_not_run" };
  const md = renderMarkdown(report({ summarized: true, complete: false, findings: [withdrawn, blocked, { ...finding("否定", "ruled_out"), settled: true }] }));
  assert.match(md, /Not verified yet: 1 \/ undecided after verification: 0 \/ ruled out: 1\n- Withdrawn before verification: 1/);
  const part = (name: string) => md.split(`\n## ${name}\n`)[1]!.split("\n## ")[0]!;
  assert.match(part("Withdrawn"), /取り下げ[^\n]*取り下げの理由/);
  assert.ok(!part("Ruled out").includes("取り下げ") && !part("Confirmed bugs").includes("取り下げ"));
  assert.match(part("Unverified candidates"), /### Not verified yet[^]*Reason \(the reproduction could not be run here\): 実行不可の理由/);
  // When neither withdrawn nor could_not_run findings are present, keep the existing layout
  assert.doesNotMatch(renderMarkdown(report({ findings: [finding("否定", "ruled_out"), finding("保留", "open")] })), /Withdrawn|could not be run/);
});

test("SARIF 2.1.0 を生成できる", () => {
  const rep = report({
    findings: [
      { ...finding("確定バグ", "confirmed", "critical"), triage: { status: "accepted", updatedAt: "2026-01-02T00:00:00Z", note: "fix next sprint" } },
      { ...finding("未検証", "open", "medium") },
      { ...finding("却下済み", "confirmed", "high"), triage: { status: "dismissed", updatedAt: "2026-01-02T00:00:00Z" } },
      finding("否定済み", "ruled_out", "low"),
    ],
  });
  const sarif = JSON.parse(renderSarif(rep)) as { version: string; runs: Array<{ results: Array<{ level: string; properties: { findingId: string } }> }> };
  assert.equal(sarif.version, "2.1.0");
  const ids = sarif.runs[0]!.results.map((r) => [r.properties.findingId, r.level]);
  assert.deepEqual(ids, [["確定バグ", "error"], ["未検証", "note"]]);
});

test("HTMLの報告書は、候補ごとの場所、未完了と0件の注意、判定と再現コードを含む", () => {
  const unit = { id: "u", title: "単位", files: ["src/a.ts"], lens: "観点", riskWeight: 1, reason: "理由" };
  const html = renderHtml(report({ complete: false, units: [{ unit, status: "incomplete", note: "予算切れ" }], findings: [finding("a", "confirmed", "high"), finding("b", "open", "low")] }));
  assert.match(html, /^<!doctype html>\n<html lang="en">/);
  for (const id of ["a", "b"]) assert.equal(html.split(`id="${findingAnchor(id)}"`).length, 2, id);
  assert.ok(html.includes(`id="${unitAnchor(unit.id)}"`));
  assert.match(html, /class="warn">Incomplete: 1 of 1 work unit not done/);
  assert.match(html, /Confirmed: /);
  assert.match(html, /Unverified: neither confirmed nor ruled out/);
  assert.match(html, /Reproduction code[^]*<pre>/);
  const none = renderHtml(report({ findings: [] }));
  assert.match(none, /No confirmed bugs — This does not mean there are no bugs\./);
  // In-progress snapshots report that the scan is still running rather than incomplete
  const live = renderHtml(report({ complete: false, findings: [] }), { running: true });
  assert.match(live, /The scan is still running/);
  assert.doesNotMatch(live, /Incomplete:|No confirmed bugs/);
  assert.match(renderHtml(report({ language: "ja" as "en" })), /<html lang="en">[^]*Scan report/);
});

test("HTMLの報告書に、信頼できない文章のタグやスクリプトを残さない", () => {
  const evil = `</script></style><script>alert(1)</script><img src=x onerror="alert(1)">\x1b[31m\u202e" onclick='x' [a](javascript:alert(1)) \`<b>\` **<i>**\n\`\`\`\n</pre><script>\n\`\`\`\n- <u>\n# <h1>`;
  const keep = new Set(["status", "severity", "kind", "language", "reason"]);
  const infect = (value: unknown, key = ""): unknown =>
    typeof value === "string" ? (keep.has(key) && value.length < 12 ? value : `${value}${evil}`) : Array.isArray(value) ? value.map((v) => infect(v)) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, infect(v, k)])) : value;
  const base = report({
    findings: [{ ...finding("a", "confirmed", "high"), triage: { status: "accepted", updatedAt: "x", note: "n" } }, finding("b", "open", "low")],
    origin: { url: "https://github.com/a/b", commit: "abc", path: "p" }, instructions: [{ at: "", text: "t", delivered: true, reply: "r" }],
    verifications: [{ startedAt: "x", finishedAt: "x", limitUsd: 1, spentUsd: 1, models: ["m"], settled: ["a"], changedFiles: 1 }],
  });
  const bad = infect(base) as ScanReport;
  const odd = { ...bad, findings: bad.findings.map((f) => ({ ...f, candidate: { ...f.candidate, severity: `high${evil}` as "high" }, verdict: { ...f.verdict } })) };
  for (const html of [renderHtml(bad), renderHtml(odd)]) {
    // Only tags emitted by the renderer itself remain outside <style>/<script>
    const tags = new Set([...html.replace(/<style>[^]*?<\/style>|<script>[^]*?<\/script>/g, "").matchAll(/<\/?([a-z][a-z0-9]*)/gi)].map((m) => m[1]));
    for (const tag of ["script", "img", "b", "i", "u"]) assert.ok(!tags.has(tag), tag);
    assert.equal(html.split("<script>").length, 2);
    assert.doesNotMatch(html.replace(/"[^"]*"/g, ""), /<[^>]*\s(onerror|onclick)=/);
    assert.doesNotMatch(html, /href="(?!#)/);
    assert.doesNotMatch(html, /[\x1b\u202e]/);
  }
  assert.match(renderHtml(base), /href="https:\/\/github\.com\/a\/b"/);
  // The CSP script-src hash matches the exact inline script emitted by renderHtml
  const html = renderHtml(base);
  const hash = createHash("sha256").update(/<script>([^]*?)<\/script>/.exec(html)![1]!).digest("base64");
  assert.ok(html.includes(HTML_POLICY) && HTML_POLICY.includes(`'sha256-${hash}'`));
  // Anchor names sanitize arbitrary IDs to URL-safe characters without collisions
  assert.match(findingAnchor(`確定"><x> #`), /^bug-[\w-]+$/);
  assert.notEqual(findingAnchor("a b"), findingAnchor("a_b"));
});

test("counterevidence と severityReason は Markdown と HTML に載り、ない古い記録でも崩れない", () => {
  const base = finding("c1", "confirmed", "high");
  const withCheck: Finding = {
    ...base,
    evidence: {
      ...base.evidence!,
      counterevidence: "README と上流を確認したが意図動作の記述はない",
      severityReason: "通常経路から直接再現でき、回避策がないため high",
    },
  };
  assert.match(renderMarkdown(report({ findings: [withCheck] })), /#### Counterevidence check\n\nREADME と上流を確認/);
  assert.match(renderMarkdown(report({ findings: [withCheck] })), /#### Severity rationale\n\n通常経路から直接再現/);
  assert.match(renderHtml(report({ findings: [withCheck] })), /<h2>Counterevidence check<\/h2><p>README と上流を確認/);
  assert.match(renderHtml(report({ findings: [withCheck] })), /<h2>Severity rationale<\/h2><p>通常経路から直接再現/);
  assert.doesNotMatch(renderMarkdown(report({ findings: [base] })), /Counterevidence check/);
  assert.doesNotMatch(renderMarkdown(report({ findings: [base] })), /Severity rationale/);
  assert.doesNotMatch(renderHtml(report({ findings: [base] })), /Counterevidence check/);
  assert.doesNotMatch(renderHtml(report({ findings: [base] })), /Severity rationale/);
});

test("スキャン深度(mode)は Markdown と HTML の報告書に表示され、旧値も正規化される", () => {
  assert.match(renderMarkdown(report({ mode: "quick" })), /- Scan mode: quick/);
  assert.match(renderHtml(report({ mode: "deep" })), /<dt>Scan mode<\/dt><dd>Deep<\/dd>/);
  assert.match(renderMarkdown(report({ mode: "focus" as "quick" })), /- Scan mode: quick/);
  assert.match(renderHtml(report({ mode: "full" as "deep" })), /<dt>Scan mode<\/dt><dd>Deep<\/dd>/);
  assert.doesNotMatch(renderMarkdown(report()), /Scan mode:/);
});
