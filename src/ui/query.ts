// Filtering, grouping, and selection math for the findings list, kept independent of rendering.
import { t } from "../i18n/index.ts";
import { NAME, SHORT, TRIAGE_LABEL } from "./details.ts";
import type { Selection, State } from "./results.ts";
import type { FindingRow } from "./run.ts";

export const clamp = (n: number, size: number) => Math.max(0, Math.min(size - 1, n));

/** Statuses collapsed to a count by default (ruled out / withdrawn); still viewable via /filter or reports. */
export const isHiddenByDefault = (f: FindingRow) => f.status === "ruled_out" || f.status === "withdrawn";

/** Supports both structured filters (status:, severity:, triage:, file:, unit:) and full-text AND search. */
export function filteredFindings(s: State): FindingRow[] {
  const all = s.run?.findings ?? [];
  const q = s.filter.trim().toLowerCase();
  if (!q) return all.filter((f) => !isHiddenByDefault(f));
  const terms = q.split(/\s+/);
  return all.filter((f) => {
    const c = f.data.candidate;
    const triage = f.data.triage?.status ?? "open";
    const hay = `${f.status} ${NAME[f.status]} ${t(NAME[f.status])} ${c.severity} ${SHORT[c.severity] ?? ""} ${f.id} ${c.unitId} ${f.title} ${f.place} ${c.category} ${c.description} ${triage} ${t(TRIAGE_LABEL[triage])}`.toLowerCase();
    return terms.every((term) => {
      const m = /^(status|severity|sev|triage|file|unit):(.+)$/.exec(term);
      if (!m) return hay.includes(term);
      const [, key, val] = m as unknown as [string, string, string];
      if (key === "status") return `${f.status} ${NAME[f.status]} ${t(NAME[f.status])}`.toLowerCase().includes(val);
      if (key === "severity" || key === "sev") return `${c.severity} ${SHORT[c.severity] ?? ""}`.toLowerCase().includes(val);
      if (key === "triage") return `${triage} ${t(TRIAGE_LABEL[triage])}`.toLowerCase().includes(val);
      if (key === "file") return f.place.toLowerCase().includes(val);
      if (key === "unit") return c.unitId.toLowerCase().includes(val);
      return hay.includes(term);
    });
  });
}

/** Findings ordered according to the current groupBy mode. */
export function groupedFindings(s: State): FindingRow[] {
  const list = filteredFindings(s);
  if (s.groupBy === "status") return list;
  const keyOf = (f: FindingRow) => (s.groupBy === "file" ? f.data.candidate.file : f.data.candidate.unitId);
  const buckets = new Map<string, FindingRow[]>();
  for (const f of list) {
    const k = keyOf(f);
    const arr = buckets.get(k);
    if (arr) arr.push(f);
    else buckets.set(k, [f]);
  }
  return [...buckets.values()].flat();
}

export const totalItems = (s: State) => groupedFindings(s).length;
export const sameSelection = (a: Selection | undefined, b: Selection | undefined) =>
  !!a && !!b && a.kind === b.kind &&
  (a.kind === "finding" ? b.kind === "finding" && a.index === b.index
    : a.kind === "agent" ? b.kind === "agent" && a.id === b.id
    : true);
export const toFlat = (_s: State, sel: Selection) => (sel.kind === "finding" ? sel.index : -1);
export const fromFlat = (_s: State, flatIndex: number): Selection => ({ kind: "finding", index: flatIndex });
