// State machine and input handlers for the results viewer, showing details in a side panel (or modal on narrow terminals).
import { DEFAULT_SCAN_MODE, normalizeScanMode } from "../agents/mode.ts";
import type { UserSettings } from "../cli/settings.ts";
import type { ScanEvent, ScanJob, ScanMode, ScanReport, TriageStatus, VerifyEvent, VerifyJob } from "../contracts.ts";
import { type Lang, many, t } from "../i18n/index.ts";
import { answer, type Ask, askBudget, askConsent, askDepth, askEffort, askModel, type AskStep, type ModelMenu, type Plan, previousStep } from "./ask.ts";
import { DEFAULT_WORKER_EFFORT, normalizeWorkerEffort } from "../model/intensity.ts";
import { COMMANDS, completeArgument, completeFromMenu, executeCommand, matching, named, NEEDS_ARG } from "./commands.ts";
import { editLine, insertLine } from "./input.ts";
import { advance, assign, beginResume, beginScan, beginVerify, isWaiting, type Live, type LiveEvent, outcome, progress, runningAgents } from "./live.ts";
import { decide, hold, pointToVerify } from "./pause.ts";
import { clamp, fromFlat, groupedFindings, sameSelection, toFlat, totalItems } from "./query.ts";
import { type RunView, viewOf } from "./run.ts";
import { createLook, flat, type Look, windowStart } from "./screen.ts";
import { activateSetting, editSettings, openSettings, refreshSettings, type SettingsMenu } from "./settings.ts";
import { beginSetup, chooseProviderRow, editSetup, type ProviderSettings, type Setup } from "./setup.ts";
import { FIRST_RUN, hasLogo, RUNS_AT, shorten } from "./start.ts";
import { KEY, type MouseEvent, parseMouse } from "./terminal.ts";
import { asking, bodyBounds, hasDetailModal, isScanning, isTooSmall, listPane, startListRow, view } from "./view.ts";

export interface RunSummary {
  id: string;
  target: string;
  startedAt: string;
  finishedAt: string | null;
  /** For unfinished runs: whether it is still active in another process or was interrupted; omitted if unknown. */
  state?: "running" | "interrupted" | undefined;
}

export interface ResultsSource {
  /** Newest first. */
  runs(): RunSummary[];
  /** Returns the in-progress report for active runs, or undefined if no report is saved. */
  load(runId: string): ScanReport | undefined;
  /** Display path of the report file. */
  reportPath(runId: string): string;
  /** Extension hook for future browser preview support: writes and opens the report in a browser. */
  openReport?(runId: string, report: ScanReport, how: { anchor?: string | undefined; running: boolean }): string;
  /** Extension hook for future browser preview support: opens a URL in a browser. */
  openUrl?(url: string): void;
  /** Unverified candidate IDs in verification order. */
  unverified(runId: string): string[];
  /** Starts verification (optional `ids` limits to specific candidates). Throws a user-facing error if it cannot start. */
  verify(runId: string, budgetUsd: number, onEvent: (event: VerifyEvent) => void, ids?: readonly string[]): VerifyJob;
  /** Starts a new scan. Throws a user-facing error if it cannot start. */
  scan(target: string, budgetUsd: number, onEvent: (event: ScanEvent) => void, mode?: ScanMode): ScanJob;
  /** Resumes a stopped or interrupted scan under the same runId. Throws a user-facing error if it cannot start. */
  resume?(runId: string, budgetUsd: number, onEvent: (event: ScanEvent) => void): ScanJob;
  /** Saves triage status for a finding and returns the updated report. */
  triage?(runId: string, findingId: string, status: TriageStatus, note?: string): ScanReport;
  /** Deletes a past run record. */
  deleteRun?(runId: string): boolean;
  /** Absolute path of the default folder offered on the start screen (current working directory). */
  readonly folder: string;
  /** Active model and endpoint displayed on the start screen; empty if config is invalid. */
  readonly connection: string;
  /** Resolves typed/pasted text to a target folder path or GitHub URL; throws a user-facing error if invalid. */
  resolveFolder(text: string): string;
  /** Tab-completes a folder path being typed. */
  completeFolder?(text: string): string | undefined;
  /** Returns matching subdirectory names for displaying multi-match hints during completion. */
  completeFolderMatches?(text: string): string[];
  /** Copies text to the system clipboard. */
  copy?(text: string): void;
  /** Returns consent prompt details if the destination host has not been approved yet; throws on invalid config. */
  consent(): Consent | undefined;
  /** Persists user consent for `host`. */
  agree(host: string): void;
  /** Current user settings. */
  settings?(): UserSettings;
  /** Persists user settings. */
  setSettings?(next: UserSettings): UserSettings;
  /** Provider and API key configuration hooks. */
  readonly provider?: ProviderSettings;
  /** Models offered at scan start for the current provider; undefined if selection is not needed. */
  models?(): ModelMenu | undefined;
  /** Saves the model chosen at scan start. */
  selectModel?(modelId: string): void;
}

/** Destination host and disclosures shown before asking for upload consent. */
export interface Consent {
  host: string;
  details: string[];
}

// ───── State ─────

export type GroupBy = "status" | "file" | "unit";
export type Selection = { kind: "finding"; index: number } | { kind: "agent"; id: string } | { kind: "coverage" };

const EMPTY_DETAIL = { key: "", at: 0 };

