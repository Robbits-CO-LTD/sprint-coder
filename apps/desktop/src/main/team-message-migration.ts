/** 合流の時に番号がぶつかったら、ここだけを直す。 */
const TEAM_MESSAGE_MIGRATION_VERSION = 120;

/**
 * 連絡の種類・返信先・送り主（NULL は担当）・読んだ時刻と、見張りが声をかけた時刻。
 * kind の無い古い連絡は `note` として読み、道具の返事には添えない。足すだけで、既存の値は書き換えない。
 */
export const TEAM_MESSAGE_MIGRATION = {
  version: TEAM_MESSAGE_MIGRATION_VERSION,
  checksum: `team-message-kinds-v${String(TEAM_MESSAGE_MIGRATION_VERSION)}`,
  sql: `
    ALTER TABLE team_messages ADD COLUMN kind TEXT CHECK (
      kind IS NULL OR kind IN ('note', 'question', 'answer', 'nudge')
    );
    ALTER TABLE team_messages ADD COLUMN reply_to_id TEXT
      REFERENCES team_messages(id) ON DELETE SET NULL;
    ALTER TABLE team_messages ADD COLUMN origin TEXT CHECK (
      origin IS NULL OR origin IN ('agent', 'app')
    );
    ALTER TABLE team_messages ADD COLUMN read_at TEXT;
    ALTER TABLE team_messages ADD COLUMN told_at TEXT;
    ALTER TABLE team_executions ADD COLUMN nudged_at TEXT;
    ALTER TABLE team_executions ADD COLUMN stalled_at TEXT;
    ALTER TABLE team_executions ADD COLUMN stalled_told_at TEXT;
  `,
} as const;
