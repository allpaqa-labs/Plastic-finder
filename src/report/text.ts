// Sanitizes AI-generated text derived from untrusted code for safe display in terminals and Markdown.

import { many, rt } from "../i18n/index.ts";

// ANSI escape sequences starting with ESC (CSI, OSC, DCS, etc.).
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[P^_X][^\x1b]*(?:\x1b\\)?|[ -/]*[0-~])/g;
// Control characters (excluding newline and tab) and BiDi/invisible formatting characters that can spoof display.
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Keep newlines and tabs; strip ANSI escapes and other control/BiDi characters. */
export function clean(text: unknown): string {
  return String(text ?? "")
    .replace(ANSI, "")
    .replace(/\r\n|\u2028|\u2029/g, "\n")
    .replace(CONTROL, "");
}

/** Truncate without splitting a trailing UTF-16 high surrogate. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max).replace(/[\ud800-\udbff]$/, "")}…(${rt("{0} omitted", many(text.length - max, "more character"))})`;
}

/** Format a sanitized single line for terminal output. */
export function oneLine(text: unknown, max = 500): string {
  return cap(clean(text).replace(/\s+/g, " ").trim(), max);
}
