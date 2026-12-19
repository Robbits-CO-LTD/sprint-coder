import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqlitePersistenceClient } from './persistence';

it('retains the first persistent acceptance alongside ordinary history across startup recovery', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-1651-'));
  const path = join(directory, 'acceptance.sqlite3');
  function withStore<T>(run: (store: SqlitePersistenceClient) => T): T {
    const store = new SqlitePersistenceClient(path, undefined, undefined, directory);
    try {
      return run(store);
    } finally {
      store.close();
    }
  }
  const acceptance = {
    type: 'persistent_accepted',
    startedAtMs: 20000,
    deadlineAtMs: 620000,
  } as const;
  try {
    const { taskId, other, prior, history } = withStore((store) => {
      store.setRuntime('codex');
      const taskId = store.createTask('Synthetic history').id;
      const other = store.createTask('Synthetic control').id;
      const prior = store.startTurn(taskId, 'Ordinary turn').turnId;
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        store.changeStage(taskId, prior, stage);
      store.completeTurn(taskId, prior, 'completed', 'Done');
      return { taskId, other, prior, history: store.listEventsAfter(taskId, 0) };
    });
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      expect(
        db.prepare('SELECT checksum FROM schema_migrations WHERE version = 113').get(),
      ).toEqual({ checksum: 'drop-project-reference-folders-v113' });
      expect(db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      db.close();
    }
    const { turnId, saved, before } = withStore((store) => {
      expect(store.listEventsAfter(taskId, 0)).toEqual(history);
      const turnId = store.startTurn(taskId, 'Synthetic persistent turn').turnId;
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        store.changeStage(taskId, turnId, stage);
      const before = store.listEventsAfter(taskId, 0);
      expect(before.slice(0, history.length)).toEqual(history);
      expect(before.some((event) => event.type === 'turn.codex_persistent_accepted')).toBe(false);
      expect(store.recordCodexPersistentAcceptance(other, turnId, acceptance)).toBeNull();
      expect(store.recordCodexPersistentAcceptance(taskId, prior, acceptance)).toBeNull();
      const saved = store.recordCodexPersistentAcceptance(taskId, turnId, acceptance);
      expect(saved).toStrictEqual({
        type: 'turn.codex_persistent_accepted',
        taskId,
        turnId,
        seq: before.at(-1)!.seq + 1,
        startedAtMs: 20000,
        deadlineAtMs: 620000,
      });
      return { turnId, saved: saved!, before };
    });
    const recovered = withStore((store) => {
      // Check durable deduplication independently of the startup sweep's terminal-state guard.
      expect(store.getActiveTurnId(taskId)).toBe(turnId);
      expect(
        store.recordCodexPersistentAcceptance(taskId, turnId, {
          ...acceptance,
          startedAtMs: 30000,
        }),
      ).toBeNull();
      expect(store.listEventsAfter(taskId, saved.seq - 1)).toEqual([saved]);
      store.initializeMutationRecovery('synthetic-restart', new Date().toISOString());
      expect(store.getStartupRecovery()).toMatchObject({
        interruptedTurns: 1,
        corruptionDetected: false,
      });
      expect(store.getActiveTurnId(taskId)).toBeNull();
      expect(store.recordCodexPersistentAcceptance(taskId, turnId, acceptance)).toBeNull();
      const events = store.listEventsAfter(taskId, 0);
      expect(events).toEqual([
        ...before,
        saved,
        expect.objectContaining({
          type: 'turn.completed',
          state: 'interrupted',
          taskId,
          turnId,
          seq: saved.seq + 1,
        }),
      ]);
      expect(store.listEventsAfter(other, 0)).toEqual([]);
      return events;
    });
    withStore((store) => {
      store.initializeMutationRecovery('synthetic-restart-again', new Date().toISOString());
      expect(store.getStartupRecovery().interruptedTurns).toBe(0);
      expect(store.listEventsAfter(taskId, 0)).toEqual(recovered);
      const next = store.startTurn(taskId, 'Ordinary follow-up').turnId;
      expect(store.recordCodexPersistentAcceptance(taskId, turnId, acceptance)).toBeNull();
      expect(store.getActiveTurnId(taskId)).toBe(next);
      expect(
        store.listEventsAfter(taskId, recovered.at(-1)!.seq).map((event) => event.type),
      ).not.toContain('turn.codex_persistent_accepted');
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
