import { webSearchHistoryRowsSchema, type WebSearchHistoryRows } from '@sprint-coder/contracts';
import { z } from 'zod';

type Database = {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...values: (string | null)[]): { changes: number | bigint };
    all(...values: string[]): unknown[];
  };
};
type Row = WebSearchHistoryRows[number];

// Keep both the attempt tombstone and the display data out of replayable turn events.
export class WebSearchHistory {
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS local_web_search_history (
      turn_id TEXT PRIMARY KEY NOT NULL,
      attempt TEXT UNIQUE NOT NULL,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      origin_project TEXT,
      retired INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS web_search_by_task ON local_web_search_history(task_id);
    CREATE TRIGGER IF NOT EXISTS retire_web_search AFTER UPDATE OF project_id ON tasks
    WHEN OLD.project_id IS NOT NEW.project_id BEGIN
      UPDATE local_web_search_history SET retired=1 WHERE task_id=OLD.id;
    END;`);
  }
  interruptPending() {
    this.db.exec("UPDATE local_web_search_history SET state='interrupted' WHERE state='pending'");
  }
  begin(taskId: string, projectId: string | null, attempt: string, row: Row) {
    if (
      this.db.inTransaction ||
      !z
        .object({ foreign_keys: z.literal(1) })
        .safeParse(this.db.prepare('PRAGMA foreign_keys').all()[0]).success
    )
      throw new Error('Web history unavailable');
    const inserted = this.db
      .prepare(
        `INSERT INTO local_web_search_history(turn_id,attempt,task_id,origin_project,state,payload)
         SELECT ?,?,id,project_id,'pending',? FROM tasks WHERE id=? AND project_id IS ? AND archived=0
         ON CONFLICT(attempt) DO NOTHING`,
      )
      .run(row.turnId, attempt, JSON.stringify(row), taskId, projectId);
    if (Number(inserted.changes) !== 1) return null;
    return {
      active: () =>
        this.db
          .prepare(
            "SELECT 1 FROM local_web_search_history WHERE turn_id=? AND retired=0 AND state='pending'",
          )
          .all(row.turnId).length === 1,
      save: (submittedDraft?: string) => {
        if (submittedDraft !== undefined) this.db.exec('BEGIN IMMEDIATE');
        try {
          const updated = this.db
            .prepare(
              "UPDATE local_web_search_history SET state=?,payload=? WHERE turn_id=? AND state='pending'",
            )
            .run(row.state, JSON.stringify(row), row.turnId);
          if (Number(updated.changes) !== 1) throw new Error('Web history changed');
          if (submittedDraft !== undefined) {
            this.db
              .prepare(
                `UPDATE tasks SET draft='', updated_at=?
                 WHERE id=? AND project_id IS ? AND archived=0 AND draft=?
                 AND EXISTS (SELECT 1 FROM local_web_search_history WHERE turn_id=? AND retired=0)`,
              )
              .run(new Date().toISOString(), taskId, projectId, submittedDraft, row.turnId);
            this.db.exec('COMMIT');
          }
        } catch (error) {
          if (submittedDraft !== undefined && this.db.inTransaction) this.db.exec('ROLLBACK');
          throw error;
        }
      },
    };
  }
  timeline(taskId: string): WebSearchHistoryRows {
    return this.db
      .prepare(
        `SELECT h.state,h.payload,h.retired FROM local_web_search_history h
         JOIN tasks t ON t.id=h.task_id AND t.project_id IS h.origin_project
         WHERE h.task_id=? AND t.archived=0 ORDER BY h.rowid`,
      )
      .all(taskId)
      .map((raw) => {
        const { state, payload, retired } = z
          .object({ state: z.string(), payload: z.string(), retired: z.number() })
          .parse(raw);
        const row = webSearchHistoryRowsSchema.element.parse(JSON.parse(payload));
        row.detached = retired === 1;
        if (state === 'interrupted') {
          row.state = 'interrupted';
          row.reasonCode = 'interrupted';
          row.reasonMessage = '終了前に処理が中断されました。';
          row.nextAction = '必要ならもう一度検索してください。';
          for (const read of row.reads) if (read.status === 'pending') read.status = 'failed';
        }
        return row;
      });
  }
}
