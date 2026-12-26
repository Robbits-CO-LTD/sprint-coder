import { describe, expect, it } from 'vitest';
import type { TeamDetail } from '@sprint-coder/contracts';
import { TEAM_STATUS_MAX_CHARS, teamStatusSummary, teamWorkerStatus } from './team-status';

const AT = '2026-12-23T10:00:00.000Z';
type Execution = TeamDetail['executions'][number];

function worker(id: string, over: object = {}) {
  return {
    id,
    kind: 'worker',
    role: `担当 ${id}`,
    state: 'busy',
    objective: '目的',
    writeCapable: true,
    canDelegate: false,
    parentAgentId: 'leader',
    requestedModel: 'model-1',
    currentActivity: '書いています',
    liveOutput: '出'.repeat(20_000),
    activityLog: Array.from({ length: 40 }, () => ({ kind: 'activity', label: '読', at: AT })),
    usage: {},
    ...over,
  };
}

function execution(id: string, workerId: string, state: Execution['state'], over: object = {}) {
  return {
    id,
    assigneeAgentId: workerId,
    createdByAgentId: 'leader',
    state,
    accessMode: 'workspace-write',
    instructionPreview: '指示'.repeat(200),
    assignedAt: AT,
    completedAt: null,
    queueReason: null,
    terminalReason: null,
    missionId: null,
    missionStepOrdinal: null,
    isolation: null,
    ...over,
  };
}

function report(seq: number, workerId: string, executionId: string, summary: string) {
  return {
    seq,
    sourceAgentId: workerId,
    targetAgentId: 'leader',
    executionId,
    content: JSON.stringify({ status: 'succeeded', summary }),
  };
}

function team(parts: { workers?: object[]; executions?: object[]; messages?: object[] }) {
  return {
    team: { id: 'team-1', state: 'active', leaderAgentId: 'leader' },
    workers: [
      worker('leader', { kind: 'leader', parentAgentId: null, canDelegate: true, liveOutput: '' }),
      ...(parts.workers ?? []),
    ],
    executions: parts.executions ?? [],
    messages: parts.messages ?? [],
    missions: [],
    activities: [],
    budgets: [],
  } as unknown as TeamDetail;
}

type Summary = {
  next?: string[];
  workers: {
    id: string;
    executions?: { id: string; state: string }[];
    earlierExecutions?: object;
    lastReport?: { summary: string; status?: string };
  }[];
};
const summaryOf = (detail: TeamDetail, requester?: string) =>
  teamStatusSummary(detail, requester).team as Summary;

