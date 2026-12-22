// @vitest-environment jsdom

import { act } from 'react';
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
});
