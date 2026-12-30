// State and display helpers for live scans and verifications. Applies events purely without running jobs directly.
import type { AgentInfo, ScanEvent, ScanMode, VerifyEvent } from "../contracts.ts";
import { many, t } from "../i18n/index.ts";
import { arrange, type FindingRow, type RunView, rowOf, statusOf, tally } from "./run.ts";
import { activity, findingMark, HELD } from "./details.ts";
import { type Paused, pause } from "./pause.ts";
import { clip, flat, type Look, pad, width, wrap } from "./screen.ts";
import type { Selection } from "./results.ts";

export interface LogEntry {
  seconds: number;
  text: string;
}

interface Working {
  limitUsd: number;
  spentUsd: number;
  seconds: number;
  /** Animation frame counter. */
  beat: number;
  /** True once setup finishes and scanning/verification begins. */
  ready: boolean;
  /** Most recent notes, newest last (used on compact views). */
  notes: string[];
  /** Progress log stream, newest last. */
  logs: LogEntry[];
  /** High-water mark of concurrent agents so rows below don't jump as agents finish. */
  slots: number;
  stopping: boolean;
  /** Close the UI automatically once the job finishes stopping. */
  leaving: boolean;
}
export interface Agent extends AgentInfo {
  doing: string;
  /** Last tool action before returning to "Thinking", so fast (~20ms) reads/searches stay visible. */
  lastTool?: string;
  /** Lifecycle state shown in the live agent list. */
  status: "running" | "done";
  /** Elapsed second when this agent started. */
  startedAt: number;
  /** Recent activity entries for this agent, newest last. */
  history: LogEntry[];
}
/** `ids` are the candidates being verified; `targeted` is true for explicit single/subset verification. */
export interface Verifying extends Working {
  kind: "verify";
  ids: ReadonlySet<string>;
  targeted?: boolean;
  agents: Agent[];
}
/** `agents` keeps chief first, followed by others in start order (retains up to MAX_AGENTS including completed ones). */
export interface Scanning extends Working {
  kind: "scan";
  target: string;
  /** Scan depth chosen when starting a new scan. */
  mode?: ScanMode | undefined;
  /** Existing runId when resuming a stopped or interrupted scan. */
  resumeRunId?: string;
  agents: Agent[];
  /** Present when paused due to budget exhaustion or /stop, awaiting user decision. */
  paused?: Paused | undefined;
  /** Pending user decision not yet forwarded to the running ScanJob. */
  order?: { addUsd: number } | "pause" | "finish" | undefined;
  /** True once the user chose to finish with results so far. */
  finishing?: boolean;
  /** Budget for post-scan verification (0 skips verification). */
  verifyUsd?: number;
}
export type Live = Verifying | Scanning;
export type LiveEvent = VerifyEvent | ScanEvent;

const MAX_NOTES = 3;
const MAX_LOGS = 40;
const MAX_AGENTS = 60;
const MAX_AGENT_HISTORY = 30;
const fresh = (limitUsd: number): Working => ({ limitUsd, spentUsd: 0, seconds: 0, beat: 0, ready: false, notes: [], logs: [], slots: 0, stopping: false, leaving: false });
const pushHistory = (history: readonly LogEntry[], seconds: number, text: string): LogEntry[] => {
  if (!text || text === "Thinking") return [...history];
  if (history.at(-1)?.text === text) return [...history];
  return [...history, { seconds, text }].slice(-MAX_AGENT_HISTORY);
};
export const beginVerify = (ids: readonly string[], limitUsd: number, targeted = false): Verifying => ({
  ...fresh(limitUsd), kind: "verify", ids: new Set(ids), ...(targeted && { targeted }), agents: [],
});
export const beginScan = (target: string, limitUsd: number, mode?: ScanMode | undefined): Scanning => ({
  ...fresh(limitUsd), kind: "scan", target, ...(mode && { mode }), agents: [],
});
export const beginResume = (runId: string, target: string, limitUsd: number): Scanning => ({
  ...beginScan(target, limitUsd),
  resumeRunId: runId,
});

/** Returns only currently running agents. */
export const runningAgents = (live: Live | undefined): Agent[] => (live ? live.agents.filter((a) => a.status === "running") : []);

