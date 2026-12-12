// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { honeycombPositions, teamFrame, teamHistory } from '../lib/team-honeycomb';
import { useAppStore } from '../store/appStore';
import type { TeamActivitySummary, TeamDetail, WorkerSummary } from '../types/sprint-coder';
import { TeamGraphButton } from './TeamGraphPanel';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const recordedAt = '2026-11-01T02:00:00Z';
const worker: WorkerSummary = {
  id: 'one',
  teamId: 'team',
  threadId: 'thread',
  taskId: 'task',
  kind: 'worker',
  role: '調査',
  state: 'done',
  objective: '仕様の確認',
  writeCapable: false,
  currentActivity: null,
  engine: 'mock',
  connectionId: null,
  requestedProvider: null,
  requestedModel: null,
  parentAgentId: 'leader',
  depth: 1,
  canDelegate: true,
  managerPolicy: null,
  liveOutput: '',
  reasoningActive: false,
  usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
  createdAt: recordedAt,
  updatedAt: recordedAt,
};
const hire: TeamActivitySummary = {
  id: 'hire',
  teamId: 'team',
  seq: 1,
  type: 'worker_hired',
  actorAgentId: 'leader',
  actorRole: 'リーダー',
  subjectAgentId: 'one',
  subjectRole: '調査',
  executionId: null,
  attemptId: null,
  status: null,
  queueReason: null,
  attemptOrdinal: null,
  terminalReason: null,
  connectionId: null,
  requestedProvider: null,
  requestedModel: null,
  modelSelectionReason: null,
  recordedAt,
};
const detail: TeamDetail = {
  team: {
    id: 'team',
    taskId: 'task',
    state: 'completed',
    leaderAgentId: 'leader',
    budget: {},
    revision: 3,
    createdAt: recordedAt,
    updatedAt: recordedAt,
    policy: {
      maxAgentDepth: 2,
      maxConcurrentExecutions: 4,
      allowWorkerDirectMessages: true,
      budgetMode: 'bounded',
    },
  },
  workers: [
    worker,
    { ...worker, id: 'two', depth: 2, role: '実装', parentAgentId: null, objective: '修正作業' },
  ],
  activities: [
    {
      ...hire,
      seq: 3,
      id: 'hire2',
      actorAgentId: 'one',
      actorRole: '調査',
      subjectAgentId: 'two',
      subjectRole: '実装',
    },
    hire,
    hire,
    { ...hire, seq: 2, id: 'run', type: 'execution_started', status: 'running' },
  ],
  messages: [],
  executions: [],
  missions: [],
  budgets: [],
};

describe('Team history', () => {
  it('keeps six neighbours around the leader and never reuses a cell in a large team', () => {
    const members = Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      depth: 1,
      parentAgentId: 'leader',
    }));
    const points = [...honeycombPositions('leader', members).values()];
    expect(new Set(points.map((p) => JSON.stringify(p))).size).toBe(101);
    expect(points.slice(1, 7).every((p) => Math.round(Math.hypot(p.x, p.y)) === 120)).toBe(true);
  });
  it('replays unique events by sequence and never reveals later workers or completion early', () => {
    const history = teamHistory(detail);
    expect(history.events.map((e) => e.id)).toEqual(['hire', 'run', 'hire2']);
    expect(teamFrame(history, 0).map((n) => n.id)).toEqual(['leader']);
    expect(teamFrame(history, 2).map((n) => n.status)).toEqual(['指揮', '作業中']);
    expect(teamFrame(history, null).at(-1)).toMatchObject({
      id: 'two',
      parentId: 'one',
      status: '完了',
    });
  });
});

describe('Team graph panel', () => {
  let root: Root;
  let host: HTMLDivElement;
  const button = (name: string) => {
    const result = [...document.querySelectorAll('button')].find(
      (b) => (b.getAttribute('aria-label') ?? b.textContent) === name,
    );
    if (!result) throw Error(name);
    return result;
  };
  const click = (name: string) => act(() => button(name).click());
  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useAppStore.setState({ teamByTask: { task: detail }, teamLoadFailedByTask: {} });
    act(() => root.render(<TeamGraphButton taskId="task" />));
    click('Teamの作業グラフ');
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });
  it('shows delegated work, filters the log and gives focus back on Escape', () => {
    expect(document.activeElement).toBe(button('作業グラフを閉じる'));
    expect(document.querySelectorAll('.hive-link')).toHaveLength(2);
    click('大きく表示');
    expect(document.querySelector('aside')?.dataset.wide).toBe('true');
    click('実装、完了');
    expect(document.querySelector('.hive-member')?.textContent).toContain('依頼元 調査');
    expect(document.querySelector('.hive-member')?.textContent).toContain('修正作業');
    expect(document.querySelectorAll('.hive-log li')).toHaveLength(1);
    click('全員に戻る');
    expect(document.querySelectorAll('.hive-log li')).toHaveLength(3);
    act(() => {
      button('作業グラフを閉じる').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(document.querySelector('aside')).toBeNull();
    expect(document.activeElement).toBe(button('Teamの作業グラフ'));
  });
  it('plays, pauses, seeks and follows new records only when back at the latest state', () => {
    vi.useFakeTimers();
    click('作業履歴を再生');
    expect(document.querySelectorAll('.hive-cell')).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(900);
    });
    click('一時停止');
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(button('調査、参加')).toBeDefined();
    click('次の記録');
    expect(button('調査、作業中')).toBeDefined();
    act(() =>
      useAppStore.setState({
        teamByTask: {
          task: {
            ...detail,
            activities: [
              ...detail.activities,
              { ...hire, id: 'stop', seq: 4, type: 'worker_stopped' },
            ],
          },
        },
      }),
    );
    expect(document.querySelectorAll('.hive-log li')).toHaveLength(2);
    click('最新');
    expect(document.querySelectorAll('.hive-log li')).toHaveLength(4);
    click('前の記録');
    expect(document.querySelectorAll('.hive-log li')).toHaveLength(3);
  });
  it('disables playback for an empty history and warns on a stale subscription', () => {
    act(() =>
      useAppStore.setState({
        teamByTask: { task: { ...detail, activities: [] } },
        teamLoadFailedByTask: { task: true },
      }),
    );
    expect(button('作業履歴を再生').disabled).toBe(true);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      '最新の記録を取得できません',
    );
  });
});
