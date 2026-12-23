/**
 * 同じ資源を使う仕事の順番待ち。持ち主は Scheduler が実行中の作業から計算するので、解放し忘れが無く、
 * 開き直すと全部空く。Manager は配下の報告を待つので、持たせない（互いを待つ待ち合いを作らない）。
 */

/** 番号がほかの変更と重なったら、ここだけを直す。 */
export const TEAM_EXCLUSIVE_MIGRATION = {
  version: 120,
  checksum: 'team-execution-exclusive-resource',
  sql: `
    ALTER TABLE team_executions ADD COLUMN exclusive_resource TEXT;
  `,
};

export const TEAM_EXCLUSIVE_DESCRIPTION =
  '重い作業（全体の試験・ゲームエンジン・ビルド・実機）をする担当に付けると、同じ物を使う仕事は1つずつ始まります。Managerには付けられません。';

export const TEAM_EXCLUSIVE_MANAGER_MESSAGE =
  'exclusiveは配下に任せるManagerには付けられません。実際に作業するWorkerの割り当てに付けてください。';
