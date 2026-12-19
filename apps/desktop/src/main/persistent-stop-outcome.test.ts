import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqlitePersistenceClient } from './persistence';

it('reopens only stop evidence anchored to the saved persistent cancellation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint-coder-persistent-stop-evidence-'));
  const path = join(dir, 'synthetic.sqlite3');
  let store = new SqlitePersistenceClient(path, undefined, undefined, dir);
  try {
    store.setRuntime('codex');
    const taskId = store.createTask('Synthetic Stop').id;
    const other = store.createTask('Other').id;
    function canceled(owner: string, persistent = true) {
      const { turnId } = store.startTurn(owner, 'Synthetic input');
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        store.changeStage(owner, turnId, stage);
      if (persistent)
        expect(
          store.recordCodexPersistentAcceptance(owner, turnId, { type: 'persistent_accepted' }),
        ).not.toBeNull();
      const event = store.cancelTurnAndFinishGoal(owner, turnId).event;
      if (event?.type !== 'turn.completed') throw new Error('Missing terminal');
      return event;
    }

    const ordinary = canceled(taskId, false);
    const confirmed = canceled(taskId);
    const unconfirmed = canceled(taskId);
    const legacy = canceled(taskId);
    const foreign = canceled(other);
    const snapshot = store.snapshot(taskId);
    const events = store.listEventsAfter(taskId, 0);

    expect(
      store.recordPersistentStopOutcome(ordinary, 'ordinary', 'stop_confirmed', 'runtime'),
    ).toBe(false);
    expect(
      store.recordPersistentStopOutcome(
        { ...confirmed, taskId: other },
        'wrong',
        'stop_confirmed',
        'runtime',
      ),
    ).toBe(false);
    expect(
      store.recordPersistentStopOutcome(
        { ...confirmed, seq: confirmed.seq + 1 },
        'stale',
        'stop_confirmed',
        'runtime',
      ),
    ).toBe(false);
    expect(store.recordPersistentStopOutcome(confirmed, 'missing-receipt', 'stop_confirmed')).toBe(
      false,
    );
    expect(
      store.recordPersistentStopOutcome(confirmed, 'confirm', 'stop_confirmed', 'runtime'),
    ).toBe(true);
    expect(store.recordPersistentStopOutcome(confirmed, 'duplicate', 'stop_unconfirmed')).toBe(
      false,
    );
    expect(store.recordPersistentStopOutcome(unconfirmed, 'confirm', 'stop_unconfirmed')).toBe(
      false,
    );
    expect(store.recordPersistentStopOutcome(unconfirmed, 'failed', 'stop_unconfirmed')).toBe(true);
    expect(
      store.recordPersistentStopOutcome(foreign, 'foreign', 'stop_confirmed', 'foreign-runtime'),
    ).toBe(true);
    expect(store.snapshot(taskId)).toEqual(snapshot);
    expect(store.listEventsAfter(taskId, 0)).toEqual(events);

    store.close();
    store = new SqlitePersistenceClient(path, undefined, undefined, dir);
    const restored = store.readPersistentHistory(taskId);
    const byTurn = new Map(
      restored.map(({ acceptance, terminal }) => [acceptance.turnId, terminal]),
    );
    expect(byTurn.get(confirmed.turnId)).toEqual({
      seq: confirmed.seq,
      state: 'canceled',
      stopOutcome: 'stop_confirmed',
    });
    expect(byTurn.get(unconfirmed.turnId)).toEqual({
      seq: unconfirmed.seq,
      state: 'canceled',
      stopOutcome: 'stop_unconfirmed',
    });
    expect(byTurn.get(legacy.turnId)).toEqual({ seq: legacy.seq, state: 'canceled' });
    expect(byTurn.has(foreign.turnId)).toBe(false);
    expect(JSON.stringify(restored)).not.toContain('foreign-runtime');
    expect(JSON.stringify(restored)).not.toContain('request_operation_id');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('adds the stop-evidence table to a pre-v115 database without relabeling old cancellations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint-coder-pre-v115-stop-evidence-'));
  const path = join(dir, 'synthetic.sqlite3');
  try {
    const baseline = new SqlitePersistenceClient(path, undefined, undefined, dir);
    let taskId: string;
    let original: ReturnType<SqlitePersistenceClient['listEventsAfter']>;
    try {
      baseline.setRuntime('codex');
      taskId = baseline.createTask('A pre-migration task').id;
      const { turnId } = baseline.startTurn(taskId, 'Old request');
      baseline.recordCodexPersistentAcceptance(taskId, turnId, {
        type: 'persistent_accepted',
      });
      baseline.cancelTurnAndFinishGoal(taskId, turnId);
      original = baseline.listEventsAfter(taskId, 0);
    } finally {
      baseline.close();
    }

    const fixture = new Database(path, { fileMustExist: true });
    try {
      fixture.exec(
        'DROP TABLE persistent_stop_outcomes; DELETE FROM schema_migrations WHERE version = 115;',
      );
    } finally {
      fixture.close();
    }
    for (let pass = 0; pass < 2; pass++) {
      const reopened = new SqlitePersistenceClient(path, undefined, undefined, dir);
      try {
        expect(reopened.listEventsAfter(taskId, 0)).toEqual(original);
        const entries = reopened.readPersistentHistory(taskId);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.terminal?.state).toBe('canceled');
        expect(entries[0]?.terminal?.stopOutcome).toBeUndefined();
      } finally {
        reopened.close();
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
