// Text layout and styling primitives for rendering the terminal UI.
import { cap, clean, oneLine } from "../report/text.ts";

// ───── Text utilities (color-independent) ─────

const ANSI = /\x1b\[[\d;]*m/g;
// Regional indicator symbols pair up to form flags, so count each code point as 1 column instead of 2.
const WIDE = String.raw`[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1aff0}-\u{1b2ff}\u{1f200}-\u{1f265}\u{20000}-\u{3fffd}]|(?![\u{1f1e6}-\u{1f1ff}])\p{Emoji_Presentation}`;
const IS_WIDE = new RegExp(WIDE, "u");
const WORD = new RegExp(String.raw`\s|(?:(?!${WIDE})\S)+|\S`, "gu");
/** Japanese/CJK line-start prohibition (kinsoku) punctuation and closing brackets. */
const NO_LINE_START = /^[。、．，！？）】」』〕〉》・：；％]/;
const cell = (c: string) => (c < "\u0300" ? 1 : /[\p{Mn}\p{Me}\u1160-\u11ff]/u.test(c) ? 0 : IS_WIDE.test(c) ? 2 : 1);

/** Terminal display width in columns; CJK/full-width characters count as 2. */
export function width(text: string): number {
  let n = 0;
  for (const c of text.replace(ANSI, "")) n += cell(c);
  return n;
}

// Invisible format/ignorable chars and emoji skin-tone modifiers whose rendered width varies across terminals.
const UNSTABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u{1f3fb}-\u{1f3ff}]/gu;
/** Sanitizes untrusted text to a single safe line. Always pass report fields and paths through this or multi(). */
export const flat = (text: unknown, max = 500) => oneLine(text, max).replace(UNSTABLE, "");
/** Sanitizes untrusted text while preserving newlines and indentation. */
export const multi = (text: unknown, max = 20_000) => cap(clean(text), max).replace(UNSTABLE, "").trimEnd();

