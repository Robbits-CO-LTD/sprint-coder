// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleTurnEvent, useAppStore, type TurnRuntimeState } from '../store/appStore';
import type { ApprovalSummary, TaskSummary } from '../types/sprint-coder';
import { RunCard } from './RunCard';
import { TaskHeader } from './TaskHeader';

const task: TaskSummary = {
  id: 'task-stop',
  projectId: null,
  title: '停止表示',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};
const turn: TurnRuntimeState = {
  turnId: 'turn-stop',
  stage: 'waiting_approval',
  runtimeStarting: false,
  reachedStageIndex: 3,
  status: 'running',
  startedAt: 0,
  streamingContent: '',
  streamingMessageId: null,
};
const approval: ApprovalSummary = {
  id: 'approval-stop',
  taskId: task.id,
  turnId: turn.turnId,
  callId: 'call-stop',
  state: 'pending',
  decision: null,
  revision: 0,
  policyEpoch: 0,
  toolName: 'read_file',
  reason: 'Fixture',
  target: 'sample.txt',
  impact: 'read',
  execution: 'Fixture',
  risk: 'low',
  capability: 'workspace.read',
  challenge: 'challenge-stop',
  createdAt: '2026-12-16T00:00:00.000Z',
  expiresAt: '2026-12-16T00:01:00.000Z',
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(element: ReactElement): HTMLDivElement {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(element));
  const result = host.cloneNode(true) as HTMLDivElement;
  act(() => root.unmount());
  return result;
}

function renderStatus(status: TurnRuntimeState['status']) {
  const current = { ...turn, status };
  useAppStore.setState({ turnByTask: { [task.id]: current } });
  return {
    card: render(<RunCard turn={current} taskId={task.id} onStop={() => undefined} />),
    header: render(<TaskHeader task={task} onToggleTeam={() => undefined} />),
  };
}

