import type { ScanJob, ScanMode, VerifyJob } from "../contracts.ts";
import { isWaiting, type LiveEvent } from "./live.ts";
import { apply, createState, elapse, fail, finish, identify, isMoving, observe, openSetup, openStart, press, resize, resumeScan, type ResultsSource, scan, type State, verify } from "./results.ts";
import { BEAT_MS } from "./screen.ts";
import { runApp, type Screen, type UiStreams } from "./terminal.ts";
import { render, summary } from "./view.ts";

export type { Consent, ResultsSource, RunSummary } from "./results.ts";
export type { UiStreams } from "./terminal.ts";

/** Initial screen/action to open. Defaults to the past runs picker when omitted. */
export interface Opening {
  runId?: string;
  /** Immediately start verifying unverified candidates for `runId` (or only `ids` if provided). */
  verify?: { budgetUsd: number; ids?: readonly string[] };
  /** Open the start screen to choose a folder or GitHub URL. */
  start?: boolean;
  /** Prompt for provider and API key first; exits afterward if `start` is not set. */
  setup?: boolean;
  /** Start a new scan immediately. */
  scan?: { target: string; budgetUsd: number; mode?: ScanMode };
  /** Resume a stopped or interrupted scan. */
  resume?: { budgetUsd: number };
}

/** Minimum interval between job.snapshot() calls because assembling large reports is expensive. */
const SNAPSHOT_MS = 200;

