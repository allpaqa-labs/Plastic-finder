// Formatting for findings, agents, coverage, the right-hand detail panel, and clipboard copy text.
import { displayLang, type Lang, many, maybe, t, type Text } from "../i18n/index.ts";
import type { Agent, Live } from "./live.ts";
import { type FindingRow, type RunView, span, type Status, type UnitRow } from "./run.ts";
import { clip, flat, hang, type Look, multi, pad, spread, tail, width, wrap } from "./screen.ts";

export type CopyMode = "all" | "repro" | "path" | "md";

export const SHORT: Record<string, Text> = { critical: "Crit", high: "High", medium: "Med", low: "Low" };
/** Solid dot is reserved exclusively for bugs reproduced by executing code. */
export const MARK: Record<Status, string> = { confirmed: "●", verifying: "◐", open: "○", undecided: "?", ruled_out: "–", withdrawn: "x" };
export const NAME: Record<Status, Text> = { confirmed: "Confirmed", verifying: "Verifying", open: "Unverified", undecided: "Undecided", ruled_out: "Ruled out", withdrawn: "Withdrawn" };

const severityName = (value: string, long = false) => (!Object.hasOwn(SHORT, value) ? "?" : maybe(long ? value[0]!.toUpperCase() + value.slice(1) : SHORT[value]!));
const severity = (look: Look, value: string, long = false) => (look.severity[value] ?? look.dim)(long ? severityName(value, true) : pad(severityName(value), 4));
const mark = (look: Look, status: Status) => (status === "confirmed" ? look.accent : status === "verifying" ? look.strong : look.dim)(MARK[status]);
const UNIT: Record<string, Text> = { done: "Done", running: "Interrupted", incomplete: "Incomplete" };
const UNIT_NOW: Record<string, Text> = { done: "Done", incomplete: "Incomplete" };
/** Activity text shown for agents held by /stop. */
export const HELD = "Paused";
function unitState({ dim, warn }: Look, { data: { status }, doing }: UnitRow, scanning: boolean | "elsewhere"): string {
  if (scanning) return status === "running" && (doing.length || scanning === "elsewhere") ? (doing.includes(HELD) ? dim(t(HELD)) : t("Running")) : (status === "incomplete" ? warn : dim)(t(UNIT_NOW[status] ?? "Waiting"));
  return (status === "done" ? dim : warn)(t(UNIT[status] ?? "Not started"));
}

/** Column width used to align leading status verbs (Reading / Searching / Waiting, etc.). */
const STATUS_WIDTH = 10;
/** Leading tool/status verbs rendered with shiny text highlight; trailing targets/paths stay dimmed and aligned. */
const TOOL_VERB = /^(Reading|Searching|Outlining|Listing|Running|Re-running|Recording|Checking|Writing|Adding|Reporting|Sending|Assigning|Submitting|Revising|Finishing|Stopping|Withdrawing|Correcting|Closing|Retrying|Using|Waiting|Starting|Thinking)(?:\s+(.+))?$/;
const STATIC_ACTIVITY = /^Waiting(?:\s|$)/;

function fitDetail(verb: string, detail: string, maxWidth: number): string {
  if (verb === "Reading" || verb === "Outlining") return tail(detail, maxWidth);
  if (verb === "Sending" && detail.startsWith("a mapper to ") && maxWidth > 16) {
    return `a mapper to ${tail(detail.slice(12), maxWidth - 12)}`;
  }
  return clip(detail, maxWidth);
}

function styleActivity(look: Look, text: string, beat: number, maxWidth?: number): string {
  const normalized = /^Searching for (.+)$/.exec(text);
  const clean = normalized ? `Searching ${normalized[1]}` : text;
  const m = TOOL_VERB.exec(clean);
  if (!m) {
    const shown = maxWidth !== undefined ? clip(clean, maxWidth) : clean;
    return STATIC_ACTIVITY.test(shown) ? look.dim(shown) : look.shine(shown, beat);
  }
  const verb = m[1]!;
  const detail = m[2];
  const paintVerb = (v: string) => (STATIC_ACTIVITY.test(v) ? look.dim(v) : look.shine(v, beat));
  if (!detail) {
    const shown = maxWidth !== undefined ? clip(verb, maxWidth) : verb;
    return paintVerb(shown);
  }
  const verbW = width(verb);
  const col = Math.max(STATUS_WIDTH, verbW);
  const gap = maxWidth === undefined || maxWidth >= col + 6 ? " ".repeat(col - verbW + 2) : " ";
  const restMax = maxWidth !== undefined ? Math.max(1, maxWidth - verbW - gap.length) : undefined;
  const shownDetail = restMax !== undefined ? fitDetail(verb, detail, restMax) : detail;
  return `${paintVerb(verb)}${gap}${look.dim(shownDetail)}`;
}