describe('turn status with a pending approval', () => {
  beforeEach(() => {
    useAppStore.setState({ approvalsByTask: { [task.id]: [approval] }, teamByTask: {} });
  });
  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState(), true);
  });

  it('shows stopping and disables Stop while an old approval remains', () => {
    const { card, header } = renderStatus('canceling');
    expect(card.querySelector('.run-title')?.textContent).toBe('停止しています…');
    expect(card.querySelector('.run-stage-inline')).toBeNull();
    expect(
      card.querySelector<HTMLButtonElement>('[data-testid="run-card-stop-button"]')?.disabled,
    ).toBe(true);
    expect(header.querySelector('[role="status"]')?.textContent).toBe('停止中');
    expect(header.querySelector('[data-testid="task-header-approval"]')).toBeNull();
  });

  it.each([
    ['completed', '完了', '完了'],
    ['canceled', '中止', '停止済み'],
    ['failed', '失敗', 'エラー'],
    ['interrupted', '中断', '中断'],
  ] as const)('keeps %s visible when an approval has not cleared', (status, title, headerTitle) => {
    const { card, header } = renderStatus(status);
    expect(card.querySelector('.run-title')?.textContent).toBe(title);
    expect(card.textContent).not.toContain('承認');
    expect(card.querySelector('[data-testid="run-card-stop-button"]')).toBeNull();
    expect(header.querySelector('[role="status"]')?.textContent).toBe(headerTitle);
    expect(header.querySelector('[data-testid="task-header-approval"]')).toBeNull();
  });

  it('shows approval again when a failed Stop returns the turn to running', () => {
    renderStatus('canceling');
    const { card, header } = renderStatus('running');
    expect(card.querySelector('.run-title')?.textContent).toBe('承認待ち');
    expect(card.textContent).toContain('承認を待っています');
    expect(
      card.querySelector<HTMLButtonElement>('[data-testid="run-card-stop-button"]')?.disabled,
    ).toBe(false);
    expect(header.querySelector('[data-testid="task-header-approval"]')).not.toBeNull();
  });

  it('suppresses Team progress during Stop and shows it again after recovery', () => {
    useAppStore.setState({
      teamByTask: {
        [task.id]: {
          team: {
            id: 'team-stop',
            taskId: task.id,
            leaderAgentId: 'leader-stop',
            state: 'active',
            budget: {},
            policy: {
              maxAgentDepth: 4,
              maxConcurrentExecutions: 8,
              allowWorkerDirectMessages: true,
              budgetMode: 'bounded',
            },
            revision: 1,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
          },
          workers: [],
          messages: [],
          executions: [],
          missions: [],
          activities: [],
          budgets: [],
        },
      },
    });
    const stopping = renderStatus('canceling').card;
    expect(stopping.querySelector('.run-title')?.textContent).toBe('停止しています…');
    expect(stopping.querySelector('.run-stage-inline')).toBeNull();
    const resumed = renderStatus('running').card;
    expect(resumed.querySelector('.run-title')?.textContent).toBe('Team実行中');
    expect(resumed.querySelector('.run-stage-inline')?.textContent).toBe('Workerを編成中');
  });

  const nextApproval = { ...approval, id: 'approval-next', turnId: 'turn-next' };

  it.each([task, { ...task, activeTurnId: null }])(
    'keeps a Mission approval after the conversation completes (activeTurnId=$activeTurnId)',
    (summary) => {
      useAppStore.setState({ turnByTask: { [task.id]: turn }, approvalsByTask: {} });
      handleTurnEvent(
        task.id,
        {
          type: 'turn.completed',
          taskId: task.id,
          turnId: turn.turnId,
          seq: 1,
          state: 'completed',
          diff: [],
        },
        (update) => useAppStore.setState(update),
      );
      handleTurnEvent(
        task.id,
        {
          type: 'approval.requested',
          taskId: task.id,
          turnId: nextApproval.turnId,
          seq: 2,
          approvalId: nextApproval.id,
          approval: nextApproval,
        },
        (update) => useAppStore.setState(update),
      );
      expect(useAppStore.getState().turnByTask[task.id]?.status).toBe('completed');
      const header = render(<TaskHeader task={summary} onToggleTeam={() => undefined} />);
      expect(
        header.querySelector('[data-testid="task-header-approval"]')?.getAttribute('aria-label'),
      ).toBe('承認待ち 1件。確認箇所へ移動');
    },
  );

  it.each(['canceling', 'completed'] as const)(
    'ignores the old %s projection when the next turn is active',
    (status) => {
      const next = { ...task, activeTurnId: nextApproval.turnId };
      for (const approvals of [[], [approval], [nextApproval], [approval, nextApproval]]) {
        useAppStore.setState({
          turnByTask: { [task.id]: { ...turn, status } },
          approvalsByTask: { [task.id]: approvals },
        });
        const header = render(<TaskHeader task={next} onToggleTeam={() => undefined} />);
        const waiting = approvals.includes(nextApproval);
        expect(header.querySelector('[role="status"]')?.textContent).toBe(
          waiting ? '承認待ち' : '作業中',
        );
        expect(header.querySelector('[data-testid="task-header-approval"]')?.textContent).toBe(
          waiting ? '承認待ち 1' : undefined,
        );
      }
    },
  );

  it('skips a stopping turn when counting and focusing mixed approvals', () => {
    useAppStore.setState({
      turnByTask: { [task.id]: { ...turn, status: 'canceling' } },
      approvalsByTask: { [task.id]: [approval, nextApproval] },
    });
    const timeline = document.createElement('div');
    timeline.className = 'timeline-scroll';
    timeline.dataset.taskId = task.id;
    const cards = [approval, nextApproval].map(() => {
      const card = document.createElement('div');
      card.dataset.testid = 'approval-card';
      card.tabIndex = -1;
      card.scrollIntoView = () => undefined;
      timeline.append(card);
      return card;
    });
    document.body.append(timeline);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      act(() => root.render(<TaskHeader task={task} onToggleTeam={() => undefined} />));
      const button = host.querySelector<HTMLButtonElement>('[data-testid="task-header-approval"]');
      expect(button?.textContent).toBe('承認待ち 1');
      button?.click();
      expect(document.activeElement).toBe(cards[1]);
    } finally {
      act(() => root.unmount());
      timeline.remove();
    }
  });

  it('keeps the approval link for legacy state without a projected turn', () => {
    const header = render(<TaskHeader task={task} onToggleTeam={() => undefined} />);
    expect(header.querySelector('[data-testid="task-header-approval"]')).not.toBeNull();
  });
});
