// Pre-flight wizard prompting for model, scan depth, budget limit, and code-upload consent before starting a scan or verification.
import { DEFAULT_SCAN_MODE, normalizeScanMode } from "../agents/mode.ts";
import type { ScanMode } from "../contracts.ts";
import { DEFAULT_WORKER_EFFORT, normalizeWorkerEffort, type WorkerEffort } from "../model/intensity.ts";
import { many, t, type Text } from "../i18n/index.ts";
import { editBudget } from "./input.ts";
import type { Consent } from "./results.ts";
import { usd } from "./run.ts";
import { flat, type Look, pad, spread, tail, width, wrap } from "./screen.ts";
import { KEY } from "./terminal.ts";

/** Model choice offered at scan startup. */
export interface ModelOption {
  id: string;
  label: string;
  detail: string;
}

export interface ModelMenu {
  providerLabel: string;
  options: readonly ModelOption[];
  current: number;
}

export type AskStep = "model" | "depth" | "effort" | "budget" | "consent";

export const DEPTH_OPTIONS: ReadonlyArray<{ mode: ScanMode; label: Text; detail: Text }> = [
  { mode: "quick", label: "Quick", detail: "High-risk areas and trust boundaries only" },
  { mode: "standard", label: "Standard", detail: "Balanced review of core logic and high-risk areas" },
  { mode: "deep", label: "Deep", detail: "Full codebase coverage and thorough edge-case checks" },
];

export const depthLabel = (mode: ScanMode): Text =>
  mode === "quick" ? "Quick" : mode === "deep" ? "Deep" : "Standard";

export const EFFORT_OPTIONS: ReadonlyArray<{ effort: WorkerEffort; label: Text; detail: Text }> = [
  { effort: "auto", label: "Auto", detail: "The chief chooses medium, high, or max for each task" },
  { effort: "medium", label: "Medium", detail: "Every worker uses medium" },
  { effort: "high", label: "High", detail: "Every worker uses high" },
  { effort: "max", label: "Max", detail: "Every worker uses the model's top level" },
];

export const effortLabel = (effort: WorkerEffort): Text =>
  effort === "medium" ? "Medium" : effort === "high" ? "High" : effort === "max" ? "Max" : "Auto";

/** Action being configured. `where` is the display path; `targeted` limits verify to specific candidate IDs. */
export type Plan =
  | { kind: "verify"; ids: string[]; targeted?: boolean }
  | { kind: "scan"; target: string; where: string }
  | { kind: "resume"; runId: string; target: string; where: string; undone: number };

/** Step flow: model (optional) -> depth (scan only) -> effort (scan only) -> budget -> consent (optional). `from` scrolls consent text; `custom` holds free-form budget input. */
export interface Ask {
  plan: Plan;
  step: AskStep;
  row: number;
  budgetUsd: number;
  steps: readonly AskStep[];
  models?: ModelMenu | undefined;
  mode?: ScanMode | undefined;
  effort?: WorkerEffort | undefined;
  consent?: Consent | undefined;
  from: number;
  custom?: string | undefined;
  error?: string | undefined;
}

const BUDGETS = { verify: [Infinity, 0.25, 0.5, 1, 2], scan: [Infinity, 1, 5, 10, 50], resume: [Infinity, 1, 5, 10, 50] };
/** Measured per-candidate average using DeepSeek V4.1 Flash; actual cost varies by model. */
const AVERAGE_USD = 0.018;
const clamp = (n: number, size: number) => Math.max(0, Math.min(size - 1, n));

const STEP_LABELS: Readonly<Record<AskStep, string>> = {
  model: "Model",
  depth: "Depth",
  effort: "Effort",
  budget: "Budget",
  consent: "Consent",
};

export const askModel = (
  plan: Plan,
  models: ModelMenu,
  steps: readonly AskStep[] = ["model", "budget"],
  mode?: ScanMode | undefined,
  effort?: WorkerEffort | undefined,
): Ask => ({
  plan,
  step: "model",
  row: clamp(models.current, models.options.length),
  budgetUsd: 0,
  steps,
  models,
  ...(mode && { mode }),
  ...(effort && { effort }),
  from: 0,
});

export const askDepth = (
  plan: Plan,
  currentMode: ScanMode = DEFAULT_SCAN_MODE,
  steps: readonly AskStep[] = ["depth", "budget"],
  models?: ModelMenu,
  effort?: WorkerEffort,
): Ask => {
  const mode = normalizeScanMode(currentMode, DEFAULT_SCAN_MODE);
  const index = Math.max(0, DEPTH_OPTIONS.findIndex((o) => o.mode === mode));
  return {
    plan,
    step: "depth",
    row: index,
    budgetUsd: 0,
    steps,
    mode,
    ...(effort && { effort }),
    ...(models && { models }),
    from: 0,
  };
};

