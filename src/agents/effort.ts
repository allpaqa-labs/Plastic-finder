// Worker reasoning policy. Tune the thresholds here; vendor values stay in model/intensity.ts.
import type { Candidate, ScanMode } from "../contracts.ts";
import type { Intensity } from "../model/types.ts";
import type { IntensityContext } from "../engine/agent.ts";
import { SCAN_MODES } from "./mode.ts";

/** Consecutive turns with no new coverage or candidates before one escalation. */
export const STUCK_TURNS = 3;
/** riskWeight below this stays one level lighter than the mode default. */
export const LOW_RISK_BELOW = 4;
/** riskWeight at or above this starts one level higher than the mode default. */
export const HIGH_RISK_FROM = 7;

const LADDER: readonly Intensity[] = ["light", "normal", "deep"];

export function stepIntensity(level: Intensity, delta: number, ceiling: Intensity): Intensity {
  const at = Math.max(0, LADDER.indexOf(level === "high" ? "normal" : level));
  const cap = Math.max(0, LADDER.indexOf(ceiling === "high" ? "deep" : ceiling));
  return LADDER[Math.min(cap, Math.max(0, at + delta))]!;
}

function riskAdjust(level: Intensity, riskWeight: number, ceiling: Intensity): Intensity {
  if (riskWeight < LOW_RISK_BELOW) return stepIntensity(level, -1, ceiling);
  if (riskWeight >= HIGH_RISK_FROM) return stepIntensity(level, 1, ceiling);
  return stepIntensity(level, 0, ceiling);
}

export interface WorkerEffortInput {
  mode: ScanMode;
  riskWeight: number;
  /** True when the previous tool results are in context and the remaining required reading is done. */
  readyToJudge: () => boolean;
  /** Progress marker: delivered line count plus recorded candidates. */
  progress: () => number;
  /** Verifier retry or a critical/high claim. */
  forceDeep?: boolean;
}

/**
 * Effort is chosen before the call, so the next tool is unknown.
 * A turn is treated as navigation while required reading is still outstanding.
 * Once those reads have been delivered, the next turn is expected to judge
 * (candidate_add, ruled_out, evidence_submit, agent_finish) and uses the higher level.
 * A model that judges earlier does so at the navigation level; the following turn escalates.
 */
export function workerIntensity(input: WorkerEffortInput): (ctx: IntensityContext) => Intensity {
  const profile = SCAN_MODES[input.mode];
  let seen = input.progress();
  let idle = 0;
  let bumped = false;
  return () => {
    const now = input.progress();
    if (now > seen) {
      seen = now;
      idle = 0;
    } else idle++;
    if (!bumped && idle >= STUCK_TURNS) bumped = true;
    const ceiling = input.forceDeep ? "deep" : profile.workerCeiling;
    let level = input.readyToJudge() || input.forceDeep ? profile.workerJudge : profile.workerNavigate;
    level = riskAdjust(level, input.riskWeight, ceiling);
    if (input.forceDeep) level = "deep";
    if (bumped) level = stepIntensity(level, 1, ceiling);
    return level;
  };
}

export function severeClaim(severity: Candidate["severity"]): boolean {
  return severity === "critical" || severity === "high";
}
