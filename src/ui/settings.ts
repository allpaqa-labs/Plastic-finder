// Settings modal opened via /setting (based on OpenCode CLI DialogConfig + DialogSelect).
import { SCAN_MODE_ORDER } from "../agents/mode.ts";
import { WORKER_EFFORTS } from "../model/intensity.ts";
import { DEFAULT_BUDGET_OPTIONS, SCROLL_SPEED, type UserSettings } from "../cli/settings.ts";
import { t, type Text } from "../i18n/index.ts";
import { depthLabel, effortLabel } from "./ask.ts";
import { type DialogSelectOption, renderDialogSelect } from "./dialog.ts";
import { usd } from "./run.ts";
import type { Look } from "./screen.ts";
import type { ProviderSettings } from "./setup.ts";
import { KEY } from "./terminal.ts";

export interface SettingsMenu {
  row: number;
  settings: UserSettings;
  /** Provider and API key status shown on the final row. */
  provider?: ProviderRow | undefined;
}

interface ProviderRow {
  value: string;
  tone: "accent" | "warn" | "dim";
  /** Reason why loading the settings/credentials file failed, if any. */
  error?: string | undefined;
  /** Whether the provider can be changed interactively from this menu. */
  open: boolean;
}

interface SettingItem {
  key: keyof UserSettings;
  section: Text;
  label: Text;
  /** Formats the current setting value for display. */
  display: (settings: UserSettings) => string;
  /** Highlight tone for the displayed value. */
  tone: (settings: UserSettings) => "accent" | "warn" | "dim";
  /** Advances the setting in `direction` (-1: left, +1: right/Enter/Space/click); `wrap` is enabled only for Enter/click. */
  step: (settings: UserSettings, direction: -1 | 1, wrap: boolean) => UserSettings;
}

const boolStep = (key: "allowInternet" | "animations" | "mouse" | "shortcutHints") =>
  (settings: UserSettings): UserSettings => ({ ...settings, [key]: !settings[key] });

export const SETTING_ITEMS: readonly SettingItem[] = [
  {
    key: "allowInternet",
    section: "Sandbox",
    label: "Allow internet access in sandbox VMs",
    display: ({ allowInternet }) => t(allowInternet ? "Enabled" : "Disabled"),
    tone: ({ allowInternet }) => (allowInternet ? "warn" : "dim"),
    step: boolStep("allowInternet"),
  },
  {
    key: "animations",
    section: "Appearance",
    label: "Animations",
    display: ({ animations }) => t(animations ? "on" : "off"),
    tone: ({ animations }) => (animations ? "accent" : "dim"),
    step: boolStep("animations"),
  },
  {
    key: "mouse",
    section: "Input",
    label: "Mouse",
    display: ({ mouse }) => t(mouse ? "on" : "off"),
    tone: ({ mouse }) => (mouse ? "accent" : "dim"),
    step: boolStep("mouse"),
  },
  {
    key: "scrollSpeed",
    section: "Input",
    label: "Scroll speed",
    display: ({ scrollSpeed }) => String(scrollSpeed),
    tone: () => "dim",
    step: (settings, direction, wrap) => {
      const next = settings.scrollSpeed + direction * SCROLL_SPEED.step;
      const clamped = wrap && next > SCROLL_SPEED.max
        ? SCROLL_SPEED.min
        : Math.max(SCROLL_SPEED.min, Math.min(SCROLL_SPEED.max, next));
      return { ...settings, scrollSpeed: clamped };
    },
  },
  {
    key: "shortcutHints",
    section: "Input",
    label: "Shortcut hints",
    display: ({ shortcutHints }) => t(shortcutHints ? "on" : "off"),
    tone: ({ shortcutHints }) => (shortcutHints ? "accent" : "dim"),
    step: boolStep("shortcutHints"),
  },
  {
    key: "scanMode",
    section: "Scan",
    label: "Scan mode",
    display: ({ scanMode }) => t(depthLabel(scanMode)),
    tone: ({ scanMode }) => (scanMode === "standard" ? "dim" : "accent"),
    step: (settings, direction, wrap) => {
      const current = Math.max(0, SCAN_MODE_ORDER.indexOf(settings.scanMode));
      const raw = current + direction;
      const next = wrap
        ? (raw + SCAN_MODE_ORDER.length) % SCAN_MODE_ORDER.length
        : Math.max(0, Math.min(SCAN_MODE_ORDER.length - 1, raw));
      return { ...settings, scanMode: SCAN_MODE_ORDER[next]! };
    },
  },
  {
    key: "workerEffort",
    section: "Scan",
    label: "Worker effort",
    display: ({ workerEffort }) => t(effortLabel(workerEffort)),
    tone: ({ workerEffort }) => (workerEffort === "auto" ? "dim" : "accent"),
    step: (settings, direction, wrap) => {
      const current = Math.max(0, WORKER_EFFORTS.indexOf(settings.workerEffort));
      const raw = current + direction;
      const next = wrap
        ? (raw + WORKER_EFFORTS.length) % WORKER_EFFORTS.length
        : Math.max(0, Math.min(WORKER_EFFORTS.length - 1, raw));
      return { ...settings, workerEffort: WORKER_EFFORTS[next]! };
    },
  },
  {
    key: "defaultBudgetUsd",
    section: "Scan",
    label: "Default budget",
    display: ({ defaultBudgetUsd }) => (defaultBudgetUsd != null && Number.isFinite(defaultBudgetUsd) && defaultBudgetUsd > 0 ? usd(defaultBudgetUsd) : t("No limit")),
    tone: ({ defaultBudgetUsd }) => (defaultBudgetUsd != null && defaultBudgetUsd > 0 ? "accent" : "dim"),
    step: (settings, direction, wrap) => {
      const cur = settings.defaultBudgetUsd ?? null;
      const current = Math.max(0, DEFAULT_BUDGET_OPTIONS.indexOf(cur));
      const raw = current + direction;
      const next = wrap
        ? (raw + DEFAULT_BUDGET_OPTIONS.length) % DEFAULT_BUDGET_OPTIONS.length
        : Math.max(0, Math.min(DEFAULT_BUDGET_OPTIONS.length - 1, raw));
      return { ...settings, defaultBudgetUsd: DEFAULT_BUDGET_OPTIONS[next]! };
    },
  },
];