/** Formats an agent's current activity, retaining the last tool action while thinking and highlighting active verbs. */
export const activity = (look: Look, text: string, beat: number, lastTool?: string, maxWidth?: number) => {
  if (text === HELD) {
    const label = t(HELD);
    return look.dim(maxWidth !== undefined ? clip(label, maxWidth) : label);
  }
  if (isThinking(text)) {
    if (lastTool) return styleActivity(look, lastTool, beat, maxWidth);
    const label = t("Thinking");
    return look.shine(maxWidth !== undefined ? clip(label, maxWidth) : label, beat);
  }
  return styleActivity(look, text || t("Starting"), beat, maxWidth);
};
/** Sent untranslated so the UI can distinguish thinking/held states reliably. */
export const isThinking = (text: string) => text === "Thinking";
export const percent = (ratio: number) => `${Math.floor(Math.min(1, ratio) * 100)}%`;

/** Short tag appended to triaged findings. */
export function triageTag(look: Look, f: FindingRow): string {
  const st = f.data.triage?.status;
  if (!st || st === "open") return "";
  const label = st === "accepted" ? "[acc]" : st === "dismissed" ? "[dis]" : "[fix]";
  return st === "dismissed" ? look.dim(label) : look.accent(label);
}

/** Single-line summary of a finding for list rows. */
export const findingName = (look: Look, f: FindingRow) => {
  const tag = triageTag(look, f);
  return `${findingMark(look, f)}  ${tag ? `${tag} ` : ""}${f.title}`;
};
export const findingMark = (look: Look, f: FindingRow) => `${mark(look, f.status)} ${severity(look, f.data.candidate.severity)}`;

export const TRIAGE_LABEL: Record<"open" | "accepted" | "dismissed" | "fixed", Text> = {
  open: "Open",
  accepted: "Accepted",
  dismissed: "Dismissed",
  fixed: "Fixed",
};

const section = ({ strong }: Look, name: string, body: string[]) => (body.length ? ["", strong(name), ...body] : []);
const prose = (look: Look, name: string, text: unknown, w: number) => {
  const body = multi(text);
  return section(look, name, body.trim() ? wrap(body, w) : []);
};

function statusLines(look: Look, { data, status, doing }: FindingRow, w: number, beat: number): string[] {
  const { accent, strong, warn, dim } = look;
  if (status === "verifying") return [...wrap(`${MARK[status]} ${t("Verifying: being checked now")}`, w).map(strong), activity(look, doing || t("Starting"), beat, undefined, w)];
  const runs = data.verdict.runs;
  const failures = runs.filter((r) => r.kind === "failure").length;
  const [text, color]: [Text, (text: string) => string] = status === "confirmed"
    ? [!failures ? "Confirmed: reproduced by running code" : runs.some((r) => r.kind === "control") ? "Confirmed: failed in {0}, and the control run passed" : "Confirmed: failed in {0}", accent]
    : status === "ruled_out" ? ["Ruled out: judged not to be a bug", dim]
    : status === "withdrawn" ? ["Withdrawn: taken back before verification by the agent that recorded it", dim]
    : data.openReason === "could_not_run" ? ["Unverified: the reproduction could not be run here", warn]
    : status === "undecided" ? ["Undecided: investigated, but the result was not clear", warn] : ["Unverified: neither confirmed nor ruled out", warn];
  return [...wrap(`${MARK[status]} ${t(text, many(failures, "run"))}`, w).map(color), ...wrap(multi(data.verdict.reason), w).filter(Boolean).map(dim)];
}

/** Finding title, location, severity, and triage status header. */
function findingHeader(look: Look, f: FindingRow, w: number): string[] {
  const { accent, dim, strong } = look;
  const c = f.data.candidate;
  const title = wrap(f.title, w);
  const triage = f.data.triage && f.data.triage.status !== "open" ? `  ${accent(t(TRIAGE_LABEL[f.data.triage.status]))}` : "";
  return [
    ...(title.length > 3 ? [...title.slice(0, 2), clip(`${title[2]!.slice(0, -1)}…`, w)] : title).map(strong),
    ...wrap(f.place, w).map(dim),
    clip(`${severity(look, c.severity, true)}  ${dim(`${f.id}  ${flat(c.category, 200)}`)}${triage}`, w),
  ];
}

