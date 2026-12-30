// UI and report localization. English strings serve as i18n keys, with missing keys caught by type checking.
import { AsyncLocalStorage } from "node:async_hooks";
import { COUNTS, TEXTS } from "./keys.ts";

export type Lang = "en";
/** Supported languages and their native display names. */
export const LANGS: Readonly<Record<Lang, string>> = { en: "English" };
export const toLang = (_value: unknown): Lang => "en";

/** Registered English i18n key string; `{0}`, `{1}`, ... are replaced with formatted values. */
export type Text = (typeof TEXTS)[number];
export type Noun = (typeof COUNTS)[number];
/** Count and singular noun; formatted with singular/plural agreement in English. */
interface Count { n: number; noun: Noun }
type Value = string | number | Count;

const KNOWN_TEXTS: ReadonlySet<string> = new Set(TEXTS);

export const many = (n: number, noun: Noun): Count => ({ n, noun });

let display: Lang = "en";
/** Change the active UI display language immediately. */
export const setDisplayLang = (lang: Lang): void => void (display = lang);
export const displayLang = (): Lang => display;

/**
 * Language for report text, pinned per scan or verification run at start time.
 * Propagated via AsyncLocalStorage so deep callers (verdicts, VM setup) do not need a language parameter threaded through.
 */
const report = new AsyncLocalStorage<Lang | undefined>();
/** Run `use` (and async work started within it) with this report language; `undefined` falls back to the display language. */
export const writingIn = <T>(lang: Lang | undefined, use: () => T): T => report.run(lang, use);
export const reportLang = (): Lang => report.getStore() ?? display;

/** Count paired with an English noun for unlocalized logs (e.g., runtime command output). */
export const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

const show = (_lang: Lang, value: Value): string =>
  typeof value !== "object" ? String(value) : plural(value.n, value.noun);

function write(lang: Lang, text: Text | Count, values: Value[]): string {
  if (typeof text === "object") return show(lang, text);
  // Single-pass replace so "{0}" inside substituted values is not expanded again.
  return text.replace(/\{(\d)\}/g, (_, i: string) => show(lang, values[Number(i)] ?? ""));
}

/** String for the live UI and user prompts. */
export const t = (text: Text | Count, ...values: Value[]): string => write(display, text, values);
/** String persisted in records or reports; defaults to the display language outside a `writingIn` scope. */
export const rt = (text: Text | Count, ...values: Value[]): string => write(reportLang(), text, values);

/** Translate if `text` is a registered key; otherwise return it unchanged (for keys or status values). */
export const maybe = (text: string): string => (KNOWN_TEXTS.has(text) ? t(text as Text) : text);
