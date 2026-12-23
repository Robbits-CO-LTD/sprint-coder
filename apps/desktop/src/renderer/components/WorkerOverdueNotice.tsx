import { overdueText } from '../lib/team-execution-display';
import type { TeamExecutionSummary } from '../types/sprint-coder';

/** 仕事が見込みの時間を過ぎたことを、カードと一覧の両方に出す。止まったのではなく、担当は動き続けている。 */
export function WorkerOverdueNotice({ execution }: { execution: TeamExecutionSummary | null }) {
  const text = overdueText(execution);
  return text === null ? null : (
    <p className="run-quiet" data-testid="team-worker-overdue">
      {text}
    </p>
  );
}
