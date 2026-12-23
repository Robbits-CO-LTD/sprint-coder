import type { TeamExecutionSummary } from '../types/sprint-coder';

/** 書き終えた仕事が、誰まで確かめた物か。検査を通っていない物は「確認済み」にしない。 */
export type TeamCheck = 'report_only' | 'passed' | 'needs_fix' | 'outdated';

export const TEAM_CHECK_TEXT: Readonly<Record<TeamCheck, string>> = {
  report_only: '担当の報告だけ',
  passed: '別の担当が確認済み',
  needs_fix: '直す所がある',
  outdated: '前の版の検査（今の版は担当の報告だけ）',
};

/** 書き込みを終えた仕事にだけある。 */
export function teamCheckOf(execution: TeamExecutionSummary): TeamCheck | undefined {
  if (execution.accessMode !== 'workspace-write' || execution.state !== 'completed') return;
  return execution.review?.result ?? 'report_only';
}
