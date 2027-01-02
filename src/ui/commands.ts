// Slash command definitions, completion, argument hints, and execution.
import { DEFAULT_SETTINGS } from "../cli/settings.ts";
import type { TriageStatus } from "../contracts.ts";
import { t, type Text } from "../i18n/index.ts";
import { type CopyMode, findingCopyText, TRIAGE_LABEL } from "./details.ts";
import { assign, runningAgents } from "./live.ts";
import { clamp, filteredFindings, groupedFindings } from "./query.ts";
import type { GroupBy, State } from "./results.ts";
import { viewOf } from "./run.ts";
import { clip, flat } from "./screen.ts";
import { openSettings } from "./settings.ts";

export const COMMANDS: Array<[string, Text]> = [
  ["/stop", "Pause the scan"],
  ["/resume", "Resume a paused or stopped scan"],
  ["/filter", "Filter findings by status, severity, or text"],
  ["/group", "Group findings by status, file, or unit"],
  ["/triage", "Set triage status on selected finding"],
  ["/copy", "Copy the selected item or report path"],
  ["/verify", "Check the unverified candidates"],
  ["/mouse", "Toggle terminal mouse capture (for text selection)"],
  ["/setting", "Configure sandbox settings"],
  ["/runs", "Open a past run"],
  ["/new", "Scan a folder or a GitHub repository"],
  ["/quit", "Quit"],
];

export const ALWAYS = ["/setting", "/runs", "/new", "/quit", "/mouse"];
export const NEEDS_ARG = new Set(["/filter", "/triage"]);
const GROUP_CYCLE: readonly GroupBy[] = ["status", "file", "unit"];
const COPY_MODES: readonly CopyMode[] = ["all", "repro", "path", "md"];
const TRIAGE_ORDER: readonly TriageStatus[] = ["open", "accepted", "dismissed", "fixed"];
const TRIAGE_STATUSES = new Set<TriageStatus>(TRIAGE_ORDER);

const FILTER_PREFIXES = ["status:", "severity:", "triage:", "file:", "unit:"] as const;
const FILTER_VALUES: Readonly<Record<string, readonly string[]>> = {
  status: ["confirmed", "open", "undecided", "ruled_out", "withdrawn"],
  severity: ["critical", "high", "medium", "low"],
  sev: ["critical", "high", "medium", "low"],
  triage: ["open", "accepted", "dismissed", "fixed"],
};

export const named = (text: string) => (text === "/settings" ? "/setting" : text);

/** Slash commands available in the current screen state that match the typed prefix. */
export function matching(s: State): Array<[string, Text]> {
  if (!s.input.startsWith("/")) return [];
  const onRun = Boolean(s.run) && !s.starting && !s.picking;
  const scanning = s.live?.kind === "scan";
  const canResume =
    (scanning && Boolean(s.live?.kind === "scan" && s.live.paused)) ||
    (!s.live && onRun && Boolean(s.run && !s.run.report.complete && !s.run.running && s.source.resume));
  return COMMANDS.filter(
    ([c]) =>
      c.startsWith(named(s.input)) &&
      (c !== "/stop" || scanning) &&
      (c !== "/resume" || canResume) &&
      (onRun || ALWAYS.includes(c)),
  );
}

/** Short syntax hint shown above the prompt while typing arguments for a command. */
export function argumentHint(s: State): string | undefined {
  if (!s.input.startsWith("/") || !s.input.includes(" ")) return undefined;
  const [raw = ""] = s.input.trimStart().split(/\s+/);
  const name = named(raw);
  if (name === "/filter") return t("Filter syntax: status: severity: triage: file: unit: or text (Tab to complete)");
  if (name === "/triage") return t("Triage: open | accepted | dismissed | fixed [note] (Tab to complete)");
  if (name === "/group") return t("Group: status | file | unit (Tab to complete)");
  if (name === "/copy") return t("Copy: all | repro | path | md (Tab to complete)");
  if (name === "/verify") return t("Verify: leave empty for all, or this / <id,...> (Tab to complete)");
  return undefined;
}

/** Returns the first candidate matching `current` as a prefix, or cycles to the next entry on an exact match. */
function cycleMatch(candidates: readonly string[], current: string): string | undefined {
  if (!candidates.length) return undefined;
  const lower = current.toLowerCase();
  const exact = candidates.findIndex((c) => c.toLowerCase() === lower);
  if (exact >= 0) return candidates[(exact + 1) % candidates.length];
  const matched = candidates.filter((c) => c.toLowerCase().startsWith(lower));
  return matched[0];
}