export interface State {
  source: ResultsSource;
  look: Look;
  home: string;
  /** Cached run summaries for the past runs list; invalidated when `until` expires or display language changes. */
  notes: Map<string, { text: string; lang: Lang; until: number }>;
  w: number;
  h: number;
  runs: RunSummary[];
  run?: RunView;
  /** Whether the past runs picker (/runs) is open. */
  picking: boolean;
  /** Whether the start screen (folder/URL picker) is open. */
  starting: boolean;
  row: number;
  /** Grouping mode for the findings list. */
  groupBy: GroupBy;
  /** Whether terminal mouse reporting is enabled (toggled via /mouse). */
  mouseCapture: boolean;
  /** Currently selected finding, active agent, or coverage header item. */
  selected?: Selection | undefined;
  /** List scroll offset when nothing is selected. */
  scroll: number;
  /** First visible row index when an item is selected. */
  top: number;
  /** Scroll offset for the detail panel, scoped to the item matching `key`. */
  detail: { key: string; at: number };
  input: string;
  /** Cursor position in code points (0..input length). */
  cursor: number;
  /** Active filter query for the findings list. */
  filter: string;
  /** Pending clipboard payload consumed and cleared by index.ts. */
  pendingCopy?: string | undefined;
  /** Whether the detail modal is open on narrow terminals (<100 columns). */
  detailModal?: boolean | undefined;
  menu: number;
  help: boolean;
  /** Tracks the first press of double-tap keys (Ctrl+C, Esc); cleared on any other key. */
  armed: string;
  /** Transient notice shown until the next keypress (lines 2+ are details). */
  notice: string[];
  /** Active pre-flight wizard (model, depth, budget, consent). */
  choosing?: Ask | undefined;
  /** Active settings modal opened via /setting. */
  configuring?: SettingsMenu | undefined;
  /** Active provider/API key setup dialog; takes precedence over all other screens. */
  setup?: Setup | undefined;
  /** Host approved by the user but not yet persisted via source.agree(). */
  agreed: string;
  /** Active scan or verification state; index.ts starts/stops the underlying job based on this. */
  live?: Live | undefined;
  /** Animation frame counter for the start screen logo. */
  beat: number;
  /** Result of the last verification in this session (preserved for exit summary after notice clears). */
  last: string;
  /** Failure reason for a scan that ended without saving a report (shown in exit summary). */
  lost: string;
}

export function createState(source: ResultsSource, env: Record<string, string | undefined>, runId?: string): State {
  const state: State = {
    source, look: createLook(env), home: env.HOME ?? "", notes: new Map(), w: 80, h: 24, runs: source.runs(), picking: true, starting: false, row: 0,
    groupBy: "status", mouseCapture: source.settings?.().mouse ?? true,
    selected: undefined, scroll: 0, top: 0, detail: EMPTY_DETAIL, input: "", cursor: 0, filter: "", menu: 0, help: false, armed: "", notice: [], agreed: "", beat: 0, last: "", lost: "",
  };
  return runId === undefined ? state : openRun(state, runId);
}

const setInput = (s: State, input: string, cursor = [...input].length): State => ({ ...s, input, cursor: Math.max(0, Math.min([...input].length, cursor)), menu: 0 });

// Auto-close the narrow detail modal once the terminal widens to >=100 columns where the side panel appears.
export const resize = (s: State, w: number, h: number): State =>
  s.w === w && s.h === h ? s : { ...s, w, h, ...(w >= 100 && s.detailModal && { detailModal: false }) };

const reason = (error: unknown) => flat((error as Error)?.message ?? error, 300);

function openRun(s: State, id: string): State {
  let report: ScanReport | undefined;
  let running = false;
  try {
    running = s.source.runs().find((r) => r.id === id)?.state === "running";
    report = s.source.load(id);
  } catch (error) {
    return { ...s, notice: [t("The report of {0} could not be read", flat(id, 100)), reason(error)] };
  }
  if (!report) return { ...s, notice: [t("{0} has no report", flat(id, 100)), t("The run did not finish, so there is nothing to open.")] };
  return {
    ...s,
    run: { ...viewOf(id, report, s.source.reportPath(id)), running },
    picking: false, starting: false,
    selected: undefined, detailModal: false, scroll: 0, top: 0, detail: EMPTY_DETAIL, input: "", cursor: 0, filter: "", menu: 0, last: "",
  };
}

/** Opens the start screen. */
export const openStart = (s: State): State => ({ ...s, starting: true, picking: false, row: 0, input: "", cursor: 0, menu: 0, runs: s.source.runs() });

function needsConsent(s: State): boolean {
  try {
    return s.source.consent() !== undefined;
  } catch {
    return false;
  }
}

function defaultBudgetUsd(s: State): number {
  const configured = s.source.settings?.().defaultBudgetUsd;
  return configured != null && Number.isFinite(configured) && configured > 0 ? configured : Infinity;
}

function startChoosing(s: State, plan: Plan, budgetUsd?: number): State {
  const models = s.source.models?.();
  const hasModels = Boolean(models && models.options.length > 0);
  const hasDepth = plan.kind === "scan";
  const currentMode = hasDepth ? normalizeScanMode(s.source.settings?.().scanMode, DEFAULT_SCAN_MODE) : undefined;
  const currentEffort = hasDepth ? normalizeWorkerEffort(s.source.settings?.().workerEffort, DEFAULT_WORKER_EFFORT) : undefined;
  const steps: AskStep[] = [
    ...(hasModels ? (["model"] as const) : []),
    ...(hasDepth ? (["depth", "effort"] as const) : []),
    ...(needsConsent(s) ? (["consent"] as const) : []),
  ];
  const explicitBudget = budgetUsd ?? 0;
  if (hasModels) return { ...s, choosing: { ...askModel(plan, models!, steps, currentMode, currentEffort), budgetUsd: explicitBudget } };
  if (hasDepth) return { ...s, choosing: { ...askDepth(plan, currentMode!, steps, undefined, currentEffort), budgetUsd: explicitBudget } };
  return begin(s, plan, budgetUsd ?? defaultBudgetUsd(s));
}

/** Opens the selected past run, or starts the pre-flight wizard for the typed folder/GitHub URL. */
function choose(s: State): State {
  const text = s.input.trim();
  const run = s.runs[s.row - FIRST_RUN];
  if (!text && run) return openRun(s, run.id);
  try {
    const target = text ? s.source.resolveFolder(text) : s.source.folder;
    return startChoosing(s, { kind: "scan", target, where: shorten(target, s.home) });
  } catch (error) {
    return { ...s, notice: [t("This cannot be scanned"), reason(error)] };
  }
}

// ───── Scans and verifications ─────

