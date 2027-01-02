// Screen layout and composition. Uses a centered single column by default and opens a side detail panel when an item is selected on wide terminals (>=100 cols).
import { many, maybe, t, type Text } from "../i18n/index.ts";
import { askPrompt, previousStep } from "./ask.ts";
import { ALWAYS, argumentHint, COMMANDS, matching, named } from "./commands.ts";
import { agentLines, cached, coverageLines, findingLines, findingName, HELD, MARK, percent, SHORT } from "./details.ts";
import { type DialogBox, dialogBodyRoom, dialogInnerWidth, type MenuBox, renderCommandPopup, renderDialog } from "./dialog.ts";
import { isHeld, isWaiting, liveStatus, traceBlock } from "./live.ts";
import { pausePrompt } from "./pause.ts";
import { clamp, filteredFindings, fromFlat, groupedFindings, sameSelection, toFlat, totalItems } from "./query.ts";
import type { Selection, State } from "./results.ts";
import { type FindingRow, localTime, type RunView, span, usd } from "./run.ts";
import { clip, flat, type Look, pad, spread, tail, width, wrap } from "./screen.ts";
import { SETTING_ITEMS, settingsDialog } from "./settings.ts";
import { setupDialog, setupKeys, setupTitle } from "./setup.ts";
import { hasFoot, RUNS_AT, runRows, shorten, startFoot, startHead, startLines } from "./start.ts";
import { type Frame, KEY } from "./terminal.ts";

export { ALWAYS, clamp, COMMANDS, filteredFindings, fromFlat, groupedFindings, matching, named, sameSelection, toFlat, totalItems };

// ───── Active screen predicates (also used by input handlers) ─────

export const isScanning = (s: State) => s.live?.kind === "scan";
const inProgress = (s: State) => isScanning(s) || (s.run?.running ? "elsewhere" : false);
export const isTooSmall = (s: State) => s.w < 60 || s.h < 20;
export const asking = (s: State) => (s.live?.kind === "scan" && isWaiting(s.live) && !s.selected && !s.input && !s.help && !isTooSmall(s) ? s.live : undefined);

/** Caps single-column layouts at 100 columns and centers them for readability on wide terminals. */
const COLUMN = 100;
const sideWidth = (w: number) => Math.min(84, Math.max(44, Math.floor(w * 0.48)));
export const centered = (s: State) => {
  const w = Math.min(COLUMN, s.w - 4);
  return { w, left: Math.floor((s.w - w) / 2) };
};
/** Whether the current selection points to a valid detail target. */
const hasDetail = (s: State): boolean => {
  if (s.starting || !s.run || !s.selected) return false;
  if (s.selected.kind === "coverage") return s.run.units.length > 0;
  if (s.selected.kind === "agent") {
    const { id } = s.selected;
    return Boolean(s.live?.agents.some((a) => a.id === id));
  }
  return Boolean(groupedFindings(s)[s.selected.index]);
};
/** Opens the inline right-hand detail panel when an item is selected on terminals >=100 columns wide. */
export const hasPanel = (s: State): boolean => s.w >= 100 && hasDetail(s);
/** On terminals narrower than 100 columns, opens details inside a modal dialog matching Settings. */
export const hasDetailModal = (s: State): boolean =>
  s.w < 100 && !s.picking && !s.setup && !s.configuring && Boolean(s.detailModal) && hasDetail(s);
/** Horizontal bounds for the list and prompt pane; shifted left only while the right-hand detail panel is open. */
export const listPane = (s: State) => (hasPanel(s) ? { w: s.w - 4 - sideWidth(s.w), left: 2 } : centered(s));

// ───── Reusable frame helpers ─────

interface DetailPanel { lines: string[]; key: string; at: number; max: number; left: number; width: number; closeRow: number; closeCol: number }
interface HitRange { row: number; from: number; to: number }
interface View extends Frame { max: number; feed?: Feed | undefined; detail?: DetailPanel | undefined; coverageHit?: HitRange | undefined; dialog?: DialogBox | undefined; menu?: MenuBox | undefined }
interface Feed { lines: string[]; items: Array<Selection | undefined>; max: number; body: string[]; top: number; at: number }
type Pairs = Array<[string, Text]>;
const HELP: Pairs = [
  ["↑↓", "Select a finding"],
  ["enter", "Open details (narrow window)"],
  ["g", "Group findings by status, file, or unit (when not scanning)"],
  ["ctrl+d / u", "Scroll the details (also the wheel over them)"],
  ["pgup / pgdn", "Move by a page"],
  ["esc", "Clear input, selection, or filter (twice while running: stop)"],
  ["/", "Commands"],
  ["ctrl+c", "Press twice to quit"],
];

