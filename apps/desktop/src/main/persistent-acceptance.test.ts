import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUNTIME_PROTOCOL_VERSION } from '../runtime-host/protocol';
import { IpcRouter, TaskMailbox } from './ipc';
import { SqlitePersistenceClient } from './persistence';
import { RuntimeHostClient } from './runtime-host';

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() } }));

const acceptance = {
  type: 'persistent_accepted',
  startedAtMs: 20000,
  deadlineAtMs: 620000,
} as const;
let db: DatabaseSync;
afterEach(() => db.close());

// Use the real SQL and event codec against an isolated, minimal in-memory schema.
function fixture(kind = 'codex', state = 'executing') {
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks(id TEXT PRIMARY KEY);
    INSERT INTO tasks VALUES ('task');
    CREATE TABLE turns(id TEXT PRIMARY KEY, task_id TEXT, runtime_kind TEXT, state TEXT, created_at TEXT,
      connection_id TEXT, requested_provider TEXT, requested_model TEXT);
    CREATE TABLE turn_events(id TEXT, task_id TEXT, turn_id TEXT, seq INTEGER, schema_version INTEGER,
      type TEXT, payload_json TEXT, created_at TEXT, UNIQUE(task_id,seq));
  `);
  db.prepare(
    "INSERT INTO turns VALUES ('turn','task',?,?, 'earlier','builtin:codex-cli','openai','auto')",
  ).run(kind, state);
  const store = Object.create(SqlitePersistenceClient.prototype) as SqlitePersistenceClient;
  Object.assign(store, {
    db: {
      prepare: (sql: string) => db.prepare(sql),
      transaction: (run: () => unknown) => () => {
        db.exec('BEGIN');
        try {
          const result = run();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  });
  return store;
}

it('reports the silence of a live Turn as status only, never as its end', async () => {
  const store = fixture();
  const status = vi.fn();
  const publish = vi.fn();
  const router = Object.assign(Object.create(IpcRouter.prototype), {
    mailbox: new TaskMailbox(),
    persistence: store,
    turnRuntimes: new Map([['turn', 'codex']]),
    canceledRuntimeTurns: new Set(),
    pushRuntimeStatus: status,
    publish,
  });
  router.handleRuntimeEvent('codex', 'task', 'turn', { type: 'quiet', sinceMs: 1000 });
  router.handleRuntimeEvent('codex', 'task', 'turn', { type: 'quiet', sinceMs: null });
  await vi.waitFor(() => expect(status).toHaveBeenCalledTimes(2));
  expect(status.mock.calls.map(([value]) => [value.state, value.quietSinceMs])).toEqual([
    ['running', 1000],
    ['running', null],
  ]);
  expect(publish).not.toHaveBeenCalled();
  expect(db.prepare('SELECT state FROM turns').get()).toEqual({ state: 'executing' });
});

describe('persistent CLI acceptance recording', () => {
  it('records and publishes the correlated execution once in task sequence', async () => {
    const store = fixture();
    store.recordTurnToolsDisabled('task', 'turn');
    const mailbox = new TaskMailbox();
    const status = vi.fn();
    const publish = vi.fn();
    const router = Object.assign(Object.create(IpcRouter.prototype), {
      mailbox,
      persistence: store,
      turnRuntimes: new Map([['turn', 'codex']]),
      canceledRuntimeTurns: new Set(),
      pushRuntimeStatus: status,
      publish,
    });
    const onEvent = vi.fn((taskId: string, turnId: string, event: typeof acceptance) =>
      router.handleRuntimeEvent('codex', taskId, turnId, event),
    );
    const host = Object.assign(Object.create(RuntimeHostClient.prototype), {
      runtimeInstanceId: 'instance',
      onEvent,
      cancelWaiters: new Map(),
      active: new Map([
        [
          'turn',
          { taskId: 'task', operationId: 'execution', lastSeq: 3, awaitingPersistent: true },
        ],
      ]),
    });
    const raw = {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: 'instance',
      type: 'event',
      taskId: 'task',
      turnId: 'turn',
      operationId: 'execution',
      seq: 4,
      event: acceptance,
    };
    const execution = host.active.get('turn');
    execution.awaitingPersistent = false;
    host.receive('instance', raw);
    execution.awaitingPersistent = true;
    host.cancelWaiters.set('turn', {});
    host.receive('instance', { ...raw, seq: 5 });
    host.cancelWaiters.clear();
    expect(onEvent).not.toHaveBeenCalled();
    const pending = { ...raw, seq: 6 };
    for (const patch of [
      { runtimeInstanceId: 'old' },
      { operationId: 'old' },
      { seq: 3 },
      { taskId: 'other' },
      { turnId: 'other' },
    ]) {
      host.receive('instance', { ...pending, ...patch });
      expect(onEvent).not.toHaveBeenCalled();
    }
    host.receive('instance', pending);
    host.receive('instance', { ...pending, seq: 7 });
    await mailbox.run('task', () => undefined);
    expect(onEvent).toHaveBeenCalledExactlyOnceWith('task', 'turn', acceptance);
    expect(status).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        taskId: 'task',
        turnId: 'turn',
        persistentAccepted: true,
        persistentDeadlineAtMs: 620000,
      }),
    );
    router.canceledRuntimeTurns.add('turn');
    router.handleRuntimeEvent('codex', 'task', 'turn', acceptance);
    await mailbox.run('task', () => undefined);
    router.canceledRuntimeTurns.clear();
    router.handleRuntimeEvent('claude', 'task', 'turn', acceptance);
    router.handleRuntimeEvent('codex', 'other', 'turn', acceptance);
    await mailbox.run('task', () => undefined);
    expect(status).toHaveBeenCalledOnce();
    const saved = {
      type: 'turn.codex_persistent_accepted',
      taskId: 'task',
      turnId: 'turn',
      seq: 2,
      startedAtMs: 20000,
      deadlineAtMs: 620000,
    };
    expect(publish).toHaveBeenCalledExactlyOnceWith(saved);
    expect(
      store.recordCodexPersistentAcceptance('task', 'turn', { ...acceptance, startedAtMs: 30000 }),
    ).toBeNull();
    expect(store.listEventsAfter('task', 1)).toEqual([saved]);
    expect(store.listEventsAfter('task', 2)).toEqual([]);
  });

  it.each([{ startedAtMs: 20000 }, { deadlineAtMs: 620000 }])(
    'does not fill missing clocks %j',
    (fields) => {
      const store = fixture();
      store.recordCodexPersistentAcceptance('task', 'turn', {
        type: 'persistent_accepted',
        ...fields,
      });
      expect(store.listEventsAfter('task', 0)).toStrictEqual([
        {
          type: 'turn.codex_persistent_accepted',
          taskId: 'task',
          turnId: 'turn',
          seq: 1,
          ...fields,
        },
      ]);
    },
  );

  it.each(['custom-api', null])(
    'rejects a fallback codex runtime with connection %s',
    (connection) => {
      const store = fixture();
      db.prepare('UPDATE turns SET connection_id = ?').run(connection);
      expect(store.recordCodexPersistentAcceptance('task', 'turn', acceptance)).toBeNull();
      expect(store.listEventsAfter('task', 0)).toEqual([]);
    },
  );

  it.each([
    ['mock', 'executing'],
    ['grok', 'executing'],
    ['claude', 'executing'],
    ['codex', 'canceling'],
    ['codex', 'completed'],
    ['codex', 'canceled'],
    ['codex', 'interrupted'],
    ['codex', 'failed'],
  ])('ignores %s / %s', (kind, state) => {
    const store = fixture(kind, state);
    expect(store.recordCodexPersistentAcceptance('task', 'turn', acceptance)).toBeNull();
    expect(store.listEventsAfter('task', 0)).toEqual([]);
  });

  it('rejects mismatches and rolls back invalid data and failed writes without consuming a sequence', () => {
    const store = fixture();
    expect(store.recordCodexPersistentAcceptance('other', 'turn', acceptance)).toBeNull();
    expect(store.recordCodexPersistentAcceptance('task', 'other', acceptance)).toBeNull();
    expect(() =>
      store.recordCodexPersistentAcceptance('task', 'turn', { ...acceptance, deadlineAtMs: 1 }),
    ).toThrow();
    db.exec(
      "CREATE TRIGGER deny BEFORE INSERT ON turn_events BEGIN SELECT RAISE(ABORT, 'write failed'); END;",
    );
    expect(() => store.recordCodexPersistentAcceptance('task', 'turn', acceptance)).toThrow(
      'write failed',
    );
    db.exec('DROP TRIGGER deny');
    expect(store.listEventsAfter('task', 0)).toEqual([]);
    const untimed = store.recordCodexPersistentAcceptance('task', 'turn', {
      type: 'persistent_accepted',
    });
    expect(untimed).toStrictEqual({
      type: 'turn.codex_persistent_accepted',
      taskId: 'task',
      turnId: 'turn',
      seq: 1,
    });
  });
});