const jobName = ({ kind }: { kind: Live["kind"] | Plan["kind"] }) => t(kind === "verify" ? "verification" : "scan");

/** Enters the scanning state with an empty placeholder report until the first snapshot arrives. */
export function scan(s: State, target: string, budgetUsd: number, mode?: ScanMode | undefined): State {
  const empty: ScanReport = {
    runId: "", target, startedAt: "", finishedAt: "", complete: false, summary: "", overview: "", plan: null, units: [], findings: [], coverage: [], excluded: [],
    setup: { languages: [], ready: false, notes: [] }, cost: { limitUsd: Number.isFinite(budgetUsd) ? budgetUsd : null, spentUsd: 0 }, models: [],
    ...(mode && { mode }),
  };
  return {
    ...s,
    run: viewOf("", empty, ""), choosing: undefined, picking: false, starting: false,
    selected: undefined, detailModal: false, scroll: 0, top: 0, detail: EMPTY_DETAIL,
    input: "", cursor: 0, filter: "", menu: 0, last: "", lost: "", live: beginScan(target, budgetUsd, mode),
  };
}

/** Records the run ID assigned when a scan starts. */
export const identify = (s: State, id: string): State => ({ ...s, run: { ...s.run!, id, path: flat(s.source.reportPath(id), 2000) } });

/** Merges a new progress snapshot from the running scan. */
export function observe(s: State, report: ScanReport): State {
  if (s.live?.kind !== "scan") return s;
  return follow(s, { ...s, run: assign(viewOf(s.run!.id, report, s.run!.path, s.run), runningAgents(s.live)) });
}

/** Starts verification (optional `targetIds` limits to specific candidates), prompting for budget first if omitted. */
export function verify(s: State, budgetUsd?: number, targetIds?: readonly string[]): State {
  if (!targetIds && s.live?.kind === "scan" && s.live.paused && !s.live.paused.asked && !s.live.stopping) {
    return { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL, live: { ...s.live, paused: pointToVerify(s.live.paused) } };
  }
  if (s.live) return { ...s, notice: [t(s.live.stopping ? "A {0} is stopping" : isWaiting(s.live) ? "A {0} is paused" : "A {0} is already running", jobName(s.live)), ...(isScanning(s) ? [t("You can verify the remaining candidates when it ends.")] : [])] };
  if (s.run!.running) {
    const now = openRun(s, s.run!.id);
    if (now.run!.running) return { ...now, notice: [t("This scan is still running"), t("You can verify the remaining candidates when it ends.")] };
    s = now;
  }
  let ids: string[];
  try {
    ids = s.source.unverified(s.run!.id);
  } catch (error) {
    return { ...s, notice: [t("The candidates could not be read"), reason(error)] };
  }
  const targeted = Boolean(targetIds?.length);
  if (targeted) {
    const wanted = new Set(targetIds);
    ids = ids.filter((id) => wanted.has(id));
    if (!ids.length) return { ...s, notice: [t("The selected finding is already concluded")] };
  } else if (!ids.length) {
    return { ...s, notice: [t("No unverified candidates are left in this run")] };
  }
  return budgetUsd === undefined
    ? startChoosing(s, { kind: "verify", ids, ...(targeted && { targeted: true }) })
    : { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL, choosing: undefined, last: "", lost: "", live: beginVerify(ids, budgetUsd, targeted) };
}

/** Resumes a paused live session or a previously stopped/interrupted scan. */
export function resumeScan(s: State, budgetUsd?: number): State {
  if (s.live) {
    if (s.live.kind !== "scan") return { ...s, notice: [t("A {0} is already running", jobName(s.live))] };
    if (s.live.stopping || s.live.finishing) return { ...s, notice: [t("The {0} is already ending", jobName(s.live))] };
    if (!s.live.paused) return { ...s, notice: [t("A {0} is already running", jobName(s.live))] };
    if (s.live.paused.asked) {
      return {
        ...s,
        selected: undefined,
        scroll: 0,
        detail: EMPTY_DETAIL,
        live: { ...s.live, paused: undefined, order: { addUsd: 0 } },
        notice: [t("Resuming the scan")],
      };
    }
    if (budgetUsd !== undefined) {
      return {
        ...s,
        selected: undefined,
        scroll: 0,
        detail: EMPTY_DETAIL,
        live: { ...s.live, paused: undefined, limitUsd: s.live.limitUsd + budgetUsd, order: { addUsd: budgetUsd } },
        notice: [t("Resuming the scan")],
      };
    }
    return { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL };
  }
  if (!s.run) return { ...s, notice: [t("No run is open"), t("Choose one from the list first.")] };
  if (s.run.running) {
    const now = openRun(s, s.run.id);
    if (now.run?.running) return { ...now, notice: [t("This scan is still running"), t("You can resume it after it ends.")] };
    s = now;
  }
  const run = s.run;
  if (!run) return { ...s, notice: [t("No run is open"), t("Choose one from the list first.")] };
  if (run.report.complete) return { ...s, notice: [t("This scan is already complete")] };
  if (!s.source.resume) return { ...s, notice: [t("Resume is not available here")] };
  return budgetUsd === undefined
    ? startChoosing(s, {
        kind: "resume",
        runId: run.id,
        target: run.report.target,
        where: shorten(run.report.target, s.home),
        undone: run.undone,
      })
    : {
        ...s,
        selected: undefined,
        scroll: 0,
        detail: EMPTY_DETAIL,
        choosing: undefined,
        last: "",
        lost: "",
        live: beginResume(run.id, run.report.target, budgetUsd),
      };
}

/** Requests a cooperative pause on the running scan. */
function hush(s: State): State {
  const { live } = s;
  if (!live) return { ...s, notice: [t("No scan is running")] };
  if (live.stopping || (live.kind === "scan" && live.finishing)) return { ...s, notice: [t("The {0} is already ending", jobName(live))] };
  if (live.kind === "verify") return { ...s, notice: [t("A verification cannot be paused"), t("Press Esc twice to stop it. /verify checks the rest later.")] };
  const top = { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL };
  return live.paused ? { ...top, notice: [t("The scan is already paused")] } : { ...top, live: { ...live, paused: hold(), order: "pause" } };
}