/** Detailed view of the selected finding for the right-hand panel or narrow modal. */
export function findingLines(look: Look, f: FindingRow, w: number, beat: number): string[] {
  const { inset, dim } = look;
  const { candidate: c, evidence, verdict, triage } = f.data;
  const code = (name: string, text: unknown) => section(look, name, multi(text) ? wrap(multi(text), w - 2, false).map((l) => inset(l, w)) : [dim(t("(empty)"))]);
  const result = verdict.runs.find((r) => r.kind === "failure")?.result;
  return [
    ...findingHeader(look, f, w), "",
    ...statusLines(look, f, w, beat),
    ...prose(look, t("Triage note"), triage?.note, w),
    ...prose(look, t("Description"), c.description, w),
    ...(evidence ? [
      ...prose(look, t("Expected behavior"), evidence.basis, w),
      ...(evidence.counterevidence ? prose(look, t("Counterevidence check"), evidence.counterevidence, w) : []),
      ...(evidence.severityReason ? prose(look, t("Severity rationale"), evidence.severityReason, w) : []),
      ...prose(look, t("Explanation"), evidence.explanation, w),
      ...code(t("Reproduction code"), evidence.repro.code), ...code(t("Control code (normal input)"), evidence.repro.control),
    ] : []),
    ...(result ? [
      ...section(look, t("Output of the reproduction"), [result.timedOut ? t("Timed out") : t("Exit code {0}", Number(result.code))]),
      ...(result.stdout ? code("stdout", result.stdout) : []), ...(result.stderr ? code("stderr", result.stderr) : []),
    ] : []),
  ];
}

/** Coverage breakdown shown in the detail panel when clicking the read percentage in the header. */
export function coverageLines(look: Look, run: RunView, w: number, scanning: boolean | "elsewhere"): string[] {
  const { strong, dim } = look;
  const { units, undone } = run;
  const read = units.reduce((n, u) => n + u.read, 0);
  const total = units.reduce((n, u) => n + u.lines, 0);
  const ratio = total > 0 ? read / total : units.length ? 1 : 0;
  const header = strong(`${t("Coverage")} ${units.length - undone}/${units.length}`);
  const sub = dim(t("{0} read, {1} of {2}", percent(ratio), read, many(total, "line")));
  const rows = units.map((u) => {
    const right = `${unitState(look, u, scanning)}  ${dim(percent(u.ratio).padStart(4))}`;
    return spread(clip(u.title, Math.max(4, w - 2 - width(right))), right, w);
  });
  return [header, sub, ...(rows.length ? ["", ...rows] : [])];
}

const MAX_AGENT_FILES = 50;

/** Agent detail view shown in the detail panel when clicking an active agent row. */
export function agentLines(look: Look, run: RunView, agent: Agent, live: Live, held: boolean, w: number): string[] {
  const { accent, strong, dim, faint, warn } = look;
  const unit = agent.role === "hunter" ? run.units.find((u) => u.id === agent.subject) : undefined;
  const finding = agent.role === "verifier" ? run.findings.find((f) => f.id === agent.subject) : undefined;
  const title = agent.role === "chief" ? "chief" : agent.role === "mapper" ? flat(agent.subject, 200) : unit?.title ?? finding?.title ?? flat(agent.subject, 200);
  const metaParts = [
    agent.role,
    ...(agent.subject && agent.role !== "mapper" ? [flat(agent.subject, 40)] : []),
    ...(agent.id !== agent.subject && agent.id !== agent.role ? [flat(agent.id, 40)] : []),
  ];
  const elapsed = span(Math.max(0, live.seconds - agent.startedAt));
  const stateLine = agent.status === "done"
    ? `${dim(t("Done"))}${agent.doing ? `  ${dim(agent.doing)}` : ""}`
    : held
      ? `${warn(t(HELD))}${dim(`  ·  ${elapsed}`)}`
      : `${accent("●")} ${strong(t("Running"))}${dim(`  ·  ${elapsed}`)}`;
  const liveLine = agent.status === "running" && !held ? [activity(look, agent.doing, live.beat, agent.lastTool, w)] : [];

  const body: string[] = [];
  if (unit) {
    body.push(dim(t("{0} read, {1} of {2}", percent(unit.ratio), unit.read, many(unit.lines, "line"))));
    body.push(...prose(look, t("Focus"), unit.data.unit.lens, w));
    body.push(...prose(look, t("Why"), unit.data.unit.reason, w));
    const own = run.findings.filter((f) => f.data.candidate.unitId === unit.id);
    if (own.length) body.push(...section(look, `${t("Findings")} ${own.length}`, own.map((f) => clip(findingName(look, f), w))));
    if (unit.files.length) {
      body.push(
        ...section(
          look,
          `${t("Files")} ${unit.files.length}`,
          unit.files.slice(0, MAX_AGENT_FILES).map((f) => spread(clip(f.path, Math.max(4, w - 14)), dim(`${f.read}/${f.lines}`), w)),
        ),
      );
      if (unit.files.length > MAX_AGENT_FILES) body.push(dim(t("and {0} more", unit.files.length - MAX_AGENT_FILES)));
    }
  } else if (finding) {
    const c = finding.data.candidate;
    body.push(...wrap(finding.place, w).map(dim));
    body.push(clip(`${severity(look, c.severity, true)}  ${dim(`${finding.id}  ${flat(c.category, 200)}`)}`, w));
    body.push(...prose(look, t("Description"), c.description, w));
    if (finding.data.evidence) {
      body.push(...prose(look, t("Expected behavior"), finding.data.evidence.basis, w));
      body.push(...prose(look, t("Explanation"), finding.data.evidence.explanation, w));
    }
  } else if (agent.role === "chief") {
    const running = live.agents.filter((a) => a.status === "running").length;
    const summaryParts = [
      t("{0} running", running),
      ...(run.units.length ? [`${t("Coverage")} ${run.units.length - run.undone}/${run.units.length}`] : []),
      `${t("Findings")} ${run.findings.length}`,
    ];
    body.push(clip(dim(summaryParts.join("  ·  ")), w));
    if (run.report.overview) body.push(...prose(look, t("Overview"), run.report.overview, w));
  }

  const recent = [...agent.history].reverse().slice(0, 20);
  const historyLines = recent.flatMap((entry, i) => {
    const ts = `${faint(pad(span(entry.seconds), 7))}  `;
    return hang(ts, "         ", entry.text, w, i === 0 ? (s) => s : dim);
  });

  return [
    ...wrap(title, w).slice(0, 3).map(strong),
    clip(dim(metaParts.join("  ·  ")), w),
    "",
    clip(stateLine, w),
    ...liveLine,
    ...(body.length ? ["", ...body] : []),
    ...section(look, t("Activity"), historyLines),
  ];
}

