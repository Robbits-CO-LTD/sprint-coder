import type Database from 'better-sqlite3';
import type { TeamMessageKind } from './team-mail';

export type TeamMail = Readonly<{
  id: string;
  sourceAgentId: string;
  targetAgentId: string;
  seq: number;
  kind: TeamMessageKind;
  replyToId: string | null;
  origin: 'agent' | 'app';
  content: string;
}>;

export type TeamQuestion = Readonly<{ id: string; sourceAgentId: string; targetAgentId: string }>;

const MAIL_COLUMNS = `m.id, m.source_agent_id AS sourceAgentId, m.target_agent_id AS targetAgentId,
  m.seq, m.kind, m.reply_to_id AS replyToId, COALESCE(m.origin, 'agent') AS origin, m.content`;

/** 相手から、後で何か返っていない質問。`replyTo` を付けない返事でも、答えたとみなす。 */
const UNANSWERED = `m.kind = 'question' AND NOT EXISTS (
  SELECT 1 FROM team_messages r
  WHERE r.team_id = m.team_id AND r.source_agent_id = m.target_agent_id
    AND r.target_agent_id = m.source_agent_id AND r.seq > m.seq
    AND COALESCE(r.origin, 'agent') = 'agent'
)`;

/** 動いている間しか意味の無い物。終わった担当の質問は、もう答えを待っていない。 */
const SOURCE_RUNNING = `EXISTS (
  SELECT 1 FROM team_executions e
  WHERE e.team_id = m.team_id AND e.assignee_agent_id = m.source_agent_id AND e.state = 'running'
)`;

/** 連絡の種類・既読と、見張りの記録を読み書きする。 */
export class TeamMailStore {
  constructor(private readonly db: Database.Database) {}

  annotate(
    messageId: string,
    values: { kind: TeamMessageKind; replyToId?: string | undefined; origin?: 'app' },
  ): void {
    this.db
      .prepare('UPDATE team_messages SET kind = ?, reply_to_id = ?, origin = ? WHERE id = ?')
      .run(values.kind, values.replyToId ?? null, values.origin ?? 'agent', messageId);
  }

  get(messageId: string): TeamMail | null {
    return (
      (this.db
        .prepare(
          `SELECT ${MAIL_COLUMNS} FROM team_messages m WHERE m.id = ? AND m.kind IS NOT NULL`,
        )
        .get(messageId) as TeamMail | undefined) ?? null
    );
  }

  unread(agentId: string): readonly TeamMail[] {
    return this.db
      .prepare(
        `SELECT ${MAIL_COLUMNS} FROM team_messages m
         WHERE m.target_agent_id = ? AND m.kind IS NOT NULL AND m.read_at IS NULL ORDER BY m.seq`,
      )
      .all(agentId) as TeamMail[];
  }

  markRead(messageIds: readonly string[], now: string): void {
    const update = this.db.prepare(
      'UPDATE team_messages SET read_at = ? WHERE id = ? AND read_at IS NULL',
    );
    for (const id of messageIds) update.run(now, id);
  }

  countBetween(first: string, second: string, since: string): number {
    return (
      this.db
        .prepare(
          `SELECT COUNT(*) AS count FROM team_messages
           WHERE kind IS NOT NULL AND created_at >= ?
             AND ((source_agent_id = ? AND target_agent_id = ?)
               OR (source_agent_id = ? AND target_agent_id = ?))`,
        )
        .get(since, first, second, second, first) as { count: number }
    ).count;
  }

