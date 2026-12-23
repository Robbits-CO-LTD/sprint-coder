import { overdueText, repeatedFailureText } from '../lib/team-execution-display';
import type { TeamExecutionSummary } from '../types/sprint-coder';

/**
 * カードと一覧の両方に出す、仕事の知らせ。見込みの時間の超過（担当は動き続けている）と、同じ所の
 * 繰り返しの失敗。
 */
export function WorkerOverdueNotice({ execution }: { execution: TeamExecutionSummary | null }) {
  const overdue = overdueText(execution);
  const repeated = repeatedFailureText(execution);
  return (
    <>
      {overdue === null ? null : (
        <p className="run-quiet" data-testid="team-worker-overdue">
          {overdue}
        </p>
      )}
      {repeated === null ? null : (
        <p className="run-quiet" data-testid="team-worker-repeated-failure">
          {repeated}
        </p>
      )}
    </>
  );
}