const hints = (look: Look, s: State, pairs: Pairs, w: number, always = false) => {
  if (s.armed) return look.hint(s.armed === KEY.esc ? "esc" : "ctrl+c", t(!s.live ? "again to quit" : s.armed === KEY.esc ? "again to stop" : "again to stop and quit"));
  if (!always && s.source.settings?.().shortcutHints === false) return "";
  return pairs.map(([key, text]) => look.hint(maybe(key), t(text))).reduce((line, next) => (!line ? next : width(line) + width(next) + 3 > w ? line : `${line}   ${next}`), "");
};
/** Wraps the first notice line up to 2 rows on narrow screens; caps total output at `most + 1` lines. */
const noticeLines = ({ strong, dim }: Look, [head, ...details]: string[], w: number, most = 5) => {
  if (head === undefined) return [];
  const [first, ...rest] = wrap(head, w);
  return [strong(first!), ...(rest.length ? [strong(clip(rest.join(" "), w))] : []), ...details.flatMap((d) => wrap(d, w).map(dim))].slice(0, most + 1);
};
const under = ({ dim }: Look, max: number, at: number) => {
  const parts = [...(at > 0 ? [`↑ ${at}`] : []), ...(max > at ? [`↓ ${t(many(max - at, "more line"))}`] : [])];
  return parts.length ? dim(parts.join("  ")) : "";
};

// ───── Content sections ─────

/** Explains why a run ended early and what remains unexamined without repeating the status pill label. */
function unfinished({ report, count, units, undone }: RunView): string {
  if (!units.length) return t("Stopped early. Nothing was examined.");
  if (undone) return t("Stopped early. Bugs may remain in {0}.", many(undone, "unfinished unit"));
  if (report.summarized) return t(count.open + count.verifying ? "Not every candidate was verified." : "Stopped early, but the last candidates were verified later.");
  return t("The final summary did not finish.");
}

/** Concise status notes and suggested next commands shown at the top of the feed. */
function resultLines(s: State, w: number): string[] {
  const { warn, dim, chosen } = s.look;
  const { report, count, running, undone, laterUsd } = s.run!;
  const say = (text: string, color: (t: string) => string) => (text ? wrap(text, w).map(color) : []);
  if (isScanning(s)) return s.live!.ready && !count.confirmed ? say(t("No confirmed bugs yet"), dim) : [];
  const limits = report.setup.limits?.length ?? 0;
  const left = count.open + count.verifying;
  const notes = [
    ...(running ? say(t("Still running in another process. Results as of {0}.", localTime(report.finishedAt)), warn) : report.complete ? [] : say(unfinished(s.run!), warn)),
    // Avoid implying that 0 confirmed bugs means the codebase is bug-free (skip if an unfinished-work warning already conveys this).
    ...(count.confirmed || (undone && !running && !report.complete) ? [] : say(t("0 confirmed does not mean bug-free."), dim)),
    ...(limits ? say(t("{0} cannot be confirmed here. The report has the reasons.", many(limits, "area")), dim) : []),
    ...(!s.live && (laterUsd > 0 || report.verifications?.length) ? say(t("Later verification: {0}", usd(laterUsd)), dim) : []),
    ...say(s.last, dim),
  ];
  const next = [
    ...(!report.complete && !s.live && !running && s.source.resume
      ? [`${chosen("/resume")}  ${dim(undone ? t("Continue {0}", many(undone, "unfinished unit")) : t("Resume a paused or stopped scan"))}`]
      : []),
    ...(left && !s.live && !running ? [`${chosen("/verify")}  ${dim(t("Check {0}", many(left, "candidate")))}`] : []),
  ];
  return [...notes, ...next];
}

/** Fixed top header row with target name on the left and cost/read-ratio/elapsed/status pill on the right. Also returns the coverage click target. */
function headerLine(s: State, w: number, left: number): { line: string; coverageHit?: HitRange | undefined } {
  const { look, live } = s;
  const { strong, dim, warn, accent } = look;
  const run = s.run!;
  const { report, units, undone } = run;
  const spent = live ? live.spentUsd : report.cost.spentUsd;
  const limit = live ? live.limitUsd : report.cost.limitUsd;
  const hasLimit = limit !== null && Number.isFinite(limit) && limit > 0;
  const costRatio = hasLimit ? spent / limit : 0;
  const costText = hasLimit ? `${usd(spent)} / ${usd(limit)}` : usd(spent);
  const costPart = (costRatio > 0.85 ? warn : dim)(costText);
  let covText = "";
  let covPart = "";
  if (units.length > 0) {
    const read = units.reduce((n, u) => n + u.read, 0);
    const total = units.reduce((n, u) => n + u.lines, 0);
    const covRatio = total > 0 ? read / total : 1;
    covText = t("{0} read", percent(covRatio));
    const covColor = s.selected?.kind === "coverage" ? accent : undone && !inProgress(s) ? warn : dim;
    covPart = covColor(covText);
  }
  const elapsed = live ? span(live.seconds) : run.duration !== t("unknown duration") ? run.duration : "";
  const timePart = elapsed ? dim(elapsed) : "";
  const sep = dim(" · ");
  const status = sessionStatus(s);
  const statusW = width(status);
  const fullStats = [costPart, ...(covPart ? [covPart] : []), ...(timePart ? [timePart] : [])].join(sep);
  const compactStats = [costPart, ...(timePart ? [timePart] : [])].join(sep);
  const availForStats = Math.max(0, w - statusW - 2);
  const showCov = Boolean(covPart) && width(fullStats) <= availForStats;
  const stats = showCov ? fullStats : width(compactStats) <= availForStats ? compactStats : clip(compactStats, availForStats);
  const statsW = width(stats);
  const right = statsW ? `${stats}  ${status}` : status;
  const rightW = width(right);
  if (rightW >= w) {
    const covHit = showCov
      ? { row: 1, from: left + 2 + width(costText) + 3, to: left + 2 + width(costText) + 3 + width(covText) }
      : undefined;
    return { line: statsW ? spread(stats, status, w) : clip(status, w), coverageHit: covHit };
  }
  const nameRoom = w - rightW - 2;
  const statsOffset = nameRoom >= 4 ? w - rightW : 0;
  // Track screen columns for the read-percentage hit box so clicking it toggles the coverage detail panel.
  const coverageHit: HitRange | undefined = showCov
    ? { row: 1, from: left + 2 + statsOffset + width(costText) + 3, to: left + 2 + statsOffset + width(costText) + 3 + width(covText) }
    : undefined;
  if (nameRoom < 4) return { line: spread(stats, status, w), coverageHit };
  return { line: spread(strong(clip(run.target, nameRoom)), right, w), coverageHit };
}

