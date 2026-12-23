// @vitest-environment jsdom

import { Profiler, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../../store/appStore';
import type { TurnRuntimeState } from '../../store/task-turn-projection';
import {
  resetStagePreferenceForTest,
  stageChoice,
  useStageChoice,
} from '../../lib/live-stage-preference';
import type {
  ApprovalSummary,
  TeamDetail,
  TeamExecutionSummary,
  WorkerSummary,
} from '../../types/sprint-coder';
import { limitExecution, limitTeam, teamLimits } from '../TeamLimitNotice.fixture';
import { LiveStageHost } from './LiveStageHost';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const taskId = 'task';
const started = Date.now() - 20 * 60_000;
const iso = (minute: number) => new Date(started + minute * 60_000).toISOString();

const turn: TurnRuntimeState = {
  turnId: 'turn-1',
  stage: 'executing',
  runtimeStarting: false,
  reachedStageIndex: 2,
  status: 'running',
  startedAt: started,
  streamingMessageId: null,
  streamingContent: '',
};

const worker = (id: string, overrides: Partial<WorkerSummary> = {}) =>
  ({
    id,
    teamId: 'team',
    threadId: `thread-${id}`,
    taskId,
    kind: 'worker',
    role: `担当 ${id}`,
    state: 'busy',
    objective: null,
    writeCapable: true,
    currentActivity: null,
    engine: 'codex',
    connectionId: 'builtin:codex-cli',
    requestedProvider: 'openai',
    requestedModel: 'gpt-5.6-terra',
    parentAgentId: 'lead',
    depth: 1,
    canDelegate: false,
    managerPolicy: null,
    liveOutput: '',
    reasoningActive: false,
    usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
    createdAt: iso(1),
    updatedAt: iso(1),
    ...overrides,
  }) as WorkerSummary;

const execution = (workerId: string) =>
  ({
    id: `execution-${workerId}`,
    teamId: 'team',
    assigneeAgentId: workerId,
    createdByAgentId: 'lead',
    accessMode: 'read-only',
    state: 'running',
    instructionPreview: 'do it',
    instructionRevision: 1,
    queueOrdinal: null,
    queueReason: null,
    connectionId: null,
    requestedModel: null,
    attemptStartReason: 'initial',
    lastProgressAt: null,
    terminalReason: null,
    missionId: null,
    missionStepOrdinal: null,
    missionStepCount: null,
    worktree: null,
    isolation: null,
    assignedAt: iso(1),
    queuedAt: iso(1),
    startedAt: iso(2),
    completedAt: null,
    updatedAt: iso(2),
  }) as TeamExecutionSummary;

const team = {
  team: {
    id: 'team',
    taskId,
    state: 'active',
    leaderAgentId: 'lead',
    budget: {},
    policy: {
      maxAgentDepth: 4,
      maxConcurrentExecutions: 50,
      allowWorkerDirectMessages: true,
      budgetMode: 'bounded',
    },
    revision: 1,
    createdAt: iso(0),
    updatedAt: iso(0),
  },
  workers: [
    worker('lead', { kind: 'leader', role: 'leader', state: 'ready', parentAgentId: null }),
    worker('a'),
    worker('b'),
  ],
  messages: [],
  executions: [execution('a'), execution('b')],
  missions: [],
  activities: [],
  budgets: [],
} as unknown as TeamDetail;

/** As App does: the stage is on screen while the person's choice for the Task is "open". */
function Harness() {
  const showing = useStageChoice(taskId) === 'open';
  return <LiveStageHost taskId={taskId} showing={showing} onOpenTeam={() => undefined} />;
}

/** The stage on screen, whatever the person's choice is. */
function StageOnly() {
  return <LiveStageHost taskId={taskId} showing onOpenTeam={() => undefined} />;
}

let root: Root;
let container: HTMLDivElement;
const initial = useAppStore.getState();
const cancelActiveTurn = vi.fn(async () => true);
const stopAllTeamWorkers = vi.fn(async () => undefined);

const find = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

beforeEach(() => {
  window.localStorage.clear();
  resetStagePreferenceForTest();
  cancelActiveTurn.mockClear();
  stopAllTeamWorkers.mockClear();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  );
  useAppStore.setState({
    turnByTask: { [taskId]: turn },
    messagesByTask: {},
    teamByTask: {},
    approvalsByTask: {},
    cancelActiveTurn,
    stopAllTeamWorkers,
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useAppStore.setState(initial, true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('LiveStageHost', () => {
  it('offers the way in while a solo Turn works, without taking the screen', () => {
    act(() => root.render(<Harness />));
    expect(find('live-stage')).toBeNull();
    expect(find('stage-entry')!.textContent).toContain('作業が進んでいます');
    act(() => find('stage-entry-open')!.click());
    expect(find('live-stage')!.getAttribute('data-phase')).toBe('running');
    expect(find('stage-entry')).toBeNull();

    // The stop is the Turn's own.
    act(() => find('live-stage-stop')!.click());
    expect(cancelActiveTurn).toHaveBeenCalledWith(taskId);
    expect(stopAllTeamWorkers).not.toHaveBeenCalled();
  });

  it('shows nothing over a conversation with no work going on', () => {
    useAppStore.setState({ turnByTask: {} });
    act(() => root.render(<Harness />));
    expect(container.innerHTML).toBe('');
  });

  it('opens on the stage for Team work, and stops the whole Team from it', () => {
    useAppStore.setState({ teamByTask: { [taskId]: team } });
    act(() => root.render(<Harness />));
    expect(find('live-stage')).not.toBeNull();
    // The picture of the Team's work first; the lanes over time one press away.
    expect(container.querySelector('.stage-graph [data-node="leader"]')).not.toBeNull();
    act(() => find('live-stage-mode-time')!.click());
    expect(container.querySelectorAll('[data-stage-row]')).toHaveLength(3);
    act(() => find('live-stage-stop')!.click());
    expect(stopAllTeamWorkers).toHaveBeenCalledWith(taskId);
    expect(cancelActiveTurn).not.toHaveBeenCalled();
  });

  it("keeps a Worker's approval and the stop on the stage after the Leader failed", () => {
    const resolveApproval = vi.fn(async () => undefined);
    for (const status of ['failed', 'canceled'] as const) {
      useAppStore.setState({
        turnByTask: { [taskId]: { ...turn, status, finishedAt: started + 9 * 60_000 } },
        teamByTask: { [taskId]: team },
        approvalsByTask: {
          [taskId]: [
            {
              id: 'approval-1',
              taskId,
              turnId: 'team-mission:1',
              callId: 'call-1',
              toolName: 'run_command',
              state: 'pending',
              decision: null,
              revision: 0,
              policyEpoch: 1,
              risk: 'medium',
              impact: 'workspace',
              capability: 'command.run',
              challenge: 'challenge',
              reason: '部品を入れます',
              target: 'npm install',
              execution: 'npm install',
              createdAt: iso(5),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requester: { label: '担当 a' },
            } as unknown as ApprovalSummary,
          ],
        },
        resolveApproval,
      });
      act(() => root.render(<Harness />));
      // Team work with an approval open is still going on: the stage shows it, card and stop.
      expect(find('live-stage')!.getAttribute('data-phase')).not.toBe(
        status === 'failed' ? 'failed' : 'stopped',
      );
      expect(find('approval-card')).not.toBeNull();
      act(() => find('approval-deny')!.click());
      expect(resolveApproval).toHaveBeenLastCalledWith(
        taskId,
        'approval-1',
        'deny',
        undefined,
        undefined,
      );
      expect(find('live-stage-stop')!.hasAttribute('disabled')).toBe(false);
      act(() => find('live-stage-stop')!.click());
      expect(stopAllTeamWorkers).toHaveBeenCalledWith(taskId);
      act(() => root.unmount());
      resetStagePreferenceForTest();
      root = createRoot(container);
    }
  });

  it('tells a stop that failed on the stage, where the conversation under it cannot', async () => {
    // As the store's own stop does when the IPC fails: the error is all it leaves behind.
    stopAllTeamWorkers.mockImplementationOnce(async () => {
      useAppStore.setState({ error: 'Teamを停止できませんでした。' });
    });
    useAppStore.setState({ teamByTask: { [taskId]: team } });
    act(() => root.render(<Harness />));
    expect(find('live-stage-error')).toBeNull();
    await act(async () => find('live-stage-stop')!.click());
    const bar = find('live-stage-error')!;
    expect(bar.getAttribute('role')).toBe('alert');
    expect(bar.textContent).toContain('Teamを停止できませんでした。');
    // Still going: the stop is offered again.
    expect(find('live-stage')!.getAttribute('data-phase')).toBe('running');
    expect(find('live-stage-stop')!.hasAttribute('disabled')).toBe(false);
    // Closing it is the app's own dismissal.
    act(() => bar.querySelector('button')!.click());
    expect(useAppStore.getState().error).toBeNull();
    expect(find('live-stage-error')).toBeNull();
  });

  it('reads a persistent-mode deadline from the history the conversation reads', async () => {
    const readPersistentHistory = vi.fn(async () => [
      {
        acceptance: { taskId, turnId: 'turn-1', seq: 2, deadlineAtMs: started + 9 * 60_000 },
        terminal: { seq: 7, state: 'failed', deadlineReached: true },
      },
    ]);
    vi.stubGlobal('sprintCoder', { turns: { readPersistentHistory } });
    useAppStore.setState({
      turnByTask: { [taskId]: { ...turn, status: 'failed', finishedAt: started + 9 * 60_000 } },
      turnOutcomesByTask: { [taskId]: new Map([['turn-1', 'failed']]) },
      lastSeqByTask: { [taskId]: 7 },
    });
    await act(async () => root.render(<StageOnly />));
    expect(readPersistentHistory).toHaveBeenCalledWith(taskId);
    expect(find('live-stage')!.getAttribute('data-phase')).toBe('failed');
    expect(find('live-stage-failure')!.textContent).toBe('持続モードの期限に到達しました。');
    expect(container.textContent).not.toContain('履歴には原因の記載がありません');

    // An end the Renderer has not seen yet is not trusted, as in the conversation.
    act(() => useAppStore.setState({ lastSeqByTask: { [taskId]: 6 } }));
    expect(find('live-stage-failure')!.textContent).toBe(
      '処理に失敗しました。履歴には原因の記載がありません。',
    );
  });

  describe('before the continuation the app begins by itself', () => {
    const done = (id: string) =>
      ({ ...execution(id), state: 'completed', completedAt: iso(9) }) as TeamExecutionSummary;
    const finished = {
      ...team,
      workers: team.workers.map((item) =>
        item.kind === 'leader' ? item : { ...item, state: 'done' },
      ),
      executions: [done('a'), done('b')],
    } as TeamDetail;
    const state = (view: 'idle' | 'soon' | 'held', hold: 'user_stop' | null = null) => ({
      taskId,
      view,
      hold,
      runningWorkers: 0,
    });
    let push: (next: ReturnType<typeof state>) => void = () => undefined;
    const controlAutoContinue = vi.fn();
    const stub = (first: ReturnType<typeof state>) => {
      controlAutoContinue.mockReset().mockResolvedValue(state('idle'));
      vi.stubGlobal('sprintCoder', {
        teams: {
          getAutoContinue: vi.fn(async () => first),
          controlAutoContinue,
          onAutoContinueChanged: (listener: typeof push) => {
            push = listener;
            return () => undefined;
          },
        },
      });
      useAppStore.setState({
        turnByTask: { [taskId]: { ...turn, status: 'completed', finishedAt: started + 600_000 } },
        teamByTask: { [taskId]: finished },
      });
    };

    it('shows the notice the conversation shows, and the work as not over', async () => {
      stub(state('soon'));
      await act(async () => root.render(<StageOnly />));
      expect(find('live-stage')!.getAttribute('data-phase')).toBe('waiting');
      expect(find('team-auto-continue')!.textContent).toContain('まもなく続けます');
      expect(container.textContent).not.toContain('完了');
      await act(async () => find('team-auto-continue')!.querySelector('button')!.click());
      expect(controlAutoContinue).toHaveBeenCalledWith({ taskId, action: 'stop' });
      // The answer says nothing is pending any more: the work is complete after all.
      expect(find('team-auto-continue')).toBeNull();
      expect(find('live-stage')!.getAttribute('data-phase')).toBe('completed');
      // Held back by Main later on, it says so and why.
      act(() => push(state('held', 'user_stop')));
      expect(find('live-stage')!.getAttribute('data-phase')).toBe('paused');
      expect(find('team-auto-continue')!.textContent).toContain(
        '停止したので、自動では続けません。',
      );
    });

    it('does not call the work complete before it knows whether the app goes on', async () => {
      stub(state('idle'));
      let answer: (next: ReturnType<typeof state>) => void = () => undefined;
      vi.mocked(window.sprintCoder!.teams.getAutoContinue).mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await act(async () => root.render(<StageOnly />));
      expect(container.textContent).not.toContain('完了');
      await act(async () => answer(state('soon')));
      expect(find('live-stage')!.getAttribute('data-phase')).toBe('waiting');
    });

    it('does not wait for that answer for long, nor over work that is going on', async () => {
      vi.useFakeTimers();
      try {
        stub(state('idle'));
        vi.mocked(window.sprintCoder!.teams.getAutoContinue).mockReturnValue(
          new Promise(() => undefined),
        );
        await act(async () => root.render(<StageOnly />));
        expect(find('live-stage')).toBeNull();
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(find('live-stage')!.getAttribute('data-phase')).toBe('completed');
        act(() => root.unmount());
        root = createRoot(container);
        useAppStore.setState({ turnByTask: { [taskId]: turn } });
        await act(async () => root.render(<StageOnly />));
        expect(find('live-stage')!.getAttribute('data-phase')).toBe('running');
      } finally {
        vi.useRealTimers();
      }
    });

    it('shows no notice over a Turn that is going on', async () => {
      stub(state('soon'));
      useAppStore.setState({ turnByTask: { [taskId]: turn } });
      await act(async () => root.render(<StageOnly />));
      expect(find('team-auto-continue')).toBeNull();
    });
  });

  it('leaves the conversation alone when the only work left waits for a resume', () => {
    const parked = { ...execution('a'), state: 'waiting_resume' } as TeamExecutionSummary;
    useAppStore.setState({
      turnByTask: { [taskId]: { ...turn, status: 'completed', finishedAt: started + 9 * 60_000 } },
      teamByTask: {
        [taskId]: {
          ...team,
          workers: [team.workers[0]!, worker('a', { state: 'ready' })],
          executions: [parked],
        },
      },
    });
    act(() => root.render(<Harness />));
    // Nothing is going on: the stage does not open by itself and no way in claims progress.
    expect(container.innerHTML).toBe('');
    expect(stageChoice(taskId)).toBeUndefined();
  });

  it('leaves the way in to work stopped at a limit after everything else has ended', () => {
    const stopped = limitTeam([limitExecution()]);
    useAppStore.setState({
      turnByTask: { [taskId]: { ...turn, status: 'completed', finishedAt: Date.now() } },
      teamByTask: {
        [taskId]: {
          ...team,
          workers: team.workers.map((item) => ({ ...item, state: 'ready' as const })),
          executions: stopped.executions.map((item) => ({
            ...item,
            assigneeAgentId: team.workers.find(({ kind }) => kind === 'worker')!.id,
          })),
          limits: stopped.limits,
        },
      },
    });
    act(() => root.render(<Harness />));
    expect(find('live-stage')).toBeNull();
    expect(find('stage-entry')!.textContent).toContain('止まっている作業があります');
    expect(find('stage-entry')!.textContent).not.toContain('進んでいます');
    act(() => find('stage-entry-open')!.click());
    expect(find('live-stage')!.textContent).toContain('上げて続ける');
  });

  it('does not say work is stopped when only the limit is reached, or the Team has ended', () => {
    const reached = { kinds: ['tokens' as const], raiseTo: null, waitingExecutions: 0 };
    const quiet = {
      ...team,
      workers: team.workers.map((item) => ({ ...item, state: 'ready' as const })),
      executions: [],
      limits: teamLimits({ reached }),
    };
    const show = (detail: TeamDetail) =>
      act(() =>
        useAppStore.setState({
          turnByTask: { [taskId]: { ...turn, status: 'completed', finishedAt: Date.now() } },
          teamByTask: { [taskId]: detail },
        }),
      );
    show(quiet);
    act(() => root.render(<Harness />));
    expect(find('live-stage')).toBeNull();
    expect(find('stage-entry')).toBeNull();
    const waiting = teamLimits({ reached: { ...reached, waitingExecutions: 2 } });
    show({ ...quiet, limits: waiting });
    expect(find('stage-entry')!.textContent).toContain('止まっている作業があります');
    show({ ...quiet, team: { ...team.team, state: 'completed' }, limits: waiting });
    expect(find('stage-entry')).toBeNull();
  });

  it('remembers a stage closed during work, and leaves the way in', () => {
    useAppStore.setState({ teamByTask: { [taskId]: team } });
    act(() => root.render(<Harness />));
    act(() => find('live-stage-back')!.click());
    expect(find('live-stage')).toBeNull();
    expect(stageChoice(taskId)).toBe('closed');
    expect(find('stage-entry')!.textContent).toContain('担当 0 / 2 終了');

    // The same Task later, in a new launch: Team work no longer opens the stage by itself.
    act(() => root.unmount());
    resetStagePreferenceForTest();
    root = createRoot(container);
    act(() => root.render(<Harness />));
    expect(find('live-stage')).toBeNull();
    expect(find('stage-entry')).not.toBeNull();
  });

  it('remembers a stage closed after the work too, and does not reopen for the next Team work', () => {
    const finished = {
      ...team,
      workers: team.workers.map((item) =>
        item.kind === 'leader' ? item : { ...item, state: 'done' },
      ),
      executions: team.executions.map((item) => ({
        ...item,
        state: 'completed',
        completedAt: iso(8),
      })),
    } as unknown as TeamDetail;
    useAppStore.setState({ teamByTask: { [taskId]: team } });
    act(() => root.render(<Harness />));
    expect(find('live-stage')).not.toBeNull();
    act(() =>
      useAppStore.setState({
        turnByTask: {
          [taskId]: { ...turn, status: 'completed', finishedAt: started + 9 * 60_000 },
        },
        teamByTask: { [taskId]: finished },
      }),
    );
    expect(find('live-stage')!.getAttribute('data-phase')).toBe('completed');
    act(() => find('live-stage-back')!.click());
    expect(find('live-stage')).toBeNull();
    expect(stageChoice(taskId)).toBe('closed');

    // The next Team work in the same Task: the way in is offered, the screen is not taken.
    act(() =>
      useAppStore.setState({
        turnByTask: { [taskId]: { ...turn, turnId: 'turn-2', startedAt: Date.now() } },
        teamByTask: { [taskId]: team },
      }),
    );
    expect(find('live-stage')).toBeNull();
    expect(find('stage-entry')).not.toBeNull();
  });

  it('does not open over a person who is writing: the way in is offered instead', () => {
    const composer = document.createElement('textarea');
    document.body.append(composer);
    try {
      composer.focus();
      useAppStore.setState({ teamByTask: { [taskId]: team } });
      act(() => root.render(<Harness />));
      // An IME composition in the input would end here, and the keys after it would be lost.
      expect(find('live-stage')).toBeNull();
      expect(stageChoice(taskId)).toBeUndefined();
      expect(find('stage-entry')!.textContent).toContain('担当 0 / 2 終了');
      expect(document.activeElement).toBe(composer);
      // The person's own press still opens it.
      act(() => find('stage-entry-open')!.click());
      expect(find('live-stage')).not.toBeNull();
    } finally {
      composer.remove();
    }
  });

  it('does not rebuild the way in for every piece of the reply as it streams', () => {
    useAppStore.setState({ teamByTask: { [taskId]: team } });
    // Closed by the person: only the way in is on screen.
    window.localStorage.setItem('sprint-coder:live-stage-closed', JSON.stringify([taskId]));
    resetStagePreferenceForTest();
    let commits = 0;
    act(() =>
      root.render(
        <Profiler id="entry" onRender={() => (commits += 1)}>
          <Harness />
        </Profiler>,
      ),
    );
    expect(find('stage-entry')).not.toBeNull();
    const before = commits;
    for (const streamingContent of ['こ', 'こん', 'こんに', 'こんにちは'])
      act(() =>
        useAppStore.setState({
          turnByTask: { [taskId]: { ...turn, streamingMessageId: 'm', streamingContent } },
        }),
      );
    expect(commits).toBe(before);
    // What the way in does show still follows the records.
    act(() =>
      useAppStore.setState({
        turnByTask: { [taskId]: { ...turn, stage: 'waiting_approval' } },
        approvalsByTask: {
          [taskId]: [
            {
              id: 'approval-1',
              taskId,
              turnId: 'turn-1',
              state: 'pending',
              reason: '部品を入れます',
              target: 'npm install',
              createdAt: iso(5),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            } as unknown as ApprovalSummary,
          ],
        },
      }),
    );
    expect(commits).toBeGreaterThan(before);
    expect(find('stage-entry')!.textContent).toContain('承認を待っています');
  });
  it('says on the stage when the Team stops sending updates, and clears it when they arrive again', () => {
    const retryTeamUpdates = vi.fn();
    useAppStore.setState({ teamByTask: { [taskId]: team }, retryTeamUpdates });
    act(() => root.render(<StageOnly />));
    expect(find('live-stage-stale')).toBeNull();

    // The stream is lost: the store keeps the last Team it had and marks the Task.
    act(() => useAppStore.setState({ teamLoadFailedByTask: { [taskId]: true } }));
    expect(find('live-stage-stale')!.textContent).toContain('Team の更新が届いていません');
    // Stopping stays in reach.
    expect((find('live-stage-stop') as HTMLButtonElement).disabled).toBe(false);
    act(() => find('live-stage-refresh')!.click());
    expect(retryTeamUpdates).toHaveBeenCalledWith(taskId);
    // Still said while the answer is on its way.
    expect(find('live-stage-stale')).not.toBeNull();

    // A new snapshot arrives: the store clears the mark with it.
    act(() =>
      useAppStore.setState({
        teamByTask: { [taskId]: { ...team } },
        teamLoadFailedByTask: { [taskId]: false },
      }),
    );
    expect(find('live-stage-stale')).toBeNull();
  });

  it('says so on the way in too, without claiming that work is going on', () => {
    const retryTeamUpdates = vi.fn();
    useAppStore.setState({ retryTeamUpdates, teamLoadFailedByTask: { [taskId]: true } });
    act(() => root.render(<Harness />));
    const entry = find('stage-entry')!;
    expect(entry.textContent).toContain('Team の更新が届いていません');
    expect(entry.textContent).toContain('最後に届いた時点');
    expect(entry.textContent).not.toContain('作業が進んでいます');
    expect(find('stage-entry-stale')!.getAttribute('role')).toBe('alert');
    act(() => find('stage-entry-refresh')!.click());
    expect(retryTeamUpdates).toHaveBeenCalledWith(taskId);
    // The stage itself stays one press away.
    expect(find('stage-entry-open')).not.toBeNull();

    act(() => useAppStore.setState({ teamLoadFailedByTask: { [taskId]: false } }));
    expect(find('stage-entry-stale')).toBeNull();
    expect(find('stage-entry-refresh')).toBeNull();
    expect(find('stage-entry')!.textContent).toContain('作業が進んでいます');
  });

  it('keeps one press of 取り直す through the way in and the stage, and offers it again later', () => {
    vi.useFakeTimers();
    try {
      const retryTeamUpdates = vi.fn();
      useAppStore.setState({ retryTeamUpdates, teamLoadFailedByTask: { [taskId]: true } });
      act(() => root.render(<Harness />));
      act(() => find('stage-entry-refresh')!.click());
      expect(retryTeamUpdates).toHaveBeenCalledTimes(1);

      // The stage opened right after: its button knows that the asking is going on.
      act(() => find('stage-entry-open')!.click());
      expect(find('live-stage-refresh')!.textContent).toBe('取り直しています…');
      act(() => find('live-stage-refresh')!.click());
      expect(retryTeamUpdates).toHaveBeenCalledTimes(1);

      // Still unanswered a while after the first press, it can be asked once more.
      act(() => vi.advanceTimersByTime(4_000));
      expect(find('live-stage-refresh')!.textContent).toBe('もう一度取り直す');
      act(() => find('live-stage-refresh')!.click());
      expect(retryTeamUpdates).toHaveBeenCalledTimes(2);

      // Updates came back and stopped again: nothing is left of the asking before.
      act(() => useAppStore.setState({ teamLoadFailedByTask: { [taskId]: false } }));
      act(() => useAppStore.setState({ teamLoadFailedByTask: { [taskId]: true } }));
      expect(find('live-stage-refresh')!.textContent).toBe('取り直す');
    } finally {
      vi.useRealTimers();
    }
  });
});
