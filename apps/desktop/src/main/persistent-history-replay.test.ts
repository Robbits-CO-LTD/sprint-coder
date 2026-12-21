import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import { readPersistentTurnHistory } from './read-persistent-turn-history';
import { persistentHistoryEntries } from './persistent-history-entries';
import { IpcRouter } from './ipc';
import { SqlitePersistenceClient } from './persistence';

const send = vi.hoisted(() => vi.fn());
function createPort() {
  return {
    on: vi.fn(),
    start: vi.fn(),
    postMessage: vi.fn((event: unknown) => send(event)),
    close: vi.fn(),
  };
}
let latestPort: ReturnType<typeof createPort>;
vi.mock('electron', () => ({
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  MessageChannelMain: class {
    port1 = createPort();
    port2 = {};
    constructor() {
      latestPort = this.port1;
    }
  },
}));

function registerSubscription(db: Database.Database) {
  const startNextQueued = vi.fn();
  const snapshot = vi.fn();
  const persistence = Object.assign(Object.create(SqlitePersistenceClient.prototype), {
    db,
    liveProgress: new Map(),
    getTask: (id: string) => ({ id }),
    startNextQueued,
    snapshot,
  });
  const registered = new Error('registered turnsSubscribe');
  type Subscribe = (
    input: { taskId: string; afterSeq: number },
    event: { senderFrame: { postMessage: ReturnType<typeof vi.fn> } },
    envelope: { requestId: string },
  ) => void;
  let subscribe!: Subscribe;
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  Object.assign(router, {
    persistence,
    ports: new Set(),
    handle(channel: string, _input: unknown, _output: unknown, callback: Subscribe) {
      if (channel !== IPC_CHANNELS.turnsSubscribe) return;
      subscribe = callback;
      throw registered;
    },
  });
  expect(() => router.register()).toThrow(registered);
  return {
    subscribe,
    persistence: persistence as SqlitePersistenceClient,
    startNextQueued,
    snapshot,
    router: router as unknown as { publish(event: unknown): void },
  };
}