export const PROVIDER_ID = "provider";
export const PROVIDER_LABEL = "Provider and API key";

function providerRow(source: ProviderSettings): ProviderRow {
  try {
    const { now, env, unsaved } = source.info();
    if (env) return { value: env, tone: "dim", open: true };
    if (!now.saved) return { value: t("no API key"), tone: "warn", open: true };
    if (unsaved) return { value: t("API key set"), tone: "warn", open: true };
    return { value: t("API key set"), tone: "accent", open: true };
  } catch (error) {
    return { value: t("Error"), tone: "warn", error: String((error as Error)?.message ?? error), open: false };
  }
}

export const openSettings = (settings: UserSettings, provider?: ProviderSettings, row = 0): SettingsMenu => ({
  row,
  settings: { ...settings },
  provider: provider && providerRow(provider),
});

/** Refreshes provider status display after settings or credentials change. */
export const refreshSettings = (menu: SettingsMenu, settings: UserSettings, provider?: ProviderSettings): SettingsMenu => ({
  ...menu,
  settings: { ...settings },
  provider: provider ? providerRow(provider) : menu.provider,
});

const clamp = (n: number, size: number) => Math.max(0, Math.min(size - 1, n));

export type SettingsAction = SettingsMenu | { menu: SettingsMenu; changed: UserSettings } | "close" | "provider";

/** Activates a setting option by id (shared by click and keyboard handlers). */
export function activateSetting(menu: SettingsMenu, id: string, direction: -1 | 1 = 1, wrap = true): SettingsAction {
  const index = SETTING_ITEMS.findIndex((item) => item.key === id);
  if (index >= 0) {
    const item = SETTING_ITEMS[index]!;
    const next = item.step(menu.settings, direction, wrap);
    if (next[item.key] === menu.settings[item.key]) return { ...menu, row: index };
    return { menu: { ...menu, row: index, settings: next }, changed: next };
  }
  if (id === PROVIDER_ID) {
    const nextMenu = { ...menu, row: SETTING_ITEMS.length };
    return menu.provider?.open ? "provider" : nextMenu;
  }
  return menu;
}

/** Handles a single keypress; returns "close", "provider", an updated settings payload, or the next menu state. */
export function editSettings(menu: SettingsMenu, key: string): SettingsAction {
  const step = key === KEY.up ? -1 : key === KEY.down ? 1 : 0;
  if (step) return { ...menu, row: clamp(menu.row + step, SETTING_ITEMS.length + (menu.provider ? 1 : 0)) };
  if (key === KEY.esc) return "close";
  if (key === KEY.enter || key === " " || key === KEY.left || key === KEY.right) {
    const item = SETTING_ITEMS[menu.row];
    if (!item) return menu.provider?.open && (key === KEY.enter || key === " ") ? "provider" : menu;
    const direction: -1 | 1 = key === KEY.left ? -1 : 1;
    const wrap = key === KEY.enter || key === " ";
    return activateSetting(menu, item.key, direction, wrap);
  }
  return menu;
}

/** Builds the DialogSelect body lines and clickable hit targets for the settings modal. */
export function settingsDialog(
  look: Look,
  menu: SettingsMenu,
  w: number,
  room: number,
  live: boolean,
): { lines: string[]; hits: Array<{ offset: number; id: string }> } {
  const { settings, row, provider } = menu;
  const options: DialogSelectOption[] = [
    ...SETTING_ITEMS.map((item): DialogSelectOption => ({
      id: item.key,
      category: t(item.section),
      title: t(item.label),
      choice: {
        value: item.display(settings),
        open: false,
        tone: item.tone(settings),
      },
    })),
    ...(provider
      ? [
          {
            id: PROVIDER_ID,
            category: t("AI provider"),
            title: t(PROVIDER_LABEL),
            ...(provider.open
              ? { choice: { value: provider.value, open: true, tone: provider.tone } }
              : { badge: provider.value, badgeTone: provider.tone }),
          } satisfies DialogSelectOption,
        ]
      : []),
  ];
  const notes = [
    ...(provider?.error ? [provider.error] : []),
    t(
      live
        ? "Changes take effect on the next scan or verification (the running one keeps its current setting)."
        : "Changes take effect on the next scan or verification.",
    ),
  ];
  return renderDialogSelect(look, options, row, w, room, notes);
}
