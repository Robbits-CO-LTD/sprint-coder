import type Database from 'better-sqlite3';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import { isRuntimeFailureDiagnostic } from '../runtime-host/protocol';

// A finite deadline displayed before the failure is not itself evidence that it expired.
// Only the runtime's matching accepted-deadline diagnostic can classify the failed turn.
export function readPersistentDeadlineOutcomes(
  db: Database.Database,
  taskId: string,
  entries: PersistentHistoryEntry[],
): PersistentHistoryEntry[] {
  const turns = entries
    .filter(
      ({ acceptance, terminal }) =>
        acceptance.taskId === taskId &&
        acceptance.deadlineAtMs !== undefined &&
        terminal?.state === 'failed',
    )
    .map(({ acceptance }) => acceptance.turnId);
  if (turns.length === 0) return entries;

  const rows = db
    .prepare<[string, string], { turnId: string; diagnosticJson: string }>(
      `SELECT turn_id AS turnId, diagnostic_json AS diagnosticJson
       FROM runtime_failure_diagnostics
       WHERE task_id = ? AND runtime_kind = 'codex' AND failure_stage = 'total_timeout'
         AND turn_id IN (SELECT value FROM json_each(?))`,
    )
    .all(taskId, JSON.stringify(turns));
  const byTurn = new Map(rows.map((row) => [row.turnId, row.diagnosticJson]));
  return entries.map((entry) => {
    const { acceptance, terminal } = entry;
    if (
      acceptance.taskId !== taskId ||
      terminal?.state !== 'failed' ||
      acceptance.deadlineAtMs === undefined
    )
      return entry;
    const raw = byTurn.get(acceptance.turnId);
    if (raw === undefined) return entry;
    try {
      const diagnostic: unknown = JSON.parse(raw);
      if (
        isRuntimeFailureDiagnostic(diagnostic) &&
        diagnostic.runtimeKind === 'codex' &&
        diagnostic.failureStage === 'total_timeout' &&
        diagnostic.persistentDeadlineAtMs === acceptance.deadlineAtMs
      )
        return { ...entry, terminal: { ...terminal, deadlineReached: true } };
    } catch {
      // A missing or invalid diagnostic never changes the historical failure state.
    }
    return entry;
  });
}
