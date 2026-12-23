import { overdueText } from '../lib/team-execution-display';
import type { TeamExecutionSummary } from '../types/sprint-coder';

/**
 * 仕事の様子で気にしてほしい事を、カードと一覧の両方に出す。見込みの超過・質問の返事待ち・
 * 動きが無いこと。どれも止まったのではなく、アプリは担当の実行を止めない。
 */
export function WorkerOverdueNotice({ execution }: { execution: TeamExecutionSummary | null }) {
  const overdue = overdueText(execution);
  return (
    <>
      {overdue === null ? null : (
        <p className="run-quiet" data-testid="team-worker-overdue">
          {overdue}
        </p>
      )}
      {execution?.awaitingAnswer === true ? (
        <p className="run-quiet" data-testid="team-worker-awaiting-answer">
          質問の返事を待っています
        </p>
      ) : null}
      {execution?.noMovement === true ? (
        <p className="run-quiet" data-testid="team-worker-no-movement">
          しばらく動きがありません
        </p>
      ) : null}
    </>
  );
}