it('replays the persisted acceptance after the cursor, without calling the queue-starting snapshot route', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY);
      INSERT INTO tasks VALUES ('A'), ('B');
      CREATE TABLE turn_events (task_id TEXT, seq INTEGER, type TEXT, payload_json TEXT, UNIQUE(task_id,seq));`);
    const insert = db.prepare('INSERT INTO turn_events VALUES (?,?,?,?)');
    const acceptance = {
      taskId: 'A',
      turnId: 'T',
      seq: 3,
      type: 'turn.codex_persistent_accepted',
      startedAtMs: 20,
    };
    const completed = {
      taskId: 'A',
      turnId: 'T',
      seq: 4,
      type: 'turn.completed',
      state: 'interrupted',
      diff: [],
    };
    // Compaction consumes a sequence but is intentionally absent from replay.
    insert.run('A', 2, 'context.compacted', '{}');
    for (const event of [
      completed,
      acceptance,
      { ...acceptance, taskId: 'B' },
      { ...acceptance, seq: 1, turnId: 'old' },
    ]) {
      insert.run(event.taskId, event.seq, event.type, JSON.stringify(event));
    }

    const { subscribe, startNextQueued, snapshot } = registerSubscription(db);
    for (const afterSeq of [1, 3, 4]) {
      const postMessage = vi.fn();
      const requestId = 'subscription-' + afterSeq;
      send.mockClear();
      subscribe({ taskId: 'A', afterSeq }, { senderFrame: { postMessage } }, { requestId });
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(
        IPC_CHANNELS.turnsPort,
        { taskId: 'A', requestId },
        [{}],
      );
      expect(send.mock.calls.map(([event]) => event)).toEqual(
        [acceptance, completed].filter((event) => event.seq > afterSeq),
      );
    }
    expect(startNextQueued).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it('recovers a lost final delivery from the last received cursor but cannot replay a compacted sequence', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY);
      INSERT INTO tasks VALUES ('A'),('B');
      CREATE TABLE turns(id TEXT PRIMARY KEY, task_id TEXT, state TEXT, created_at TEXT);
      INSERT INTO turns VALUES ('T','A','executing','1'),('U','B','executing','2');
      CREATE TABLE messages(task_id TEXT,turn_id TEXT);
      INSERT INTO messages VALUES ('A','T');
      CREATE TABLE command_runs(task_id TEXT,turn_id TEXT);
      CREATE TABLE turn_events(task_id TEXT,turn_id TEXT,seq INTEGER,type TEXT,payload_json TEXT,UNIQUE(task_id,seq));`);
    const insert = db.prepare('INSERT INTO turn_events VALUES (?,?,?,?,?)');
    const accepted = {
      type: 'turn.codex_persistent_accepted',
      taskId: 'A',
      turnId: 'T',
      seq: 2,
      startedAtMs: 20,
    };
    const completed = {
      type: 'turn.completed',
      taskId: 'A',
      turnId: 'T',
      seq: 4,
      state: 'interrupted',
      diff: [],
    };
    insert.run(
      'A',
      'T',
      1,
      'stage.changed',
      JSON.stringify({
        type: 'stage.changed',
        taskId: 'A',
        turnId: 'T',
        seq: 1,
        stage: 'executing',
      }),
    );
    insert.run('A', 'T', 2, accepted.type, JSON.stringify(accepted));
    insert.run(
      'B',
      'U',
      2,
      accepted.type,
      JSON.stringify({ ...accepted, taskId: 'B', turnId: 'U' }),
    );
    db.pragma('query_only = ON');
    const { subscribe, startNextQueued, snapshot } = registerSubscription(db);
    let request = 0;
    function replay(afterSeq: number) {
      send.mockClear();
      subscribe(
        { taskId: 'A', afterSeq },
        { senderFrame: { postMessage: vi.fn() } },
        { requestId: String(++request) },
      );
      return send.mock.calls.map(([event]) => event);
    }
    const lost = new Error('port unavailable');
    send.mockImplementationOnce(() => {
      throw lost;
    });
    expect(() => replay(1)).toThrow(lost);
    expect(send).toHaveBeenCalledExactlyOnceWith(accepted);
    const active = readPersistentTurnHistory(db, 'A');
    expect(active.lastSeq).toBe(2);
    expect(persistentHistoryEntries('A', active)).toEqual([{ acceptance: accepted }]);
    expect(replay(1)).toEqual([accepted]);
    expect(replay(2)).toEqual([]);

    db.pragma('query_only = OFF');
    insert.run('A', 'T', 3, 'context.compacted', '{}');
    db.pragma('query_only = ON');
    expect(replay(2)).toEqual([]);
    expect(readPersistentTurnHistory(db, 'A').lastSeq).toBe(3);

    db.pragma('query_only = OFF');
    db.prepare("UPDATE turns SET state='interrupted' WHERE id='T'").run();
    insert.run('A', 'T', 4, completed.type, JSON.stringify(completed));
    db.pragma('query_only = ON');
    send.mockImplementationOnce(() => {
      throw lost;
    });
    expect(() => replay(2)).toThrow(lost);
    expect(send).toHaveBeenCalledExactlyOnceWith(completed);
    // A second subscription from the same cursor still cannot supply seq 3.
    for (let attempt = 0; attempt < 2; attempt++) expect(replay(2)).toEqual([completed]);
    const final = readPersistentTurnHistory(db, 'A');
    expect(final.activeTurnId).toBeNull();
    expect(final.lastSeq).toBe(4);
    expect(persistentHistoryEntries('A', final)).toEqual([
      { acceptance: accepted, terminal: { seq: 4, state: 'interrupted' } },
    ]);
    expect(replay(final.lastSeq)).toEqual([]);
    expect(startNextQueued).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});

