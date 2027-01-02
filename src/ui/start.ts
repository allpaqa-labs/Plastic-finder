// Content for the start screen (folder/URL picker) and the past runs list.
import { displayLang, maybe, t } from "../i18n/index.ts";
import type { RunSummary, State } from "./results.ts";
import { localTime, rowOf, tally, targetName, usd } from "./run.ts";
import { LOGO_WIDTH, logoLines } from "./logo.ts";
import { flat, pad, spread, tail, width, windowStart, wrap } from "./screen.ts";

/** Shortens paths under the user's home directory using ~. */
export function shorten(path: string, home: string): string {
  const under = home.length > 1 && (path === home || path.startsWith(`${home}/`));
  return flat(under ? `~${path.slice(home.length)}` : path, 2000);
}

/** Interval before re-reading an active run's summary, avoiding disk loads on every keypress. */
const RECHECK_MS = 2_000;

/** Loads and formats the summary line for a single run row, cached per language and run state. */
function runNote(s: State, listed: RunSummary, narrow: boolean, gap: string): string {
  const known = s.notes.get(listed.id);
  // On narrow screens, drop unverified count and cost so the unfinished/interrupted state isn't clipped.
  const fit = (note: string): string => {
    const cols = note.split("\t");
    if (narrow) return [cols[0], cols[3], cols[4]].filter((c) => c?.trim()).join("  ").trimEnd();
    // Pad the status column up to the next column so variable-length states stay aligned.
    return `${[...cols.slice(0, 3), pad(cols[3] ?? "", 10 + gap.length)].join(gap)}${cols[4] ?? ""}`.trimEnd();
  };
  if (known && known.lang === displayLang() && Date.now() < known.until) return fit(known.text);
  let note: string;
  let ended = true;
  try {
    // Re-check runs that may have finished since the list was originally queried.
    const run = (listed.state === "running" && s.source.runs().find((r) => r.id === listed.id)) || listed;
    ended = run.finishedAt !== null;
    const report = s.source.load(run.id);
    // Do not cache runs without a report yet since it will appear later.
    if (!report) return t("no report");
    const count = tally(report.findings.map(rowOf));
    const spent = Number(report.cost.spentUsd) + (report.verifications ?? []).reduce((n, v) => n + Number(v.spentUsd), 0);
    // Use fixed column widths (tab-delimited in cache) and right-align 2-digit counts across rows.
    const num = (n: number) => String(n).padStart(2);
    note = [
      pad(t("{0} confirmed", num(count.confirmed)), 12),
      pad(t("{0} unverified", num(count.open)), 13),
      usd(spent).padStart(5),
      maybe(run.state ?? (report.interrupted ? "interrupted" : report.complete ? "" : "incomplete")),
      pad(count.undecided ? t("{0} undecided", num(count.undecided)) : "", 12),
    ].join("\t");
  } catch {
    note = t("report could not be read");
  }
  s.notes.set(listed.id, { text: note, lang: displayLang(), until: ended ? Infinity : Date.now() + RECHECK_MS });
  return fit(note);
}

/** Renders up to `size` past run rows. Pass chosen = -1 when no row is selected. */
export function runRows(s: State, chosen: number, size: number, w: number, numbered: boolean): { from: number; lines: string[] } {
  const { look, runs } = s;
  const from = windowStart(Math.max(0, chosen), runs.length, size);
  const shown = runs.slice(from, from + size);
  const names = shown.map((r) => targetName(r.target));
  const narrow = w < 74;
  const gap = w >= 112 ? "   " : w >= 80 ? "  " : " ";
  const maxName = Math.max(0, ...names.map(width));
  const nameWidth = narrow ? Math.min(Math.floor(w * 0.3), maxName) : Math.min(Math.min(24, Math.floor(w * 0.2)), Math.max(w >= 112 ? 12 : 10, maxName));
  const digits = String(from + size).length;
  const lines = shown.map((r, i) =>
    look.row(`${numbered ? `${look.dim(String(from + i + 1).padStart(digits))}  ` : ""}${pad(names[i]!, nameWidth)}  ${look.dim(localTime(r.startedAt).slice(0, narrow ? 10 : undefined))}  ${runNote(s, r, narrow, gap)}`, from + i === chosen, w));
  return { from, lines };
}

const ABOUT = "A bug is called confirmed only after it is reproduced in an isolated VM. Nothing is written to your folder.";

/** Whether to show the Braille logo (hidden on short terminals to leave room for lists/prompts). */
export const hasLogo = (s: State) => s.h >= (s.choosing ? 30 : 24);

/** Whether to show the bottom footer line (hidden on short terminals to leave room for the list). */
export const hasFoot = (s: State) => s.h >= 36;

/** Header block placed above the input field, ending with a blank spacer line. */
export function startHead(s: State, w: number): string[] {
  const { look } = s;
  if (!hasLogo(s)) return [`  ${look.accent("plastic")}  ${look.strong(t("New scan"))}${s.source.settings?.().allowInternet ? `  ${look.warn(t("sandbox internet: on"))}` : ""}`, ""];
  const margin = " ".repeat(Math.max(0, Math.floor((w - LOGO_WIDTH) / 2)));
  return [...logoLines(look, s.beat).map((l) => `${margin}${l}`), "", ""];
}

/** Footer line: warning on the left, quit hint on the right. */
export function startFoot(s: State, w: number): string[] {
  const { look } = s;
  const warning = s.source.settings?.().allowInternet && hasLogo(s) ? look.warn(t("Sandbox internet: allowed (/setting)")) : "";
  if (hasFoot(s)) return ["", spread(warning, look.hint("ctrl+c", t("twice to quit")), w), ""];
  return warning ? ["", warning] : [];
}

/** Start screen list indices: 0 is the current folder, FIRST_RUN and above are past runs. */
export const FIRST_RUN = 1;
/** Rows shown above the past runs list (current folder, blank line, section heading). */
export const RUNS_AT = 3;

/** Body of the start screen. Clears selection while typing (Enter submits the input) and hides while choosing options/consent. */
export function startLines(s: State, w: number, h: number): string[] {
  if (s.choosing) return [];
  const { look, runs } = s;
  const row = s.configuring || s.input ? -1 : s.row;
  // Avoid repeating the current folder path when the footer already shows it below the input field.
  const first = look.row(`${t("Scan this folder")}${hasFoot(s) ? "" : `  ${look.dim(tail(shorten(s.source.folder, s.home), w - 20))}`}`, row === 0, w);
  if (!runs.length) return [first, "", ...wrap(t(ABOUT), Math.min(w - 2, 76)).map((l) => `  ${look.dim(l)}`)];
  if (h <= RUNS_AT) return [first];
  return [first, "", `  ${look.strong(t("Past runs"))} ${look.dim(String(runs.length))}`, ...runRows(s, row - FIRST_RUN, h - RUNS_AT, w, false).lines];
}
