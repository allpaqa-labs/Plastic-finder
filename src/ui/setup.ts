// Modal dialog for configuring the AI provider and API key (based on OpenCode CLI DialogSelect / DialogPrompt).
// Displays only masked dots and character count for the key, and discards it immediately after saving.
import type { Provider } from "../cli/credentials.ts";
import type { ScanMode } from "../contracts.ts";
import { many, t, type Text } from "../i18n/index.ts";
import type { Plan } from "./ask.ts";
import { type DialogSelectOption, renderDialogSelect } from "./dialog.ts";
import { flat, type Look, pad, tail, width, wrap } from "./screen.ts";
import { KEY } from "./terminal.ts";

/** Selectable AI provider entry. */
export interface ProviderChoice {
  /** Omitted when fixed by --base-url so the saved provider choice is left untouched. */
  provider: Provider | undefined;
  label: string;
  /** Display string combining model and endpoint. */
  name: string;
  host: string;
  /** Origin to which the API key is scoped. */
  origin: string;
  /** Whether a key is already saved for this origin. */
  saved: boolean;
}

/** Current provider configuration summary (never contains raw key text). */
export interface ProviderInfo {
  now: ProviderChoice;
  /** Locked by --base-url and cannot be changed interactively. */
  fixed: boolean;
  choices: ProviderChoice[];
  /** Selected row index; choices.length corresponds to "Other". */
  current: number;
  /** Custom server fields: [baseUrl, model, prices]. */
  server: string[];
  /** Environment variable supplying the current destination's key, or "" when the key is saved or missing. */
  env: string;
  /** Saving failed; key is kept only in memory for this process. */
  unsaved: boolean;
  /** Credentials file path. */
  path: string;
}

export interface ProviderSettings {
  /** True when the provider is configured but lacks an API key. */
  needed(): boolean;
  /** Throws with a user-facing message if the config file is invalid. */
  info(): ProviderInfo;
  /** Validates custom server fields; returns { field, error } on failure. */
  check(server: string[]): ProviderChoice | { field: number; error: string };
  /** Returns an error message if the key is invalid, or undefined if acceptable. */
  checkKey(key: string): string | undefined;
  /** Saves provider/key (empty key keeps the saved one); returns an error message on write failure. */
  save(choice: ProviderChoice, key: string): string;
}

export interface Setup {
  info: ProviderInfo;
  step: "provider" | "server" | "key";
  row: number;
  server: string[];
  field: number;
  /** Provider selected for the key entry step. */
  choice?: ProviderChoice | undefined;
  /** In-progress API key input (never rendered in plaintext). */
  secret: string;
  error: string;
  /** Pending action to launch automatically once setup completes. */
  next?: { plan: Plan; budgetUsd: number; mode?: ScanMode } | undefined;
  /** True when opened standalone (exits the app upon closing). */
  only: boolean;
}

const FIELDS = [
  ["Base URL", "https://api.example.com/v1"],
  ["Model", "model-name"],
  ["Prices: cacheHit=N,cacheMiss=N,output=N", "cacheHit=0.003,cacheMiss=0.15,output=0.6"],
] as const;
const ABOUT_SERVER = "The base URL is the part before /chat/completions. Prices are dollars per million tokens, used to keep to your budget.";
const MAX_TYPED = 2000;
const clamp = (n: number, size: number) => Math.max(0, Math.min(size - 1, n));

const askKey = (setup: Setup, choice: ProviderChoice): Setup => ({ ...setup, step: "key", choice, secret: "" });

export function beginSetup(info: ProviderInfo, { next, only = false }: Partial<Pick<Setup, "next" | "only">> = {}): Setup {
  const setup: Setup = { info, step: "provider", row: info.current, server: info.server, field: 0, secret: "", error: "", next, only };
  return info.fixed ? askKey(setup, info.choices[0]!) : setup;
}

/** Appends typed/pasted text to the field, converting newlines to spaces for validation on submit. */
function typed(text: string, key: string): string {
  if (key === KEY.erase) return [...text].slice(0, -1).join("");
  if (key === KEY.ctrlU) return "";
  if (key === "\n") return `${text} `;
  return /^[\x00-\x1f\x7f]/.test(key) ? text : (text + key).slice(0, MAX_TYPED);
}

/** Selects a provider row by index and advances to key or custom-server entry (shared by click and Enter). */
export function chooseProviderRow(before: Setup, row: number): Setup {
  const s: Setup = { ...before, row: clamp(row, before.info.choices.length + 1), error: "" };
  const choice = s.info.choices[s.row];
  return choice ? askKey(s, choice) : { ...s, step: "server", field: 0 };
}