/** Active filter and grouping status chips pinned above the scrollable feed. */
function filterBar(s: State, findings: readonly FindingRow[], w: number): string[] {
  const { look } = s;
  const run = s.run!;
  if (!s.filter.trim() && s.groupBy === "status") return [];
  const filterChip = look.color
    ? `${look.tag.calm(`${t("Filter:")} ${flat(s.filter, 50)}`)} ${look.dim(`(${findings.length}/${run.findings.length})`)}  ${look.dim(t("esc clear"))}`
    : `${look.accent(t("Filter:"))} ${flat(s.filter, 50)} ${look.dim(`(${findings.length}/${run.findings.length})`)}  ${look.dim(t("esc clear"))}`;
  const groupChip = look.color
    ? look.tag.calm(t("Group by: {0}", t(s.groupBy)))
    : look.dim(t("Group by: {0}", t(s.groupBy)));
  const parts = [
    ...(s.filter.trim() ? [filterChip] : []),
    ...(s.groupBy !== "status" ? [groupChip] : []),
  ];
  return [
    clip(`  ${parts.join("   ")}`, w),
    ...(s.filter.trim() && !findings.length ? [`  ${look.dim(t('No findings match "{0}". Press Esc to clear.', flat(s.filter, 60)))}`] : []),
    "",
  ];
}

/** Single finding row; appends right-aligned file:line location when width allows. */
function findingLine(look: Look, f: FindingRow, w: number): string {
  const inner = w - 4;
  const left = findingName(look, f);
  if (inner < 68 || !f.place) return clip(left, inner);
  const placeMax = Math.min(30, Math.floor(inner * 0.34));
  const place = look.dim(tail(f.place, placeMax));
  const titleRoom = Math.max(20, inner - width(place) - 2);
  return spread(clip(left, titleRoom), place, inner);
}

/** Findings section heading and rows; ruled-out and withdrawn entries collapse to a count unless filtering. */
interface Block { lines: string[]; items: Array<Selection | undefined> }
function findingsBlock(s: State, w: number): Block {
  const { look } = s;
  const run = s.run!;
  const findings = groupedFindings(s);
  const lines: string[] = [];
  const items: Array<Selection | undefined> = [];
  const push = (text: string, item?: Selection) => {
    lines.push(text);
    items.push(item);
  };
  const gap = () => {
    if (lines.length && lines.at(-1) !== "") push("");
  };
  const filtering = Boolean(s.filter.trim());
  const hidden = filtering
    ? []
    : [
        ...(run.count.ruled_out ? [t("{0} ruled out", run.count.ruled_out)] : []),
        ...(run.count.withdrawn ? [t("{0} withdrawn", run.count.withdrawn)] : []),
      ];
  if (!findings.length && !hidden.length) return { lines, items };
  const title = filtering ? `${t("Findings")} ${findings.length}/${run.findings.length}` : `${t("Findings")} ${findings.length}`;
  const rest = hidden.length ? `  ${look.dim(`(${hidden.join(t(", "))})`)}` : "";
  push(look.heading(title, w, rest));
  if (!findings.length) return { lines, items };
  if (s.groupBy === "status") {
    findings.forEach((f, i) => {
      const sel: Selection = { kind: "finding", index: i };
      push(look.row(findingLine(look, f, w), sameSelection(s.selected, sel), w), sel);
    });
  } else {
    const keyOf = (f: FindingRow) => (s.groupBy === "file" ? f.data.candidate.file : f.data.candidate.unitId);
    const labelOf = (f: FindingRow) => (s.groupBy === "file" ? flat(f.data.candidate.file, 80) : run.units.find((u) => u.id === f.data.candidate.unitId)?.title ?? f.data.candidate.unitId);
    const counts = findings.reduce<Record<string, number>>((acc, f) => ((acc[keyOf(f)] = (acc[keyOf(f)] ?? 0) + 1), acc), {});
    findings.forEach((f, i) => {
      const k = keyOf(f);
      if (i === 0 || k !== keyOf(findings[i - 1]!)) {
        if (i > 0) gap();
        push(look.heading(`${clip(labelOf(f), Math.max(8, w - 10))} ${counts[k]}`, w));
      }
      const sel: Selection = { kind: "finding", index: i };
      push(look.row(findingLine(look, f, w), sameSelection(s.selected, sel), w), sel);
    });
  }
  return { lines, items };
}

/** Indents body lines by 2 columns to align with header text and the prompt. */
const indent = (line: string) => (line ? `  ${line}` : "");