/** Truncates text beyond `to` columns with an ellipsis, preserving ANSI color codes and resetting at cutoff. */
export function clip(text: string, to: number): string {
  if (width(text) <= to) return text;
  if (to < 1) return "";
  let out = "";
  let used = 0;
  for (const part of text.split(/(\x1b\[[\d;]*m)/)) {
    if (part.startsWith("\x1b")) out += part;
    else
      for (const c of part) {
        if (used + cell(c) > to - 1) return `${out}…${out.includes("\x1b") ? "\x1b[0m" : ""}`;
        out += c;
        used += cell(c);
      }
  }
  return out;
}
/** Pads or truncates text to exact column width `to`, filling gaps left by clipped wide characters with spaces. */
export function pad(text: string, to: number): string {
  const cut = clip(text, to);
  return cut + " ".repeat(Math.max(0, to - width(cut)));
}
/** Extracts column slice [from, to) (stripping ANSI codes). Wide chars straddling a boundary are padded with spaces. */
export function sliceWidth(text: string, from: number, to: number): string {
  const want = Math.max(0, to - from);
  if (!want) return "";
  let out = "";
  let col = 0;
  for (const c of text.replace(ANSI, "")) {
    const w = cell(c);
    if (col + w <= from) {
      col += w;
      continue;
    }
    if (col >= to) break;
    if (col < from || col + w > to) {
      const overlap = Math.min(to, col + w) - Math.max(from, col);
      out += " ".repeat(Math.max(0, overlap));
    } else {
      out += c;
    }
    col += w;
  }
  const used = width(out);
  return used < want ? out + " ".repeat(want - used) : out;
}
/** Truncates from the left beyond `to` columns so file names and line numbers at the end stay visible. */
export function tail(text: string, to: number): string {
  if (width(text) <= to) return text;
  const kept = [...text];
  while (kept.length && width(kept.join("")) > to - 1) kept.shift();
  return `…${kept.join("")}`;
}
/** Start index of a scroll window that keeps `chosen` centered when possible. */
export const windowStart = (chosen: number, total: number, size: number) => Math.min(Math.max(0, chosen - Math.floor(size / 2)), Math.max(0, total - size));
/** Left- and right-aligns two strings on one line of width `to`; drops `right` if both do not fit. */
export const spread = (left: string, right: string, to: number) => (width(left) + width(right) + 2 > to ? clip(left, to) : pad(left, to - width(right)) + right);

/** Wraps uncolored text to width `to`, preserving explicit newlines. Set words=false for code to preserve whitespace. */
export function wrap(text: string, to: number, words = true): string[] {
  const room = Math.max(2, to);
  return text.split("\n").flatMap((source) => {
    const out: string[] = [];
    let line = "";
    let used = 0;
    const next = () => {
      out.push(words ? line.trimEnd() : line);
      line = "";
      used = 0;
    };
    for (const token of source.replace(/\t/g, "    ").match(words ? WORD : /[^]/gu) ?? []) {
      const size = width(token);
      if (used + size > room && line.trim()) {
        // Kinsoku rule: pull the preceding character down with CJK punctuation/closing brackets so they don't start a line alone.
        if (words && NO_LINE_START.test(token) && size < room) {
          const chars = [...line];
          const prev = chars.pop() ?? "";
          if (chars.length && prev.trim() && width(prev) + size <= room) {
            line = chars.join("");
            next();
            line = prev + token;
            used = width(line);
            continue;
          }
        }
        next();
        if (words && !token.trim()) continue;
      }
      if (used + size <= room) {
        line += token;
        used += size;
        continue;
      }
      for (const c of token) {
        if (used + cell(c) > room) next();
        line += c;
        used += cell(c);
      }
    }
    next();
    return out;
  });
}
/** Wraps text with hanging indentation: `first` prefixes line 0 and `rest` prefixes continuation lines. */
export const hang = (first: string, rest: string, text: string, w: number, color = (t: string) => t) =>
  wrap(text, w - Math.max(width(first), width(rest))).map((l, i) => (i ? rest : first) + color(l));

// ───── Colors & surfaces ─────

export type Look = ReturnType<typeof createLook>;
type Ink = (text: string) => string;

/** Redraw interval for animated elements; animations advance by 1 beat per interval. */
export const BEAT_MS = 120;
/** Palette stops for flowing text and animated tag backgrounds (darkest to brightest). */
const FLOW = ["#5bb23e", "#79c55f", "#91cf7d", "#a9da99", "#d8f0ce"];
const TAG = ["#1c3514", "#20401a", "#254b1c", "#2a5620", "#2f6124"];
/** Ping-pong triangle-wave indexer: walks list forward to the end, then reverses back to 0. */
const sway = <T>(list: T[], at: number): T => {
  const turn = 2 * (list.length - 1);
  const n = ((Math.floor(at) % turn) + turn) % turn;
  return list[Math.min(n, turn - n)]!;
};

/**
 * Returns the target window background color for OSC 11 if supported, so terminal margins match the app base.
 * Returns undefined on Apple Terminal (no OSC 11 support) or under NO_COLOR, keeping the terminal's own background.
 */
export function terminalBackground(env: Record<string, string | undefined>): string | undefined {
  if (env.NO_COLOR || env.TERM_PROGRAM === "Apple_Terminal") return undefined;
  return /truecolor|24bit/.test(env.COLORTERM ?? "") ? "#101110" : "#121212";
}

/** Separates regions via background elevation instead of borders, while keeping symbols/padding readable under NO_COLOR. */
export function createLook(env: Record<string, string | undefined>) {
  const on = !env.NO_COLOR;
  const full = /truecolor|24bit/.test(env.COLORTERM ?? "");
  const bg = terminalBackground(env);
  /** Converts a hex color to an ANSI SGR sequence, falling back to the nearest xterm-256 color when truecolor is absent. */
  function code(hex: string, layer: 38 | 48): string {
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
    if (full) return `${layer};2;${r};${g};${b}`;
    if (Math.max(r, g, b) - Math.min(r, g, b) < 12) return `${layer};5;${r < 8 ? 16 : Math.min(255, 232 + Math.round((r - 8) / 10))}`;
    const level = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.round((v - 55) / 40));
    return `${layer};5;${16 + 36 * level(r) + 6 * level(g) + level(b)}`;
  }
  const ink = (hex: string, bold = false): Ink => {
    const codes = `${bold ? "1;" : ""}${code(hex, 38)}`;
    return (text) => (on && text ? `\x1b[${codes}m${text}\x1b[0m` : text);
  };
  const layer = (back: string, front = "#e8eae8", bold = false): Ink => {
    const base = `${bold ? "1;" : ""}${code(back, 48)};${code(front, 38)}`;
    // Re-apply the surface background/foreground after every reset so nested styled spans don't punch holes in it.
    return (text) => (on ? `\x1b[${base}m${text.replaceAll("\x1b[0m", `\x1b[0m\x1b[${base}m`)}\x1b[0m` : text);
  };
  // Three surface levels: base canvas, panel (header/input/detail pane), and raised (code blocks/dialog fields).
  const [base, panel, raised] = ["#101110", "#1e1e20", "#252925"].map((back) => layer(back)) as [Ink, Ink, Ink];
  const picked = layer("#79c55f", "#101110", true);
  const tag = (back: string, front: string): Ink => {
    const paint = layer(back, front, true);
    return (text) => (on ? paint(` ${text} `) : `[${text}]`);
  };
  const flowing = FLOW.map((hex) => ink(hex, true));
  const shiny = [ink("#ffffff", true), ink("#d8f0ce", true), ink("#a9da99"), ink("#949c94")] as const;
  const lively = TAG.map((hex) => tag(hex, "#c9ebbd"));
  const accent = ink("#79c55f");
  const strong = ink("#e8eae8", true);
  const dim = ink("#949c94");
  const faint = ink("#4c524c");
  const chosen = ink("#79c55f", true);
  const stripe = on ? accent("┃") : "▌";

  return {
    accent, strong, dim, faint, chosen, ink,
    /** Whether ANSI colors are enabled. */
    color: on,
    /** Whether animations are active (no-op when color is disabled). */
    moves: on,
    /** Dims the background screen behind a modal dialog. */
    scrim: (text: string) => (on ? base(faint(text.replace(ANSI, ""))) : text.replace(ANSI, "")),
    /** Single padded row on the modal dialog panel surface. */
    surface: (text: string, w: number) => panel(pad(text, w)),
    /** Input field inside a modal dialog (raised surface with a thin left accent bar). */
    dialogField: (text: string, w: number) => `${stripe}${raised(pad(` ${text}`, w - 1))}`,
    /** Animates a sweeping green gradient across text. */
    flow: (text: string, beat: number) => [...text].map((c, i) => sway(flowing, (beat - i) * 0.8)(c)).join(""),
    /** Sweeps a bright highlight band left-to-right across text (shiny text effect). */
    shine: (text: string, beat: number) => {
      const chars = [...text];
      if (!on || !chars.length) return text;
      const period = Math.max(8, chars.length + 4);
      const pos = ((Math.floor(beat) % period) + period) % period;
      return chars
        .map((c, i) => {
          const raw = Math.abs(i - pos);
          const d = Math.min(raw, period - raw);
          return shiny[Math.min(d, shiny.length - 1)]!(c);
        })
        .join("");
    },
    /** Status pill tag with 1-column side padding; uses brackets under NO_COLOR. */
    tag: { live: (text: string, beat: number) => sway(lively, beat / 2)(text), warn: tag("#5a3f0c", "#ffd98a"), calm: tag("#313631", "#aab2aa") },
    /** OpenCode-style step tab conveying active/done/pending state via surface color. */
    tab: (text: string, state: "active" | "done" | "pending") => {
      if (state === "active") return on ? picked(` ${text} `) : `[${text}]`;
      if (state === "done") return on ? raised(` ${accent("✓")} ${dim(text)} `) : `✓ ${text}`;
      return on ? raised(` ${dim(text)} `) : text;
    },
    /** Section heading with no background fill, bold title (bracketed under NO_COLOR), and 2-column left indent. */
    heading: (title: string, w: number, rest = "") => pad(`  ${on ? strong(title) : `[${title}]`}${rest}`, w),
    warn: ink("#e8b04b"),
    severity: { critical: ink("#ff5c7a", true), high: ink("#ff8f5c"), medium: ink("#e8eae8"), low: dim } as Record<string, Ink>,
    hint: (key: string, text: string) => `${key} ${dim(text)}`,
    /** Normalizes output to exact w x h dimensions; paints base background when OSC 11 is active, otherwise leaves terminal default. */
    paint: (lines: string[], w: number, h: number) => Array.from({ length: h }, (_, i) => (bg ? base(pad(lines[i] ?? "", w)) : pad(lines[i] ?? "", w))),
    /** Header band row of width w with 2-column horizontal padding. */
    band: (text: string, w: number) => panel(`  ${pad(text, w - 4)}  `),
    /** Right-hand detail panel of size w x h with 1-row vertical and 2-column horizontal padding. */
    panel: (lines: string[], w: number, h: number) =>
      Array.from({ length: h }, (_, i) => (on ? panel(`  ${pad(lines[i - 1] ?? "", w - 4)}  `) : `│  ${pad(lines[i - 1] ?? "", w - 4)} `)),
    /** Code block row rendered on the raised surface. */
    inset: (text: string, w: number) => raised(pad(` ${text}`, w)),
    /** List row; selected rows get a full green highlight (or a left bar under NO_COLOR) with flattened inner color. */
    row: (text: string, chosen: boolean, w: number) => (!chosen ? pad(`  ${text}`, w) : on ? picked(pad(`  ${text.replace(ANSI, "")}`, w)) : `${stripe}${pad(` ${text}`, w - 1)}`),
    /** Main text input row with a thin left accent bar. */
    field: (text: string, w: number) => `${stripe}${panel(pad(` ${text}`, w - 1))}`,
  };
}
