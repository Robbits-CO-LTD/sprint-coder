import { describe, expect, it } from 'vitest';
import type { TeamExecutionSummary } from '../types/sprint-coder';
import { teamCheckOf } from './team-check';

const execution = (over: object) =>
  ({ accessMode: 'workspace-write', state: 'completed', ...over }) as TeamExecutionSummary;

describe('teamCheckOf', () => {
  it('検査を通っていない書き込みは、担当の報告だけにする', () => {
    expect(teamCheckOf(execution({}))).toBe('report_only');
    expect(teamCheckOf(execution({ review: { result: 'passed' } }))).toBe('passed');
    expect(teamCheckOf(execution({ review: { result: 'outdated' } }))).toBe('outdated');
    expect(teamCheckOf(execution({ state: 'failed' }))).toBeUndefined();
    expect(teamCheckOf(execution({ accessMode: 'read-only' }))).toBeUndefined();
  });
});
