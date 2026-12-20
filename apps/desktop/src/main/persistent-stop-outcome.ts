import type Database from 'better-sqlite3';
import {
  persistentStopOutcomeSchema,
  type PersistentHistoryEntry,
  type PersistentStopOutcome,
  type TurnEvent,
} from '@sprint-coder/contracts';
import { hasPersistentCompletion } from './has-persistent-completion';

type Terminal = Extract<TurnEvent, { type: 'turn.completed' }>;

// Called inside the same operation transaction that commits the canceled Turn.
// Ordinary, foreign, stale, or already recorded terminal events cannot add evidence.
export function recordPersistentStopOutcome(
  db: Database.Database,
  terminal: Terminal,
  requestOperationId: string,
  outcome: PersistentStopOutcome,
  runtimeOperationId?: string,
): boolean {
  if (
    requestOperationId.length === 0 ||
    (runtimeOperationId !== undefined && runtimeOperationId.length === 0) ||
    (outcome === 'stop_confirmed') !== (runtimeOperationId !== undefined) ||
    terminal.state !== 'canceled' ||
    !hasPersistentCompletion(db, terminal)
  )
    return false;
  return (
    db
      .prepare(
        `
      INSERT INTO persistent_stop_outcomes
        (turn_id, task_id, terminal_seq, request_operation_id, runtime_operation_id, outcome)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(
        terminal.turnId,
        terminal.taskId,
        terminal.seq,
        requestOperationId,
        runtimeOperationId ?? null,
        outcome,
      ).changes === 1
  );
}

export function readPersistentStopOutcomes(
  db: Database.Database,
  taskId: string,
  entries: PersistentHistoryEntry[],
): PersistentHistoryEntry[] {
  const turns = entries
    .filter(
      ({ acceptance, terminal }) => acceptance.taskId === taskId && terminal?.state === 'canceled',
    )
    .map(({ acceptance }) => acceptance.turnId);
  if (turns.length === 0) return entries;

  const persisted = db
    .prepare<[string, string], { turnId: string; terminalSeq: number; outcome: unknown }>(
      `SELECT turn_id AS turnId, terminal_seq AS terminalSeq, outcome
       FROM persistent_stop_outcomes
       WHERE task_id = ? AND turn_id IN (SELECT value FROM json_each(?))`,
    )
    .all(taskId, JSON.stringify(turns));
  const byTurn = new Map(persisted.map((row) => [row.turnId, row]));
  return entries.map((entry) => {
    const { acceptance, terminal } = entry;
    if (acceptance.taskId !== taskId || terminal?.state !== 'canceled') return entry;
    const row = byTurn.get(acceptance.turnId);
    if (row?.terminalSeq !== terminal.seq) return entry;
    const stopOutcome = persistentStopOutcomeSchema.safeParse(row.outcome);
    if (!stopOutcome.success) return entry;
    return { ...entry, terminal: { ...terminal, stopOutcome: stopOutcome.data } };
  });
}