/** Single-column session feed stacking active agents, status notes/next actions, and findings. */
function sessionFeed(s: State, w: number, h: number): Feed {
  const { look, live } = s;
  const run = s.run!;
  const inner = w - 4;
  const body: string[] = [];
  const allItems: Array<Selection | undefined> = [];
  const push = (text: string, item?: Selection) => {
    body.push(text);
    allItems.push(item);
  };
  const pushMany = (lines: string[]) => {
    for (const l of lines) push(l);
  };
  const pushBlock = (block: Block) => {
    block.lines.forEach((l, i) => push(l, block.items[i]));
  };
  const gap = () => {
    if (body.length && body.at(-1) !== "") push("");
  };

  if (live) {
    const selectedAgentId = s.selected?.kind === "agent" ? s.selected.id : undefined;
    const tb = traceBlock(look, run, live, w, selectedAgentId);
    if (tb.lines.length) {
      pushBlock(tb);
      push("");
    }
  }
  const results = resultLines(s, inner);
  if (results.length) pushMany(results.map(indent));

  const findings = groupedFindings(s);
  const pinned = h >= 5 ? filterBar(s, findings, w) : [];
  const fb = findingsBlock(s, w);
  if (fb.lines.length) {
    gap();
    pushBlock(fb);
  }

  const room = Math.max(0, h - 1 - pinned.length);
  const max = Math.max(0, body.length - room);
  const at = s.selected ? allItems.findIndex((it) => sameSelection(it, s.selected)) : -1;
  const top = Math.min(max, s.selected ? reveal(allItems, at, s.top, room) : s.scroll);
  const shown = body.slice(top, top + room);
  return {
    lines: [...pinned, ...shown, ...Array<string>(Math.max(0, room - shown.length)).fill(""), indent(under(look, max, top))],
    items: [...Array<Selection | undefined>(pinned.length).fill(undefined), ...allItems.slice(top, top + room), undefined],
    max, body, top, at,
  };
}

// Scrolls just enough to keep item `at` (and the heading row directly above it, if any) in view.
function reveal(items: ReadonlyArray<Selection | undefined>, at: number, top: number, room: number): number {
  if (at < 0) return top;
  const first = at > 0 && !items[at - 1] ? at - 1 : at;
  return Math.max(0, Math.min(first, Math.max(top, at + 2 - room)));
}

/** Builds detail body lines for the selected finding, agent, or coverage item (shared by side panel and narrow modal). */
function detailContent(s: State, inner: number): { label: string; key: string; all: string[] } | undefined {
  const { look, selected } = s;
  const run = s.run;
  if (!run || !selected) return undefined;
  if (selected.kind === "coverage") {
    return { label: t("Coverage"), key: `coverage:${run.id}`, all: coverageLines(look, run, inner, inProgress(s)) };
  }
  if (selected.kind === "agent") {
    const agent = s.live?.agents.find((a) => a.id === selected.id);
    if (!agent || !s.live) return undefined;
    return { label: t("Agent"), key: `agent:${run.id}:${agent.id}`, all: agentLines(look, run, agent, s.live, isHeld(s.live), inner) };
  }
  const f = groupedFindings(s)[selected.index];
  if (!f) return undefined;
  const beat = s.live?.beat ?? 0;
  const from = f.status === "verifying" ? `${f.doing}:${f.doing !== HELD ? beat : ""}` : f.status;
  return { label: t("Details"), key: `finding:${run.id}:${f.id}`, all: cached(f, inner, from, () => findingLines(look, f, inner, beat)) };
}

/** Right-hand detail panel rendered only when an item is selected on wide terminals. */
function detailPanel(s: State, panelLeft: number): DetailPanel | undefined {
  if (!hasPanel(s)) return undefined;
  const { look } = s;
  const outer = sideWidth(s.w);
  const inner = outer - 4;
  const contentH = Math.max(1, s.h - 2);
  const content = detailContent(s, inner);
  if (!content) return undefined;
  const { label, key, all } = content;
  const topBar = spread(look.dim(label), look.dim("esc"), inner);
  const room = Math.max(0, contentH - 2);
  const over = all.length > room;
  const bodyRoom = over ? Math.max(0, room - 1) : room;
  const max = Math.max(0, all.length - bodyRoom);
  const at = s.detail.key === key ? Math.max(0, Math.min(max, s.detail.at)) : 0;
  const shown = all.slice(at, at + bodyRoom);
  const contentLines = [
    topBar,
    "",
    ...shown,
    ...Array<string>(Math.max(0, bodyRoom - shown.length)).fill(""),
    ...(over && room > 0 ? [under(look, max, at)] : []),
  ];
  while (contentLines.length < contentH) contentLines.push("");
  contentLines.length = contentH;
  return {
    lines: look.panel(contentLines, outer, s.h),
    key,
    at,
    max,
    left: panelLeft,
    width: outer,
    closeRow: 1,
    closeCol: panelLeft + outer - 6,
  };
}

/** Session status badge displayed at the far right of the header. */
function sessionStatus(s: State): string {
  const { look, live } = s;
  const { tag } = look;
  const run = s.run!;
  if (live) return liveStatus(look, run, live);
  return run.running ? tag.calm(t("Running")) : run.report.complete ? tag.live(t("Complete"), 0) : tag.warn(t("Incomplete"));
}