export const askEffort = (
  plan: Plan,
  current: WorkerEffort = DEFAULT_WORKER_EFFORT,
  steps: readonly AskStep[] = ["effort", "budget"],
  options?: { mode?: ScanMode | undefined; models?: ModelMenu | undefined },
): Ask => {
  const effort = normalizeWorkerEffort(current, DEFAULT_WORKER_EFFORT);
  const index = Math.max(0, EFFORT_OPTIONS.findIndex((o) => o.effort === effort));
  return {
    plan,
    step: "effort",
    row: index,
    budgetUsd: 0,
    steps,
    effort,
    ...(options?.mode && { mode: options.mode }),
    ...(options?.models && { models: options.models }),
    from: 0,
  };
};

export const askBudget = (
  plan: Plan,
  steps: readonly AskStep[] = ["budget"],
  options?: { mode?: ScanMode | undefined; effort?: WorkerEffort | undefined; models?: ModelMenu | undefined },
): Ask => {
  const mode = options?.mode;
  return {
    plan,
    step: "budget",
    row: 0,
    budgetUsd: 0,
    steps,
    ...(mode && { mode }),
    ...(options?.effort && { effort: options.effort }),
    ...(options?.models && { models: options.models }),
    from: 0,
  };
};

/** Pre-select "Cancel" (row 1) so rapid Enter presses meant for budget cannot accidentally grant consent. */
export const askConsent = (
  plan: Plan,
  budgetUsd: number,
  consent: Consent,
  steps: readonly AskStep[] = ["budget", "consent"],
  options?: { mode?: ScanMode | undefined; effort?: WorkerEffort | undefined; models?: ModelMenu | undefined },
): Ask => ({
  plan,
  step: "consent",
  row: 1,
  budgetUsd,
  steps: steps.includes("consent") ? steps : [...steps, "consent"],
  consent,
  ...(options?.mode && { mode: options.mode }),
  ...(options?.effort && { effort: options.effort }),
  ...(options?.models && { models: options.models }),
  from: 0,
});

/** Returns the step immediately before the current step, or undefined at the first step. */
export function previousStep(ask: Ask): AskStep | undefined {
  const index = ask.steps.indexOf(ask.step);
  return index > 0 ? ask.steps[index - 1] : undefined;
}

/** Handles one key: returns { model }, { mode }, { effort }, budget amount, "agree", "back", "cancel", or the updated Ask state. */
export function answer(ask: Ask, key: string): Ask | { model: string } | { mode: ScanMode } | { effort: WorkerEffort } | number | "agree" | "back" | "cancel" {
  const budgets = BUDGETS[ask.plan.kind];
  const customRow = budgets.length;
  const last =
    ask.step === "consent"
      ? 1
      : ask.step === "model"
        ? ask.models!.options.length
        : ask.step === "depth"
          ? DEPTH_OPTIONS.length
          : ask.step === "effort"
            ? EFFORT_OPTIONS.length
            : budgets.length + 1;
  if (ask.custom !== undefined) {
    const edited = editBudget(ask.custom, key);
    if (edited.kind === "cancel") return { ...ask, custom: undefined, error: undefined };
    if (edited.kind === "submit") return edited.amount;
    if (edited.kind === "update") return { ...ask, custom: edited.value, error: edited.error };
    return ask;
  }
  const step = key === KEY.up ? -1 : key === KEY.down ? 1 : 0;
  if (step) return { ...ask, row: clamp(ask.row + step, last + 1) };
  if (key === KEY.esc) return "cancel";
  if (key === KEY.back && previousStep(ask)) return "back";
  if (ask.step === "consent") {
    if (key === KEY.pageUp || key === KEY.pageDown) return { ...ask, from: clamp(ask.from + (key === KEY.pageUp ? -4 : 4), 100) };
    // Disallow digit shortcuts so repeated keypresses from the budget step cannot agree without reading.
    return key !== KEY.enter ? ask : ask.row === 0 ? "agree" : "cancel";
  }
  if (ask.step === "model") {
    const pick = key === KEY.enter ? ask.row : /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
    if (pick === last) return "cancel";
    const chosen = ask.models!.options[pick];
    return chosen ? { model: chosen.id } : ask;
  }
  if (ask.step === "depth") {
    const pick = key === KEY.enter ? ask.row : /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
    if (pick === last) return "cancel";
    const chosen = DEPTH_OPTIONS[pick];
    return chosen ? { mode: chosen.mode } : ask;
  }
  if (ask.step === "effort") {
    const pick = key === KEY.enter ? ask.row : /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
    if (pick === last) return "cancel";
    const chosen = EFFORT_OPTIONS[pick];
    return chosen ? { effort: chosen.effort } : ask;
  }
  if (key === "$") return { ...ask, row: customRow, custom: "", error: undefined };
  const pick = key === KEY.enter ? ask.row : /^[1-9]$/.test(key) ? Number(key) - 1 : -1;
  if (pick === customRow) return { ...ask, row: customRow, custom: "", error: undefined };
  return pick === last ? "cancel" : budgets[pick] ?? ask;
}

