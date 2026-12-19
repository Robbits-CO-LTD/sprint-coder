import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { RuntimeFailureDiagnosticCollector } from '../runtime-host/runtime-failure-diagnostics';
import { isRuntimeFailureDiagnostic } from '../runtime-host/protocol';
import { SqlitePersistenceClient } from './persistence';

it('restores only a failed turn with runtime evidence matching its own finite deadline', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-deadline-'));
  const path = join(directory, 'fixture.sqlite3');
  let store = new SqlitePersistenceClient(path, undefined, undefined, directory);
  try {
    store.setRuntime('codex');
    const taskId = store.createTask('Approved finite deadline').id;
    const otherTaskId = store.createTask('Other task').id;
    const deadlineAtMs = 12000;
    const diagnostic = () =>
      new RuntimeFailureDiagnosticCollector('codex', 'test', null, false, 1000).snapshot(
        'total_timeout',
        deadlineAtMs,
      );
    const persist = (
      owner: string,
      {
        deadline,
        evidence,
        state = 'failed',
      }: {
        deadline?: number;
        evidence?: number;
        state?: 'failed' | 'canceled';
      },
    ) => {
      const { turnId } = store.startTurn(owner, 'synthetic message');
      expect(
        store.recordCodexPersistentAcceptance(owner, turnId, {
          type: 'persistent_accepted',
          startedAtMs: 1000,
          ...(deadline === undefined ? {} : { deadlineAtMs: deadline }),
        }),
      ).not.toBeNull();
      store.recordRuntimeFailureDiagnostic(owner, turnId, {
        ...diagnostic(),
        ...(evidence === undefined ? {} : { persistentDeadlineAtMs: evidence }),
      });
      if (state === 'canceled') store.cancelTurnAndFinishGoal(owner, turnId);
      else store.completeTurnAndFinishGoal(owner, turnId, 'failed', undefined, 'cli_failed');
      return turnId;
    };
    expect(
      isRuntimeFailureDiagnostic({ ...diagnostic(), persistentDeadlineAtMs: deadlineAtMs }),
    ).toBe(true);
    expect(
      isRuntimeFailureDiagnostic({
        ...diagnostic(),
        failureStage: 'idle_timeout',
        persistentDeadlineAtMs: deadlineAtMs,
      }),
    ).toBe(false);
    expect(
      isRuntimeFailureDiagnostic({
        ...diagnostic(),
        runtimeKind: 'claude',
        persistentDeadlineAtMs: deadlineAtMs,
      }),
    ).toBe(false);

    const match = persist(taskId, { deadline: deadlineAtMs, evidence: deadlineAtMs });
    const legacy = persist(taskId, { deadline: deadlineAtMs });
    const incorrect = persist(taskId, { deadline: deadlineAtMs, evidence: deadlineAtMs + 1 });
    const openEnded = persist(taskId, { evidence: deadlineAtMs });
    const canceled = persist(taskId, {
      deadline: deadlineAtMs,
      evidence: deadlineAtMs,
      state: 'canceled',
    });
    const other = persist(otherTaskId, { deadline: deadlineAtMs, evidence: deadlineAtMs });
    const replay = store.listEventsAfter(taskId, 0);
    store.close();
    store = new SqlitePersistenceClient(path, undefined, undefined, directory);

    const rows = new Map(
      store
        .readPersistentHistory(taskId)
        .map(({ acceptance, terminal }) => [acceptance.turnId, terminal]),
    );
    expect(rows.get(match)?.deadlineReached).toBe(true);
    for (const turnId of [legacy, incorrect, openEnded, canceled])
      expect(rows.get(turnId)?.deadlineReached).toBeUndefined();
    expect(rows.has(other)).toBe(false);
    expect(store.listEventsAfter(taskId, 0)).toEqual(replay);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
