import { normalizeScanMode } from "../agents/mode.ts";
import type { Candidate, ExcludedPath, Finding, Instruction, ReproRun, ScanReport, Trigger, UnitStatus, Verification } from "../contracts.ts";
import { many, rt, type Text, toLang, writingIn } from "../i18n/index.ts";
import { cap, clean } from "./text.ts";

// Zero-width space used to break auto-linking of URLs, email addresses, and @mentions.
const BREAK = "\u200b";
const ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };

function escape(text: string): string {
  return text
    .replace(/[\\`*\[\]!#|~$]/g, "\\$&")
    .replace(/\\\]\(/g, "\\]\\(")
    .replace(/(^|[\s(])_(?=\S)|(?<=\S)_(?=$|[\s),.;:!?])/g, "$1\\_")
    .replace(/[&<>]/g, (c) => ENTITY[c]!)
    .replace(/:\/\//g, `:${BREAK}//`)
    .replace(/www\./gi, (m) => `${m.slice(0, 3)}${BREAK}.`)
    .replace(/@/g, `@${BREAK}`);
}

/** Single-line text safe for headings, tables, and list items. */
function line(text: unknown, max = 500): string {
  return escape(cap(clean(text).replace(/\s+/g, " ").trim(), max));
}

/** Multi-line block text; escapes leading syntax so lines cannot turn into headings or list items. */
function block(text: unknown, max = 4000): string {
  const body = cap(clean(text).trim(), max)
    .split("\n")
    .map((l) =>
      escape(l.trim())
        .replace(/^([-+=:])/, "\\$1")
        .replace(/^(\d+)([.)])/, "$1\\$2"),
    )
    .join("\n");
  return body || rt("(none given)");
}

/** Use a backtick fence longer than any run of backticks inside the content. */
function fence(text: unknown, max: number): string {
  const body = cap(clean(text), max).replace(/\n+$/, "");
  const longest = (body.match(/`+/g) ?? []).reduce((n, s) => Math.max(n, s.length), 0);
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}text\n${body}\n${ticks}`;
}

function list<T>(items: readonly T[], max: number, render: (item: T) => string): string[] {
  const out = items.slice(0, max).map(render);
  if (items.length > max) out.push(`- ${rt("{0} omitted (included in the JSON report)", many(items.length - max, "more item"))}`);
  return out;
}

const SEVERITY: Record<Candidate["severity"], Text> = { critical: "critical", high: "high", medium: "medium", low: "low" };
const ORDER = { critical: 0, high: 1, medium: 2, low: 3 };
const STATUS: Record<UnitStatus, Text> = { pending: "not started", running: "interrupted", done: "done", incomplete: "incomplete" };
const EXCLUDED: Record<ExcludedPath["reason"], Text> = {
  secret: "may contain secrets",
  outside_link: "link pointing outside the target",
  dependency: "dependency package",
  binary: "not text",
  too_large: "too large",
  special: "special file",
};

const severity = (c: Candidate) => rt(SEVERITY[c.severity] ?? "unknown");
const location = (c: Candidate) =>
  Number(c.startLine) === Number(c.endLine)
    ? rt("{0}, line {1}", line(c.file), Number(c.startLine))
    : rt("{0}, lines {1}-{2}", line(c.file), Number(c.startLine), Number(c.endLine));

function output(run: ReproRun): string[] {
  const { code, stdout, stderr, timedOut } = run.result;
  const parts = [rt("Exit code: {0}", timedOut ? rt("timed out") : Number(code))];
  for (const [name, text] of [[rt("Standard output"), stdout], [rt("Standard error"), stderr]] as const) {
    if (text) parts.push("", `${name}:`, "", fence(text, 4000));
  }
  return parts;
}

const TRIGGERS: Record<Trigger, Text> = {
  valid: "input that satisfies the spec and type preconditions",
  must_reject: "input the spec explicitly says must be rejected",
  external: "input arriving from outside the project",
};

function confirmedFinding({ candidate: c, evidence, verdict, triage }: Finding, index: number): string {
  const out = [
    `### ${index + 1}. [${severity(c)}] ${line(c.title, 200)}`,
    "",
    rt("- Location: {0}", location(c)),
    rt("- Category: {0}", line(c.category, 100)),
    rt("- Verdict reason: {0}", line(verdict.reason, 1000)),
    ...(triage && triage.status !== "open" ? [rt("- Triage: {0}", `${line(triage.status, 40)}${triage.note ? ` — ${line(triage.note, 300)}` : ""}`)] : []),
    "",
    `#### ${rt("Description")}`,
    "",
    block(c.description),
  ];
  if (evidence) {
    out.push("", `#### ${rt("Basis for the expected behavior")}`, "", block(evidence.basis));
    if (evidence.counterevidence) out.push("", `#### ${rt("Counterevidence check")}`, "", block(evidence.counterevidence));
    if (evidence.severityReason) out.push("", `#### ${rt("Severity rationale")}`, "", block(evidence.severityReason));
    if (evidence.trigger) out.push("", rt("Input used to reproduce: {0} (classified by the verifier AI)", rt(TRIGGERS[evidence.trigger])));
    out.push("", `#### ${rt("Explanation")}`, "", block(evidence.explanation));
    out.push("", `#### ${rt("Repro code")}`, "", fence(evidence.repro.code, 8000));
    out.push("", `#### ${rt("Control code (succeeds with normal input)")}`, "", fence(evidence.repro.control, 8000));
  }
  const failure = verdict.runs.find((r) => r.kind === "failure");
  if (failure) out.push("", `#### ${rt("Actual output")}`, "", ...output(failure));
  return out.join("\n");
}

const usd = (n: number) => `$${Number(n).toFixed(4)}`;
const costLine = (text: Text, { spentUsd, limitUsd }: ScanReport["cost"]) => rt(text, usd(spentUsd), `$${Number(limitUsd).toFixed(2)}`);
const modelsLine = (models: readonly string[]) => rt("- Models that responded: {0}", models.map((m) => line(m, 100)).join(", ") || rt("none"));

function laterVerification(v: Verification): string {
  const changed = Number(v.changedFiles);
  return [
    rt("- Started: {0} / finished: {1}", line(v.startedAt), line(v.finishedAt)),
    `  - ${rt("Candidates concluded: {0}", v.settled.length)}${v.settled.length > 0 ? ` (${line(v.settled.join(", "), 1000)})` : ""}`,
    `  ${costLine("- Cost: {0} (limit {1})", v)}`,
    `  ${modelsLine(v.models)}`,
    `  - ${rt(changed > 0 ? "Files changed since the scan: {0} (candidates were checked against the changed code)" : "Files changed since the scan: {0}", changed)}`,
  ].join("\n");
}

function instruction({ text, delivered, reply }: Instruction): string {
  return [
    `- ${line(text, 2100)}`,
    ...(delivered ? [] : [`  - ${rt("Not delivered")}`]),
    ...(reply === undefined ? [] : [`  - ${rt("Reply: {0}", line(reply, 1100))}`]),
  ].join("\n");
}

/** Explain why a scan with all work units done is still incomplete, stating only known facts. */
function whyIncomplete(report: ScanReport, open: readonly Finding[]): string[] {
  const waiting = open.filter((f) => f.settled !== true).length;
  if (report.summarized !== undefined) {
    return [
      ...(waiting > 0 ? [rt(waiting === 1 ? "The work units are done, but {0} has not been verified yet." : "The work units are done, but {0} have not been verified yet.", many(waiting, "candidate"))] : []),
      ...(report.summarized ? [] : [rt("The work units are done, but the final summary did not finish normally.")]),
    ];
  }
  // Older records do not record whether the chief finished normally.
  if (waiting > 0) return [rt("The work units are done, but some candidates may not have been verified, or the final summary may not have finished.")];
  if (report.verifications?.length) return [rt("The work units are done, but this older record does not say whether the final summary finished.")];
  return [rt("The work units are done, but the final summary did not finish normally.")];
}

/** Render headings and boilerplate in the scan's language; older records without one default to English. */
export const renderMarkdown = (report: ScanReport): string => writingIn(toLang(report.language), () => render(report));

function render(report: ScanReport): string {
  const pick = (status: Finding["verdict"]["status"]) =>
    report.findings
      .filter((f) => f.verdict.status === status)
      .sort((a, b) => (ORDER[a.candidate.severity] ?? 4) - (ORDER[b.candidate.severity] ?? 4));
  const confirmed = pick("confirmed");
  const open = pick("open");
  const ruledOut = pick("ruled_out").filter((f) => !f.withdrawn);
  const withdrawn = report.findings.filter((f) => f.withdrawn);
  const verifications = report.verifications ?? [];
  // Older records cannot distinguish unverified candidates from those investigated and left undecided.
  const separable = report.summarized !== undefined || verifications.length > 0;
  const undecided = open.filter((f) => f.settled === true);
  const waiting = open.filter((f) => f.settled !== true);
  const notDone = report.units.filter((u) => u.status !== "done");

  const out: string[] = [`# ${rt("Scan report")}`, "", `## ${rt("Conclusion")}`, ""];
  out.push(rt("- Confirmed bugs: **{0}**", confirmed.length));
  out.push(
    separable
      ? rt("- Not verified yet: {0} / undecided after verification: {1} / ruled out: {2}", waiting.length, undecided.length, ruledOut.length)
      : rt("- Unverified candidates: {0} / ruled out: {1}", open.length, ruledOut.length),
  );
  if (withdrawn.length > 0) out.push(rt("- Withdrawn before verification: {0}", withdrawn.length));
  out.push(rt("- Scan status: {0}", rt(report.complete ? "all planned work units done" : "**incomplete**")));
  if (!report.complete) {
    out.push("", `> ${rt(notDone.length > 0 || report.units.length === 0 ? "**Incomplete: this scan did not finish.** Bugs may remain in the areas that were not examined." : "**Incomplete: this scan did not finish.** Bugs may remain in what was left undone.")}`, "");
    if (notDone.length > 0) {
      out.push(rt("Work units not examined:"), "");
      out.push(...list(notDone, 100, (u) => `- ${line(u.unit.title, 200)} (${rt(STATUS[u.status] ?? "unknown")}): ${line(u.note, 300)}`));
    } else if (report.units.length === 0) {
      out.push(rt("No work units were created, so the target was not examined."));
    } else {
      out.push(...whyIncomplete(report, open));
    }
  }
  if (confirmed.length === 0) {
    out.push("", rt("There are 0 confirmed bugs, but this **does not mean there are no bugs**. It means nothing could be reproduced and confirmed."));
  }
  out.push("", `### ${rt("Summary")}`, "");
  if (verifications.length > 0) out.push(rt("This summary was written at the end of the scan. It does not include the later verification."), "");
  out.push(block(report.summary));

  out.push("", `## ${rt("Confirmed bugs")}`, "");
  if (confirmed.length === 0) out.push(rt("None (this does not guarantee that there are no bugs)."));
  out.push(...confirmed.slice(0, 100).map((f, i) => `${confirmedFinding(f, i)}\n`));
  if (confirmed.length > 100) out.push(`${rt("{0} omitted (included in the JSON report)", many(confirmed.length - 100, "more confirmed bug"))}${rt(".")}`);

  out.push("", `## ${rt("Unverified candidates")}`, "");
  if (open.length === 0) out.push(rt("None."));
  else out.push(rt("These candidates were not reproduced, but were not ruled out either."), "");
  const groups: Array<[string, Finding[]]> = separable ? [[rt("Not verified yet"), waiting], [rt("Undecided after verification"), undecided]] : [["", open]];
  for (const [heading, findings] of groups) {
    if (findings.length === 0) continue;
    if (heading) out.push(`### ${heading}`, "");
    out.push(
      ...list(
        findings,
        100,
        ({ candidate: c, verdict, openReason }) =>
          `- [${severity(c)}] **${line(c.title, 200)}** (${location(c)})\n  - ${rt(openReason === "could_not_run" ? "Reason (the reproduction could not be run here): {0}" : "Reason: {0}", line(verdict.reason, 1000))}\n  - ${rt("Description: {0}", line(c.description, 1000))}`,
      ),
      "",
    );
  }

  out.push("", `## ${rt("Ruled out")}`, "");
  if (ruledOut.length === 0) out.push(rt("None."));
  out.push(...list(ruledOut, 50, ({ candidate: c, verdict }) => `- ${line(c.title, 200)} (${location(c)}): ${line(verdict.reason, 300)}`));

  if (withdrawn.length > 0) {
    out.push("", `## ${rt("Withdrawn")}`, "", rt("The agent that recorded these candidates took them back before verification. They were not checked by running code."), "");
    out.push(...list(withdrawn, 50, ({ candidate: c, verdict }) => `- ${line(c.title, 200)} (${location(c)}): ${line(verdict.reason, 300)}`));
  }

  if (verifications.length > 0) {
    out.push("", `## ${rt("Later verification")}`, "", rt("Candidates that were still unverified after the scan were checked again."), "");
    out.push(...list(verifications, 50, laterVerification));
  }

  if (report.instructions?.length) {
    out.push("", `## ${rt("Instructions to the chief")}`, "", ...list(report.instructions, 100, instruction));
  }

  out.push("", `## ${rt("Work units and budget allocation")}`, "");
  if (report.plan) out.push(block(report.plan.rationale), "");
  if (report.units.length === 0) out.push(rt("No work units."));
  out.push(
    ...list(report.units, 100, ({ unit, status, note }) =>
      [
        `- **${line(unit.title, 200)}** (${rt(STATUS[status] ?? "unknown")})`,
        `  - ${rt("Focus: {0}", line(unit.lens))}`,
        `  - ${rt("Risk weight: {0}", Number(unit.riskWeight))}`,
        `  - ${rt("Reason for allocation: {0}", line(unit.reason))}`,
        `  - ${rt("Agent report: {0}", line(note, 1000))}`,
        `  - ${rt("Files: {0}", unit.files.slice(0, 30).map((f) => line(f, 200)).join(", "))}${unit.files.length > 30 ? ` ${rt("and {0} more", unit.files.length - 30)}` : ""}`,
      ].join("\n"),
    ),
  );
  if (report.plan?.exclusions.length) {
    out.push("", rt("Files left out of the scan:"), "");
    out.push(...list(report.plan.exclusions, 50, (e) => `- ${line(e.path)}: ${line(e.reason)}`));
  }

  out.push("", `## ${rt("Code actually read")}`, "", rt("Computed from tool execution records. Code that was read is not necessarily free of bugs."), "");
  if (report.coverage.length === 0) {
    out.push(rt("No records."));
  } else {
    const share = (read: number, total: number) => (total > 0 ? read / total : 1);
    const files = [...report.coverage].sort((a, b) => share(a.readLines, a.lines) - share(b.readLines, b.lines));
    const read = files.reduce((n, f) => n + f.readLines, 0);
    const total = files.reduce((n, f) => n + f.lines, 0);
    const percent = (r: number, t: number) => `${Math.floor(share(r, t) * 100)}%`;
    out.push(rt("Overall: {0} / {1} lines ({2}). Sorted by share read, lowest first.", read, total, percent(read, total)), "");
    out.push(rt("| File | Lines read | Share |"), "|---|---|---|");
    out.push(...files.slice(0, 200).map((f) => `| ${line(f.path, 200)} | ${Number(f.readLines)} / ${Number(f.lines)} | ${percent(f.readLines, f.lines)} |`));
    if (files.length > 200) out.push("", `${rt("{0} omitted", many(files.length - 200, "more file"))}${rt(".")}`);
  }

  out.push("", `## ${rt("Excluded paths")}`, "");
  if (report.excluded.length === 0) out.push(rt("None."));
  out.push(...list(report.excluded, 50, (e) => `- ${line(e.path)}: ${rt(EXCLUDED[e.reason] ?? "unknown")}`));

  out.push("", `## ${rt("Environment setup")}`, "");
  out.push(rt("- Languages: {0}", report.setup.languages.map((l) => line(l)).join(", ") || rt("unknown")));
  out.push(rt("- Dependency setup: {0}", rt(report.setup.ready ? "done" : "**failed** (verification by execution is limited)")));
  out.push(...list(report.setup.limits ?? [], 30, (n) => rt("- **Cannot be confirmed**: {0}", line(n, 1000))));
  out.push(...list(report.setup.notes, 30, (n) => `- ${line(n, 1000)}`));

  out.push("", `## ${rt("Project overview")}`, "", block(report.overview));

  out.push("", `## ${rt("Run information")}`, "");
  out.push(rt("- Run ID: {0}", line(report.runId)));
  if (report.origin) {
    const { url, commit, path } = report.origin;
    // Keep validated GitHub repository URLs clickable.
    const address = /^https:\/\/github\.com\/[\w-]+\/[\w.-]+$/.test(url) ? url : line(url);
    out.push(rt(path ? "- Repository: {0} at commit {1}, only the folder {2}" : "- Repository: {0} at commit {1}", address, line(commit), line(path)));
  }
  out.push(rt("- Target: {0}", line(report.target)));
  if (report.mode) out.push(rt("- Scan mode: {0}", line(normalizeScanMode(report.mode))));
  out.push(rt("- Started: {0} / finished: {1}", line(report.startedAt), line(report.finishedAt)));
  out.push(costLine(verifications.length > 0 ? "- Cost of the scan: {0} (limit {1})" : "- Cost: {0} (limit {1})", report.cost));
  if (verifications.length > 0) {
    const later = verifications.reduce((sum, v) => sum + Number(v.spentUsd), 0);
    out.push(rt("- Cost of later verification: {0}", usd(later)), rt("- Total cost: {0}", usd(Number(report.cost.spentUsd) + later)));
  }
  out.push(modelsLine(report.models));
  return `${out.join("\n")}\n`;
}

/** Escape only characters dangerous in terminals as \\uXXXX without altering semantics, and cap extremely long strings. */
export function renderJson(report: ScanReport): string {
  const json = JSON.stringify(report, (_, v: unknown) => (typeof v === "string" ? cap(v, 100_000) : v), 2);
  const escaped = json.replace(
    /[\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `${escaped}\n`;
}

const SARIF_LEVEL: Record<Candidate["severity"], "error" | "warning" | "note"> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note",
};

const SARIF_SCORE: Record<Candidate["severity"], string> = {
  critical: "9.5",
  high: "7.5",
  medium: "5.0",
  low: "2.5",
};

/** Render the report in SARIF 2.1.0 format (for GitHub Code Scanning / VS Code SARIF Viewer). */
export function renderSarif(report: ScanReport): string {
  const included = report.findings.filter((f) => !f.withdrawn && f.verdict.status !== "ruled_out" && f.triage?.status !== "dismissed");
  const ruleMap = new Map<string, { id: string; name: string; shortDescription: { text: string }; properties: { "security-severity": string } }>();
  const results = included.map((f) => {
    const c = f.candidate;
    const ruleId = `plastic/${clean(c.category || "bug").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "bug"}`;
    if (!ruleMap.has(ruleId)) {
      ruleMap.set(ruleId, {
        id: ruleId,
        name: cap(clean(c.category || "Bug"), 100),
        shortDescription: { text: cap(clean(c.category || "Bug"), 200) },
        properties: { "security-severity": SARIF_SCORE[c.severity] ?? "5.0" },
      });
    }
    const startLine = Math.max(1, Math.floor(Number(c.startLine) || 1));
    const endLine = Math.max(startLine, Math.floor(Number(c.endLine) || startLine));
    return {
      ruleId,
      level: f.verdict.status === "confirmed" ? SARIF_LEVEL[c.severity] ?? "warning" : "note",
      message: {
        text: `${cap(clean(c.title), 300)}\n\n${cap(clean(c.description), 4000)}${f.verdict.reason ? `\n\nVerdict (${f.verdict.status}): ${cap(clean(f.verdict.reason), 1000)}` : ""}`,
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: clean(c.file).replace(/^\/+/, "") },
            region: { startLine, endLine },
          },
        },
      ],
      properties: {
        findingId: c.id,
        severity: c.severity,
        verificationStatus: f.verdict.status === "confirmed" ? "confirmed" : f.settled ? "undecided" : "unverified",
        ...(f.triage && { triage: f.triage }),
      },
    };
  });
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "plastic-finder",
            informationUri: "https://github.com/plastic-finder/plastic-finder",
            rules: [...ruleMap.values()],
          },
        },
        invocations: [
          {
            executionSuccessful: report.complete,
            startTimeUtc: report.startedAt,
            endTimeUtc: report.finishedAt,
          },
        ],
        results,
      },
    ],
  };
  return renderJson(sarif as unknown as ScanReport);
}