/** Tab-completes a slash command argument; returns undefined if no completion applies. */
export function completeArgument(s: State): string | undefined {
  const m = /^(\/\S+)\s+(.*)$/.exec(s.input);
  if (!m) return undefined;
  const name = named(m[1]!);
  const rest = m[2]!;
  if (name === "/triage" && !rest.includes(" ")) {
    const next = cycleMatch(TRIAGE_ORDER, rest);
    return next ? `${m[1]} ${next}` : undefined;
  }
  if (name === "/copy" && !rest.includes(" ")) {
    const next = cycleMatch(COPY_MODES, rest);
    return next ? `${m[1]} ${next}` : undefined;
  }
  if (name === "/group" && !rest.includes(" ")) {
    const next = cycleMatch(GROUP_CYCLE, rest);
    return next ? `${m[1]} ${next}` : undefined;
  }
  if (name === "/verify" && !rest.includes(" ")) {
    const openIds = (s.run?.findings ?? []).filter((f) => f.status === "open").map((f) => f.id);
    const options = [...(s.selected?.kind === "finding" ? ["this"] : []), ...openIds];
    const next = cycleMatch(options, rest);
    return next ? `${m[1]} ${next}` : undefined;
  }
  if (name === "/filter") {
    const parts = rest.split(/\s+/);
    const last = parts.pop() ?? "";
    const prefix = parts.length ? `${parts.join(" ")} ` : "";
    const colon = last.indexOf(":");
    if (colon >= 0) {
      const key = last.slice(0, colon).toLowerCase();
      const val = last.slice(colon + 1);
      const pool = FILTER_VALUES[key]
        ?? (key === "file" ? [...new Set((s.run?.findings ?? []).map((f) => f.data.candidate.file))] : undefined)
        ?? (key === "unit" ? (s.run?.units ?? []).map((u) => u.id) : undefined);
      const next = pool ? cycleMatch(pool, val) : undefined;
      return next ? `${m[1]} ${prefix}${key}:${next}` : undefined;
    }
    const next = cycleMatch(FILTER_PREFIXES, last);
    return next ? `${m[1]} ${prefix}${next}` : undefined;
  }
  return undefined;
}

const reason = (error: unknown) => flat((error as Error)?.message ?? error, 300);

export function copyCurrent(s: State, rawMode = ""): State {
  const run = s.run;
  if (!run) return { ...s, notice: [t("Nothing to copy")] };
  const arg = rawMode.trim().toLowerCase();
  const mode: CopyMode = arg === "repro" || arg === "path" || arg === "md" ? arg : "all";
  if (s.selected?.kind === "finding") {
    const row = groupedFindings(s)[s.selected.index];
    if (!row) return { ...s, notice: [t("No finding is selected")] };
    const text = findingCopyText(row, mode);
    if (!text) return { ...s, notice: [t("This finding has no reproduction code")] };
    const label = mode === "repro" ? "Copied reproduction code to clipboard" : mode === "path" ? "Copied location to clipboard" : mode === "md" ? "Copied Markdown to clipboard" : "Copied finding to clipboard";
    return { ...s, pendingCopy: text, notice: [t(label), mode === "path" ? row.place : `${row.id}  ${clip(row.title, 70)}`] };
  }
  return { ...s, pendingCopy: run.path, notice: [t("Copied report path to clipboard"), run.path] };
}

export function triageCurrent(s: State, arg: string, follow: (before: State, next: State) => State): State {
  const run = s.run;
  if (!run || s.selected?.kind !== "finding") return { ...s, notice: [t("Select a finding first")] };
  const row = groupedFindings(s)[s.selected.index];
  if (!row) return { ...s, notice: [t("Select a finding first")] };
  const [rawStatus = "", ...noteParts] = arg.trim().split(/\s+/);
  const status = rawStatus.toLowerCase() as TriageStatus;
  if (!TRIAGE_STATUSES.has(status)) return { ...s, notice: [t("Usage: /triage <open|accepted|dismissed|fixed> [note]")] };
  const note = noteParts.join(" ").trim() || undefined;
  if (!s.source.triage) return { ...s, notice: [t("Triage could not be saved")] };
  try {
    const updated = s.source.triage(run.id, row.id, status, note);
    const nextRun = assign(viewOf(run.id, updated, run.path, run), runningAgents(s.live));
    return follow(s, { ...s, run: nextRun, notes: new Map(), notice: [t("Triage updated: {0}", `${row.id} → ${t(TRIAGE_LABEL[status])}`)] });
  } catch (error) {
    return { ...s, notice: [t("Triage could not be saved"), reason(error)] };
  }
}

export interface CommandActions {
  quit: (s: State) => State | undefined;
  verify: (s: State, budgetUsd?: number, targetIds?: readonly string[]) => State;
  resume: (s: State, budgetUsd?: number) => State;
  hush: (s: State) => State;
  openStart: (s: State) => State;
  follow: (before: State, next: State) => State;
}