/** Handles one keypress; returns the chosen { choice, key }, "cancel", or the next Setup state. */
export function editSetup(before: Setup, key: string, source: ProviderSettings): Setup | { choice: ProviderChoice; key: string } | "cancel" {
  const s: Setup = { ...before, error: "" };
  const step = key === KEY.up ? -1 : key === KEY.down ? 1 : 0;
  if (key === KEY.esc) return "cancel";
  if (s.step === "provider") {
    if (step) return { ...s, row: clamp(s.row + step, s.info.choices.length + 1) };
    if (key !== KEY.enter) return s;
    return chooseProviderRow(s, s.row);
  }
  if (s.step === "server") {
    if (key === KEY.back) return { ...s, step: "provider" };
    if (step || key === KEY.tab) return { ...s, field: clamp(s.field + (step || 1), FIELDS.length) };
    if (key !== KEY.enter) return { ...s, server: s.server.map((text, i) => (i === s.field ? typed(text, key) : text)) };
    const checked = source.check(s.server);
    if (!("error" in checked)) return s.field < FIELDS.length - 1 ? { ...s, field: s.field + 1 } : askKey(s, checked);
    return checked.field <= s.field ? { ...s, ...checked } : { ...s, field: s.field + 1 };
  }
  if (key === KEY.back) return s.info.fixed ? s : { ...s, step: s.row < s.info.choices.length ? "provider" : "server", secret: "" };
  if (key !== KEY.enter) return { ...s, secret: typed(s.secret, key) };
  const choice = s.choice!;
  const secret = s.secret.trim();
  if (!secret && choice.saved) return { choice, key: "" };
  const error = source.checkKey(secret);
  // Clear the hidden input on error since the user cannot inspect or fix it in place.
  return error ? { ...s, secret: "", error } : { choice, key: secret };
}

/** Modal header title for the current setup step. */
export function setupTitle(s: Setup): string {
  if (s.step === "provider") return t("Which AI provider should plastic use?");
  if (s.step === "server") return t("Another server");
  return t("API key for {0}", flat(s.choice!.host, 200));
}

/** Builds modal body lines, cursor coordinates, and clickable hit targets. */
export function setupDialog(
  look: Look,
  s: Setup,
  w: number,
  room: number,
  shorten: (path: string) => string,
): { lines: string[]; cursor?: [number, number] | undefined; hits?: Array<{ offset: number; id: string }> | undefined } {
  const { dim, warn } = look;
  const fieldRoom = Math.max(8, w - 3);
  const note = (text: string) => wrap(text, w).map(dim);
  const error = s.error ? wrap(s.error, w).map(warn) : [];

  if (s.step === "provider") {
    const options: DialogSelectOption[] = [
      ...s.info.choices.map((c, i): DialogSelectOption => ({
        id: String(i),
        title: c.label,
        badge: c.saved ? `● ${t("API key saved")}` : undefined,
        badgeTone: "accent",
        description: c.name,
        descriptionTone: "dim",
      })),
      {
        id: String(s.info.choices.length),
        title: t("Other"),
        description: t("Another server with the same chat-completions format"),
        descriptionTone: "dim",
      },
    ];
    return renderDialogSelect(look, options, s.row, w, room, [
      t("Nothing is sent now. Before a scan, plastic asks if your code may be sent there."),
    ]);
  }

  if (s.step === "server") {
    const about = note(t(ABOUT_SERVER));
    const values = s.server.map((text) => tail(flat(text, MAX_TYPED), fieldRoom - 1));
    const fields = FIELDS.flatMap(([label, example], i) => {
      const value = values[i] || dim(example);
      return [t(label), i === s.field ? look.dialogField(value, w) : pad(`  ${value}`, w)];
    });
    // On short screens, omit the explanatory header so validation errors stay visible.
    const withAbout = [...about, "", ...fields, ...error];
    const top = withAbout.length <= room ? [...about, ""] : [];
    return {
      lines: [...top, ...fields, ...error],
      cursor: [top.length + s.field * 2 + 1, 2 + width(values[s.field]!)],
    };
  }

  const { origin, saved } = s.choice!;
  const count = s.secret.trim().length;
  const size = `  ${t(many(count, "character"))}`;
  const dots = "•".repeat(Math.min(count, Math.max(1, fieldRoom - width(size))));
  const empty = t(saved ? "Paste a new key, or press Enter to keep the saved one" : "Paste or type the key");
  const notes = [
    ...note(t("The key is not checked now. The first scan shows whether it works.")),
    ...note(t("Sent only to {0}. Saved in {1}, readable only by you.", flat(origin, 200), shorten(s.info.path))),
  ];
  return {
    lines: [
      look.dialogField(count ? `${dots}${dim(size)}` : dim(empty), w),
      ...error,
      "",
      ...notes,
    ],
    cursor: [0, 2 + dots.length],
  };
}

export function setupKeys({ step, info }: Setup): Array<[string, Text]> {
  if (step === "provider") return [["↑↓", "select"], ["enter", "choose"], ["esc", "cancel"]];
  if (step === "server") return [["enter", "next"], ["↑↓", "field"], ["shift+tab", "back"], ["esc", "cancel"]];
  const keys: Array<[string, Text]> = [["enter", "save"], ["shift+tab", "back"], ["esc", "cancel"]];
  return info.fixed ? keys.filter(([key]) => key !== "shift+tab") : keys;
}