/** Multi-line text input field that grows from 1 to 4 visible lines. */
function textPrompt(s: State, w: number, placeholder: Text): { lines: string[]; cursor: [number, number] } {
  const { look } = s;
  const room = w - 3;
  const all = wrap(s.input, room, false);
  const typed = all.slice(-4);
  const text = s.input ? typed : [look.dim(t(placeholder))];
  // Add vertical padding rows when height permits (always padded on the start screen).
  const space = s.starting || s.h >= 30 ? 1 : 0;
  const lines = ["", ...text, ""].slice(1 - space, text.length + 1 + space).map((l) => look.field(l, w));
  const before = wrap([...s.input].slice(0, s.cursor).join(""), room, false);
  const offset = Math.max(0, all.length - 4);
  const row = Math.max(0, Math.min(typed.length - 1, before.length - 1 - offset));
  return { lines, cursor: [space + row, 2 + width(before.at(-1)!)] };
}

/** Renders the active bottom input widget (text prompt, pre-flight wizard, or pause decision prompt). */
function prompt(s: State, w: number, h: number): { lines: string[]; cursor?: [number, number] } {
  const { look } = s;
  if (s.choosing) return askPrompt(look, s.choosing, w, h);
  const scan = asking(s);
  if (scan) return pausePrompt(look, scan, scan.paused!.asked ? { ...scan.paused!, units: s.run!.undone, candidates: s.run!.count.open + s.run!.count.verifying } : scan.paused!, s.run!.units.length > 0, w);
  const { live } = s;
  const empty: Text = s.starting ? "Type a folder or paste a GitHub URL, / for commands"
    : live?.kind === "scan" && isWaiting(live) ? (live.paused!.asked ? "Paused. Press Esc to choose." : "Paused: budget used up. Press Esc to choose.")
    : "Type / for commands";
  return textPrompt(s, w, empty);
}

function bar(s: State, commands: boolean): Pairs {
  const { live } = s;
  if (s.choosing) {
    const back: Pairs = previousStep(s.choosing) ? [["shift+tab", "back"]] : [];
    if (s.choosing.step === "consent") return [["↑↓", "select"], ["enter", "choose"], ...back, ["esc", "cancel"]];
    if (s.choosing.custom !== undefined) return [["enter", "start"], ["esc", "presets"]];
    if (s.choosing.step === "model" || s.choosing.step === "depth" || s.choosing.step === "effort") return [["↑↓", "select"], ["enter", "next"], ...back, ["esc", "cancel"]];
    return [["↑↓", "select"], ["$", "custom"], ["enter", "start"], ...back, ["esc", "cancel"]];
  }
  if (s.starting) {
    if (s.input) return commands ? [["↑↓", "select"], ["enter", "run"], ["esc", "clear"]] : [["tab", "complete"], ["enter", "scan this"], ["esc", "clear"]];
    return [["↑↓", "select"], ["enter", s.row ? "open" : "scan"], ["/", "commands"], ...(s.run ? [["esc", "back"]] : []), ...(hasFoot(s) ? [] : [["ctrl+c", "twice to quit"]])] as Pairs;
  }
  const paused = asking(s)?.paused;
  if (paused?.custom !== undefined) return [["enter", "start"], ["esc", "presets"]];
  if (paused?.asked) return [["↑↓", "select"], ["enter", "choose"], ["↑", "browse list"], ["esc", "twice to stop"], ["?", "keys"]];
  if (paused) return [["↑↓", "select"], ["←→", "amount"], ["enter", "choose"], ["$", "custom"], ["↑", "browse list"], ...(s.w < 96 ? [] : [["esc", "twice to stop"]]) as Pairs, ["?", "keys"]];
  if (s.input) return [...(commands ? [["↑↓", "select"]] : []) as Pairs, ["enter", "run"], ["esc", live?.kind === "scan" && isWaiting(live) ? "back to the choice" : "clear"]];
  if (s.selected?.kind === "coverage" || s.selected?.kind === "agent") return [["esc", "back"], ["/", "commands"]];
  if (s.selected) return [["↑↓", "select"], ...(s.w < 100 ? ([["enter", "details"]] as Pairs) : []), ["esc", "back"], ["/", "commands"]];
  return [
    ["↑↓", totalItems(s) ? "select" : "scroll"],
    ...(s.filter ? [["esc", "clear filter"]] : live ? [["esc", "twice to stop"]] : []) as Pairs,
    ["/", "commands"],
    ["?", "keys"],
  ];
}

/** Command autocomplete popup matching OpenCode Autocomplete (shared by main, start, and /runs screens). */
function menuPopup(s: State, w: number, maxRows: number): { lines: string[]; hits: Array<{ offset: number; command: string }> } {
  const menu = matching(s);
  if (!menu.length || maxRows <= 0) return { lines: [], hits: [] };
  const chosen = clamp(s.menu, menu.length);
  return renderCommandPopup(s.look, menu.map(([c, note]) => [c, t(note)]), chosen, w, maxRows);
}

