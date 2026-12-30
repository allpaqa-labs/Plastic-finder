// Prompt for deciding how to continue after budget exhaustion or a /stop pause. Records the choice in `order`; the caller executes resume/finish.
import type { ScanEvent } from "../contracts.ts";
import { many, t } from "../i18n/index.ts";
import { dialogSelectChoice } from "./dialog.ts";
import { editBudget } from "./input.ts";
import type { Scanning } from "./live.ts";
import { usd } from "./run.ts";
import { type Look, pad, width, wrap } from "./screen.ts";
import { KEY } from "./terminal.ts";

export interface Paused {
  units: number;
  candidates: number;
  row: number;
  addUsd: number;
  /** Custom extra amount being typed (entered via $). */
  custom?: string | undefined;
  error?: string | undefined;
  /** Set when paused via /stop: "working" while draining in-flight steps, "held" once all work has stopped. */
  asked?: "working" | "held";
}
type Choice = "resume" | "verify" | "finish";

const AMOUNTS = [0.25, 0.5, 1, 2, 5, 10];
const clamp = (n: number, size: number) => Math.max(0, Math.min(size - 1, n));
const count = (n: unknown) => Math.max(0, Math.floor(Number(n) || 0));
const choices = ({ candidates, asked }: Paused): Choice[] => (candidates && !asked ? ["resume", "verify", "finish"] : ["resume", "finish"]);

export const pause = (e: Extract<ScanEvent, { type: "paused" }>): Paused => ({ units: count(e.units), candidates: count(e.candidates), row: 0, addUsd: 0.5 });
/** Creates a /stop hold state; remaining counts are filled in when rendered because they change until drained. */
export const hold = (): Paused => ({ units: 0, candidates: 0, row: 0, addUsd: 0, asked: "working" });
/** Moves selection to the verify-candidates option if any candidates remain. */
export const pointToVerify = (paused: Paused): Paused => (paused.candidates ? { ...paused, row: 1 } : paused);

/** Handles keys belonging to the pause choice prompt; returns undefined for other keys. */
export function decide(live: Scanning, paused: Paused, key: string): Scanning | undefined {
  const { row, addUsd, asked, custom } = paused;
  const all = choices(paused);
  if (custom !== undefined) {
    const edited = editBudget(custom, key);
    if (edited.kind === "cancel") return { ...live, paused: { ...paused, custom: undefined, error: undefined } };
    if (edited.kind === "submit") {
      const choice = all[row]!;
      if (choice === "resume") return { ...live, paused: undefined, limitUsd: live.limitUsd + edited.amount, order: { addUsd: edited.amount } };
      return { ...live, paused: undefined, finishing: true, verifyUsd: choice === "verify" ? edited.amount : 0, order: "finish" };
    }
    if (edited.kind === "update") return { ...live, paused: { ...paused, custom: edited.value, error: edited.error } };
    return live;
  }
  const step = key === KEY.up ? -1 : key === KEY.down ? 1 : 0;
  const turn = key === KEY.left ? -1 : key === KEY.right ? 1 : 0;
  // Moving up from the top row releases focus so the user can browse the findings list; Esc returns here.
  if (step < 0 && row === 0) return undefined;
  if (step) return { ...live, paused: { ...paused, row: clamp(row + step, all.length) } };
  if (turn) {
    if (asked || all[row] === "finish") return live;
    const idx = AMOUNTS.indexOf(addUsd);
    const nextIdx = idx < 0 ? 0 : clamp(idx + turn, AMOUNTS.length);
    return { ...live, paused: { ...paused, addUsd: AMOUNTS[nextIdx]! } };
  }
  if (key === "$" && !asked && all[row] !== "finish") return { ...live, paused: { ...paused, custom: "", error: undefined } };
  // Disallow digit shortcuts so typing a digit-prefixed instruction cannot accidentally spend budget.
  if (key !== KEY.enter) return undefined;
  const choice = all[row]!;
  if (asked) return { ...live, paused: undefined, ...(choice === "resume" ? { order: { addUsd: 0 } } : { stopping: true, order: undefined }) };
  // Optimistically raise limitUsd before the engine emits its "resumed" event.
  if (choice === "resume") return { ...live, paused: undefined, limitUsd: live.limitUsd + addUsd, order: { addUsd } };
  return { ...live, paused: undefined, finishing: true, verifyUsd: choice === "verify" ? addUsd : 0, order: "finish" };
}

