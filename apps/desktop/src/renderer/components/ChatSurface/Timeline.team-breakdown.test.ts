import { describe, expect, it } from 'vitest';
import type { TeamDetail } from '../../types/sprint-coder';
import { workerBreakdownCellsFor } from './Timeline';

type Worker = { id: string; kind: 'leader' | 'worker'; role: string; state: string };
type Execution = { state: string; updatedAt: string; unverifiedCriteria?: string[] };

const leader: Worker = { id: 'lead', kind: 'leader', role: 'leader', state: 'ready' };

function team(workers: Worker[], executions: Record<string, Execution[]> = {}): TeamDetail {
  return {
    workers,
    missions: [],
    executions: Object.entries(executions).flatMap(([assigneeAgentId, rows]) =>
      rows.map((row, index) => ({
        id: `${assigneeAgentId}-${index}`,
        assigneeAgentId,
        terminalReason: null,
        connectionId: null,
        instructionPreview: '',
        assignedAt: row.updatedAt,
        queuedAt: null,
        queueReason: null,
        queueOrdinal: null,
        attemptStartReason: null,
        accessMode: 'read-only',
        ...row,
      })),
    ),
  } as unknown as TeamDetail;
}

const worker = (state: string): Worker => ({ id: 'w', kind: 'worker', role: '実装担当', state });
const at = (minute: number) => `2026-12-23T00:0${minute}:00.000Z`;
const statusOf = (state: string, executions: Execution[] = []) =>
  workerBreakdownCellsFor(team([leader, worker(state)], { w: executions }))[3];

describe('workerBreakdownCellsFor', () => {
  it('names the Leader as the live stage does, with its state in Japanese', () => {
    expect(workerBreakdownCellsFor(team([leader, worker('done')]))).toEqual([
      'まとめ役',
      '待機中',
      '実装担当',
      '完了',
    ]);
    expect(workerBreakdownCellsFor(team([leader]))).toEqual(['担当', '待機中']);
  });

  it('has a Japanese label for every state a Worker can rest in', () => {
    expect(['ready', 'waiting', 'invited', 'spawning'].map((state) => statusOf(state))).toEqual([
      '待機中',
      '待機中',
      '準備中',
      '準備中',
    ]);
  });

  it('says a stopped Worker finished when its last work completed', () => {
    expect(
      statusOf('stopped', [
        { state: 'failed', updatedAt: at(1) },
        { state: 'completed', updatedAt: at(2) },
      ]),
    ).toBe('完了');
    expect(
      statusOf('stopped', [{ state: 'completed', updatedAt: at(1), unverifiedCriteria: ['x'] }]),
    ).toBe('完了（未確認あり）');
  });

  it('tells a failed, canceled, unfinished and unrecorded stop apart', () => {
    expect(
      statusOf('stopped', [
        { state: 'completed', updatedAt: at(1) },
        { state: 'failed', updatedAt: at(2) },
      ]),
    ).toBe('失敗');
    expect(statusOf('stopped', [{ state: 'canceled', updatedAt: at(1) }])).toBe('取り消し');
    expect(statusOf('stopped', [{ state: 'queued', updatedAt: at(1) }])).toBe('停止');
    expect(statusOf('stopped')).toBe('停止（作業の記録なし）');
  });
});
