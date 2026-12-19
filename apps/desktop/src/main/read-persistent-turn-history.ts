import type Database from 'better-sqlite3';
import type { TurnEvent } from '@sprint-coder/contracts';
import { projectPersistentHistory } from './persistent-turn-history';

type TerminalState = Extract<TurnEvent, { type: 'turn.completed' }>['state'];

// A nested transaction keeps the enclosing Task snapshot's read boundary.
// Keep the active selector aligned with SqlitePersistenceClient.snapshot.
export function readPersistentTurnHistory(db: Database.Database, taskId: string) {
  return db.transaction(() => {
    const { lastSeq, activeTurnId } = db
      .prepare<[string, string], { lastSeq: number; activeTurnId: string | null }>(
        `
      SELECT COALESCE(MAX(seq),0) AS lastSeq,
        (SELECT id FROM turns WHERE task_id = ? AND state IN
          ('queued','understanding','planning','executing','waiting_approval','blocked',
           'synthesizing','canceling') ORDER BY created_at DESC LIMIT 1) AS activeTurnId
      FROM turn_events WHERE task_id = ?`,
      )
      .get(taskId, taskId)!;

    // Command order alone misses answers with no commands. Do not create a
    // history slot solely because a persistent acknowledgement exists.
    const terminalStates = new Map<string, TerminalState>();
    const displayed = db.prepare<
      [string, string, string, string, number],
      { id: string; state: TerminalState }
    >(`
      SELECT id,state FROM turns WHERE task_id = ?
        AND state IN ('completed','failed','interrupted','canceled')
        AND id IN (
          SELECT turn_id FROM messages WHERE task_id = ?
          UNION SELECT turn_id FROM command_runs WHERE task_id = ?
        )
        AND id IN (SELECT turn_id FROM turn_events WHERE task_id = ?
          AND type = 'turn.codex_persistent_accepted' AND seq <= ?)`);
    for (const { id, state } of displayed.iterate(taskId, taskId, taskId, taskId, lastSeq))
      terminalStates.set(id, state);

    // One bound list avoids both per-turn queries and a parameter per visible turn.
    const ids = [...terminalStates.keys()];
    if (activeTurnId !== null) ids.push(activeTurnId);
    const events = db.prepare<
      [string, number, string],
      {
        task_id: string;
        turn_id: string;
        seq: number;
        type: string;
        payload_json: string;
      }
    >(
      `
      SELECT task_id,turn_id,seq,type,payload_json FROM turn_events
      WHERE task_id = ? AND seq <= ?
        AND type IN ('turn.codex_persistent_accepted','turn.completed')
        AND turn_id IN (SELECT value FROM json_each(?))
      ORDER BY seq`,
    );
    const history = projectPersistentHistory(
      { taskId, lastSeq, activeTurnId, terminalStates },
      ids.length > 0 && Number.isSafeInteger(lastSeq) && lastSeq > 0
        ? events.iterate(taskId, lastSeq, JSON.stringify(ids))
        : [],
    );
    return { lastSeq, activeTurnId, history };
  })();
}