export function advance(before: Live, run: RunView, events: readonly LiveEvent[]): { live: Live; run: RunView } {
  const live = { ...before };
  for (const e of events) {
    if (e.type === "note") {
      const text = flat(e.message);
      if (text) {
        live.notes = [...live.notes, text].slice(-MAX_NOTES);
        live.logs = [...live.logs, { seconds: live.seconds, text }].slice(-MAX_LOGS);
      }
    } else if (e.type === "ready") Object.assign(live, { ready: true, notes: [], logs: [] });
    else if (e.type === "cost") live.spentUsd = Number(e.spentUsd) || 0;
    else if (live.kind === "scan" && e.type === "paused") Object.assign(live, { paused: pause(e), slots: 0 });
    else if (live.kind === "scan" && e.type === "held") live.paused &&= { ...live.paused, ...(live.paused.asked && { asked: "held" }) };
    else if (live.kind === "scan" && e.type === "resumed") Object.assign(live, { paused: undefined, limitUsd: Number(e.limitUsd) || live.limitUsd });
  }
  const next = live.kind === "scan" ? staff(live, run, events as ScanEvent[]) : check(live, run, events as VerifyEvent[]);
  const activeCount = live.kind === "scan" ? runningAgents(live).length : next.count.verifying;
  live.slots = Math.max(live.slots, activeCount);
  return { live, run: next };
}

/** Applies verification events to finding rows and agent histories. */
function check(live: Verifying, run: RunView, events: readonly VerifyEvent[]): RunView {
  const rows = new Map(run.findings.map((f) => [f.data.candidate.id, f]));
  const agents = new Map(live.agents.map((a) => [a.id, a]));
  let moved = false;
  const set = (id: string, change: (row: FindingRow) => FindingRow) => {
    const row = rows.get(id);
    if (!row) return;
    rows.set(id, change(row));
    moved = true;
  };
  for (const e of events) {
    if (e.type === "ready") live.ids = new Set(e.ids);
    else if (e.type === "started") {
      set(e.id, (row) => ({ ...row, status: "verifying", doing: "" }));
      agents.set(e.id, { id: e.id, role: "verifier", subject: e.id, doing: "", status: "running", startedAt: live.seconds, history: [] });
    } else if (e.type === "activity") {
      const text = flat(e.text);
      set(e.id, (row) => (row.status === "verifying" ? { ...row, doing: text } : row));
      const a = agents.get(e.id);
      if (a && a.status === "running") {
        const lastTool = text && text !== "Thinking" ? text : a.lastTool;
        agents.set(e.id, { ...a, doing: text, ...(lastTool && { lastTool }), history: pushHistory(a.history, live.seconds, text) });
      }
    } else if (e.type === "ended") {
      set(e.id, (row) => rowOf(e.finding, row.at));
      const a = agents.get(e.id);
      if (a) agents.set(e.id, { ...a, status: "done", doing: t(e.finding.verdict.status === "confirmed" ? "Confirmed" : e.finding.verdict.status === "ruled_out" ? "Ruled out" : "Undecided") });
    }
  }
  live.agents = [...agents.values()].slice(-MAX_AGENTS);
  return moved ? arrange(run, [...rows.values()]) : run;
}

/** Applies agent start/end/activity events, keeping chief pinned first and bounding retained history. */
function staff(live: Scanning, run: RunView, events: readonly ScanEvent[]): RunView {
  const agents = new Map(live.agents.map((a) => [a.id, a]));
  let moved = false;
  for (const e of events) {
    if (e.type === "agent_started") agents.set(e.agent.id, { ...e.agent, doing: "", status: "running", startedAt: live.seconds, history: [] });
    else if (e.type === "agent_ended") {
      const a = agents.get(e.id);
      if (a) agents.set(e.id, { ...a, status: "done", doing: "" });
    } else if (e.type === "activity" && agents.get(e.id)?.status === "running") {
      const a = agents.get(e.id)!;
      const text = flat(e.text);
      const lastTool = text && text !== "Thinking" ? text : a.lastTool;
      agents.set(e.id, { ...a, doing: text, ...(lastTool && { lastTool }), history: pushHistory(a.history, live.seconds, text) });
    } else continue;
    moved = true;
  }
  if (!moved) return run;
  const all = [...agents.values()];
  const running = all.filter((a) => a.status === "running");
  const done = all.filter((a) => a.status === "done").slice(-Math.max(0, MAX_AGENTS - running.length));
  const combined = [...running, ...done];
  live.agents = [...combined.filter((a) => a.role === "chief"), ...combined.filter((a) => a.role !== "chief")];
  return assign(run, runningAgents(live));
}

