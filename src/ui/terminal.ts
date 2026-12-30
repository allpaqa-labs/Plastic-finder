// Full-screen terminal I/O wrapper. Always restores terminal modes on exit, error, or signal.
import { StringDecoder } from "node:string_decoder";
import { terminalBackground } from "./screen.ts";

export interface UiStreams {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?(on: boolean): unknown };
  stdout: NodeJS.WritableStream & { isTTY?: boolean; columns?: number; rows?: number };
  env: Record<string, string | undefined>;
}

export interface Frame {
  lines: string[];
  /** 0-based cursor [row, col]; hides the cursor when omitted. */
  cursor?: [number, number] | undefined;
  /** Set false to suspend mouse reporting and allow native terminal text selection. Defaults to true. */
  mouse?: boolean | undefined;
}

export interface App {
  draw(w: number, h: number): Frame;
  /** Handles a single keypress or pasted text chunk; returns false to quit. */
  key(key: string): boolean;
  /** Called once after the initial frame is rendered. */
  open?(screen: Screen): void;
  /** Called once on shutdown after terminal state is restored. */
  close?(): void;
}

export interface Screen {
  /** Processes non-key updates and coalesces redraws. Returning false from `work` quits; no-op after close. */
  update(work?: () => boolean | void): void;
}

export const KEY = {
  back: "\x1b[Z", up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", pageUp: "\x1b[5~", pageDown: "\x1b[6~",
  del: "\x1b[3~", home: "\x1b[H", end: "\x1b[F", shiftUp: "\x1b[1;2A", shiftDown: "\x1b[1;2B",
  wordLeft: "\x1b[1;3D", wordRight: "\x1b[1;3C",
  tab: "\t", enter: "\r", esc: "\x1b", erase: "\x7f", cancel: "\x03",
  ctrlA: "\x01", ctrlD: "\x04", ctrlE: "\x05", ctrlK: "\x0b", ctrlU: "\x15", ctrlW: "\x17",
} as const;

export interface MouseEvent {
  kind: "click" | "up" | "down";
  /** 0-based column and row. */
  col: number;
  row: number;
}

/** Parses an SGR mouse sequence (\x1b[<btn;col;rowM). Returns undefined for unsupported buttons or releases. */
export function parseMouse(key: string): MouseEvent | undefined {
  const match = /^\x1b\[<(\d+);(\d+);(\d+)M$/.exec(key);
  if (!match) return undefined;
  const btn = Number(match[1]);
  const col = Math.max(0, Number(match[2]) - 1);
  const row = Math.max(0, Number(match[3]) - 1);
  if (btn === 0) return { kind: "click", col, row };
  // Clear Shift/Alt/Ctrl modifier bits (4 | 8 | 16 = 28) before checking wheel codes 64 (up) and 65 (down).
  const wheel = btn & ~28;
  if (wheel === 64) return { kind: "up", col, row };
  if (wheel === 65) return { kind: "down", col, row };
  return undefined;
}

// Alternate screen (?1049h), bracketed paste (?2004h), SGR mouse (?1000h/?1006h), and disable autowrap (?7l) so width mismatches never corrupt the next row.
const ENTER = "\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?7l\x1b[2J";
const LEAVE = "\x1b[?2026l\x1b[0m\x1b[?7h\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l";
const SIGNALS = ["SIGTERM", "SIGHUP", "SIGINT"] as const;
const TOKEN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[ -~]|\x1b(?=\x1b)|\x1b[^\x1b[O]|[^\x1b]/uy;
const UNFINISHED = /^\x1b(?:\[[0-?]*[ -/]*|O)?$/;
const PASTE = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const ESC_WAIT_MS = 30;
/** Shared no-op error handler attached once to stdout after teardown to swallow late write errors. */
const ignore = () => {};

/** Splits raw input chunks into normalized keys and pasted text, handling split or coalesced sequences. */
export function keyReader(emit: (key: string) => void) {
  let rest = "";
  let pasting = false;
  const feed = (text: string) => {
    rest += text;
    let at = 0;
    while (at < rest.length) {
      if (pasting) {
        const end = rest.indexOf(PASTE_END, at);
        let stop = end;
        if (end < 0) {
          // Hold back a trailing prefix that might be the start of a split PASTE_END marker.
          let k = Math.min(PASTE_END.length - 1, rest.length - at);
          while (k > 0 && !PASTE_END.startsWith(rest.slice(rest.length - k))) k--;
          stop = rest.length - k;
        }
        const body = rest.slice(at, stop).replace(/[\x00-\x1f\x7f]+/g, " ");
        at = stop;
        if (body) emit(body);
        if (end < 0) break;
        pasting = false;
        at += PASTE_END.length;
        continue;
      }
      TOKEN.lastIndex = at;
      const key = TOKEN.exec(rest)?.[0];
      if (key === undefined) {
        if (UNFINISHED.test(rest.slice(at))) break;
        at++;
        continue;
      }
      at += key.length;
      if (key === PASTE) pasting = true;
      else if (key.startsWith("\x1b[<")) {
        if (parseMouse(key)) emit(key);
      } else {
        const normalized =
          key === "\b" ? KEY.erase
            : key === "\x1b[1~" || key === "\x1bOH" ? KEY.home
              : key === "\x1b[4~" || key === "\x1bOF" ? KEY.end
                : key === "\x1bb" || key === "\x1b[1;5D" || key === "\x1b[1;9D" ? KEY.wordLeft
                  : key === "\x1bf" || key === "\x1b[1;5C" || key === "\x1b[1;9C" ? KEY.wordRight
                    : key.replace(/^\x1bO(?=[A-D]$)/, "\x1b[");
        emit(normalized);
      }
    }
    rest = rest.slice(at);
  };
  /** Flushes an incomplete trailing sequence after ESC_WAIT_MS to distinguish a bare Esc key from an ANSI prefix. */
  const flush = () => {
    if (pasting) return;
    const key = rest;
    rest = "";
    if (key === KEY.esc) emit(key);
  };
  return { feed, flush, waiting: () => rest !== "" && !pasting };
}

export function runApp({ stdin, stdout, env }: UiStreams, app: App): Promise<void> {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    const bg = terminalBackground(env);
    const enter = bg ? `${ENTER}\x1b]11;${bg}\x07` : ENTER;
    const leave = bg ? `\x1b]111\x07${LEAVE}` : LEAVE;
    let closed = false;
    /** Currently rendered frame lines and cursor placement escape sequence. */
    let shown: string[] = [];
    let placed = "";
    let mouseOn = true;
    let timer: NodeJS.Timeout | undefined;
    let pending: NodeJS.Immediate | undefined;

    const restore = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearImmediate(pending);
      stdin.off("data", onData).off("end", quit).off("error", quit);
      stdout.off("resize", onResize).off("error", quit);
      process.off("exit", restore);
      for (const signal of SIGNALS) process.off(signal, onSignal);
      // Continue cleanup even if the terminal stream is already closed.
      try {
        stdin.pause();
        stdin.setRawMode?.(false);
      } catch {}
      // Attach an error handler before writing LEAVE so late stream errors don't crash the process; remove it on success.
      stdout.off("error", ignore).on("error", ignore);
      try {
        stdout.write(leave, (error) => void (error || stdout.off("error", ignore)));
      } catch {}
      try {
        app.close?.();
      } catch {}
    };
    const quit = () => {
      restore();
      resolve();
    };
    const guard = (work: () => void) => {
      if (closed) return;
      try {
        work();
      } catch (error) {
        restore();
        reject(error);
      }
    };
    /** Diffs and writes only changed rows inside synchronized output (?2026h/?2026l). Pass whole=true to redraw every row. */
    const draw = (whole: boolean) => {
      if (closed) return;
      const { lines, cursor, mouse = true } = app.draw(stdout.columns || 80, stdout.rows || 24);
      const mouseSeq = mouse === mouseOn ? "" : (mouseOn = mouse) ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1006l\x1b[?1000l";
      const place = cursor ? `\x1b[${cursor[0] + 1};${cursor[1] + 1}H\x1b[?25h` : "";
      const moved = (l: string, i: number) => l !== shown[i];
      if (!mouseSeq && place === placed && !lines.some(moved)) return;
      const body = lines.map((l, i) => (whole || moved(l, i) ? `\x1b[${i + 1};1H${l}` : "")).join("");
      stdout.write(`${mouseSeq}\x1b[?2026h\x1b[?25l${body}${place}\x1b[?2026l`);
      shown = lines;
      placed = place;
    };
    let lastWheelKind: "up" | "down" | "" = "";
    let lastWheelAt = 0;
    const keys = keyReader((key) => {
      if (closed) return;
      // Deduplicate rapid identical wheel bursts emitted by terminals such as macOS Terminal for a single scroll gesture.
      const mouse = parseMouse(key);
      if (mouse && (mouse.kind === "up" || mouse.kind === "down")) {
        const now = Date.now();
        if (mouse.kind === lastWheelKind && now - lastWheelAt < 45) return;
        lastWheelKind = mouse.kind;
        lastWheelAt = now;
      }
      if (!app.key(key)) quit();
    });
    const onData = (chunk: string | Uint8Array) =>
      guard(() => {
        clearTimeout(timer);
        keys.feed(typeof chunk === "string" ? chunk : decoder.write(chunk));
        draw(true);
        if (closed || !keys.waiting()) return;
        timer = setTimeout(() => guard(() => (keys.flush(), draw(true))), ESC_WAIT_MS);
      });
    const onResize = () =>
      guard(() => {
        shown = [];
        stdout.write("\x1b[2J");
        draw(true);
      });
    const update: Screen["update"] = (work) =>
      guard(() => {
        if (work?.() === false) return quit();
        pending ??= setImmediate(() => {
          pending = undefined;
          guard(() => draw(false));
        });
      });
    const onSignal = (signal: NodeJS.Signals) => {
      quit();
      // If no other listener handles the signal, re-send it so default termination behavior applies.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };

    guard(() => {
      process.on("exit", restore);
      for (const signal of SIGNALS) process.on(signal, onSignal);
      stdin.on("data", onData).on("end", quit).on("error", quit);
      stdout.on("resize", onResize).on("error", quit);
      stdin.setRawMode?.(true);
      stdout.write(enter);
      draw(true);
      stdin.resume();
      app.open?.({ update });
    });
  });
}