/** OpenCode-style pill step tabs communicating progress via surface fill and color rather than borders. */
function stepTabs(look: Look, ask: Ask, inner: number): string[] {
  const { steps } = ask;
  if (steps.length === 0) return [];
  const activeIndex = Math.max(0, steps.indexOf(ask.step));
  const pills = steps.map((step, i) => {
    const name = STEP_LABELS[step];
    const state = i < activeIndex ? "done" : i === activeIndex ? "active" : "pending";
    return look.tab(state === "done" ? name : `${i + 1} ${name}`, state);
  });
  const counter = look.tag.calm(`${activeIndex + 1}/${steps.length}`);
  const bar = pills.join(" ");
  const line = width(bar) + width(counter) + 2 <= inner ? spread(bar, counter, inner) : bar;
  return [line, ""];
}

/** Wraps body rows in the panel surface (#1e1e20) with horizontal and vertical padding. */
function panelCard(look: Look, body: readonly string[], w: number): string[] {
  const inset = 2;
  const inner = Math.max(10, w - inset * 2);
  const padL = " ".repeat(inset);
  const padR = " ".repeat(inset);
  const paint = (line: string) => look.surface(`${padL}${pad(line, inner)}${padR}`, w);
  return [look.surface("", w), ...body.map(paint), look.surface("", w)];
}