/** Overlays drawn above the input field (notices, key help, command popup, argument hint) within `room` rows. */
function overlay(s: State, w: number, room: number): { lines: string[]; menuOffset: number; menuHeight: number; menuHits: Array<{ offset: number; command: string }> } {
  const { look } = s;
  const lines: string[] = [];
  let menuOffset = -1;
  let menuHeight = 0;
  let menuHits: Array<{ offset: number; command: string }> = [];
  if (s.help && room > 1) {
    const rows = HELP.slice(0, room - 1).map(([key, text]) => clip(`  ${pad(look.chosen(maybe(key)), 13)}${look.dim(t(text))}`, w));
    lines.push(...(look.color ? rows.map((l) => look.surface(l, w)) : rows), "");
  }
  if (matching(s).length && room - lines.length > 0) {
    const popup = menuPopup(s, w, room - lines.length);
    if (popup.lines.length) {
      menuOffset = lines.length;
      menuHeight = popup.lines.length;
      menuHits = popup.hits;
      lines.push(...popup.lines);
    }
  } else {
    const hint = argumentHint(s);
    if (hint && room - lines.length > 1) lines.push(look.color ? look.surface(`  ${pad(look.dim(hint), w - 4)}  `, w) : clip(`  ${look.dim(hint)}`, w), "");
  }
  const spare = room - lines.length;
  if (s.notice.length && spare > 2) {
    const rawNotice = noticeLines(look, s.notice, w - 4, Math.min(5, spare - 2));
    const notice = look.color ? [...rawNotice.map((l) => look.field(l, w)), ""] : [...rawNotice.map(indent), ""];
    lines.unshift(...notice);
    if (menuOffset >= 0) menuOffset += notice.length;
  }
  return { lines, menuOffset, menuHeight, menuHits };
}

/** Vertical layout calculation for the main session view (shared by rendering and mouse hit-testing). */
function layout(s: State) {
  const { look } = s;
  const { w, left } = listPane(s);
  const header = headerLine(s, w - 4, left);
  const top = ["", indent(header.line), ""];
  const leftFoot = s.mouseCapture ? "" : look.warn("mouse:off");
  const room = Math.max(0, w - 4 - (leftFoot ? width(leftFoot) + 2 : 0));
  const raw = s.live?.stopping ? `${look.strong(t("Stopping…"))}   ${look.hint("ctrl+c", t(s.live.leaving ? "quit now" : "quit without waiting"))}` : hints(look, s, bar(s, matching(s).length > 0), room);
  const keys = width(raw) > room ? clip(raw, room) : raw;
  const end = [indent(leftFoot ? spread(leftFoot, keys, w - 4) : keys)];
  const input = prompt(s, w, s.h - top.length - 1 - end.length);
  const avail = Math.max(0, s.h - top.length - 1 - input.lines.length - end.length);
  const over = overlay(s, w, avail);
  return { w, left, top, coverageHit: header.coverageHit, above: over.lines, over, input, end, height: Math.max(0, avail - over.lines.length) };
}

/** Maximum height for the start screen list (shows up to 8 past runs before scrolling). */
const HOME_LIST = RUNS_AT + 8;

/** Start screen vertical layout modeled after OpenCode home: prompt centered vertically, logo above, recent runs below. */
function homeLayout(s: State) {
  const { look } = s;
  const { w, left } = centered(s);
  const top = startHead(s, w);
  const foot = startFoot(s, s.w - 4);
  const input = prompt(s, w, s.h - top.length - 2);
  const size = input.lines.length;
  // Anchor vertical centering on the 1-line prompt height (3 rows with padding) so the logo doesn't jump as text wraps or prompts open.
  const middle = Math.round((s.h - 3) / 2);
  const at = Math.max(top.length, Math.min(middle, s.h - size - (s.choosing ? foot.length + 2 : 1)));
  const keys = hints(look, s, bar(s, matching(s).length > 0), w - 2);
  const room = w - 2 - width(keys) - 3;
  const place = hasFoot(s) && !s.choosing && room >= 8 ? look.dim(tail(shorten(s.source.folder, s.home), room)) : "";
  const before = [...Array<string>(at - top.length).fill(""), ...top, ...input.lines, place ? `  ${spread(place, keys, w - 2)}` : `  ${keys}`, ""];
  const avail = Math.max(0, s.h - before.length - foot.length);
  const over = overlay(s, w, avail);
  const height = Math.min(HOME_LIST, avail - over.lines.length);
  const cursor: [number, number] | undefined = input.cursor && [at + input.cursor[0], left + input.cursor[1]];
  const menuTop = over.menuOffset >= 0 ? before.length + over.menuOffset : -1;
  const menu: MenuBox | undefined = menuTop >= 0
    ? { left, top: menuTop, width: w, height: over.menuHeight, hits: over.menuHits.map((h) => ({ row: menuTop + h.offset, command: h.command })) }
    : undefined;
  return { w, left, foot, cursor, before: [...before, ...over.lines], height, menu };
}

export function bodyBounds(s: State): { top: number; height: number } {
  if (s.starting) {
    const { before, height } = homeLayout(s);
    return { top: before.length, height };
  }
  const { top, height } = layout(s);
  return { top: top.length, height };
}

export const startListRow = (s: State) => bodyBounds(s).top;