  hasOpenQuestion(sourceAgentId: string, targetAgentId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM team_messages m
           WHERE m.source_agent_id = ? AND m.target_agent_id = ? AND ${UNANSWERED}
             AND ${SOURCE_RUNNING}`,
        )
        .get(sourceAgentId, targetAgentId) !== undefined
    );
  }

  /** 動いている担当の、答えの無い質問。 */
  openQuestions(teamId: string): readonly TeamQuestion[] {
    return this.db
      .prepare(
        `SELECT m.id, m.source_agent_id AS sourceAgentId, m.target_agent_id AS targetAgentId
         FROM team_messages m WHERE m.team_id = ? AND ${UNANSWERED} AND ${SOURCE_RUNNING}
         ORDER BY m.seq`,
      )
      .all(teamId) as TeamQuestion[];
  }

  /** Leader にまだ知らせていない、答えの無い質問。読んだ物と、終わった担当の物は入らない。 */
  untoldQuestions(teamId: string, leaderId: string): readonly TeamQuestion[] {
    return this.db
      .prepare(
        `SELECT m.id, m.source_agent_id AS sourceAgentId, m.target_agent_id AS targetAgentId
         FROM team_messages m JOIN teams t ON t.id = m.team_id AND t.state = 'active'
         WHERE m.team_id = ? AND m.target_agent_id = ? AND m.read_at IS NULL AND m.told_at IS NULL
           AND ${UNANSWERED} AND ${SOURCE_RUNNING}
         ORDER BY m.seq`,
      )
      .all(teamId, leaderId) as TeamQuestion[];
  }

  /** 声をかけても動きが無く、Leader にまだ知らせていない実行。 */
  untoldStalls(teamId: string, leaderId: string): readonly string[] {
    return (
      this.db
        .prepare(
          `SELECT e.id FROM team_executions e
           JOIN teams t ON t.id = e.team_id AND t.state = 'active'
           WHERE e.team_id = ? AND e.created_by_agent_id = ? AND e.state = 'running'
             AND e.stalled_at IS NOT NULL AND e.stalled_told_at IS NULL
           ORDER BY e.stalled_at, e.id`,
        )
        .all(teamId, leaderId) as { id: string }[]
    ).map(({ id }) => id);
  }

  /** 知らせた Turn の時刻で残す。その Turn が失敗しても、同じ事では起こさない。 */
  markTold(teamId: string, leaderId: string, now: string): void {
    for (const { id } of this.untoldQuestions(teamId, leaderId))
      this.db.prepare('UPDATE team_messages SET told_at = ? WHERE id = ?').run(now, id);
    for (const id of this.untoldStalls(teamId, leaderId))
      this.db.prepare('UPDATE team_executions SET stalled_told_at = ? WHERE id = ?').run(now, id);
  }

  /** その時刻の Turn が知らせた物。Turn の案内を作る時に読む。 */
  toldAt(teamId: string, at: string): { questions: TeamQuestion[]; stalled: string[] } {
    return {
      questions: this.db
        .prepare(
          `SELECT id, source_agent_id AS sourceAgentId, target_agent_id AS targetAgentId
           FROM team_messages WHERE team_id = ? AND told_at = ? ORDER BY seq`,
        )
        .all(teamId, at) as TeamQuestion[],
      stalled: (
        this.db
          .prepare('SELECT id FROM team_executions WHERE team_id = ? AND stalled_told_at = ?')
          .all(teamId, at) as { id: string }[]
      ).map(({ id }) => id),
    };
  }

  /**
   * 見張りを始める前に呼ぶ。開き直しや再開の前の声かけと無反応の印は、新しい実行には当てはまらない。
   * Leader に知らせた記録は残すので、同じ仕事で 2 回は起こさない。見込みを超えた仕事は、Leader が
   * その超過で知るので、声かけを繰り返さない。
   */
  restartWatch(executionId: string): void {
    this.db
      .prepare(
        `UPDATE team_executions
         SET stalled_at = NULL,
             nudged_at = CASE WHEN overdue_at IS NULL THEN NULL ELSE nudged_at END
         WHERE id = ?`,
      )
      .run(executionId);
  }

  watchState(executionId: string): { estimated: boolean; overdue: boolean; nudged: boolean } {
    const row = this.db
      .prepare('SELECT expected_minutes, overdue_at, nudged_at FROM team_executions WHERE id = ?')
      .get(executionId) as
      | { expected_minutes: number | null; overdue_at: string | null; nudged_at: string | null }
      | undefined;
    return {
      estimated: row !== undefined && row.expected_minutes !== null,
      overdue: row !== undefined && row.overdue_at !== null,
      nudged: row !== undefined && row.nudged_at !== null,
    };
  }

  /** 次の `restartWatch` まで 1 回だけ。 */
  markNudged(executionId: string, now: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE team_executions SET nudged_at = ?
           WHERE id = ? AND state = 'running' AND nudged_at IS NULL
             AND team_id IN (SELECT id FROM teams WHERE state = 'active')`,
        )
        .run(now, executionId).changes === 1
    );
  }

  /** 声をかけた後に担当の連絡が無ければ、実行ごとに 1 回だけ記録する。 */
  markStalled(executionId: string, now: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE team_executions SET stalled_at = ?
           WHERE id = ? AND state = 'running' AND nudged_at IS NOT NULL AND stalled_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM team_messages m
               WHERE m.team_id = team_executions.team_id
                 AND m.source_agent_id = team_executions.assignee_agent_id
                 AND m.kind IS NOT NULL AND m.created_at >= team_executions.nudged_at
             )`,
        )
        .run(now, executionId).changes === 1
    );
  }

  /** また動いた担当の表示を戻す。知らせた記録は残すので、2 回目は起こさない。 */
  clearStalled(executionId: string): boolean {
    return (
      this.db
        .prepare(
          'UPDATE team_executions SET stalled_at = NULL WHERE id = ? AND stalled_at IS NOT NULL',
        )
        .run(executionId).changes === 1
    );
  }

  stalledExecutions(teamId: string): ReadonlySet<string> {
    return new Set(
      (
        this.db
          .prepare(
            `SELECT id FROM team_executions
             WHERE team_id = ? AND state = 'running' AND stalled_at IS NOT NULL`,
          )
          .all(teamId) as { id: string }[]
      ).map(({ id }) => id),
    );
  }
}