/** Binds active agents to findings and work units, reverting to report status when idle. Reuses unchanged row objects. */
export function assign(run: RunView, agents: readonly Agent[]): RunView {
  const active = agents.filter((a) => a.status === "running");
  const verifiers = new Map(active.filter((a) => a.role === "verifier").map((a) => [a.subject, a]));
  let moved = false;
  const currentDoing = (a: Agent) => (a.doing === "Thinking" && a.lastTool ? a.lastTool : a.doing);
  const findings = run.findings.map((f) => {
    const own = statusOf(f.data);
    const agent = own === "open" ? verifiers.get(f.data.candidate.id) : undefined;
    const [status, doing] = agent ? ["verifying" as const, currentDoing(agent)] : [own, ""];
    if (f.status === status && f.doing === doing) return f;
    moved = true;
    return { ...f, status, doing };
  });
  const units = run.units.map((u) => {
    const doing = active.filter((a) => a.role === "hunter" && a.subject === u.data.unit.id).map((a) => currentDoing(a) || t("Starting"));
    return doing.join("\n") === u.doing.join("\n") ? u : { ...u, doing };
  });
  return moved ? arrange({ ...run, units }, findings) : { ...run, units };
}

/** Progress tally for the candidate IDs in the current verification run. */
export function progress(run: RunView, live: Verifying) {
  const { confirmed, ruled_out, undecided } = tally(run.findings.filter((f) => live.ids.has(f.data.candidate.id)));
  return { confirmed, ruled_out, undecided, done: confirmed + ruled_out + undecided };
}
export const outcome = ({ confirmed, ruled_out, undecided }: ReturnType<typeof progress>) =>
  [t("{0} confirmed", confirmed), t("{0} ruled out", ruled_out), t("{0} undecided", undecided)].join(t(", "));

/** True when paused and awaiting user decision (not currently stopping). */
export const isWaiting = (live: Live | undefined): boolean => live?.kind === "scan" && !!live.paused && !live.stopping;

/** True when paused via /stop and all in-flight work has finished draining. */
export const isHeld = (live: Live | undefined): boolean => live?.kind === "scan" && isWaiting(live) && live.paused?.asked === "held";

/** Status pill shown at the far right of the header (elapsed time sits immediately to its left). */
export function liveStatus({ tag }: Look, run: RunView, live: Live): string {
  const waits = isWaiting(live);
  const label = live.stopping ? t("Stopping…") : waits ? t("Paused") : live.kind === "scan" && live.finishing ? t("Finishing…") : !live.ready ? t("Preparing")
    : live.kind === "verify" ? t("Verifying {0}", `${progress(run, live).done}/${live.ids.size}`)
    : run.units.length ? t("Scanning {0}", `${run.units.length - run.undone}/${run.units.length}`) : t("Planning");
  return live.stopping ? tag.calm(label) : waits ? tag.warn(label) : tag.live(label, live.beat);
}

/** One active agent entry: `mark` is an ID/badge, `name` is the subject title (empty for chief). */
interface Activity { id: string; mark: string; name: string; doing: string; lastTool?: string | undefined }
/** Snapshot of active work. `plain` is true when `title` would only repeat the header status pill. */
export interface Now { title: string; plain: boolean; result: string; seconds: number; beat: number; spentUsd: number; limitUsd: number; active: Activity[]; slots: number; notes: string[] }

/** Aligns active agent labels into a column beside their current activity text. */
function activeRows(look: Look, now: Now, w: number): string[] {
  const labels = now.active.map((a) => (a.name ? `${pad(a.mark, MARK_WIDTH)}  ${a.name}` : a.mark));
  const maxLeft = Math.max(0, ...labels.map(width));
  const column = Math.min(Math.max(12, maxLeft), Math.max(12, Math.min(36, Math.floor(w * 0.42))));
  return now.active.map((a, i) => {
    const actW = Math.max(8, w - column - 2);
    return `${pad(clip(labels[i]!, column), column)}  ${clip(activity(look, a.doing, now.beat, a.lastTool, actW), actW)}`;
  });
}