/** Opens the provider and API key setup dialog. */
export function openSetup(s: State, how: Partial<Pick<Setup, "next" | "only">> = {}): State {
  if (!s.source.provider) return s;
  try {
    return { ...s, choosing: undefined, setup: beginSetup(s.source.provider.info(), how) };
  } catch (error) {
    return { ...s, notice: [t("The provider cannot be set up"), reason(error)] };
  }
}

/** Cancels setup; returns undefined to exit if setup was opened standalone. */
function closeSetup(s: State, { next, only }: Setup): State | undefined {
  if (only) return undefined;
  const notice = next ? [t("The {0} did not start", jobName(next.plan)), t("It needs an API key.")]
    : s.configuring ? [] : [t("No API key yet"), t("You will be asked for it when you start a scan.")];
  return { ...s, setup: undefined, notice };
}

/** Handles one setup keypress; saves immediately on completion without keeping the raw key in State. */
function pressSetup(s: State, setup: Setup, key: string): State | undefined {
  const provider = s.source.provider!;
  const next = editSetup(setup, key, provider);
  if (next === "cancel") return closeSetup(s, setup);
  if ("step" in next) return { ...s, setup: next };
  const failure = provider.save(next.choice, next.key);
  if (setup.only) return undefined;
  const done: State = {
    ...s, setup: undefined,
    ...(s.configuring && { configuring: openSettings(s.configuring.settings, provider, s.configuring.row) }),
    notice: failure ? [t("The API key could not be saved, so it is used until you quit"), flat(failure, 300)] : [t("The provider and API key are set"), t("The first scan shows whether the key works.")],
  };
  return setup.next ? begin(done, setup.next.plan, setup.next.budgetUsd, "", setup.next.mode) : done;
}

/** Launches a scan/resume/verify once budget is chosen, prompting for API key or upload consent first if needed. */
export function begin(s: State, plan: Plan, budgetUsd: number, agreed = "", mode?: ScanMode | undefined): State {
  const chosenMode = mode ?? s.choosing?.mode;
  if (!agreed)
    try {
      if (s.source.provider?.needed()) return openSetup(s, { next: { plan, budgetUsd, ...(chosenMode && { mode: chosenMode }) } });
      const consent = s.source.consent();
      if (consent) return { ...s, choosing: askConsent(plan, budgetUsd, consent, s.choosing?.steps, { mode: chosenMode, effort: s.choosing?.effort, models: s.choosing?.models }) };
    } catch (error) {
      return { ...s, choosing: undefined, notice: [t("The {0} could not start", jobName(plan)), reason(error)] };
    }
  const next =
    plan.kind === "scan"
      ? scan(s, plan.target, budgetUsd, chosenMode)
      : plan.kind === "resume"
        ? resumeScan({ ...s, choosing: undefined }, budgetUsd)
        : verify({ ...s, choosing: undefined }, budgetUsd, plan.targeted ? plan.ids : undefined);
  return next.live ? { ...next, agreed } : next;
}

/** Preserves the selected finding (by candidate ID) or scroll position (by matching visible lines) across re-sorts and live updates. */
function follow(s: State, next: State): State {
  let selected = s.selected?.kind === "agent" && !next.live ? undefined : s.selected;
  if (selected?.kind === "finding") {
    const old = groupedFindings(s)[selected.index];
    const now = groupedFindings(next);
    const to = old ? now.findIndex((f) => f.data.candidate.id === old.data.candidate.id) : -1;
    selected = to >= 0 ? { kind: "finding", index: to } : now.length ? { kind: "finding", index: clamp(selected.index, now.length) } : undefined;
  }
  if (selected) {
    const [old, now] = [view(s).feed, view({ ...next, selected }).feed];
    return { ...next, selected, top: old && now && old.at >= 0 && now.at >= 0 ? Math.max(0, now.at - (old.at - old.top)) : s.top };
  }
  if (!s.scroll) return { ...next, selected, detailModal: false };
  const { max, feed: { body: old = [] } = {} } = view(s);
  const { feed: { body = [] } = {} } = view({ ...next, selected, detailModal: false });
  const at = Math.min(s.scroll, max);
  const seen = old.slice(at, at + 5);
  const spots = body.flatMap((_, i) => (seen.every((l, k) => l === body[i + k]) ? [i] : []));
  return { ...next, selected, detailModal: false, scroll: spots.reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a), spots[0] ?? at) };
}

export function apply(s: State, ...events: LiveEvent[]): State {
  return s.live && s.run && events.length ? follow(s, { ...s, ...advance(s.live, s.run, events) }) : s;
}
export function elapse(s: State, seconds: number, beat = 0): State {
  if (s.live) return s.live.seconds !== seconds || s.live.beat !== beat ? { ...s, live: { ...s.live, seconds, beat } } : s;
  return s.beat !== beat ? { ...s, beat } : s;
}
/** Whether the start screen logo is visible and eligible to animate. */
const hasAnimatedLogo = (s: State): boolean => s.starting && !s.setup && !s.configuring && !isTooSmall(s) && hasLogo(s);
/** Whether continuous redraws are needed to keep animations running. */
export const isMoving = (s: State): boolean =>
  s.look.moves && (s.source.settings?.().animations ?? true) && ((!!s.live && !s.live.stopping && !isWaiting(s.live)) || hasAnimatedLogo(s));

/** Returns from a live job to the settled report view; clears cached past-run notes so they reload. */
const settle = (s: State, run: RunView, last: string, notice: string[]): State =>
  follow(s, { ...s, run, live: undefined, ...(s.selected?.kind === "agent" && { selected: undefined, detailModal: false, detail: EMPTY_DETAIL }), armed: "", notes: new Map(), notice, last });