// Cache expensive line wrapping per row object, width, display language, and state key (`from`).
const wrapped = new WeakMap<object, { w: number; lang: Lang; from: unknown; lines: string[] }>();
/** Recomputes only when width, language, or `from` changes for the given owner object. */
export function cached(owner: object, w: number, from: unknown, make: () => string[]): string[] {
  const known = wrapped.get(owner);
  if (known?.w === w && known.lang === displayLang() && known.from === from) return known.lines;
  const lines = make();
  wrapped.set(owner, { w, lang: displayLang(), from, lines });
  return lines;
}

export function findingCopyText(f: FindingRow, mode: CopyMode = "all"): string | undefined {
  const { candidate: c, evidence, verdict, triage } = f.data;
  if (mode === "path") return f.place;
  if (mode === "repro") return evidence?.repro.code ? multi(evidence.repro.code) : undefined;
  if (mode === "md") {
    const parts = [
      `### [${c.severity.toUpperCase()}] ${f.title} (\`${f.id}\`)`,
      "",
      `- **Location**: \`${f.place}\``,
      `- **Status**: ${t(NAME[f.status])}`,
      ...(triage && triage.status !== "open" ? [`- **Triage**: ${triage.status}${triage.note ? ` — ${triage.note}` : ""}`] : []),
      ...(verdict.reason ? [`- **Verdict**: ${multi(verdict.reason)}`] : []),
      ...(c.description ? ["", "#### Description", "", multi(c.description)] : []),
      ...(evidence?.repro.code ? ["", "#### Reproduction", "", "```" + evidence.repro.language, multi(evidence.repro.code), "```"] : []),
    ];
    return parts.join("\n");
  }
  const parts = [
    `[${c.severity.toUpperCase()}] ${f.title} (${f.id})`,
    t("Location: {0}", f.place),
    t("Status: {0}", t(NAME[f.status])),
    ...(verdict.reason ? [t("Verdict: {0}", multi(verdict.reason))] : []),
    ...(c.description ? ["", `${t("Description")}:`, multi(c.description)] : []),
    ...(evidence?.basis ? ["", `${t("Expected behavior")}:`, multi(evidence.basis)] : []),
    ...(evidence?.counterevidence ? ["", `${t("Counterevidence check")}:`, multi(evidence.counterevidence)] : []),
    ...(evidence?.severityReason ? ["", `${t("Severity rationale")}:`, multi(evidence.severityReason)] : []),
    ...(evidence?.explanation ? ["", `${t("Explanation")}:`, multi(evidence.explanation)] : []),
    ...(evidence?.repro.code ? ["", `${t("Reproduction code")}:`, multi(evidence.repro.code)] : []),
    ...(evidence?.repro.control ? ["", `${t("Control code")}:`, multi(evidence.repro.control)] : []),
  ];
  return parts.join("\n");
}
