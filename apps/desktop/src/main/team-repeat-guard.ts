import { TEAM_REPEAT_LIMIT } from '@sprint-coder/domain';
import { digestCanonical } from './context-compiler';

export type WorkerToolCall = Readonly<{ name: string; input: unknown }>;

/** 引数も結果も同じなら、何も進んでいないと言い切れる道具。繰り返しは、これだけを数える。 */
const COUNTED_TOOLS: ReadonlySet<string> = new Set([
  'list_workspace',
  'read_file',
  'search_workspace',
  'create_file',
  'create_directory',
  'apply_patch',
]);

/** ほかの担当を待つだけの道具。 */
export function waitsForTeam(call: WorkerToolCall | undefined): boolean {
  return call?.name === 'team_wait_reports' || call?.name === 'team_wait_events';
}

/**
 * 1 回の実行の間、担当が同じ操作を繰り返していないかを見る。持つのは要約値だけで、引数や結果は残さない。
 * 誤って止めない方を選ぶ。初めて見る結果・ファイルの変更・外の様子が変わりうる道具（待つ、状態を見る、
 * 画面の操作など）があれば、数え直す。
 */
export class TeamRepeatGuard {
  private recent: string[] = [];
  /** 最後に初めての結果が出てからの回数。その 1 回を含む。 */
  private sinceNew = 0;

  /** 終わった道具を 1 回数える。失敗は、投げられた物を `outcome` に渡す。繰り返しと言えたら `true`。 */
  observe({ name, input }: WorkerToolCall, outcome: unknown): boolean {
    // 予定の書き直しは、仕事が進んだことにも、止まっていることにもならない。
    if (name === 'update_plan') return false;
    const digest =
      COUNTED_TOOLS.has(name) && !isCommitted(outcome) ? digestCall(name, input, outcome) : null;
    if (digest === null) {
      this.recent = [];
      this.sinceNew = 0;
      return false;
    }
    this.sinceNew = this.recent.includes(digest) ? this.sinceNew + 1 : 1;
    this.recent = [...this.recent, digest].slice(-TEAM_REPEAT_LIMIT.window);
    return (
      this.recent.slice(-this.sinceNew).filter((seen) => seen === digest).length >=
      TEAM_REPEAT_LIMIT.times
    );
  }
}

/** ファイルを変えた結果か。 */
function isCommitted(outcome: unknown): boolean {
  return (
    typeof outcome === 'object' &&
    outcome !== null &&
    'state' in outcome &&
    outcome.state === 'committed'
  );
}

function digestCall(name: string, input: unknown, outcome: unknown): string | null {
  const result =
    outcome instanceof Error ? { error: outcome.name, message: outcome.message } : { outcome };
  try {
    // `read_file` は、中身が同じでも毎回新しい版の印を返し、`apply_patch` はそれを引数で受け取る。
    return digestCanonical(
      JSON.parse(
        JSON.stringify([name, input, result], (key, value: unknown) =>
          key === 'tokenId' ? undefined : value,
        ),
      ),
    );
  } catch {
    return null;
  }
}
