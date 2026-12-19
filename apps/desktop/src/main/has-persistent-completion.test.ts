import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hasPersistentCompletion } from './has-persistent-completion';

const owner = { taskId: 'A', turnId: 'T' };
const acceptance = { ...owner, type: 'turn.codex_persistent_accepted', seq: 1 };
const completion = { ...owner, type: 'turn.completed', seq: 4104, state: 'completed', diff: [] };
let db: Database.Database;

function put(event: typeof acceptance) {
  db.prepare('INSERT INTO turn_events VALUES (?,?,?,?,1,?)').run(
    event.taskId,
    event.turnId,
    event.seq,
    event.type,
    JSON.stringify(event),
  );
}
beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`PRAGMA temp_store=MEMORY;
    CREATE TABLE tasks(id TEXT PRIMARY KEY);
    CREATE TABLE turns(id TEXT PRIMARY KEY,task_id TEXT,state TEXT,runtime_kind TEXT,connection_id TEXT,requested_provider TEXT,requested_model TEXT,assistant_message_id TEXT);
    CREATE TABLE turn_events(task_id TEXT,turn_id TEXT,seq INTEGER,type TEXT,schema_version INTEGER,payload_json TEXT, UNIQUE(task_id,seq));
    CREATE INDEX turn_events_task_seq_idx ON turn_events(task_id,seq);
    INSERT INTO tasks VALUES ('A'),('B');
    INSERT INTO turns VALUES ('T','A','completed','codex','builtin:codex-cli','openai','auto','M');`);
  put(acceptance);
  put(completion);
});
afterEach(() => db.close());

it.each(['completed', 'failed', 'canceled', 'interrupted'])(
  'matches a saved %s even without clock fields',
  (state) => {
    const event = { ...completion, state };
    db.prepare('UPDATE turns SET state=?').run(state);
    db.prepare('UPDATE turn_events SET payload_json=? WHERE seq=4104').run(JSON.stringify(event));
    expect(hasPersistentCompletion(db, event)).toBe(true);
  },
);

it('reads once across a long history and ignores only a valid live resolution', () => {
  db.exec(`WITH RECURSIVE n(x) AS (VALUES(2) UNION ALL SELECT x+1 FROM n WHERE x<4103)
 INSERT INTO turn_events SELECT 'A','X',x,'stage.changed',1,'{}' FROM n;`);
  put({ ...acceptance, taskId: 'B', turnId: 'U' });
  db.pragma('query_only=ON');
  const reads = vi.spyOn(db, 'prepare');
  expect(hasPersistentCompletion(db, { ...completion, resolvedModel: 'reported' })).toBe(true);
  expect(reads).toHaveBeenCalledTimes(1);
});

it.each([
  'DELETE FROM tasks',
  'DELETE FROM turns',
  'DELETE FROM turn_events WHERE seq=1',
  'DELETE FROM turn_events WHERE seq=4104',
  "UPDATE turns SET task_id='B'",
  "UPDATE turns SET state='failed'",
  "UPDATE turns SET runtime_kind='claude'",
  "UPDATE turns SET connection_id='external'",
  "UPDATE turns SET requested_provider='anthropic'",
  'UPDATE turns SET requested_model=NULL',
  'UPDATE turn_events SET schema_version=2',
  "UPDATE turn_events SET turn_id='X' WHERE seq=1",
  "UPDATE turn_events SET task_id='B' WHERE seq=4104",
  "UPDATE turn_events SET payload_json='{' WHERE seq=1",
  "UPDATE turn_events SET payload_json=json_set(payload_json,'$.turnId','X') WHERE seq=1",
  "UPDATE turn_events SET payload_json=json_set(payload_json,'$.seq',2) WHERE seq=1",
  "UPDATE turn_events SET payload_json=json_set(payload_json,'$.startedAtMs',20,'$.deadlineAtMs',10) WHERE seq=1",
  "UPDATE turn_events SET payload_json=json_set(payload_json,'$.extra',1) WHERE seq=1",
  "UPDATE turn_events SET payload_json=json_set(payload_json,'$.resolvedModel','reported') WHERE seq=4104",
  "UPDATE turn_events SET seq=4105,payload_json=json_set(payload_json,'$.seq',4105) WHERE seq=1",
  'DROP TABLE turn_events',
])('denies missing, unreadable or inconsistent evidence: %s', (sql) => {
  db.exec(sql);
  expect(hasPersistentCompletion(db, completion)).toBe(false);
});

it.each([acceptance, completion])('rejects another $type even after the terminal', (event) => {
  put({ ...event, seq: 4105 });
  expect(hasPersistentCompletion(db, completion)).toBe(false);
});

it('requires the exact saved terminal and refuses comparison metadata', () => {
  for (const change of [
    { seq: 4103 },
    { state: 'canceled' },
    { resolvedModel: '' },
    { modelComparison: {} },
    { taskId: 'B' },
    { turnId: 'X' },
  ]) {
    expect(hasPersistentCompletion(db, { ...completion, ...change })).toBe(false);
  }
  const message = {
    id: 'M',
    taskId: 'A',
    turnId: 'T',
    author: 'assistant',
    content: 'answer',
    attachments: [],
    createdAt: '2026-12-15T10:00:00.000Z',
  };
  const event = { ...completion, message };
  db.prepare('UPDATE turn_events SET payload_json=? WHERE seq=4104').run(JSON.stringify(event));
  expect(hasPersistentCompletion(db, event)).toBe(true);
  expect(
    hasPersistentCompletion(db, { ...event, message: { ...message, content: 'changed' } }),
  ).toBe(false);
  db.exec("UPDATE turns SET assistant_message_id='other'");
  expect(hasPersistentCompletion(db, event)).toBe(false);
});

it('matches a timed receipt and the exact saved failure reason', () => {
  const failed = { ...completion, state: 'failed', failureReason: 'cli_stop_unconfirmed' };
  db.exec("UPDATE turns SET state='failed'");
  const save = db.prepare('UPDATE turn_events SET payload_json=? WHERE seq=?');
  save.run(JSON.stringify({ ...acceptance, startedAtMs: 10, deadlineAtMs: 20 }), 1);
  save.run(JSON.stringify(failed), failed.seq);
  expect(hasPersistentCompletion(db, failed)).toBe(true);
  expect(hasPersistentCompletion(db, { ...failed, failureReason: 'cli_failed' })).toBe(false);
});

it('does not use a live model or a different turn as the receipt', () => {
  db.exec('DELETE FROM turn_events WHERE seq=1');
  put({ ...acceptance, turnId: 'other' });
  expect(hasPersistentCompletion(db, { ...completion, resolvedModel: 'reported' })).toBe(false);
});