const jobName = (kind: "scan" | "verify") => t(kind === "scan" ? "scan" : "verification");

export function executeCommand(before: State, line: string, actions: CommandActions): State | undefined {
  const [typed = "", ...rest] = line.trim().split(/\s+/);
  const name = named(typed);
  const arg = rest.join(" ");
  if (!before.run && !ALWAYS.includes(name)) return { ...before, notice: [t("No run is open"), t("Choose one from the list first.")] };
  const s: State = { ...before, starting: before.starting && ALWAYS.includes(name), picking: before.picking && ALWAYS.includes(name) };
  if (name === "/quit") return actions.quit(s);
  if (name === "/verify") {
    const target = arg.trim();
    if (target === "this" || target === "one") {
      if (s.selected?.kind !== "finding") return { ...s, notice: [t("Select a finding first")] };
      const row = groupedFindings(s)[s.selected.index];
      return row ? actions.verify(s, undefined, [row.id]) : { ...s, notice: [t("Select a finding first")] };
    }
    if (/^\$?\d+(?:\.\d+)?$/.test(target)) {
      const amount = Number(target.replace(/^\$/, ""));
      if (!(amount > 0) || !Number.isFinite(amount)) return { ...s, notice: [t("Enter a positive amount, such as /verify 1")] };
      return actions.verify(s, amount);
    }
    if (target) return actions.verify(s, undefined, target.split(",").map((x) => x.trim()).filter(Boolean));
    return actions.verify(s);
  }
  if (name === "/stop") return actions.hush(s);
  if (name === "/resume") {
    const raw = arg.trim().replace(/^\$/, "");
    const amount = raw ? Number(raw) : undefined;
    if (amount !== undefined && (!(amount > 0) || !Number.isFinite(amount))) {
      return { ...s, notice: [t("Enter a positive amount, such as /resume 1")] };
    }
    return actions.resume(s, amount);
  }
  if (name === "/setting") {
    return { ...s, configuring: openSettings(s.source.settings?.() ?? DEFAULT_SETTINGS, s.source.provider) };
  }
  if (name === "/copy") return copyCurrent(s, arg);
  if (name === "/triage") return triageCurrent(s, arg, actions.follow);
  if (name === "/group") {
    const wanted = arg.trim().toLowerCase() as GroupBy;
    const nextGroup: GroupBy = GROUP_CYCLE.includes(wanted) ? wanted : GROUP_CYCLE[(GROUP_CYCLE.indexOf(s.groupBy) + 1) % GROUP_CYCLE.length]!;
    const grouped: State = { ...s, groupBy: nextGroup, notice: [t("Group by: {0}", t(nextGroup))] };
    return s.selected ? actions.follow(s, grouped) : { ...grouped, scroll: 0, top: 0 };
  }
  if (name === "/mouse") {
    const mouseCapture = !s.mouseCapture;
    if (s.source.setSettings) {
      const current = s.source.settings?.() ?? DEFAULT_SETTINGS;
      s.source.setSettings({ ...current, mouse: mouseCapture });
    }
    return { ...s, mouseCapture, notice: [t(mouseCapture ? "Mouse capture enabled" : "Mouse capture disabled (drag to select text)")] };
  }
  if (name === "/filter") {
    const next: State = { ...s, filter: arg, scroll: 0, top: 0, detail: { key: "", at: 0 } };
    if (!arg) return { ...next, selected: undefined, notice: [t("Filter cleared")] };
    const matched = filteredFindings(next);
    return {
      ...next,
      selected: matched.length ? { kind: "finding", index: 0 } : undefined,
      notice: matched.length ? [] : [`${t("Filter:")} ${arg}`, t("{0} of {1} findings shown (Esc to clear).", 0, s.run!.findings.length)],
    };
  }
  if (s.live && (name === "/runs" || name === "/new")) {
    return { ...s, notice: [t("A {0} is running", jobName(s.live.kind)), t(name === "/new" ? "To start another scan, stop it first or wait until it ends." : "To open another run, stop it first or wait until it ends.")] };
  }
  if (name === "/new") return actions.openStart(s);
  if (name === "/runs") return { ...s, picking: true, starting: false, row: 0, runs: s.source.runs() };
  return { ...s, notice: line.startsWith("/") ? [t("Unknown command: {0}", line), t("Type / to see the commands.")] : [t("Only commands work here"), t("Type / to see them.")] };
}

/** Tab-completes the selected command from the popup menu. */
export function completeFromMenu(s: State): { input: string; cursor: number } | undefined {
  const menu = matching(s);
  if (!menu.length) return undefined;
  const picked = menu[clamp(s.menu, menu.length)]![0];
  const input = NEEDS_ARG.has(picked) ? `${picked} ` : picked;
  return { input, cursor: [...input].length };
}
