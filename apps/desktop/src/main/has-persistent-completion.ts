import { isDeepStrictEqual } from 'node:util';
import type Database from 'better-sqlite3';
import { turnEventSchema } from '@sprint-coder/contracts';
import { builtinRuntimeForModelSelection } from './connection-identity';

type EvidenceRow = {
  connectionId: string | null;
  requestedProvider: string | null;
  requestedModel: string | null;
  assistantMessageId: string | null;
  seq: number;
  type: string;
  schemaVersion: number;
  payload: string;
};

// Only for the first failed terminal post in a publish call. A third row
// disproves uniqueness, including a second acceptance after completion.
export function hasPersistentCompletion(db: Database.Database, live: unknown): boolean {
  try {
    const event = turnEventSchema.parse(live);
    if (event.type !== 'turn.completed') return false;
    const { taskId, turnId, state, message } = event;
    const rows = db
      .prepare<[string, string, string], EvidenceRow>(
        `
      SELECT t.connection_id AS connectionId, t.requested_provider AS requestedProvider,
        t.requested_model AS requestedModel, t.assistant_message_id AS assistantMessageId,
        e.seq, e.type, e.schema_version AS schemaVersion, e.payload_json AS payload
      FROM tasks a JOIN turns t ON t.task_id=a.id
      JOIN turn_events e ON e.task_id=t.task_id AND e.turn_id=t.id
      WHERE a.id=? AND t.id=? AND t.state=? AND t.runtime_kind='codex'
        AND e.type IN ('turn.codex_persistent_accepted','turn.completed')
      ORDER BY e.seq LIMIT 3`,
      )
      .all(taskId, turnId, state);
    const [first, last] = rows;
    if (
      rows.length !== 2 ||
      !first ||
      !last ||
      first.type !== 'turn.codex_persistent_accepted' ||
      last.type !== 'turn.completed' ||
      first.schemaVersion !== 1 ||
      last.schemaVersion !== 1 ||
      first.seq >= last.seq ||
      last.seq !== event.seq
    )
      return false;

    const { connectionId, requestedProvider, requestedModel } = first;
    if (
      builtinRuntimeForModelSelection({ connectionId, requestedProvider, requestedModel })
        ?.runtimeKind !== 'codex'
    )
      return false;
    const accepted = turnEventSchema.parse(JSON.parse(first.payload));
    if (
      accepted.type !== first.type ||
      accepted.taskId !== taskId ||
      accepted.turnId !== turnId ||
      accepted.seq !== first.seq
    )
      return false;
    if (
      message &&
      (message.author !== 'assistant' ||
        message.taskId !== taskId ||
        message.turnId !== turnId ||
        message.id !== first.assistantMessageId)
    )
      return false;

    // appendEvent stores the strict terminal before Main adds the live model.
    const { resolvedModel: _liveModel, ...stored } = event;
    return isDeepStrictEqual(JSON.parse(last.payload), stored);
  } catch {
    // A failed lookup must never replace the caller's original post error.
    return false;
  }
}