/** Renders the active wizard step within height `h`, enabling page-scrolling when consent details overflow. */
export function askPrompt(look: Look, ask: Ask, w: number, h: number): { lines: string[]; cursor?: [number, number] } {
  const { strong, dim, warn } = look;
  const { plan, step, row, models, mode, effort, consent, custom, error } = ask;
  const inset = 2;
  const inner = Math.max(10, w - inset * 2);
  const rows = (texts: string[]) => texts.map((text, i) => look.row(text, i === row, inner));
  const tabs = stepTabs(look, ask, inner);
  const header = (title: string) => spread(strong(flat(title)), dim("esc"), inner);
  const whereLine = (withMode = false) => {
    if (plan.kind !== "scan" && plan.kind !== "resume") return [];
    const suffix = withMode && plan.kind === "scan" && mode ? ` · ${t(depthLabel(mode))}${effort ? ` · ${t(effortLabel(effort))}` : ""}` : "";
    return [dim(`${tail(plan.where, Math.max(8, inner - width(suffix)))}${suffix}`)];
  };

  if (step === "model" && models) {
    const items = [
      ...models.options.map((o, i) => {
        const left = `${dim(String(i + 1))}  ${o.label}`;
        const right = dim(o.detail);
        return width(left) + width(right) + 3 <= inner - 4 ? spread(left, right, inner - 4) : left;
      }),
      `${dim(String(models.options.length + 1))}  ${t("Cancel")}`,
    ];
    return {
      lines: panelCard(look, [
        ...tabs,
        header(`Which ${models.providerLabel} model should plastic use?`),
        ...whereLine(),
        "",
        ...rows(items),
      ], w),
    };
  }
  if (step === "depth") {
    const items = [
      ...DEPTH_OPTIONS.map((o, i) => {
        const label = `${dim(String(i + 1))}  ${pad(t(o.label), 10)}`;
        const detail = dim(t(o.detail));
        return width(label) + 2 + width(detail) <= inner - 4 ? `${label}  ${detail}` : `${dim(String(i + 1))}  ${t(o.label)}`;
      }),
      `${dim(String(DEPTH_OPTIONS.length + 1))}  ${t("Cancel")}`,
    ];
    return {
      lines: panelCard(look, [
        ...tabs,
        header(t("How deeply should plastic scan?")),
        ...whereLine(),
        "",
        ...rows(items),
        "",
        ...wrap(t("You can change the default anytime in /setting."), inner).map(dim),
      ], w),
    };
  }
  if (step === "effort") {
    const items = [
      ...EFFORT_OPTIONS.map((o, i) => {
        const label = `${dim(String(i + 1))}  ${pad(t(o.label), 10)}`;
        const detail = dim(t(o.detail));
        return width(label) + 2 + width(detail) <= inner - 4 ? `${label}  ${detail}` : `${dim(String(i + 1))}  ${t(o.label)}`;
      }),
      `${dim(String(EFFORT_OPTIONS.length + 1))}  ${t("Cancel")}`,
    ];
    return {
      lines: panelCard(look, [
        ...tabs,
        header(t("How hard should workers think?")),
        ...whereLine(true),
        "",
        ...rows(items),
        "",
        ...wrap(t("You can change the default anytime in /setting."), inner).map(dim),
      ], w),
    };
  }
  if (step === "consent" && consent) {
    const title = wrap(t("Send the code to {0}?", flat(consent.host, 100)), inner).map((l, i) =>
      i === 0 ? spread(strong(l), dim("esc"), inner) : strong(l),
    );
    const details = consent.details.flatMap((d) => wrap(flat(d, 1000), inner));
    const room = Math.max(1, h - tabs.length - title.length - 7);
    const fits = details.length <= room + 1;
    const from = fits ? 0 : Math.min(ask.from, details.length - room);
    const left = details.length - from - room;
    return {
      lines: panelCard(look, [
        ...tabs,
        ...title,
        "",
        ...(fits ? details : [...details.slice(from, from + room), dim(left > 0 ? `↓ ${t(many(left, "more line"))} (pgdn)` : "↑ pgup")]),
        "",
        ...rows([t("Agree and start"), t("Cancel")]),
      ], w),
    };
  }
  if (custom !== undefined) {
    const label =
      plan.kind === "scan"
        ? t("Custom scan budget (USD)")
        : plan.kind === "resume"
          ? t("Custom budget to resume the scan (USD)")
          : t("Custom budget to verify {0} (USD)", many(plan.ids.length, "candidate"));
    const top = [...tabs, header(label), ...whereLine(true), ""];
    return {
      lines: panelCard(look, [
        ...top,
        look.dialogField(`$${custom || dim("0.50")}`, inner),
        ...(error ? [warn(error)] : [dim(t("Type an amount and press Enter, or Esc to go back to presets."))]),
      ], w),
      cursor: [1 + top.length, Math.min(w - 1, inset + 3 + width(custom))],
    };
  }
  const numbered = (texts: string[]) => rows([...texts, t("Custom amount"), t("Cancel")].map((text, i) => `${dim(String(i + 1))}  ${text}`));
  if (plan.kind === "scan" || plan.kind === "resume") {
    const title =
      plan.kind === "resume"
        ? t("Resume the scan ({0} left). How much more may it cost?", many(plan.undone, "unfinished unit"))
        : t("How much may this scan cost?");
    return {
      lines: panelCard(look, [
        ...tabs,
        header(title),
        ...whereLine(true),
        "",
        ...numbered(BUDGETS[plan.kind].map((b) => (Number.isFinite(b) ? usd(b) : t("No limit")))),
        "",
        ...wrap(t("The scan pauses when it is used up. You can add more then."), inner).map(dim),
      ], w),
    };
  }
  const left = plan.ids.length;
  const estimate = (budget: number) => {
    const n = Math.max(1, Math.round(budget / AVERAGE_USD));
    return n < left ? t("about {0}", many(n, "candidate")) : left > 1 ? t("probably all {0}", left) : t("probably enough");
  };
  return {
    lines: panelCard(look, [
      ...tabs,
      ...wrap(t("Verify {0}. How much may it cost?", many(left, "candidate")), inner).map((l, i) =>
        i === 0 ? spread(strong(l), dim("esc"), inner) : strong(l),
      ),
      "",
      ...numbered(
        BUDGETS.verify.map((b) =>
          Number.isFinite(b) ? `${pad(usd(b), 10)}${dim(estimate(b))}` : `${pad(t("No limit"), 10)}${dim(t("all {0}", many(left, "candidate")))}`,
        ),
      ),
      "",
      ...wrap(t("These are estimates from an average of ${0} each. Other models differ.", AVERAGE_USD), inner).map(dim),
    ], w),
  };
}
