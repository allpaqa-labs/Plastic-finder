import { t } from "../i18n/index.ts";
import { clean } from "../report/text.ts";
import type { EngineEvent } from "./agent.ts";
import type { Budget } from "./budget.ts";

const MAX_CHARS = 80;

/** Translate engine events into live agent activity labels and cost updates. */
export function watchAgents(
  budget: Budget,
  emit: { activity: (agentId: string, text: string) => void; cost: (spentUsd: number) => void },
): (event: EngineEvent) => void {
  /** Number of tool calls still running per agent. */
  const calls = new Map<string, number>();
  let reportedUsd = 0;
  const cost = () => {
    if (budget.spentUsd === reportedUsd) return;
    reportedUsd = budget.spentUsd;
    emit.cost(reportedUsd);
  };
  return (event) => {
    const { agentId } = event;
    cost();
    if (event.type === "agent_started") emit.activity(agentId, "Thinking");
    if (event.type === "model_retry") {
      emit.activity(agentId, t("Retrying the model request"));
      queueMicrotask(cost); // Failed call cost is settled immediately after this event is emitted.
    }
    if (event.type === "model_replied") {
      // Tool calls from a truncated response are never executed.
      const { toolCalls } = event.response.message;
      const running = event.response.stop === "truncated" ? [] : toolCalls;
      calls.set(agentId, running.length);
      for (const c of running) emit.activity(agentId, describeCall(c.name, c.arguments));
    }
    if (event.type === "tool_finished") {
      const left = (calls.get(agentId) ?? 0) - 1;
      calls.set(agentId, left);
      if (left === 0) emit.activity(agentId, "Thinking");
    }
  };
}

/** Format a short UI description of a tool call. Arguments come from the model and may be malformed. */
export function describeCall(tool: string, rawArguments: string): string {
  const input = parse(rawArguments);
  const text = (key: string) => (typeof input[key] === "string" ? short(input[key]) : "");
  const ids = (key: string) => (Array.isArray(input[key]) ? short(input[key].filter((v) => typeof v === "string").join(", ")) : "");
  const line = (key: string) => (Number.isSafeInteger(input[key]) ? (input[key] as number) : undefined);
  switch (tool) {
    case "read_file": {
      const [from, to] = [line("startLine"), line("endLine")];
      const path = text("path") || t("a file");
      return to === undefined && from !== undefined ? t("Reading {0} from line {1}", path, from) : t("Reading {0}", to === undefined ? path : `${path}:${from ?? 1}-${to}`);
    }
    case "search":
      return text("pattern") ? t('Searching for "{0}"', text("pattern")) : t("Searching");
    case "list_files":
      return t("Listing files");
    case "file_outline":
      return t("Outlining {0}", text("path") || t("a file"));
    case "overview_read":
      return t("Reading the project overview");
    case "overview_amend":
      return t("Adding to the project overview");
    case "runner_exec":
      return t("Running an experiment");
    case "evidence_submit":
      return t("Re-running the reproduction on new VMs");
    case "candidate_add":
      return t("Recording a candidate");
    case "candidate_update":
      return t(text("withdraw") ? "Withdrawing {0}" : "Correcting {0}", text("id") || t("a candidate"));
    case "candidate_close":
      return t("Closing the candidate");
    case "agent_finish":
      return t("Reporting");
    case "project_profile":
      return t("Checking size and risk metrics");
    case "overview_write":
      return t("Writing the project overview");
    case "mapper_dispatch":
      return text("area") ? t("Sending a mapper to {0}", text("area")) : t("Sending a mapper");
    case "plan_submit":
      return t("Submitting the plan");
    case "plan_revise":
      return t("Revising the plan");
    case "unit_dispatch":
      return t("Assigning {0}", ids("unitIds") || t("the work units"));
    case "verifier_dispatch":
      return t("Sending {0} to verification", ids("candidateIds") || t("the candidates"));
    case "coverage_status":
      return t("Checking coverage");
    case "agents_wait":
      return t("Waiting for reports");
    case "agent_stop":
      return text("id") ? t("Stopping {0}", text("id")) : t("Stopping an agent");
    case "scan_finish":
      return t("Finishing the scan");
    default:
      return t("Using {0}", short(tool) || t("a tool"));
  }
}

function parse(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function short(text: string): string {
  const chars = [...clean(text.slice(0, 1_000)).replace(/\s+/g, " ").trim()];
  return chars.length > MAX_CHARS ? `${chars.slice(0, MAX_CHARS - 1).join("")}…` : chars.join("");
}