function homeView(s: State): View {
  const { w, left, foot, cursor, before, height, menu } = homeLayout(s);
  const lines = [...before, ...startLines(s, w, height).slice(0, height)].map((l) => `${" ".repeat(left)}${pad(l, w)}`);
  const gap = Math.max(0, s.h - lines.length - foot.length);
  return {
    lines: [...lines, ...Array<string>(gap).fill(""), ...foot.map((l) => `  ${l}`)].slice(0, s.h),
    cursor,
    mouse: s.mouseCapture,
    max: 0,
    menu,
  };
}

/** Row count of the header band (includes 1 blank padding row above and below text). */
const BAND = 3;

function main(s: State): View {
  const { w, left, top, coverageHit, above, over, input, end, height } = layout(s);
  const feed = sessionFeed(s, w, height);
  const body = Array.from({ length: height }, (_, i) => feed.lines[i] ?? "");
  const margin = " ".repeat(left);
  const before = [...top, ...body, "", ...above];
  const all = [...before, ...input.lines, ...end];
  const cursor: [number, number] | undefined = input.cursor && [before.length + input.cursor[0], left + input.cursor[1]];
  const detail = detailPanel(s, left + w + 2);
  const menuTop = over.menuOffset >= 0 ? top.length + body.length + 1 + over.menuOffset : -1;
  const menu: MenuBox | undefined = menuTop >= 0
    ? { left, top: menuTop, width: w, height: over.menuHeight, hits: over.menuHits.map((h) => ({ row: menuTop + h.offset, command: h.command })) }
    : undefined;
  return {
    lines: Array.from({ length: s.h }, (_, i) => `${margin}${pad(all[i] ?? "", w)}${detail ? `  ${detail.lines[i]}` : ""}`),
    cursor,
    mouse: s.mouseCapture,
    max: feed.max, feed, detail, coverageHit, menu,
  };
}

/** Centers a panel-free screen horizontally and paints the top BAND rows as the header band. */
const placed = (s: State, lines: string[]) => {
  const { w, left } = centered(s);
  return lines.map((l, i) => `${" ".repeat(left)}${i < BAND ? s.look.band(l, w) : pad(l, w)}`);
};

function picker(s: State): View {
  const { look, runs } = s;
  const { w, left } = centered(s);
  const typing = s.input.startsWith("/");
  const menu = typing ? matching(s) : [];
  const inputBox = typing ? textPrompt(s, w, "Type / for commands") : undefined;
  const notice = s.notice.length ? [...noticeLines(look, s.notice, w - 4).map(indent), ""] : [];
  const keys: Pairs = typing
    ? [...(menu.length ? [["↑↓", "select"]] : []) as Pairs, ["enter", "run"], ["esc", "clear"]]
    : [...(runs.length ? [["↑↓", "select"], ["enter", "open"]] : []) as Pairs, ...(s.run ? [["esc", "back"], ["/", "commands"]] : [["/", "commands"], ["ctrl+c", "twice to quit"]]) as Pairs];
  const end = [hints(look, s, keys, w), ...(s.h >= 30 ? [""] : [])];
  const maxMenu = typing ? Math.max(0, s.h - 10 - (inputBox?.lines.length ?? 0) - end.length) : 0;
  const popup = typing && menu.length && maxMenu > 0 ? menuPopup(s, w, maxMenu) : { lines: [], hits: [] };
  const menuBlock = popup.lines;
  const bottom = ["", ...notice, ...menuBlock, ...(inputBox?.lines ?? []), ...end];
  const size = Math.max(1, s.h - 4 - bottom.length);
  const { from, lines: list } = runRows(s, typing ? -1 : s.row, size, w, true);
  const headLines = [
    "", spread(`${look.accent("plastic")}  ${look.strong(t("Past runs"))}`, look.dim(runs.length > size ? t("{0} of {1}", `${from + 1}-${from + list.length}`, runs.length) : String(runs.length)), w - 4), "", "",
    ...(runs.length ? list : [indent(t("No runs yet.")), indent(`${look.dim(t("Start one with"))} plastic scan <dir>`)]),
  ];
  const space = Math.max(0, s.h - headLines.length - bottom.length);
  const all = [...headLines, ...Array<string>(space).fill(""), ...bottom];
  const menuTop = popup.lines.length ? headLines.length + space + 1 + notice.length : -1;
  const menuBox: MenuBox | undefined = menuTop >= 0
    ? { left, top: menuTop, width: w, height: popup.lines.length, hits: popup.hits.map((h) => ({ row: menuTop + h.offset, command: h.command })) }
    : undefined;
  const inputRow = inputBox ? headLines.length + space + 1 + notice.length + menuBlock.length : -1;
  const cursor: [number, number] | undefined = inputBox && [inputRow + inputBox.cursor[0], left + inputBox.cursor[1]];
  return { lines: placed(s, all), cursor, mouse: s.mouseCapture, max: 0, menu: menuBox };
}

function baseView(s: State): View {
  if (s.starting) return homeView(s);
  return s.run && !s.picking ? main(s) : picker(s);
}

function settingsView(s: State): View {
  const menu = s.configuring!;
  const inner = dialogInnerWidth(s.w, "medium");
  const room = dialogBodyRoom(s.h, true);
  const { lines: body, hits } = settingsDialog(s.look, menu, inner, room, Boolean(s.live));
  const act: Pairs = menu.row < SETTING_ITEMS.length ? [["←→ / enter", "toggle"]] : menu.provider?.open ? [["enter", "change"]] : [];
  const footer = hints(s.look, s, [...act, ["esc", "back"]], inner, true);
  const dlg = renderDialog(s.look, {
    title: t("Settings"),
    body,
    hits,
    footer,
    w: s.w,
    h: s.h,
    size: "medium",
    background: baseView(s).lines,
  });
  return { lines: dlg.lines, mouse: s.mouseCapture, max: 0, dialog: dlg.box };
}

