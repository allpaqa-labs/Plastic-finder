// Behavior profiles for each scan depth mode (quick / standard / deep).
import type { ScanMode } from "../contracts.ts";
import type { Intensity } from "../model/types.ts";

export const SCAN_MODE_ORDER: readonly ScanMode[] = ["quick", "standard", "deep"];
export const DEFAULT_SCAN_MODE: ScanMode = "standard";

export interface ScanModeProfile {
  /** Share of total budget allocated evenly by code size. */
  evenShare: number;
  /** Share of total budget allocated by riskWeight. */
  riskShare: number;
  /** Share of total budget reserved for verification. */
  verifyShare: number;
  /** Maximum fraction of non-test code lines that the plan may exclude. */
  maxExcludedCode: number;
  /** Soft cap on suggested work units during planning (Infinity for deep). */
  maxSuggestedUnits: number;
  /** Multiplier applied to COMFORTABLE_UNIT_LINES; higher values group files into coarser units. */
  unitLineMultiplier: number;
  /** Minimum fraction of a unit's lines that must be read to mark it done. */
  minUnitRead: number;
  /** Minimum fraction of each individual file's lines that must be read to mark its unit done. */
  minFileRead: number;
  /** Maximum attempts allowed per work unit or candidate. */
  maxAttempts: number;
  /** Maximum number of mapper agents chief may dispatch. */
  maxMappers: number;
  /** Maximum turns for a hunter based on its unit's file count. */
  hunterMaxTurns: (fileCount: number) => number;
  /** Maximum turns for a verifier agent. */
  verifierMaxTurns: number;
  /** Reasoning intensity for chief during planning and final summary phases. */
  chiefPlanIntensity: Intensity;
  /** Reasoning intensity for hunter before/after meeting the read coverage threshold. */
  hunterIntensity: (readEnough: boolean) => Intensity;
  /** Reasoning intensity for verifier before/after reading the target lines. */
  verifierIntensity: (readTarget: boolean) => Intensity;
  /** Default selected index in the setup wizard's budget preset list ([1, 5, 10, 50]). */
  defaultBudgetIndex: number;
}

export const SCAN_MODES: Readonly<Record<ScanMode, ScanModeProfile>> = {
  quick: {
    evenShare: 0.25,
    riskShare: 0.45,
    verifyShare: 0.2,
    maxExcludedCode: 0.9,
    maxSuggestedUnits: 8,
    unitLineMultiplier: 3,
    minUnitRead: 0.5,
    minFileRead: 0.2,
    maxAttempts: 1,
    maxMappers: 2,
    hunterMaxTurns: (fileCount) => Math.min(35, Math.max(20, fileCount + 8)),
    verifierMaxTurns: 25,
    chiefPlanIntensity: "light",
    hunterIntensity: () => "light",
    verifierIntensity: (readTarget) => (readTarget ? "normal" : "light"),
    defaultBudgetIndex: 0,
  },
  standard: {
    evenShare: 0.4,
    riskShare: 0.35,
    verifyShare: 0.15,
    maxExcludedCode: 0.65,
    maxSuggestedUnits: 20,
    unitLineMultiplier: 1.5,
    minUnitRead: 0.7,
    minFileRead: 0.3,
    maxAttempts: 2,
    maxMappers: 4,
    hunterMaxTurns: (fileCount) => Math.min(60, Math.max(35, fileCount + 12)),
    verifierMaxTurns: 40,
    chiefPlanIntensity: "normal",
    hunterIntensity: (readEnough) => (readEnough ? "normal" : "light"),
    verifierIntensity: (readTarget) => (readTarget ? "normal" : "light"),
    defaultBudgetIndex: 1,
  },
  deep: {
    evenShare: 0.5,
    riskShare: 0.25,
    verifyShare: 0.15,
    maxExcludedCode: 0.5,
    maxSuggestedUnits: Infinity,
    unitLineMultiplier: 1,
    minUnitRead: 0.8,
    minFileRead: 0.4,
    maxAttempts: 2,
    maxMappers: 8,
    hunterMaxTurns: (fileCount) => Math.min(80, Math.max(40, fileCount + 15)),
    verifierMaxTurns: 50,
    chiefPlanIntensity: "deep",
    hunterIntensity: () => "deep",
    verifierIntensity: () => "deep",
    defaultBudgetIndex: 2,
  },
};

/** Parses a value as ScanMode. Only quick, standard, and deep are accepted. */
export function parseScanMode(value: unknown): ScanMode | undefined {
  if (typeof value !== "string") return undefined;
  switch (value.trim().toLowerCase()) {
    case "quick":
      return "quick";
    case "standard":
      return "standard";
    case "deep":
      return "deep";
    default:
      return undefined;
  }
}

/** Uses `fallback` only when the value is missing. An unknown value is not rewritten. */
export function normalizeScanMode(value: unknown, fallback: ScanMode = DEFAULT_SCAN_MODE): ScanMode {
  if (value === undefined || value === null || value === "") return fallback;
  const mode = parseScanMode(value);
  if (!mode) throw new Error(`Scan mode must be quick, standard, or deep.`);
  return mode;
}
