// Line cursor editing for the text prompt and free-form budget input.
import { t } from "../i18n/index.ts";
import { multi } from "./screen.ts";
import { KEY } from "./terminal.ts";

export interface LineEdit {
  input: string;
  cursor: number;
}

const isWord = (ch: string) => /[^\s/\\.,:;!?()[\]{}'"`]/.test(ch);

/** Moves the cursor one word to the left. */
function wordLeft(chars: readonly string[], at: number): number {
  let i = at;
  while (i > 0 && !isWord(chars[i - 1]!)) i--;
  while (i > 0 && isWord(chars[i - 1]!)) i--;
  return i;
}

/** Moves the cursor one word to the right. */
function wordRight(chars: readonly string[], at: number): number {
  let i = at;
  while (i < chars.length && !isWord(chars[i]!)) i++;
  while (i < chars.length && isWord(chars[i]!)) i++;
  return i;
}

/** Handles line-editing keys; returns undefined for non-editing keys. */
export function editLine(input: string, cursor: number, key: string): LineEdit | undefined {
  const chars = [...input];
  const at = Math.max(0, Math.min(chars.length, cursor));
  if (key === KEY.left && chars.length) return { input, cursor: Math.max(0, at - 1) };
  if (key === KEY.right && chars.length) return { input, cursor: Math.min(chars.length, at + 1) };
  if (key === KEY.wordLeft && chars.length) return { input, cursor: wordLeft(chars, at) };
  if (key === KEY.wordRight && chars.length) return { input, cursor: wordRight(chars, at) };
  if ((key === KEY.home || key === KEY.ctrlA) && chars.length) return { input, cursor: 0 };
  if ((key === KEY.end || key === KEY.ctrlE) && chars.length) return { input, cursor: chars.length };
  if (key === KEY.erase) {
    if (at === 0) return { input, cursor: at };
    chars.splice(at - 1, 1);
    return { input: chars.join(""), cursor: at - 1 };
  }
  if (key === KEY.del) {
    if (at >= chars.length) return { input, cursor: at };
    chars.splice(at, 1);
    return { input: chars.join(""), cursor: at };
  }
  if (key === KEY.ctrlU && chars.length) return { input: chars.slice(at).join(""), cursor: 0 };
  if (key === KEY.ctrlK && chars.length) return { input: chars.slice(0, at).join(""), cursor: at };
  if (key === KEY.ctrlW && at > 0) {
    let from = at;
    while (from > 0 && /\s/.test(chars[from - 1]!)) from--;
    while (from > 0 && !/\s/.test(chars[from - 1]!)) from--;
    chars.splice(from, at - from);
    return { input: chars.join(""), cursor: from };
  }
  return undefined;
}

/** Inserts typed characters (or pasted text) at the cursor position. */
export function insertLine(input: string, cursor: number, key: string, maxInput: number): LineEdit & { truncated: boolean } {
  // Sentinel "|" prevents multi()'s trimEnd() from stripping trailing spaces in typed or pasted input.
  const typed = [...multi(`${key}|`, maxInput * 2).slice(0, -1).replace(/[\t\n\v\f\r]/g, " ")];
  const chars = [...input];
  const at = Math.max(0, Math.min(chars.length, cursor));
  const combined = [...chars.slice(0, at), ...typed, ...chars.slice(at)];
  return {
    input: combined.slice(0, maxInput).join(""),
    cursor: Math.min(maxInput, at + typed.length),
    truncated: combined.length > maxInput,
  };
}

export type BudgetEdit =
  | { kind: "cancel" }
  | { kind: "submit"; amount: number }
  | { kind: "update"; value: string; error?: string | undefined }
  | { kind: "ignore" };

const MAX_BUDGET_LEN = 8;

/** Key handler for the custom budget ($) field, shared by ask.ts and pause.ts. Also accepts pasted amounts. */
export function editBudget(current: string, key: string): BudgetEdit {
  if (key === KEY.esc) return { kind: "cancel" };
  if (key === KEY.erase) return { kind: "update", value: current.slice(0, -1) };
  if (key === KEY.ctrlU) return { kind: "update", value: "" };
  if (key === KEY.enter) {
    const n = Number(current.trim());
    if (Number.isFinite(n) && n > 0 && n <= 10_000) return { kind: "submit", amount: n };
    return { kind: "update", value: current, error: t("Enter a positive amount up to $10000 (e.g. 0.50 or 20).") };
  }
  // Accept pasted amounts like "$2.50" or "1.25" as well as single-character typing.
  const cleaned = key.trim().replace(/^\+?\$/, "");
  if (!cleaned || !/^[0-9.]+$/.test(cleaned)) return { kind: "ignore" };
  let next = current;
  for (const ch of cleaned) {
    if (next.length >= MAX_BUDGET_LEN) break;
    if (ch === "." && next.includes(".")) continue;
    next += ch;
  }
  return next === current ? { kind: "ignore" } : { kind: "update", value: next };
}