export function finish(s: State, saved: ScanReport): State {
  const report = saved;
  const run = assign(viewOf(s.run!.id, report, s.run!.path, s.run), []);
  const live = s.live!;
  if (live.kind === "scan") {
    const { confirmed, open, undecided } = run.count;
    const done = settle(s, run, "", [
      t(live.stopping ? "Scan stopped: {0}" : "Scan finished: {0}", [t("{0} confirmed", confirmed), t("{0} unverified", open), ...(undecided ? [t("{0} undecided", undecided)] : [])].join(t(", "))),
      ...(report.complete || live.stopping ? [] : [t("Not all of the work was done. The summary shows what is missing.")]),
    ]);
    if (!live.verifyUsd || live.stopping) return done;
    let ids: string[];
    try {
      ids = done.source.unverified(done.run!.id);
    } catch (error) {
      return { ...done, notice: [...done.notice, t("The candidates could not be read"), reason(error)] };
    }
    if (!ids.length) return { ...done, notice: [...done.notice, t("No unverified candidates are left in this run")] };
    const next = begin(done, { kind: "verify", ids }, live.verifyUsd);
    return next.live || next.choosing || next.setup ? next : { ...done, notice: [...done.notice, ...next.notice] };
  }
  const changed = Number(report.verifications?.at(-1)?.changedFiles ?? 0);
  const result = [outcome(progress(run, live)), t("{0} left", run.count.open)].join(t(", "));
  return settle(s, run, t("Last verification: {0}", result), [t(live.stopping ? "Verification stopped: {0}" : "Verification finished: {0}", result), ...(changed ? [t("{0} changed after the scan.", many(changed, "file"))] : [])]);
}

export function fail(s: State, error: unknown): State {
  const live = s.live!;
  const why = reason(error);
  const notice = [t(live.ready ? "The {0} failed" : "The {0} could not start", jobName(live)), why];
  let saved: RunView | undefined;
  try {
    const { id } = s.run!;
    const ended = live.kind === "verify" || s.source.runs().some((r) => r.id === id && r.finishedAt !== null);
    const report = id && ended ? s.source.load(id) : undefined;
    if (report) saved = viewOf(s.run!.id, report, s.run!.path);
  } catch {}
  if (live.kind === "verify") return settle(s, saved ?? assign(s.run!, []), t("The last verification failed: {0}", why), notice);
  const lost = `${notice[0]}: ${why}`;
  const run = saved ?? (live.ready ? { ...assign(s.run!, []), path: t("(not saved)") } : undefined);
  if (run) return { ...settle(s, run, "", notice), lost };
  const { run: _, ...rest } = s;
  return { ...rest, live: undefined, armed: "", input: "", cursor: 0, filter: "", selected: undefined, detail: EMPTY_DETAIL, menu: 0, help: false, notes: new Map(), starting: true, row: 0, runs: s.source.runs(), notice, lost };
}

// ───── Input handling ─────

const PAGE = 10;
const WHEEL = 3;
const MAX_INPUT = 2000;

/** During live jobs, first quit stops gracefully to save results; a second quit exits immediately. */
const quit = (s: State): State | undefined => (s.live && !s.live.leaving ? { ...s, live: { ...s.live, stopping: true, leaving: true } } : undefined);

const command = (s: State, line: string) => executeCommand(s, line, { quit, verify, resume: resumeScan, hush, openStart, follow });

/** Moves selection by `delta`; stepping above index 0 clears selection (closes detail panel). */
function moveSelection(s: State, delta: number, around = false): State {
  const total = totalItems(s);
  if (!total) return s;
  if (!s.selected || s.selected.kind !== "finding") {
    const visible = delta > 0 && s.scroll ? view(s).feed?.items.find((item) => item) : undefined;
    return select(s, visible ?? fromFlat(s, delta > 0 ? 0 : total - 1));
  }
  const next = toFlat(s, s.selected) + delta;
  if (next < 0 || (around && next >= total)) return { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL };
  return select(s, fromFlat(s, Math.min(total - 1, next)));
}

/** Selects an item, shifting the list only when needed to keep it visible and resetting detail scroll when changing items. */
function select(s: State, selected: Selection): State {
  const current = view(s);
  const detail = sameSelection(s.selected, selected) ? s.detail : EMPTY_DETAIL;
  const next: State = { ...s, selected, scroll: 0, top: current.feed?.top ?? s.top, detail };
  return { ...next, top: view(next).feed?.top ?? next.top };
}

/** Closes the narrow detail modal. Keeps finding cursor selected, but clears agent/coverage selection. */
const closeDetailModal = (s: State): State => ({
  ...s,
  detailModal: false,
  detail: EMPTY_DETAIL,
  ...(s.selected?.kind !== "finding" && { selected: undefined }),
});

/** Scrolls the right-hand detail panel or narrow detail modal; returns undefined if no detail view is open. */
function scrollDetail(s: State, by: number): State | undefined {
  const { detail } = view(s);
  return detail && { ...s, detail: { key: detail.key, at: Math.max(0, Math.min(detail.max, detail.at + by)) } };
}

/** Key handler for the past runs picker (/runs), allowing direct slash-command entry without leaving the screen. */
function pressPicker(s: State, key: string, step: number, page: number): State | undefined {
  if (s.input.startsWith("/")) {
    const menu = matching(s);
    if (menu.length && step) return { ...s, menu: (s.menu + step + menu.length) % menu.length };
    if (menu.length && key === KEY.tab) {
      const done = completeFromMenu(s);
      return done ? setInput(s, done.input, done.cursor) : s;
    }
    const edited = editLine(s.input, s.cursor, key);
    if (edited) return setInput(s, edited.input, edited.cursor);
    if (key === KEY.esc) return setInput(s, "");
    if (key === KEY.enter) {
      const picked = menu[clamp(s.menu, menu.length)]?.[0];
      const line = picked ?? s.input.trim();
      return line ? command(setInput(s, ""), line) : setInput(s, "");
    }
    if (/^[\x00-\x1f\x7f]/.test(key)) return s;
    const inserted = insertLine(s.input, s.cursor, key, MAX_INPUT);
    return setInput(s, inserted.input, inserted.cursor);
  }
  if (step || page) return { ...s, row: clamp(s.row + step + page, s.runs.length) };
  if (key === KEY.home && s.runs.length) return { ...s, row: 0 };
  if (key === KEY.end && s.runs.length) return { ...s, row: s.runs.length - 1 };
  if (key === KEY.esc) return s.run ? { ...s, picking: false } : openStart(s);
  if (key.startsWith("/")) {
    const inserted = insertLine("", 0, key, MAX_INPUT);
    return setInput(s, inserted.input, inserted.cursor);
  }
  const number = s.runs.length <= 9 && /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  const run = s.runs[key === KEY.enter ? s.row : number];
  return run ? openRun(s, run.id) : s;
}