function setupView(s: State): View {
  const setup = s.setup!;
  const inner = dialogInnerWidth(s.w, "large");
  const room = dialogBodyRoom(s.h, true);
  const { lines: body, cursor, hits } = setupDialog(s.look, setup, inner, room, (path) => shorten(path, s.home));
  const footer = hints(s.look, s, setupKeys(setup), inner, true);
  const dlg = renderDialog(s.look, {
    title: setupTitle(setup),
    body,
    hits,
    footer,
    cursor,
    w: s.w,
    h: s.h,
    size: "large",
    background: setup.only ? undefined : baseView(s).lines,
  });
  return { lines: dlg.lines, cursor: dlg.cursor, mouse: s.mouseCapture, max: 0, dialog: dlg.box };
}

function detailModalView(s: State): View {
  const inner = dialogInnerWidth(s.w, "large");
  const room = dialogBodyRoom(s.h, true);
  const content = detailContent(s, inner);
  if (!content) return baseView(s);
  const { label, key, all } = content;
  const over = all.length > room;
  const bodyRoom = over ? Math.max(1, room - 1) : room;
  const max = Math.max(0, all.length - bodyRoom);
  const at = s.detail.key === key ? Math.max(0, Math.min(max, s.detail.at)) : 0;
  const body = [...all.slice(at, at + bodyRoom), ...(over ? [under(s.look, max, at)] : [])];
  const footer = hints(s.look, s, [...(max > 0 ? ([["↑↓", "scroll"]] as Pairs) : []), ["esc", "back"]], inner, true);
  const dlg = renderDialog(s.look, {
    title: label,
    body,
    footer,
    w: s.w,
    h: s.h,
    size: "large",
    background: baseView(s).lines,
  });
  return {
    lines: dlg.lines,
    mouse: s.mouseCapture,
    max: 0,
    dialog: dlg.box,
    detail: { lines: [], key, at, max, left: dlg.box.left, width: dlg.box.width, closeRow: dlg.box.closeRow, closeCol: dlg.box.closeCol },
  };
}

export function view(s: State): View {
  if (isTooSmall(s)) return { lines: ["", ` ${t("Terminal too small ({0}×{1}, needs 60×20)", s.w, s.h)}`], mouse: s.mouseCapture, max: 0 };
  if (s.setup) return setupView(s);
  if (s.configuring) return settingsView(s);
  if (hasDetailModal(s)) return detailModalView(s);
  return baseView(s);
}

export function render(state: State, w = state.w, h = state.h): Frame {
  const { lines, cursor, mouse } = view({ ...state, w, h });
  return { lines: state.look.paint(lines, w, h), cursor, mouse };
}

/** Final plain-text summary printed to the terminal after the UI exits. */
export function summary(s: State): string[] {
  const { run, live, last, lost } = s;
  const scanning = isScanning(s);
  const tail = lost ? [lost] : [];
  if (!run) return tail;
  if (scanning && !live!.ready) return [t("The scan of {0} was stopped before it started.", run.target)];
  const { report, count, units, undone } = run;
  const sure = run.findings.filter((f) => f.status === "confirmed");
  const most = 20;
  const later = run.laterUsd + (scanning ? 0 : live?.spentUsd ?? 0);
  const summarySpent = scanning ? live!.spentUsd : report.cost.spentUsd;
  const summaryLimit = report.cost.limitUsd;
  const summaryCost =
    summaryLimit !== null && Number.isFinite(summaryLimit) && summaryLimit > 0
      ? `${usd(summarySpent)} / ${usd(summaryLimit)}`
      : usd(summarySpent);
  return [
    t(report.complete ? "{0}  complete  {1}  {2}" : "{0}  INCOMPLETE  {1}  {2}", run.target, scanning ? span(live!.seconds) : run.duration, summaryCost), "",
    count.confirmed ? t("Confirmed bugs: {0}", count.confirmed) : t("Confirmed bugs: 0 (this does not mean there are no bugs)"),
    ...sure.slice(0, most).flatMap((f) => [`  ${MARK.confirmed} ${pad(maybe(SHORT[f.data.candidate.severity] ?? "?"), 4)}  ${f.id}  ${f.title}`, `      ${f.place}`]),
    ...(sure.length > most ? [`  ${t("and {0} more", sure.length - most)}`] : []),
    t("Unverified candidates: {0}", count.open + count.verifying),
    ...(count.undecided ? [t("Undecided candidates: {0} (investigated, but the result was not clear)", count.undecided)] : []),
    ...(undone ? [t("Work units not done: {0} of {1}", undone, units.length)] : []),
    ...(later || report.verifications?.length ? [t("Later verification: {0}", usd(later))] : []),
    ...(last ? [last] : []),
    scanning ? t("The scan was closed before its report was saved.") : run.running ? t("The scan is still running, so its report is not saved yet.") : t("Report: {0}", run.path),
    ...tail,
  ];
}