const remaining = (units: number, candidates: number) => {
  const [first, second] = [...(units ? [many(units, "unit")] : []), ...(candidates ? [many(candidates, "candidate")] : [])];
  if (!first) return "";
  return second ? t("{0} and {1} are left.", first, second) : t(units + candidates === 1 ? "{0} is left." : "{0} are left.", first);
};

/** Wraps the prompt in an OpenCode-style panel surface (#1e1e20) with horizontal and vertical padding. */
function pauseCard(look: Look, body: readonly string[], w: number): string[] {
  if (!look.color) return [...body.map((l) => pad(l, w)), ""];
  const inset = 2;
  const inner = Math.max(10, w - inset * 2);
  const padL = " ".repeat(inset);
  const padR = " ".repeat(inset);
  const paint = (line: string) => look.surface(`${padL}${pad(line, inner)}${padR}`, w);
  return [look.surface("", w), ...body.map(paint), look.surface("", w)];
}

export function pausePrompt(look: Look, { limitUsd }: Scanning, paused: Paused, planned: boolean, w: number): { lines: string[]; cursor?: [number, number] } {
  const { strong, dim, warn } = look;
  const { units, candidates, row, addUsd, asked, custom, error } = paused;
  const inner = Math.max(10, w - 4);
  const indent = (line: string) => (look.color ? line : line ? `  ${line}` : "");
  const rowW = look.color ? inner : w;
  const left = remaining(units, candidates);
  if (custom !== undefined) {
    const body = [
      indent(strong(t("Custom extra budget (USD)"))),
      "",
      look.color ? look.dialogField(`+$${custom || dim("2.00")}`, inner) : look.field(`+$${custom || dim("2.00")}`, w),
      ...(error ? [indent(warn(error))] : [indent(dim(t("Type an amount and press Enter, or Esc to go back to presets.")))]),
    ];
    return {
      lines: pauseCard(look, body, w),
      cursor: [look.color ? 3 : 2, Math.min(w - 1, (look.color ? 6 : 4) + width(custom))],
    };
  }
  if (asked) {
    const text = { resume: t("Continue the scan"), verify: "", finish: `${t("End the scan here")}  ${dim(t("results so far are kept"))}` };
    const body = [
      ...wrap([t("The scan is paused."), ...(left ? [left] : [])].join(t(" ")), inner).map((l) => indent(strong(l))),
      ...wrap(t(asked === "held" ? "Nothing is spent while this waits." : "Finishing the steps already started. Nothing new will start."), inner).map((l) => indent(dim(l))),
      "",
      ...choices(paused).map((c, i) => look.row(text[c], i === row, rowW)),
    ];
    return { lines: pauseCard(look, body, w) };
  }
  const why = left ? [t("The {0} budget is used up.", usd(limitUsd)), left].join(t(" "))
    : t(planned ? "The {0} budget is used up, and the scan is not finished." : "The {0} budget is not enough to plan the scan.", usd(limitUsd));
  const gap = w < 64 ? "  " : "   ";
  const spend = (label: string, note: string, on: boolean) => {
    const amount = look.color ? dialogSelectChoice(`+${usd(addUsd)}`, on) : `+${usd(addUsd)}`;
    return `${pad(label, 26)}${gap}${amount}${on ? `${gap}${dim(note)}` : ""}`;
  };
  const text: Record<Choice, (on: boolean) => string> = {
    resume: (on) => spend(t("Continue the scan"), t("new limit {0}", usd(limitUsd + addUsd)), on),
    verify: (on) => spend(t("Verify the candidates only"), t("up to {0} more", usd(addUsd)), on),
    finish: () => `${t("Finish here")}${candidates ? `  ${dim(t("you can still use /verify later"))}` : ""}`,
  };
  const body = [
    ...wrap(why, inner).map((l) => indent(strong(l))),
    ...wrap(t("Nothing is spent while this waits."), inner).map((l) => indent(dim(l))),
    "",
    ...choices(paused).map((c, i) => look.row(text[c](i === row), i === row, rowW)),
  ];
  return { lines: pauseCard(look, body, w) };
}
