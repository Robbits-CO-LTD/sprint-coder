import { createExecutionSpec } from '@sprint-coder/domain';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SqlitePersistenceClient } from './persistence';
import { readPersistentTurnHistory } from './read-persistent-turn-history';

it('reads the displayed persistent turns from one SQLite snapshot without starting queued work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sprint-coder-history-1651-'));
  const path = join(directory, 'history.sqlite3');
  const store = new SqlitePersistenceClient(path, undefined, undefined, directory);
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  try {
    store.setRuntime('codex');
    const taskId = store.createTask('Synthetic history').id;
    const other = store.createTask('Other task').id;
    function start(owner: string, persistent = true) {
      const { turnId } = store.startTurn(owner, 'Synthetic input');
      for (const stage of ['understanding', 'planning', 'executing'] as const)
        store.changeStage(owner, turnId, stage);
      if (persistent)
        expect(
          store.recordCodexPersistentAcceptance(owner, turnId, {
            type: 'persistent_accepted',
            startedAtMs: 20000,
          }),
        ).not.toBeNull();
      return turnId;
    }
    const read = () => readPersistentTurnHistory(reader, taskId);
    expect(read()).toEqual({ lastSeq: 0, activeTurnId: null, history: new Map() });
    const ordinary = start(taskId, false);
    expect(read().activeTurnId).toBe(ordinary);
    expect(read().history.size).toBe(0);
    store.completeTurn(taskId, ordinary, 'interrupted');
    const answer = start(taskId);
    store.changeStage(taskId, answer, 'synthesizing');
    const completed = store.completeTurn(taskId, answer, 'completed', 'Answer without a command');
    const hidden = start(taskId);
    store.completeTurn(taskId, hidden, 'interrupted');
    const command = start(taskId);
    // Record a canceled card only. The synthetic executable does not exist.
    store.prepareCommand({
      id: 'synthetic',
      taskId,
      turnId: command,
      callId: 'call',
      spec: createExecutionSpec({
        absoluteExecutable: join(directory, 'synthetic.exe'),
        executionIdentityDigest: 'd'.repeat(64),
        argv: [],
        cwdIdentity: { canonicalPath: directory, identityDigest: 'e'.repeat(64) },
        envDelta: {},
        stdinMode: 'closed',
        shell: 'none',
      }),
      purpose: 'Synthetic history card',
      risk: 'low',
      createdAt: new Date().toISOString(),
    });
    store.completeCommand({
      commandId: 'synthetic',
      state: 'canceled',
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      finishedAt: new Date().toISOString(),
    });
    store.completeTurn(taskId, command, 'interrupted');
    const current = start(taskId);
    const foreign = start(other);

    // Sparse history: the stored message still exists but has no display association.
    const fixture = new Database(path, { fileMustExist: true });
    try {
      fixture
        .prepare('UPDATE messages SET turn_id = NULL WHERE task_id = ? AND turn_id IN (?,?,?)')
        .run(taskId, hidden, command, current);
      expect(fixture.pragma('foreign_key_check')).toEqual([]);
    } finally {
      fixture.close();
    }
    expect(store.listCommands(taskId).map((card) => card.turnId)).toEqual([command]);
    const messages = store.listMessages(taskId).map((message) => message.turnId);
    expect(messages).toContain(answer);
    for (const id of [hidden, command, current]) expect(messages).not.toContain(id);
    const before = store.snapshot(taskId);
    reader.transaction(() => {
      const first = read();
      expect(first.lastSeq).toBe(before.lastSeq);
      expect(first.activeTurnId).toBe(current);
      expect([...first.history.keys()]).toEqual([answer, command, current]);
      expect(first.history.get(answer)?.terminal).toEqual({
        state: 'completed',
        seq: completed.seq,
      });
      expect(first.history.get(command)?.terminal?.state).toBe('interrupted');
      expect(first.history.get(current)?.terminal).toBeUndefined();
      expect(first.history.get(current)?.acceptance.startedAtMs).toBe(20000);
      expect(first.history.has(foreign)).toBe(false);
      store.completeTurn(taskId, current, 'interrupted');
      store.queueInput(taskId, 'Must remain queued', 'synthetic-queue');
      expect(read()).toEqual(first);
    })();
    const after = store.snapshot(taskId);
    expect(after.queued).toHaveLength(1);
    expect(after.lastSeq).toBeGreaterThan(before.lastSeq);
    const latest = read();
    expect(latest.lastSeq).toBe(after.lastSeq);
    expect(latest.activeTurnId).toBeNull();
    expect([...latest.history.keys()]).toEqual([answer, command]);
    expect(store.readPersistentHistory(taskId).map(({ acceptance }) => acceptance.turnId)).toEqual([
      answer,
      command,
    ]);
    expect(store.snapshot(taskId)).toEqual(after);
    expect([...readPersistentTurnHistory(reader, other).history.keys()]).toEqual([foreign]);
  } finally {
    reader.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
