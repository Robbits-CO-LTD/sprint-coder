import { randomUUID } from 'node:crypto';
import type { NormalizedProviderUsage } from '@sprint-coder/contracts';
import { displayableId } from './turn-model-comparison';

// The owner is resolved in Main after checking task access. It is not the transient
// screen selection. Never infer ownership from a reused task ID alone.
export type SupplementOwner = Readonly<{
  taskId: string;
  generation: string;
  projectId: string | null;
}>;
type Database = {
  readonly inTransaction?: boolean;
  readonly isTransaction?: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...values: (string | number | null)[]): { changes: number | bigint };
    all(...values: string[]): unknown[];
  };
};
type State = 'pending' | 'completed' | 'canceled' | 'failed' | 'interrupted';
export type SupplementRow = {
  turnId: string;
  createdAt: string;
  question: string;
  answer: string;
  state: State;
  selected: string | null;
  reported: string | null;
};

// Existing pending rows may already have a partial answer from an older version.
const answerWithChunks = (row: 'h' | 'NEW') =>
  `${row}.answer || COALESCE((
    SELECT group_concat(chunk, '') FROM (
      SELECT chunk FROM model_supplement_chunks WHERE turn_id=${row}.turn_id ORDER BY seq
    )
  ), '')`;

// Separate storage is intentional. In particular, old versions build provider
// input directly from messages and can replay the ordinary event log.
export class SupplementHistory {
  private readonly session = randomUUID();
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS model_supplement_history (
      turn_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      owner_generation TEXT NOT NULL,
      origin_project TEXT, owner_session TEXT NOT NULL, first_message TEXT,
      retired INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','completed','failed','canceled','interrupted')),
      selected TEXT, reported TEXT, usage_json TEXT,
      CHECK (state='completed' OR (selected IS NULL AND reported IS NULL))
    );
    CREATE INDEX IF NOT EXISTS model_supplement_by_task ON model_supplement_history(task_id, owner_generation);
    CREATE TABLE IF NOT EXISTS model_supplement_chunks (
      turn_id TEXT NOT NULL REFERENCES model_supplement_history(turn_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      chunk TEXT NOT NULL,
      PRIMARY KEY (turn_id, seq)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS finalize_supplement_answer AFTER UPDATE OF state ON model_supplement_history
    WHEN OLD.state='pending' AND NEW.state<>'pending' BEGIN
      UPDATE model_supplement_history SET answer=${answerWithChunks('NEW')} WHERE turn_id=NEW.turn_id;
      DELETE FROM model_supplement_chunks WHERE turn_id=NEW.turn_id;
    END;
    CREATE TRIGGER IF NOT EXISTS retire_supplements AFTER UPDATE OF project_id ON tasks
    WHEN OLD.project_id IS NOT NEW.project_id BEGIN
      UPDATE model_supplement_history SET retired=1 WHERE task_id=OLD.id;
    END;`);
  }

  // Call once during exclusive startup recovery, never on selection or on read.
  interruptPending() {
    this.db.exec("UPDATE model_supplement_history SET state='interrupted' WHERE state='pending'");
  }

  private first(taskId: string) {
    const [row] = this.db
      .prepare("SELECT id FROM messages WHERE task_id=? AND author='user' ORDER BY rowid LIMIT 1")
      .all(taskId) as { id: string }[];
    return row?.id ?? null;
  }

  owner(taskId: string) {
    const [parent] = this.db
      .prepare('SELECT project_id FROM tasks WHERE id=? AND archived=0')
      .all(taskId) as { project_id: string | null }[];
    if (!parent) return null;
    const [active] = this.db
      .prepare(
        `SELECT owner_generation,owner_session,first_message FROM model_supplement_history
      WHERE task_id=? AND retired=0 ORDER BY rowid DESC LIMIT 1`,
      )
      .all(taskId) as {
      owner_generation: string;
      owner_session: string;
      first_message: string | null;
    }[];
    const first = this.first(taskId);
    const same =
      active &&
      active.first_message === first &&
      (first !== null || active.owner_session === this.session);
    return {
      taskId,
      projectId: parent.project_id,
      generation: same ? active.owner_generation : randomUUID(),
    };
  }

  bindFirstMessage(taskId: string, messageId: string) {
    if (this.first(taskId) !== messageId) return;
    this.db
      .prepare(
        `UPDATE model_supplement_history SET first_message=? WHERE task_id=? AND owner_session=? AND first_message IS NULL AND retired=0`,
      )
      .run(messageId, taskId, this.session);
  }

  timeline(taskId: string) {
    const current = this.owner(taskId);
    if (!current) return [];
    const rows = this.db
      .prepare(
        `SELECT turn_id AS turnId,h.created_at AS createdAt,question,
       CASE WHEN state='pending' THEN ${answerWithChunks('h')} ELSE answer END AS answer,
       state,selected,reported,owner_generation AS generation
       FROM model_supplement_history h JOIN tasks t ON h.task_id=t.id AND h.origin_project IS t.project_id
       WHERE h.task_id=? AND t.archived=0 ORDER BY h.rowid`,
      )
      .all(taskId) as (SupplementRow & { generation: string })[];
    return rows.map((row) => ({
      ...row,
      detached: row.generation !== current.generation,
      selected: displayableId(row.selected),
      reported: displayableId(row.reported),
    }));
  }

  // Atomic, durable provenance before the first transport call. Refuse a
  // duplicate execution rather than reviving its consent after a crash.
  begin({ taskId, generation, projectId }: SupplementOwner, turnId: string, question: string) {
    if (!generation || !taskId || !turnId || !question.trim())
      throw new Error('Missing supplement identity');
    const transactional = this.db.inTransaction ?? this.db.isTransaction;
    const [settings] = this.db.prepare('PRAGMA foreign_keys').all() as { foreign_keys: number }[];
    if (transactional !== false || settings?.foreign_keys !== 1)
      throw new Error('Supplement storage is not independent');
    const pending = "task_id=? AND owner_generation=? AND turn_id=? AND state='pending'";
    const insert = this.db.prepare(
      `INSERT INTO model_supplement_chunks(turn_id, seq, chunk)
       SELECT turn_id, ?, ? FROM model_supplement_history WHERE ${pending}`,
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = new Date().toISOString();
      const consumed = this.db
        .prepare(
          `UPDATE tasks SET draft='',updated_at=? WHERE id=? AND project_id IS ? AND archived=0 AND (draft='' OR draft=?)`,
        )
        .run(now, taskId, projectId, question);
      if (Number(consumed.changes) !== 1) throw new Error('Supplement owner changed');
      const result = this.db
        .prepare(
          `INSERT INTO model_supplement_history
        (task_id,owner_generation,turn_id,created_at,question,origin_project,owner_session,first_message) VALUES (?,?,?,?,?,?,?,?)`,
        )
        .run(
          taskId,
          generation,
          turnId,
          now,
          question,
          projectId,
          this.session,
          this.first(taskId),
        );
      if (Number(result.changes) !== 1) throw new Error('Supplement not recorded');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    let seq = 0;
    const update = (set: string, ...values: (string | null)[]) => {
      const changed = this.db
        .prepare(`UPDATE model_supplement_history SET ${set} WHERE ${pending}`)
        .run(...values, taskId, generation, turnId);
      if (Number(changed.changes) !== 1) throw new Error('Supplement no longer pending');
    };
    return {
      append: (delta: string) => {
        const changed = insert.run(seq, delta, taskId, generation, turnId);
        if (Number(changed.changes) !== 1) throw new Error('Supplement no longer pending');
        seq++;
      },
      usage: (usage: NormalizedProviderUsage) => update('usage_json=?', JSON.stringify(usage)),
      fail: (state: 'failed' | 'canceled') => update('state=?', state),
      complete: (selected: string, reported: string | null) =>
        update(
          "state='completed',selected=?,reported=?",
          displayableId(selected),
          displayableId(reported),
        ),
    };
  }
}