it.each(['transfer', 'ordinary', 'acceptance', 'terminal', 'partial', 'close'])(
  'keeps later live deliveries working after a failed subscription (%s)',
  (failure) => {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE tasks(id TEXT PRIMARY KEY);
        INSERT INTO tasks VALUES ('A'),('B');
        CREATE TABLE turn_events(task_id TEXT,seq INTEGER,type TEXT,payload_json TEXT,UNIQUE(task_id,seq));`);
      const stage = { taskId: 'A', turnId: 'T', seq: 1, type: 'stage.changed', stage: 'executing' };
      const accepted = {
        taskId: 'A',
        turnId: 'T',
        seq: 2,
        type: 'turn.codex_persistent_accepted',
        startedAtMs: 20,
      };
      const completed = {
        taskId: 'A',
        turnId: 'T',
        seq: 3,
        type: 'turn.completed',
        state: 'interrupted',
        diff: [],
      };
      const history =
        failure === 'terminal' || failure === 'partial' || failure === 'close'
          ? [stage, accepted]
          : [stage];
      const insert = db.prepare('INSERT INTO turn_events VALUES (?,?,?,?)');
      for (const row of history) insert.run('A', row.seq, row.type, JSON.stringify(row));
      const { subscribe, router, startNextQueued, snapshot } = registerSubscription(db);
      // Exercise the real publish loop without sending window notifications or writing diagnostics.
      Object.assign(router, { recordTurnDiagnosticEvent: vi.fn(), pushTaskUpdated: vi.fn() });
      const original = new Error('subscription failed');
      function open(taskId: string, requestId: string, afterSeq: number) {
        const postMessage = vi.fn(() => {
          if (requestId !== 'failed') return;
          const port = latestPort;
          if (failure === 'close')
            port.close.mockImplementation(() => {
              throw new Error('close failed');
            });
          if (failure === 'transfer') throw original;
          if (failure === 'partial') port.postMessage.mockImplementationOnce(() => undefined);
          port.postMessage.mockImplementation(() => {
            throw original;
          });
        });
        subscribe({ taskId, afterSeq }, { senderFrame: { postMessage } }, { requestId });
        return latestPort;
      }
      const first = open('A', 'first', history.length);
      const other = open('B', 'other', 0);
      const cursor = failure === 'terminal' || failure === 'close' ? 1 : 0;
      let caught: unknown;
      try {
        open('A', 'failed', cursor);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(original);
      const failed = latestPort;
      const next = open('A', 'next', history.length);
      const live =
        failure === 'ordinary' ? { ...stage, seq: 2 } : history.length === 1 ? accepted : completed;
      insert.run('A', live.seq, live.type, JSON.stringify(live));
      router.publish(live);
      const unrelated = { ...stage, taskId: 'B', turnId: 'U' };
      router.publish(unrelated);
      expect(first.postMessage).toHaveBeenCalledExactlyOnceWith(live);
      expect(next.postMessage).toHaveBeenCalledExactlyOnceWith(live);
      expect(other.postMessage).toHaveBeenCalledExactlyOnceWith(unrelated);
      for (const port of [first, next, other]) expect(port.close).not.toHaveBeenCalled();
      expect(failed.postMessage.mock.calls.map(([event]) => event)).toEqual(
        failure === 'transfer' ? [] : history.slice(cursor),
      );
      expect(failed.close).toHaveBeenCalledTimes(1);
      expect(startNextQueued).not.toHaveBeenCalled();
      expect(snapshot).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  },
);

it.each([
  'healthy',
  'completed',
  'canceled',
  'unconfirmed',
  'ordinary',
  'deleted',
  'read error',
  'acceptance',
  'save error',
])('checks persisted evidence only on the first live terminal post failure (%s)', (scenario) => {
  const db = new Database(':memory:');
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
        CREATE TABLE tasks(id TEXT PRIMARY KEY);
        INSERT INTO tasks VALUES ('A'),('B');
        CREATE TABLE turns(id TEXT PRIMARY KEY, task_id TEXT,state TEXT,created_at TEXT,runtime_kind TEXT,connection_id TEXT,requested_provider TEXT,requested_model TEXT,assistant_message_id TEXT);
        INSERT INTO turns VALUES ('T','A','executing','1','codex','builtin:codex-cli','openai','auto','M');
        CREATE TABLE turn_events(id TEXT,task_id TEXT,turn_id TEXT,seq INTEGER,schema_version INTEGER,type TEXT,payload_json TEXT,created_at TEXT,UNIQUE(task_id,seq));`);
    const { router, persistence, subscribe, startNextQueued, snapshot } = registerSubscription(db);
    Object.assign(router, { recordTurnDiagnosticEvent: vi.fn(), pushTaskUpdated: vi.fn() });
    const owner = { taskId: 'A', turnId: 'T' };
    const record = () =>
      persistence.recordCodexPersistentAcceptance('A', 'T', {
        type: 'persistent_accepted',
        startedAtMs: 20,
      });
    if (scenario === 'save error') {
      db.pragma('query_only=ON');
      expect(record).toThrow(/readonly/i);
      expect(persistence.listEventsAfter('A', 0)).toEqual([]);
      return;
    }
    const seed =
      scenario === 'ordinary' || scenario === 'acceptance'
        ? persistence.recordTurnToolsDisabled('A', 'T')
        : record();
    let id = 0;
    function open(taskId: string) {
      subscribe(
        { taskId, afterSeq: 0 },
        { senderFrame: { postMessage: vi.fn() } },
        { requestId: String(++id) },
      );
      const port = latestPort;
      expect(port.postMessage.mock.calls.map(([e]) => e)).toEqual(taskId === 'A' ? [seed] : []);
      port.postMessage.mockClear();
      return port;
    }
    const first = open('A'),
      bad = open('A'),
      other = open('B'),
      second = open('A'),
      next = open('A');
    const original = new Error('first live post failed');
    if (scenario !== 'healthy') {
      bad.postMessage.mockImplementation(() => {
        throw original;
      });
      bad.close.mockImplementation(() => {
        throw new Error('close failed');
      });
      second.postMessage.mockImplementation(() => {
        throw new Error('second live post failed');
      });
    }
    const state =
      scenario === 'unconfirmed' ? 'failed' : scenario === 'canceled' ? 'canceled' : 'completed';
    const terminal = {
      ...owner,
      type: 'turn.completed',
      seq: 2,
      state,
      diff: [],
      ...(scenario === 'unconfirmed' ? { failureReason: 'cli_stop_unconfirmed' } : {}),
      ...(scenario === 'completed'
        ? {
            message: {
              ...owner,
              id: 'M',
              author: 'assistant',
              content: 'x'.repeat(100000),
              attachments: [],
              createdAt: '2026-12-15T10:00:00.000Z',
            },
          }
        : {}),
    };
    const event = scenario === 'acceptance' ? record() : terminal;
    if (scenario !== 'acceptance') {
      db.prepare('UPDATE turns SET state=?').run(state);
      db.prepare("INSERT INTO turn_events VALUES ('e','A','T',2,1,'turn.completed',?,'')").run(
        JSON.stringify(terminal),
      );
    }
    if (scenario === 'deleted') db.exec('DELETE FROM turns');
    if (scenario === 'read error') db.exec('DROP TABLE turn_events');
    const reads = vi.spyOn(db, 'prepare');
    let thrown: unknown;
    try {
      router.publish(event);
    } catch (error) {
      thrown = error;
    }
    const isolated = ['completed', 'canceled', 'unconfirmed'].includes(scenario);
    const delivered = isolated || scenario === 'healthy';
    expect(thrown).toBe(delivered ? undefined : original);
    expect(reads).toHaveBeenCalledTimes(
      scenario === 'healthy' || scenario === 'acceptance' ? 0 : 1,
    );
    expect(first.postMessage).toHaveBeenCalledExactlyOnceWith(event);
    expect(bad.postMessage).toHaveBeenCalledTimes(1);
    expect(second.postMessage).toHaveBeenCalledTimes(delivered ? 1 : 0);
    if (delivered) expect(next.postMessage).toHaveBeenCalledExactlyOnceWith(event);
    else expect(next.postMessage).not.toHaveBeenCalled();
    for (const port of [bad, second]) expect(port.close).toHaveBeenCalledTimes(isolated ? 1 : 0);
    for (const port of [first, other, next]) expect(port.close).not.toHaveBeenCalled();
    expect(other.postMessage).not.toHaveBeenCalled();
    if (isolated) {
      router.publish(event);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(next.postMessage).toHaveBeenCalledTimes(2);
      expect(bad.postMessage).toHaveBeenCalledTimes(1);
      expect(second.postMessage).toHaveBeenCalledTimes(1);
    }
    expect(startNextQueued).not.toHaveBeenCalled();
    expect(snapshot).not.toHaveBeenCalled();
  } finally {
    db.close();
  }
});
