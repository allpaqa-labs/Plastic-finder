// Persistence for user settings configured via /setting.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SCAN_MODE, normalizeScanMode } from "../agents/mode.ts";
import type { ScanMode } from "../contracts.ts";
import { DEFAULT_WORKER_EFFORT, normalizeWorkerEffort, type WorkerEffort } from "../model/intensity.ts";

export interface UserSettings {
  /** Allow internet access from sandbox (prepare / runner) VMs. Default: false. */
  allowInternet: boolean;
  /** Enable logo, status badge, and thinking animations. Default: true. */
  animations: boolean;
  /** Enable terminal mouse capture. Default: true. */
  mouse: boolean;
  /** Lines scrolled per mouse wheel tick (1-10). Default: 3. */
  scrollSpeed: number;
  /** Show the key-hint row below the input box. Default: true. */
  shortcutHints: boolean;
  /** Scan depth (quick / standard / deep). Default: standard. */
  scanMode: ScanMode;
  /** Worker effort (auto / medium / high / max). Default: auto. */
  workerEffort: WorkerEffort;
  /** Optional default budget cap in USD for scans/verifications started from the TUI (null = no limit). */
  defaultBudgetUsd?: number | null | undefined;
}

export const SCROLL_SPEED = { min: 1, max: 10, step: 1, default: 3 } as const;
export const DEFAULT_BUDGET_OPTIONS: ReadonlyArray<number | null> = [null, 1, 5, 10, 50];

export const DEFAULT_SETTINGS: Readonly<UserSettings> = {
  allowInternet: false,
  animations: true,
  mouse: true,
  scrollSpeed: SCROLL_SPEED.default,
  shortcutHints: true,
  scanMode: DEFAULT_SCAN_MODE,
  workerEffort: DEFAULT_WORKER_EFFORT,
  defaultBudgetUsd: null,
};
const settingsFile = (home: string) => join(home, "settings.json");

const cleanBool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);
const cleanScanMode = (value: unknown): ScanMode => {
  if (value === undefined) return DEFAULT_SCAN_MODE;
  const mode = normalizeScanMode(value);
  return mode;
};
const cleanWorkerEffort = (value: unknown): WorkerEffort => {
  if (value === undefined) return DEFAULT_WORKER_EFFORT;
  return normalizeWorkerEffort(value);
};
const cleanScrollSpeed = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return SCROLL_SPEED.default;
  return Math.max(SCROLL_SPEED.min, Math.min(SCROLL_SPEED.max, Math.round(value)));
};
const cleanDefaultBudget = (value: unknown): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return null;
};

/** Replaces missing values with defaults and clamps scrollSpeed to 1-10. An unknown scanMode is rejected. */
export const cleanSettings = (value: Partial<Record<keyof UserSettings, unknown>> | null): UserSettings => {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const own = <K extends keyof UserSettings>(k: K) => (Object.hasOwn(raw, k) ? raw[k] : undefined);
  return {
    allowInternet: cleanBool(own("allowInternet"), DEFAULT_SETTINGS.allowInternet),
    animations: cleanBool(own("animations"), DEFAULT_SETTINGS.animations),
    mouse: cleanBool(own("mouse"), DEFAULT_SETTINGS.mouse),
    scrollSpeed: cleanScrollSpeed(own("scrollSpeed")),
    shortcutHints: cleanBool(own("shortcutHints"), DEFAULT_SETTINGS.shortcutHints),
    scanMode: cleanScanMode(own("scanMode")),
    workerEffort: cleanWorkerEffort(own("workerEffort")),
    defaultBudgetUsd: cleanDefaultBudget(own("defaultBudgetUsd")),
  };
};

export function loadSettings(home: string): UserSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsFile(home), "utf8"));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
  return cleanSettings(parsed as Partial<UserSettings> | null);
}

export function saveSettings(home: string, settings: UserSettings) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(settingsFile(home), `${JSON.stringify(cleanSettings(settings), null, 2)}\n`, { mode: 0o600 });
}