describe('Team status', () => {
  it('同じ作業の停止待ちと通常失敗を両方数え、動いている件数からは一度だけ引く', () => {
    const detail = team({
      workers: [worker('w'), worker('other')],
      executions: [
        execution('wait', 'w', 'queued', {
          dependsOn: [
            { executionId: 'a', state: 'blocked', endedAs: 'canceled', stoppedByUser: true },
            { executionId: 'b', state: 'blocked', endedAs: 'failed' },
          ],
        }),
        execution('run', 'other', 'running'),
      ],
    });
    const next = summaryOf(detail).next!.join();
    expect(next).toContain('利用者が止めた作業を待つ作業が1件');
    expect(next).toContain('前の仕事が失敗か取り消しで始められない作業が1件');
    expect(next).toContain('動いているか順番待ちの作業が1件');
  });

  it('gives the gist of each Worker, and none of its output or report in full', () => {
    const detail = team({
      workers: [worker('a'), worker('b', { state: 'done' })],
      executions: [execution('e1', 'a', 'running'), execution('e2', 'b', 'completed')],
      messages: [report(4, 'b', 'e2', '終えた。'.repeat(500))],
    });
    const summary = summaryOf(detail);
    expect(summary.workers.map(({ id }) => id)).toEqual(['leader', 'a', 'b']);
    expect(summary.workers[1]!.executions).toMatchObject([{ id: 'e1', state: 'running' }]);
    expect(summary.workers[2]!.lastReport).toMatchObject({ status: 'succeeded' });
    expect(summary.workers[2]!.lastReport!.summary.length).toBeLessThanOrEqual(401);
    expect(JSON.stringify(summary)).not.toContain('出出');
    expect(summary.next!.join()).toContain('team_wait_reports');
  });

  it('stays small and keeps every Worker for a full Team', () => {
    const ids = Array.from({ length: 32 }, (_, index) => `worker-${index}-${'x'.repeat(24)}`);
    const detail = team({
      workers: ids.map((id) => worker(id, { role: '長い役割'.repeat(10) })),
      executions: ids.flatMap((id, index) => [
        execution(`old-${index}`, id, 'failed', { assignedAt: '2026-12-23T09:00:00.000Z' }),
        execution(`new-${index}`, id, 'running'),
      ]),
      messages: ids.map((id, index) => report(index + 1, id, `old-${index}`, '報告'.repeat(1500))),
    });
    expect(JSON.stringify(detail).length).toBeGreaterThan(600_000);
    const { team: summary } = teamStatusSummary(detail);
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(TEAM_STATUS_MAX_CHARS);
    expect((summary as Summary).workers).toHaveLength(33);
    expect((summary as Summary).workers[1]).toMatchObject({
      executions: [{ id: 'new-0' }],
      earlierExecutions: { failed: 1 },
    });
  });

  it('says when ended Workers had to be left out', () => {
    const many = Array.from({ length: 200 }, (_, index) => worker(`w${index}`, { state: 'done' }));
    const { team: summary } = teamStatusSummary(team({ workers: many }));
    expect(summary).toMatchObject({ omittedEndedWorkers: 200 });
  });

  it('does not take what a Manager asked of its Worker for the report of the Manager', () => {
    const detail = team({
      workers: [worker('m', { canDelegate: true }), worker('a', { parentAgentId: 'm' })],
      executions: [
        execution('own', 'm', 'running'),
        execution('child', 'a', 'running', { createdByAgentId: 'm' }),
      ],
      messages: [{ ...report(1, 'm', 'child', '子への依頼'), targetAgentId: 'a' }],
    });
    expect(summaryOf(detail).workers[1]).not.toHaveProperty('lastReport');
    expect(teamWorkerStatus(detail, 'm', 'overview')).not.toHaveProperty('lastReport');
  });

  it('says up to where a report was left out, and whether a silent failure was', () => {
    const old = { assignedAt: '2026-12-23T09:00:00.000Z' };
    const detail = team({
      workers: [worker('a')],
      executions: [execution('e1', 'a', 'failed', old), execution('e2', 'a', 'completed')],
      messages: [report(3, 'a', 'e1', '失敗した'), report(5, 'a', 'e2', '終えた')],
    });
    expect(teamStatusSummary(detail)).toMatchObject({
      unseenReportSeq: 3,
      showsSilentFailures: true,
    });
    const many = Array.from({ length: 200 }, (_, index) => `w${index}`);
    const large = team({
      workers: many.map((id) => worker(id, { state: 'failed' })),
      executions: many.map((id) => execution(`e-${id}`, id, 'failed')),
      messages: many.slice(1).map((id, index) => report(index + 1, id, `e-${id}`, '失敗した')),
    });
    expect(teamStatusSummary(large)).toMatchObject({
      unseenReportSeq: 199,
      showsSilentFailures: false,
    });
  });

  it('names what is left to do', () => {
    const stopped = { limit: { stopped: { kind: 'tokens' } } };
    const next = summaryOf(
      team({
        workers: ['a', 'b', 'c', 'd'].map((id) => worker(id)),
        executions: [
          execution('e1', 'a', 'waiting_resume'),
          execution('e2', 'b', 'waiting_resume', stopped),
          execution('e3', 'c', 'failed'),
        ],
      }),
    ).next!.join('\n');
    expect(next).toContain('team_resume_execution');
    expect(next).toContain('画面で続けられる');
    expect(next).toContain('失敗した担当が1人');
    expect(next).toContain('作業の無い担当が1人');
    expect(summaryOf(team({})).next).toEqual(['割り当てた作業はまだ無い。']);
  });

  it('tells a Manager only about the work it assigned, and a leaf Worker nothing to direct', () => {
    const detail = team({
      workers: [worker('m', { canDelegate: true }), worker('a', { parentAgentId: 'm' })],
      executions: [
        execution('own', 'm', 'running'),
        execution('child', 'a', 'completed', { createdByAgentId: 'm' }),
      ],
    });
    expect(summaryOf(detail, 'm').next).toEqual([
      '残っている作業は無い。報告を確かめて、結果をまとめる。',
    ]);
    expect(summaryOf(detail, 'a')).not.toHaveProperty('next');
  });

  it('gives one Worker in detail, by section', () => {
    const detail = team({
      workers: [worker('a')],
      executions: [
        execution('e1', 'a', 'completed', {
          isolation: {
            phase: 'completed',
            reason: null,
            repositories: [{ changedFiles: ['x.ts'] }],
          },
        }),
      ],
      messages: [report(2, 'a', 'e1', '報告の全文')],
    });
    expect(teamWorkerStatus(detail, 'a', 'overview')).toMatchObject({
      executions: [{ id: 'e1', isolation: { changedFiles: ['x.ts'] } }],
      lastReport: { summary: '報告の全文' },
    });
    const output = teamWorkerStatus(detail, 'a', 'output') as { liveOutput: string };
    expect(output.liveOutput.length).toBeGreaterThan(10_000);
    expect(teamWorkerStatus(detail, 'a', 'messages')).toMatchObject({
      messages: [{ seq: 2, executionId: 'e1', content: expect.stringContaining('報告の全文') }],
    });
    for (const section of ['overview', 'output', 'messages'] as const)
      expect(JSON.stringify(teamWorkerStatus(detail, 'a', section)).length).toBeLessThanOrEqual(
        TEAM_STATUS_MAX_CHARS,
      );
    expect(teamWorkerStatus(detail, 'nobody', 'overview')).toBeNull();
  });
});

describe('検査の区別', () => {
  const review = (result: string) => ({
    result,
    reviewExecutionId: 'r',
    reviewerAgentId: 'b',
    note: '当たり判定がずれます',
  });

  it('担当の報告だけ、確認済み、直す所があるを分けて返す', () => {
    const { team: summary } = teamStatusSummary(
      team({
        workers: [worker('a')],
        executions: [
          execution('e1', 'a', 'completed', { review: review('needs_fix') }),
          execution('e2', 'a', 'completed', { review: review('passed') }),
          execution('e3', 'a', 'completed'),
        ],
      }) as unknown as TeamDetail,
    );
    const text = JSON.stringify(summary);
    expect(text).toContain('"check":"直す所がある","checkNote":"当たり判定がずれます"');
    expect(text).toContain('"check":"別の担当が確認済み"');
    expect(text).toContain('"check":"担当の報告だけ"');
    expect(text).toContain('直す所があるとされた作業が1件');
  });
});