/** Runs the full-screen terminal UI until the user exits. */
export async function showResults(streams: UiStreams, source: ResultsSource, opening: Opening = {}): Promise<void> {
  let state = createState(source, streams.env, opening.runId);
  if (opening.scan) state = scan(state, opening.scan.target, opening.scan.budgetUsd, opening.scan.mode);
  else if (opening.start) state = openStart(state);
  else if (opening.resume && state.run) state = resumeScan(state, opening.resume.budgetUsd);
  else if (opening.verify && state.run) state = verify(state, opening.verify.budgetUsd, opening.verify.ids);
  if (opening.setup) state = openSetup(state, { only: !opening.start });
  let job: VerifyJob | ScanJob | undefined;
  let stopped = false;
  let startedAt = 0;
  /** Timestamp when the scan started waiting for user input (excluded from elapsed clock). */
  let pausedAt: number | undefined;
  let clock: NodeJS.Timeout | undefined;
  /** Drives animated tags, shiny text, and the start screen logo. */
  let motion: NodeJS.Timeout | undefined;
  /** Timestamp when the start screen logo animation began. */
  let motionAt = 0;
  /** Queued live events drained together on the next frame or keypress. */
  let waiting: LiveEvent[] = [];
  /** True when snapshot state changed after the last take(). */
  let stale = false;
  let takenAt = -Infinity;
  let screen: Screen | undefined;

  const stopMotion = () => {
    clearInterval(motion);
    motion = undefined;
  };
  const syncMotion = () => {
    if (!screen || !isMoving(state)) return stopMotion();
    if (motion) return;
    if (!state.live) motionAt = Date.now() - state.beat * BEAT_MS;
    motion = setInterval(() => {
      if (!isMoving(state)) return stopMotion();
      screen?.update();
    }, BEAT_MS);
  };

  /** Flushes queued job events and updates elapsed time/animation beats in a single state transition. */
  const catchUp = () => {
    const events = waiting;
    waiting = [];
    stale ||= events.some((e) => e.type === "changed" || e.type === "ready");
    state = apply(state, ...events);
    if (state.live && clock) {
      const now = Date.now();
      // Exclude time spent paused/waiting for budget decisions from elapsed scan time.
      if (pausedAt !== undefined && !isWaiting(state.live)) {
        startedAt += now - pausedAt;
        pausedAt = undefined;
      }
      if (pausedAt === undefined) state = elapse(state, Math.floor((now - startedAt) / 1000), Math.floor((now - startedAt) / BEAT_MS));
      if (isWaiting(state.live)) pausedAt ??= now;
    } else if (!state.live && motion) {
      state = elapse(state, 0, Math.floor((Date.now() - motionAt) / BEAT_MS));
    }
  };
  /** Pulls a fresh report snapshot from the running ScanJob if marked stale. */
  const take = () => {
    if (!stale || !job || !("snapshot" in job)) return;
    const report = job.snapshot();
    stale = false;
    takenAt = Date.now();
    if (report) {
      state = observe(state, report);
    }
  };
  const stop = () => {
    if (!job || stopped) return;
    stopped = true;
    job.stop();
  };
  const start = (screen: Screen) => {
    let over = false;
    const end = (next: (s: State) => State) =>
      screen.update(() => {
        catchUp();
        over = true;
        job = undefined;
        clearInterval(clock);
        clock = undefined;
        stopMotion();
        const leaving = state.live?.leaving;
        state = next(state);
        if (leaving) return false;
        // A scan may immediately chain into post-scan verification upon finishing.
        sync(screen);
        return true;
      });
    const onEvent = (event: LiveEvent) => {
      if (over) return;
      waiting.push(event);
      screen.update();
    };
    const live = state.live!;
    stopped = stale = false;
    takenAt = -Infinity;
    pausedAt = undefined;
    startedAt = Date.now();
    clock = setInterval(() => screen.update(), 1000);
    stopMotion();
    syncMotion();
    try {
      const { agreed } = state;
      state = { ...state, agreed: "" };
      if (agreed) source.agree(agreed);
      if (live.kind === "scan") {
        const started = live.resumeRunId
          ? source.resume!(live.resumeRunId, live.limitUsd, onEvent)
          : source.scan(live.target, live.limitUsd, onEvent, live.mode);
        state = identify(state, started.runId);
        job = started;
      } else job = source.verify(state.run!.id, live.limitUsd, onEvent, live.targeted ? [...live.ids] : undefined);
    } catch (error) {
      return end((s) => fail(s, error));
    }
    job.done.then((report) => end((s) => finish(s, report)), (error: unknown) => end((s) => fail(s, error)));
  };
  /** Executes side effects requested by state: clipboard copy, animation timer, job start/stop, and pause/resume/finish orders. */
  const sync = (screen: Screen) => {
    if (state.pendingCopy !== undefined) {
      const text = state.pendingCopy;
      state = { ...state, pendingCopy: undefined };
      try {
        source.copy?.(text);
      } catch {}
      // Fallback to OSC 52 clipboard sequence on terminals that support it (Apple Terminal does not).
      if (!streams.env.NO_COLOR && streams.env.TERM_PROGRAM !== "Apple_Terminal") {
        try {
          streams.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
        } catch {}
      }
    }
    syncMotion();
    if (!state.live) return;
    if (!job) start(screen);
    if (state.live?.stopping) return stop();
    if (state.live?.kind !== "scan" || !state.live.order || !job || !("resume" in job)) return;
    const { order } = state.live;
    state = { ...state, live: { ...state.live, order: undefined } };
    if (order === "pause") job.pause();
    else if (order === "finish") job.finish();
    else job.resume(order.addUsd);
  };

  await runApp(streams, {
      draw(w, h) {
        catchUp();
        if (Date.now() - takenAt >= SNAPSHOT_MS) take();
        state = resize(state, w, h);
        syncMotion();
        return render(state);
      },
      key(key) {
        catchUp();
        const next = press(state, key);
        if (!next) return false;
        state = next;
        if (screen) sync(screen);
        return true;
      },
      open(opened) {
        screen = opened;
        sync(opened);
      },
      close() {
        screen = undefined;
        clearInterval(clock);
        clock = undefined;
        stopMotion();
        stop();
      },
    });
  // Emit a final summary even when closed before the job finishes saving.
  catchUp();
  take();
  const lines = summary(state);
  if (lines.length) streams.stdout.write(`${lines.join("\n")}\n`);
}