/** Handles mouse click and wheel events against dialogs, popups, header links, and panes. */
function handleMouse(s: State, mouse: MouseEvent): State | undefined {
  if (isTooSmall(s) || s.choosing || (mouse.kind === "click" && asking(s))) return s;
  if (s.setup) {
    const box = view(s).dialog;
    if (!box) return s;
    if (mouse.kind === "up" || mouse.kind === "down") {
      if (s.setup.step !== "provider") return s;
      const step = mouse.kind === "up" ? -1 : 1;
      return { ...s, setup: { ...s.setup, row: clamp(s.setup.row + step, s.setup.info.choices.length + 1) } };
    }
    const outside = mouse.col < box.left || mouse.col >= box.left + box.width || mouse.row < box.top || mouse.row >= box.top + box.height;
    const onClose = mouse.row === box.closeRow && mouse.col >= box.closeCol && mouse.col < box.left + box.width - 1;
    if (outside || onClose) return closeSetup(s, s.setup);
    if (s.setup.step === "provider") {
      const hit = box.hits.find((h) => h.row === mouse.row);
      if (hit) return { ...s, setup: chooseProviderRow(s.setup, Number(hit.id)) };
    }
    return s;
  }
  if (s.configuring) {
    const box = view(s).dialog;
    if (!box) return s;
    if (mouse.kind === "up" || mouse.kind === "down") {
      const next = editSettings(s.configuring, mouse.kind === "up" ? KEY.up : KEY.down);
      return typeof next === "object" && !("changed" in next) ? { ...s, configuring: next } : s;
    }
    const outside = mouse.col < box.left || mouse.col >= box.left + box.width || mouse.row < box.top || mouse.row >= box.top + box.height;
    const onClose = mouse.row === box.closeRow && mouse.col >= box.closeCol && mouse.col < box.left + box.width - 1;
    if (outside || onClose) return { ...s, configuring: undefined };
    const hit = box.hits.find((h) => h.row === mouse.row);
    if (!hit) return s;
    const next = activateSetting(s.configuring, hit.id);
    if (next === "close") return { ...s, configuring: undefined };
    if (next === "provider") return openSetup(s);
    if ("changed" in next) {
      const saved = s.source.setSettings?.(next.changed) ?? next.changed;
      return { ...s, mouseCapture: saved.mouse, configuring: refreshSettings(next.menu, saved, s.source.provider) };
    }
    return { ...s, configuring: next };
  }
  if (hasDetailModal(s)) {
    const box = view(s).dialog;
    if (!box) return s;
    const wheel = s.source.settings?.().scrollSpeed ?? WHEEL;
    if (mouse.kind === "up" || mouse.kind === "down") {
      return scrollDetail(s, (mouse.kind === "up" ? -1 : 1) * wheel) ?? s;
    }
    const outside = mouse.col < box.left || mouse.col >= box.left + box.width || mouse.row < box.top || mouse.row >= box.top + box.height;
    const onClose = mouse.row === box.closeRow && mouse.col >= box.closeCol && mouse.col < box.left + box.width - 1;
    return outside || onClose ? closeDetailModal(s) : s;
  }
  const menuBox = view(s).menu;
  if (menuBox) {
    const menu = matching(s);
    if (mouse.kind === "up" || mouse.kind === "down") {
      if (!menu.length) return s;
      const step = mouse.kind === "up" ? -1 : 1;
      return { ...s, menu: (s.menu + step + menu.length) % menu.length };
    }
    if (mouse.col >= menuBox.left && mouse.col < menuBox.left + menuBox.width) {
      const hit = menuBox.hits.find((h) => h.row === mouse.row);
      if (hit) {
        if (NEEDS_ARG.has(hit.command) && s.input.trim() !== hit.command) return setInput(s, `${hit.command} `);
        return command(setInput(s, ""), hit.command);
      }
    }
  }
  const scroll = (by: number): State => {
    const { max } = view(s);
    return { ...s, scroll: Math.max(0, Math.min(max, Math.min(max, s.scroll) + by)) };
  };
  if (s.picking) {
    if (s.input.startsWith("/")) return s;
    if (mouse.kind === "up") return { ...s, row: clamp(s.row - 1, s.runs.length) };
    if (mouse.kind === "down") return { ...s, row: clamp(s.row + 1, s.runs.length) };
    const size = Math.max(1, s.h - 8);
    const from = windowStart(s.row, s.runs.length, size);
    const hit = from + (mouse.row - 4);
    if (mouse.row >= 4 && mouse.row < 4 + size && hit >= 0 && hit < s.runs.length) {
      return hit === s.row ? openRun(s, s.runs[hit]!.id) : { ...s, row: hit };
    }
    return s;
  }
  if (s.starting) {
    if (mouse.kind === "up") return s.input ? s : { ...s, row: clamp(s.row - 1, s.runs.length + FIRST_RUN) };
    if (mouse.kind === "down") return s.input ? s : { ...s, row: clamp(s.row + 1, s.runs.length + FIRST_RUN) };
    if (s.input) return s;
    const first = startListRow(s);
    const top = mouse.row - first;
    if (top === 0) return s.row === 0 ? choose(s) : { ...s, row: 0 };
    const { height } = bodyBounds(s);
    const size = Math.max(0, height - RUNS_AT);
    const runsTop = first + RUNS_AT;
    if (mouse.row >= runsTop && mouse.row < runsTop + size && s.runs.length) {
      const from = windowStart(Math.max(0, s.row - FIRST_RUN), s.runs.length, size);
      const hit = from + (mouse.row - runsTop);
      if (hit < s.runs.length) return hit === s.row - FIRST_RUN ? openRun(s, s.runs[hit]!.id) : { ...s, row: hit + FIRST_RUN };
    }
    return s;
  }
  if (!s.run) return s;
  const screen = view(s);
  const { w, left } = listPane(s);
  const inDetail = Boolean(screen.detail && mouse.col >= screen.detail.left);
  if (mouse.kind === "click") {
    if (inDetail) {
      const d = screen.detail!;
      if (mouse.row === d.closeRow && mouse.col >= d.closeCol && mouse.col < d.left + d.width) {
        return { ...s, selected: undefined, detail: EMPTY_DETAIL };
      }
      return s;
    }
    if (screen.coverageHit && mouse.row === screen.coverageHit.row && mouse.col >= screen.coverageHit.from && mouse.col < screen.coverageHit.to) {
      return s.selected?.kind === "coverage"
        ? { ...s, selected: undefined, detailModal: false, detail: EMPTY_DETAIL }
        : { ...s, selected: { kind: "coverage" }, detailModal: s.w < 100, detail: EMPTY_DETAIL };
    }
    const { top, height } = bodyBounds(s);
    if (mouse.row < top || mouse.row >= top + height || mouse.col < left || mouse.col >= left + w) return s;
    const hit = screen.feed?.items[mouse.row - top];
    if (!hit) return s;
    if (sameSelection(s.selected, hit)) {
      return s.w < 100
        ? { ...s, detailModal: !s.detailModal, detail: EMPTY_DETAIL }
        : { ...s, selected: undefined, detailModal: false, detail: EMPTY_DETAIL };
    }
    return { ...select(s, hit), detailModal: s.w < 100 };
  }
  const delta = mouse.kind === "up" ? -1 : 1;
  const wheel = s.source.settings?.().scrollSpeed ?? WHEEL;
  if (inDetail) return scrollDetail(s, delta * wheel) ?? s;
  if (s.selected?.kind === "finding") return moveSelection(s, delta);
  return scroll(delta * wheel);
}

