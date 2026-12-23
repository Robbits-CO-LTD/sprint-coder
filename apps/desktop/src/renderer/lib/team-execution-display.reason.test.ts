import { describe, expect, it } from 'vitest';
import type { TeamExecutionSummary } from '../types/sprint-coder';
import { describeExecution, stoppedExecutionReason } from './team-execution-display';

const waiting = (terminalReason: string) =>
  stoppedExecutionReason({ state: 'waiting_resume', terminalReason });

describe('stoppedExecutionReason path masking (issue #842)', () => {
  it('hides a Windows path that contains a space, not only its first word', () => {
    const reason = waiting("ENOENT: open 'C:\\Users\\Jane Doe\\repo\\secret.txt'");
    expect(reason).toBe("ENOENT: open '…");
    expect(reason).not.toContain('Doe');
    expect(reason).not.toContain('secret');
  });

  it('hides a Windows path that contains brackets or an apostrophe', () => {
    const program = waiting('spawn C:\\Program Files (x86)\\Tools\\jane\\run.exe failed');
    expect(program).toBe('spawn …');
    expect(program).not.toContain('jane');
    const apostrophe = waiting("ENOENT: C:\\Users\\O'Brien\\repo\\secret.txt");
    expect(apostrophe).toBe('ENOENT: …');
    expect(apostrophe).not.toContain('Brien');
  });

  it('hides a POSIX path that contains a space up to the end of the line', () => {
    expect(waiting('failed at /Users/John Smith/work/app.ts')).toBe('failed at …');
    expect(waiting('write /home/jane (old)/secret')).toBe('write …');
  });

  it('keeps the words before a path and hides a UNC path', () => {
    expect(waiting('worktree \\\\server\\share\\Jane Doe\\repo is locked')).toBe('worktree …');
  });

  it('leaves a reason without a path as it is', () => {
    expect(waiting('the review did not pass')).toBe('the review did not pass');
  });
});

describe('待ちが重なる仕事の理由', () => {
  const reason = (over: Partial<TeamExecutionSummary>) =>
    describeExecution({
      state: 'queued',
      accessMode: 'read-only',
      queueReason: null,
      queuedAt: null,
      assignedAt: '2026-01-01T00:00:00.000Z',
      lastProgressAt: null,
      attemptStartReason: null,
      terminalReason: null,
      connectionId: null,
      instructionPreview: null,
      ...over,
    } as TeamExecutionSummary).waitReasonLabel;
  const wait = (state: 'waiting' | 'blocked') => [
    { executionId: 'a', kind: 'artifact' as const, reason: null, state },
  ];

  it('行き止まり、上限、前の仕事、資源の順に 1 つだけ出す', () => {
    const busy = { waitingForResource: 'build' as const, waitingForWorker: true };
    expect(reason({ ...busy, queueReason: 'budget', dependsOn: wait('blocked') })).toContain(
      '始められません',
    );
    expect(reason({ ...busy, queueReason: 'budget', dependsOn: wait('waiting') })).toContain(
      '上限',
    );
    expect(reason({ ...busy, dependsOn: wait('waiting') })).toBe(
      '前の仕事が終わるのを待っています',
    );
    expect(reason(busy)).toContain('ビルドが終わるのを待っています');
    // ただの順番は待たない。
    expect(reason({ dependsOn: [{ ...wait('waiting')[0]!, kind: 'order' }] })).toBe(
      '実行枠を待っています',
    );
  });
});
