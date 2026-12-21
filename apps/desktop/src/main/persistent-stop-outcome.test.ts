import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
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

it('upgrades v114 without losing model evidence or relabeling old cancellations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sprint-coder-pre-v115-stop-evidence-'));
  const path = join(dir, 'synthetic.sqlite3');
  try {
    const baseline = new SqlitePersistenceClient(path, undefined, undefined, dir);
    let taskId: string;
    let original: ReturnType<SqlitePersistenceClient['listEventsAfter']>;
    let modelTaskId: string;
    let modelPair: ReturnType<SqlitePersistenceClient['listModelComparisons']>[number];
    try {
      baseline.setRuntime('codex');
      taskId = baseline.createTask('A pre-migration task').id;
      const { turnId } = baseline.startTurn(taskId, 'Old request');
      baseline.recordCodexPersistentAcceptance(taskId, turnId, {
        type: 'persistent_accepted',
      });
      baseline.cancelTurnAndFinishGoal(taskId, turnId);
      original = baseline.listEventsAfter(taskId, 0);

      modelTaskId = baseline.createTask('A pre-migration model comparison').id;
      const now = new Date().toISOString();
      const connection = baseline.createProviderConnection({
        id: 'localai:projection',
        providerId: 'localai',
        runtimeKind: 'openai_compatible',
        displayName: 'Projection',
        enabled: true,
        secretReference: null,
        verification: { status: 'unverified', verifiedAt: null, expiresAt: null, message: null },
        rateLimit: {
          mode: 'auto',
          maxConcurrentRequests: 2,
          requestsPerMinute: null,
          tokensPerMinute: null,
          lastObservedRateLimitHeaders: null,
        },
        createdAt: now,
        updatedAt: now,
      });
      baseline.setTaskModelSelection(modelTaskId, {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: 'alpha',
      });
      const { turnId: comparedTurnId } = baseline.startTurn(modelTaskId, 'Compare model IDs');
      for (const stage of ['understanding', 'planning', 'executing', 'synthesizing'] as const)
        baseline.changeStage(modelTaskId, comparedTurnId, stage);
      const messageId = randomUUID();
      baseline.appendDelta(modelTaskId, comparedTurnId, messageId, 'A completed answer');
      modelPair = {
        taskId: modelTaskId,
        turnId: comparedTurnId,
        messageId,
        selected: 'alpha',
        reported: 'beta',
      };
      baseline.completeTurnAndFinishGoal(
        modelTaskId,
        comparedTurnId,
        'completed',
        undefined,
        undefined,
        {
          taskId: modelTaskId,
          turnId: comparedTurnId,
          selected: modelPair.selected,
          reported: modelPair.reported,
          providerId: connection.providerId,
          connectionId: connection.id,
        },
      );
      expect(baseline.listModelComparisons(modelTaskId)).toEqual([modelPair]);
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
        expect(reopened.listModelComparisons(modelTaskId)).toEqual([modelPair]);
        const entries = reopened.readPersistentHistory(taskId);
        expect(entries).toHaveLength(1);
        expect(entries[0]?.terminal?.state).toBe('canceled');
        expect(entries[0]?.terminal?.stopOutcome).toBeUndefined();
      } finally {
        reopened.close();
      }
    }
    const migrated = new Database(path, { fileMustExist: true, readonly: true });
    try {
      expect(
        migrated
          .prepare(
            'SELECT version, checksum FROM schema_migrations WHERE version IN (114, 115) ORDER BY version',
          )
          .all(),
      ).toEqual([
        { version: 114, checksum: 'turn-model-comparisons-v114' },
        { version: 115, checksum: 'persistent-stop-outcome-v115' },
      ]);
      expect(migrated.pragma('foreign_key_check')).toEqual([]);
    } finally {
      migrated.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
