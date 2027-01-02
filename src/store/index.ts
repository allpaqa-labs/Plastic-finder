import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RunStore, ScanReport } from "../contracts.ts";

// The database holds excerpts of target code, so restrict access to the owner. WAL and SHM inherit the main DB's permissions.
export function openStore(dbPath: string): RunStore {
  // Do not alter permissions on pre-existing directories owned by the user.
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  closeSync(openSync(dbPath, "a", 0o600));
  chmodSync(dbPath, 0o600);

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, target TEXT NOT NULL, started_at TEXT NOT NULL,
      limit_usd REAL NOT NULL, finished_at TEXT, report TEXT);
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES runs(id),
      at TEXT NOT NULL, event TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_run_id ON events(run_id);
    CREATE TABLE IF NOT EXISTS state (
      run_id TEXT NOT NULL REFERENCES runs(id), key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (run_id, key));
  `);

  const insertRun = db.prepare("INSERT INTO runs (id, target, started_at, limit_usd) VALUES (?, ?, ?, ?)");
  const insertEvent = db.prepare("INSERT INTO events (run_id, at, event) VALUES (?, ?, ?)");
  const upsertState = db.prepare(
    "INSERT INTO state (run_id, key, value) VALUES (?, ?, ?) ON CONFLICT (run_id, key) DO UPDATE SET value = excluded.value",
  );
  const selectState = db.prepare("SELECT value FROM state WHERE run_id = ? AND key = ?");
  const updateRun = db.prepare("UPDATE runs SET finished_at = ?, report = ? WHERE id = ?");
  const reopenRunRow = db.prepare("UPDATE runs SET finished_at = NULL, limit_usd = CASE WHEN ? > 0 THEN ? ELSE limit_usd END WHERE id = ?");
  const updateProgress = db.prepare("UPDATE runs SET report = ? WHERE id = ? AND finished_at IS NULL");
  const selectUnfinished = db.prepare("SELECT 1 FROM runs WHERE id = ? AND finished_at IS NULL");
  const replaceReport = db.prepare("UPDATE runs SET report = ? WHERE id = ?");
  const selectReport = db.prepare("SELECT report FROM runs WHERE id = ?");
  const selectRuns = db.prepare(
    "SELECT id, target, started_at AS startedAt, finished_at AS finishedAt FROM runs ORDER BY started_at DESC, id DESC",
  );
  const deleteEvents = db.prepare("DELETE FROM events WHERE run_id = ?");
  const deleteState = db.prepare("DELETE FROM state WHERE run_id = ?");
  const deleteRunRow = db.prepare("DELETE FROM runs WHERE id = ?");
  const selectStartedEvents = db.prepare("SELECT event FROM events WHERE run_id = ? AND event LIKE '%\"agent_started\"%'");

  const loadReport = (runId: string) => {
    const text = selectReport.get(runId)?.report;
    return typeof text === "string" ? (JSON.parse(text) as ScanReport) : undefined;
  };

  /** Acquire a write lock before reading so concurrent processes cannot overwrite each other's updates. */
  const exclusively = <T>(work: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // SQLite may have already rolled back automatically (e.g. on disk full).
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };

  return {
    createRun(run) {
      const dbLimit = run.limitUsd !== null && Number.isFinite(run.limitUsd) ? run.limitUsd : 0;
      insertRun.run(run.id, run.target, run.startedAt, dbLimit);
    },
    appendEvent(runId, event) {
      insertEvent.run(runId, new Date().toISOString(), JSON.stringify(event));
    },
    saveState(runId, key, value) {
      upsertState.run(runId, key, JSON.stringify(value) ?? "null");
    },
    loadState<T>(runId: string, key: string): T | undefined {
      const row = selectState.get(runId, key);
      return row ? (JSON.parse(row.value as string) as T) : undefined;
    },
    saveProgress(runId, report) {
      updateProgress.run(JSON.stringify(report), runId);
    },
    finishRun(runId, report) {
      const { changes } = updateRun.run(report.finishedAt, JSON.stringify(report), runId);
      if (Number(changes) !== 1) throw new Error("Cannot finish a run that has no record");
    },
    finishInterrupted(runId, change) {
      exclusively(() => {
        const report = selectUnfinished.get(runId) && loadReport(runId);
        if (!report) return;
        const next = change(report);
        updateRun.run(next.finishedAt, JSON.stringify(next), runId);
      });
    },
    loadReport,
    updateReport: (runId, change) =>
      exclusively(() => {
        const report = loadReport(runId);
        if (!report) throw new Error(`There is no report for run ${runId}.`);
        const next = change(report);
        replaceReport.run(JSON.stringify(next), runId);
        return next;
      }),
    listRuns() {
      return selectRuns.all().map((r) => ({
        id: r.id as string,
        target: r.target as string,
        startedAt: r.startedAt as string,
        finishedAt: r.finishedAt as string | null,
      }));
    },
    deleteRun(runId) {
      return exclusively(() => {
        deleteEvents.run(runId);
        deleteState.run(runId);
        return Number(deleteRunRow.run(runId).changes) > 0;
      });
    },
    reopenRun(runId, limitUsd = 0) {
      const dbLimit = limitUsd !== null && Number.isFinite(limitUsd) ? limitUsd : 0;
      reopenRunRow.run(dbLimit, dbLimit, runId);
    },
    // Scan prior agent_started events so resumed runs pick sequence numbers after any existing agent-N IDs.
    nextAgentSeq(runId) {
      let max = 0;
      for (const row of selectStartedEvents.all(runId)) {
        const text = typeof row.event === "string" ? row.event : "";
        const m = /"agentId"\s*:\s*"agent-(\d+)"/.exec(text);
        if (m) max = Math.max(max, Number(m[1]));
      }
      return max + 1;
    },
    close() {
      db.close();
    },
  };
}
