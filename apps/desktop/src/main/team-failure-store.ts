import type Database from 'better-sqlite3';
import type { TeamContinuation, TeamTry } from './team-failure';

/** 合流の時に番号を直す場合は、ここだけを直す。 */
export const TEAM_FAILURE_MIGRATION = {
  version: 124,
  checksum: 'team-repeated-failure-v124',
  sql: `
    CREATE TABLE team_worker_continuations (
      worker_agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      from_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE
    );
    CREATE TABLE team_repeat_refusals (
      team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
      refusal_key TEXT NOT NULL,
      PRIMARY KEY (team_id, refusal_key)
    );
  `,
} as const;

type Report = {
  summary?: unknown;
  changedFiles?: unknown;
  verification?: readonly { name?: unknown; outcome?: unknown }[];
  doneEvidence?: readonly { criterion?: unknown }[];
};

export function readTeamTries(db: Database.Database, teamId: string): TeamTry[] {
  const rows = db
    .prepare(
      `SELECT e.id AS execution_id, e.assignee_agent_id, e.state, i.content,
         tt.done_criteria_json, r.status, r.report_json, r.created_at AS reported_at,
         EXISTS (
           SELECT 1 FROM team_execution_reviews v WHERE v.review_execution_id = e.id
         ) AS review
       FROM team_reports r
       JOIN team_tasks tt ON tt.id = r.team_task_id
       JOIN team_messages m ON m.id = tt.message_id
       JOIN team_executions e ON e.id = m.execution_id
       JOIN team_execution_instructions i
         ON i.execution_id = e.id AND i.revision = e.instruction_revision
       WHERE e.team_id = ?
       ORDER BY r.rowid`,
    )
    .all(teamId) as {
    execution_id: string;
    assignee_agent_id: string;
    state: string;
    content: string;
    done_criteria_json: string;
    status: string;
    report_json: string;
    reported_at: string;
    review: 0 | 1;
  }[];
  return rows.map((row) => {
    const report = JSON.parse(row.report_json) as Report;
    const doneCriteria = JSON.parse(row.done_criteria_json) as string[];
    const met = new Set((report.doneEvidence ?? []).map(({ criterion }) => criterion));
    const succeeded = row.status === 'completed';
    const unmet = doneCriteria.filter((criterion) => !met.has(criterion));
    return {
      executionId: row.execution_id,
      workerId: row.assignee_agent_id,
      instruction: row.content,
      doneCriteria,
      // 失敗なのに全部の条件に根拠がある（書き込みを確かめられない等）時は、全部を果たせていない。
      unmetCriteria: succeeded ? [] : unmet.length === 0 ? doneCriteria : unmet,
      succeeded,
      review: row.review === 1,
      // 実行の異常（利用枠切れ・停止・再起動を含む）の報告は失敗した `worker-runtime` の検証を、
      // 使う量や接続の上限で始められなかった報告は `worker-start` の検証を持つ。
      countable:
        !succeeded &&
        row.state !== 'canceled' &&
        !(report.verification ?? []).some(
          ({ name, outcome }) =>
            (name === 'worker-runtime' || name === 'worker-start') && outcome === 'fail',
        ),
      summary: typeof report.summary === 'string' ? report.summary : '',
      changedFiles: Array.isArray(report.changedFiles)
        ? report.changedFiles.filter((path): path is string => typeof path === 'string')
        : [],
      reportedAt: row.reported_at,
    };
  });
}

export function readTeamContinuations(db: Database.Database, teamId: string): TeamContinuation[] {
  return db
    .prepare(
      `SELECT c.worker_agent_id AS workerId, c.from_agent_id AS fromWorkerId
       FROM team_worker_continuations c
       JOIN agents a ON a.id = c.worker_agent_id WHERE a.team_id = ?`,
    )
    .all(teamId) as TeamContinuation[];
}

export function insertTeamContinuation(
  db: Database.Database,
  workerId: string,
  fromWorkerId: string,
): void {
  db.prepare(
    'INSERT INTO team_worker_continuations(worker_agent_id, from_agent_id) VALUES (?, ?)',
  ).run(workerId, fromWorkerId);
}

/** 初めて断る時だけ `true`。 */
export function claimRepeatRefusal(db: Database.Database, teamId: string, key: string): boolean {
  return (
    db
      .prepare('INSERT OR IGNORE INTO team_repeat_refusals(team_id, refusal_key) VALUES (?, ?)')
      .run(teamId, key).changes === 1
  );
}