/** Handles a keypress or pasted text chunk; returns undefined to exit the app. */
export function press(before: State, key: string): State | undefined {
  const s: State = { ...before, armed: "", notice: [], pendingCopy: undefined };
  const mouse = parseMouse(key);
  if (mouse) return handleMouse(s, mouse);
  const step = key === KEY.up ? -1 : key === KEY.down ? 1 : 0;
  const page = key === KEY.pageUp ? -PAGE : key === KEY.pageDown ? PAGE : 0;
  const turn = key === KEY.left ? -1 : key === KEY.right ? 1 : 0;
  if (key === KEY.cancel) {
    if (s.live?.stopping) return undefined;
    if (s.setup) return closeSetup(s, s.setup);
    if (s.configuring) return { ...s, configuring: undefined };
    if (hasDetailModal(s)) return closeDetailModal(s);
    if (s.choosing) return { ...s, choosing: undefined };
    if (s.input) return setInput(s, "");
    return before.armed === key ? quit(s) : { ...s, armed: key };
  }
  if (s.setup) return isTooSmall(s) ? s : pressSetup(s, s.setup, key);
  if (s.picking) return pressPicker(s, key, step, page);
  if (s.help) return { ...s, help: false, notice: before.notice };
  if (s.configuring) {
    if (isTooSmall(s)) return s;
    const next = editSettings(s.configuring, key);
    if (next === "close") return { ...s, configuring: undefined };
    if (next === "provider") return openSetup(s);
    if ("changed" in next) {
      const saved = s.source.setSettings?.(next.changed) ?? next.changed;
      return { ...s, mouseCapture: saved.mouse, configuring: refreshSettings(next.menu, saved, s.source.provider) };
    }
    return { ...s, configuring: next };
  }
  if (hasDetailModal(s)) {
    if (key === KEY.esc) return closeDetailModal(s);
    if (step) return scrollDetail(s, step) ?? s;
    const jump = page || (key === KEY.ctrlD ? PAGE : key === KEY.ctrlU ? -PAGE : 0);
    if (jump) return scrollDetail(s, jump) ?? s;
    if (key === KEY.home) return scrollDetail(s, -1e9) ?? s;
    if (key === KEY.end) return scrollDetail(s, 1e9) ?? s;
    return s;
  }
  const scan = asking(s);
  if (scan && key === KEY.enter && before.notice.length) return s;
  const decided = scan && decide(scan, scan.paused!, key);
  if (decided) return { ...s, live: decided };
  if (s.choosing) {
    if (isTooSmall(s)) return s;
    const { plan, budgetUsd, consent, steps, models, mode, effort } = s.choosing;
    const next = answer(s.choosing, key);
    if (typeof next === "object") {
      if ("step" in next) return { ...s, choosing: next };
      if ("model" in next) {
        s.source.selectModel?.(next.model);
        const refreshed = s.source.models?.() ?? models;
        if (steps.includes("depth")) {
          const currentMode = mode ?? normalizeScanMode(s.source.settings?.().scanMode, DEFAULT_SCAN_MODE);
          return { ...s, choosing: { ...askDepth(plan, currentMode, steps, refreshed, effort), budgetUsd } };
        }
        return begin({ ...s, choosing: { ...s.choosing, models: refreshed } }, plan, budgetUsd || defaultBudgetUsd(s), "", mode);
      }
      if ("effort" in next) {
        const cur = s.source.settings?.();
        if (cur && cur.workerEffort !== next.effort) s.source.setSettings?.({ ...cur, workerEffort: next.effort });
        return begin({ ...s, choosing: { ...s.choosing, effort: next.effort } }, plan, budgetUsd || defaultBudgetUsd(s), "", mode);
      }
      const cur = s.source.settings?.();
      if (cur && cur.scanMode !== next.mode) s.source.setSettings?.({ ...cur, scanMode: next.mode });
      const currentEffort = effort ?? normalizeWorkerEffort(s.source.settings?.().workerEffort, DEFAULT_WORKER_EFFORT);
      return { ...s, choosing: { ...askEffort(plan, currentEffort, steps, { mode: next.mode, models }), budgetUsd } };
    }
    if (next === "back") {
      const prev = previousStep(s.choosing);
      if (prev === "model" && models) return { ...s, choosing: { ...askModel(plan, models, steps, mode, effort), budgetUsd } };
      if (prev === "depth") {
        const currentMode = mode ?? normalizeScanMode(s.source.settings?.().scanMode, DEFAULT_SCAN_MODE);
        return { ...s, choosing: { ...askDepth(plan, currentMode, steps, models, effort), budgetUsd } };
      }
      if (prev === "effort") {
        const currentEffort = effort ?? normalizeWorkerEffort(s.source.settings?.().workerEffort, DEFAULT_WORKER_EFFORT);
        return { ...s, choosing: { ...askEffort(plan, currentEffort, steps, { mode, models }), budgetUsd } };
      }
      if (prev === "budget") return { ...s, choosing: { ...askBudget(plan, steps, { mode, effort, models }), budgetUsd } };
      return s;
    }
    return next === "cancel"
      ? { ...s, choosing: undefined }
      : next === "agree"
        ? begin(s, plan, budgetUsd || defaultBudgetUsd(s), consent!.host, mode)
        : begin(s, plan, next, "", mode);
  }
  const menu = matching(s);
  if (menu.length && step) return { ...s, menu: (s.menu + step + menu.length) % menu.length };
  if (menu.length && key === KEY.tab) {
    const done = completeFromMenu(s);
    return done ? setInput(s, done.input, done.cursor) : s;
  }
  if (!menu.length && key === KEY.tab && s.input.startsWith("/")) {
    const completed = completeArgument(s);
    if (completed) return setInput(s, completed);
  }
  const edited = editLine(s.input, s.cursor, key);
  if (edited) return setInput(s, edited.input, edited.cursor);
  if (s.starting) {
    if (step || page) return s.input ? s : { ...s, row: clamp(s.row + step + page, s.runs.length + FIRST_RUN) };
    if (!s.input && key === KEY.home) return { ...s, row: 0 };
    if (!s.input && key === KEY.end) return { ...s, row: Math.max(0, s.runs.length + FIRST_RUN - 1) };
    if (key === KEY.esc) return s.input ? setInput(s, "") : s.run ? { ...s, starting: false } : s;
    if (key === KEY.tab && s.input && !menu.length) {
      const completed = s.source.completeFolder?.(s.input);
      if (completed) return setInput(s, completed);
      const matches = s.source.completeFolderMatches?.(s.input) ?? [];
      if (matches.length > 1) {
        const preview = matches.slice(0, 8).map((m) => `${m}/`).join("  ") + (matches.length > 8 ? " …" : "");
        return { ...s, notice: [t("Folders: {0}", preview)] };
      }
      return s;
    }
    if (key === KEY.tab || key === KEY.back || turn) return s;
    if (key === KEY.enter && !menu.length && !COMMANDS.some(([c]) => c === named(s.input.trim()))) return isTooSmall(s) ? s : choose(s);
  }
  if (key === KEY.tab || key === KEY.back) return s;

  // Subtle browsing shortcut when idle and the input bar is empty.
  if (!s.input && !s.starting && !isScanning(s) && key === "g") return command(s, "/group");

  const total = totalItems(s);
  if (!s.input && !s.starting && total > 0) {
    if (key === KEY.home) return select(s, fromFlat(s, 0));
    if (key === KEY.end) return select(s, fromFlat(s, total - 1));
  }
  const scroll = (by: number): State => {
    const { max } = view(s);
    return { ...s, scroll: Math.max(0, Math.min(max, Math.min(max, s.scroll) + by)) };
  };
  const half = key === KEY.ctrlD ? PAGE : key === KEY.ctrlU && !s.input ? -PAGE : 0;
  const detailScrolled = half && view(s).detail?.max ? scrollDetail(s, half) : undefined;
  if (detailScrolled) return detailScrolled;
  const leaf = page || half;
  if (leaf) return s.selected?.kind === "finding" ? moveSelection(s, leaf) : scroll(leaf);
  if (key === KEY.shiftDown) return scroll(WHEEL);
  if (key === KEY.shiftUp) return scroll(-WHEEL);
  if (step) {
    if (total > 0 && (s.selected || step > 0 || s.scroll === 0)) return moveSelection(s, step, true);
    return scroll(step);
  }
  if (turn) return s;
  if (key === KEY.esc) {
    if (s.input) return setInput(s, "");
    if (s.selected) return { ...s, selected: undefined, scroll: 0, detail: EMPTY_DETAIL };
    if (s.filter) return { ...s, filter: "", scroll: 0, detail: EMPTY_DETAIL };
    if (!s.live || s.live.stopping) return s;
    return before.armed === key ? { ...s, live: { ...s.live, stopping: true } } : { ...s, armed: key };
  }
  if (key === "?" && !s.input && !s.starting) return { ...s, help: true };
  if (key === KEY.enter) {
    const picked = menu[clamp(s.menu, menu.length)]?.[0];
    if (picked && NEEDS_ARG.has(picked) && s.input.trim() !== picked) return setInput(s, `${picked} `);
    const line = picked ?? s.input.trim();
    if (line) return command(setInput(s, ""), line);
    if (s.selected && s.w < 100) return { ...setInput(s, ""), detailModal: true, detail: EMPTY_DETAIL };
    return setInput(s, "");
  }
  if (/^[\x00-\x1f\x7f]/.test(key)) return s;
  const inserted = insertLine(s.input, s.cursor, key, MAX_INPUT);
  return {
    ...setInput(s, inserted.input, inserted.cursor),
    ...(inserted.truncated && { notice: [t("Only the first {0} characters were kept", MAX_INPUT)] }),
  };
}