/** Renders active agent rows with clickable Selection hit metadata. */
export function traceBlock(look: Look, run: RunView, live: Live, w: number, selectedAgentId?: string): { lines: string[]; items: Array<Selection | undefined> } {
  const inner = w - 4;
  const now = nowOf(look, run, live);
  const rows = activeRows(look, now, inner);
  const prepNote = !live.ready && now.notes.length ? wrap(now.notes.at(-1)!, inner).map(look.dim) : [];
  const lines: string[] = [];
  const items: Array<Selection | undefined> = [];
  const push = (text: string, item?: Selection) => {
    lines.push(text);
    items.push(item);
  };
  if (!now.plain) push(`  ${clip(now.title, inner)}`);
  rows.forEach((row, i) => {
    const id = now.active[i]!.id;
    push(look.row(row, selectedAgentId === id, w), { kind: "agent", id });
  });
  if (now.result) push(`  ${clip(look.dim(now.result), inner)}`);
  for (const l of prepNote) push(`  ${l}`);
  return { lines, items };
}

/** Renders active agent rows plus the latest prep note while initializing. */
export function traceLines(look: Look, run: RunView, live: Live, w: number): string[] {
  const now = nowOf(look, run, live);
  const rows = activeRows(look, now, w);
  const prepNote = !live.ready && now.notes.length ? wrap(now.notes.at(-1)!, w).map(look.dim) : [];
  return [
    ...(now.plain ? [] : [clip(now.title, w)]),
    ...rows,
    ...(now.result ? [clip(look.dim(now.result), w)] : []),
    ...prepNote,
  ];
}

const MARK_WIDTH = 6;
const kept = ({ strong, dim }: Look, text: string, doing = t("Stopping…")) => `${strong(doing)}  ${dim(t("{0}, results so far are kept", text))}`;

/** Summarizes the live state of a scan or verification for rendering. */
export const nowOf = (look: Look, run: RunView, live: Live): Now => (live.kind === "scan" ? scanNow(look, run, live) : verifyNow(look, run, live));

function scanNow(look: Look, run: RunView, live: Scanning): Now {
  const { strong, dim } = look;
  const { units, undone, findings } = run;
  const done = t("{0} of {1}", units.length - undone, many(units.length, "unit"));
  const ending = live.stopping || live.finishing;
  const held = isHeld(live);
  return {
    ...live, result: "",
    plain: live.ready && units.length > 0 && !live.paused && !ending,
    title: ending ? kept(look, units.length ? t("{0} done", done) : t("nothing was planned yet"), t(live.stopping ? "Stopping…" : "Finishing…"))
      : strong(live.paused ? (units.length ? t("Paused, {0} done", done) : t("Paused before the plan was ready")) : !live.ready ? t("Preparing to scan") : units.length ? t("Scanning {0}", done) : t("Planning the work")),
    active: runningAgents(live).map(({ id, role, subject, doing: last, lastTool }) => {
      const doing = held ? HELD : last;
      if (role === "chief") return { id, mark: "chief", name: "", doing, lastTool };
      if (role === "mapper") return { id, mark: dim("map"), name: flat(subject), doing, lastTool };
      const title = role === "hunter" ? units.find((u) => u.data.unit.id === subject)?.title : findings.find((f) => f.data.candidate.id === subject)?.title;
      return { id, mark: dim(flat(subject, 40)), name: title ?? "", doing, lastTool };
    }),
  };
}

function verifyNow(look: Look, run: RunView, live: Verifying): Now {
  const { strong } = look;
  const now = progress(run, live);
  const done = t("{0} of {1}", now.done, live.ids.size);
  return {
    ...live, plain: live.ready && !live.stopping,
    title: live.stopping ? kept(look, t("{0} verified", done)) : strong(live.ready ? t("Verifying {0}", done) : t("Preparing to verify {0}", many(live.ids.size, "candidate"))),
    result: live.ready ? t("So far: {0}", outcome(now)) : "",
    active: run.findings.filter((f) => f.status === "verifying").map((f) => ({
      id: f.data.candidate.id,
      mark: findingMark(look, f),
      name: f.title,
      doing: f.doing,
      lastTool: live.agents.find((a) => a.id === f.data.candidate.id)?.lastTool,
    })),
  };
}
