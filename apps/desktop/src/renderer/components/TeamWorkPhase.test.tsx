// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { desktopControlWorkerAccent } from '@sprint-coder/contracts';
import { RunCard } from './RunCard';
import { TeamListView } from './TeamListView';
import { TeamCanvas } from './TeamCanvas/TeamCanvas';
import { Timeline } from './ChatSurface/Timeline';
import { useAppStore } from '../store/appStore';
import type {
  TaskSummary,
  TeamDetail,
  TeamExecutionSummary,
  WorkerSummary,
  TeamExecutionIsolation,
} from '../types/sprint-coder';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const at = '2026-10-24T00:00:00Z';
const task: TaskSummary = {
  id: 'task-phase',
  projectId: null,
  title: 'Synthetic Team',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: at,
  updatedAt: at,
};
const worker: WorkerSummary = {
  id: 'worker-phase',
  teamId: 'team-phase',
  threadId: 'thread-phase',
  taskId: task.id,
  kind: 'worker',
  role: '担当',
  state: 'busy',
  objective: 'synthetic',
  writeCapable: true,
  currentActivity: '古い作業状況',
  engine: 'mock',
  connectionId: 'builtin:codex-cli',
  requestedProvider: null,
  requestedModel: null,
  parentAgentId: 'leader-phase',
  depth: 1,
  canDelegate: false,
  managerPolicy: null,
  liveOutput: '',
  reasoningActive: true,
  usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
  createdAt: at,
  updatedAt: at,
};
function execution(phase: TeamExecutionIsolation['phase']): TeamExecutionSummary {
  return {
    id: 'exec-phase',
    teamId: worker.teamId,
    assigneeAgentId: worker.id,
    createdByAgentId: worker.parentAgentId!,
    accessMode: 'workspace-write',
    state: 'running',
    instructionPreview: 'synthetic',
    instructionRevision: 1,
    queueOrdinal: null,
    queueReason: null,
    connectionId: worker.connectionId,
    requestedModel: null,
    attemptStartReason: 'initial',
    lastProgressAt: at,
    terminalReason: null,
    missionId: null,
    missionStepOrdinal: null,
    missionStepCount: null,
    worktree: null,
    isolation: { phase, resumeKind: null, repositories: [], roots: [], reason: null },
    assignedAt: at,
    queuedAt: null,
    startedAt: at,
    completedAt: null,
    updatedAt: at,
  };
}
function detail(row: TeamExecutionSummary): TeamDetail {
  return {
    team: {
      id: worker.teamId,
      taskId: task.id,
      state: 'active',
      leaderAgentId: worker.parentAgentId!,
      budget: {},
      policy: {
        maxAgentDepth: 4,
        maxConcurrentExecutions: 100,
        allowWorkerDirectMessages: true,
        budgetMode: 'unlimited',
      },
      revision: 1,
      createdAt: at,
      updatedAt: at,
    },
    workers: [worker],
    executions: [row],
    messages: [],
    missions: [],
    activities: [],
    budgets: [],
  };
}
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  );
  window.matchMedia = vi
    .fn()
    .mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  useAppStore.setState({
    teamByTask: {},
    teamLoadFailedByTask: {},
    teamBusy: false,
    messagesByTask: {},
    turnDiffByTask: {},
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe.each(['canvas', 'list'] as const)('%s work phase projection', (view) => {
  it('shows live resumed integration ahead of a newer queued assignment', () => {
    const row = execution('integrating');
    row.state = 'waiting_resume';
    const team = detail(row);
    team.workers = [{ ...worker, state: 'waiting' }];
    team.executions.push({
      ...execution('running'),
      id: 'queued-next',
      state: 'queued',
      updatedAt: '2026-10-25T00:00:00Z',
    });
    useAppStore.setState({ teamByTask: { [task.id]: team } });
    act(() =>
      root.render(
        view === 'list' ? (
          <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
        ) : (
          <TeamCanvas
            task={task}
            leaderRef={createRef()}
            leaderAnchorRef={createRef()}
            onRequestExit={() => {}}
            onSwitchToListView={() => {}}
          />
        ),
      ),
    );
    const card = container.querySelector('[data-testid="team-worker"]')!;
    expect(card.querySelector('.team-status')?.textContent).toBe('統合中');
    expect(card.querySelector('.w-status')?.classList.contains('busy')).toBe(true);
    if (view === 'canvas')
      expect(card.querySelector('.w-glance-state')?.textContent).toBe('統合中');
    expect(card.querySelector('[data-testid="team-integration-resume"]')).toBeNull();
    expect(card.querySelector('[data-testid="team-worker-resume"]')).toBeNull();
    expect(
      card.querySelector(view === 'canvas' ? '.w-attention' : ':scope > .team-exec'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="team-work-counts"]')?.textContent).toBe(
      '作業中 0人 · 統合待ち 0人 · 統合中 1人',
    );
    expect(row.state).toBe('waiting_resume');
  });
  it('keeps direct work visible when the only persisted execution is terminal history', () => {
    const row = execution('completed');
    row.state = 'completed';
    const team = detail(row);
    team.workers = [
      { ...worker, currentActivity: 'Claude tool call started (mcp__managed__run_tests)' },
    ];
    useAppStore.setState({ teamByTask: { [task.id]: team } });
    act(() =>
      root.render(
        view === 'list' ? (
          <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
        ) : (
          <TeamCanvas
            task={task}
            leaderRef={createRef()}
            leaderAnchorRef={createRef()}
            onRequestExit={() => {}}
            onSwitchToListView={() => {}}
          />
        ),
      ),
    );
    const card = container.querySelector('[data-testid="team-worker"]')!;
    expect(card.querySelector('.team-status')?.textContent).toBe('作業中');
    expect(
      card.querySelector(view === 'canvas' ? '.w-run-detail' : '.tlv-activity')?.textContent,
    ).toBe(view === 'canvas' ? 'run_tests' : '現在: run_tests');
    if (view === 'canvas')
      expect(card.querySelector('.w-glance-state')?.textContent).toBe('思考中');
    expect(container.querySelector('[data-testid="team-work-counts"]')?.textContent).toContain(
      '作業中 1人',
    );
    expect(row.state).toBe('completed');
  });
  it('keeps manual-resume attention visible without an active work indicator', () => {
    const row = execution('waiting_integration');
    row.state = 'waiting_resume';
    useAppStore.setState({ teamByTask: { [task.id]: detail(row) } });
    act(() =>
      root.render(
        view === 'list' ? (
          <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
        ) : (
          <TeamCanvas
            task={task}
            leaderRef={createRef()}
            leaderAnchorRef={createRef()}
            onRequestExit={() => {}}
            onSwitchToListView={() => {}}
          />
        ),
      ),
    );
    const card = container.querySelector('[data-testid="team-worker"]')!;
    expect(card.querySelector('.team-status')?.textContent).toBe('再開待ち');
    if (view === 'canvas')
      expect(card.querySelector('.w-glance-state')?.textContent).toBe('再開待ち');
    expect(card.querySelector('[data-testid="team-integration-resume"]')).not.toBeNull();
    expect(card.textContent).toContain('既存変更を確認してから再開');
    expect(card.querySelector('.w-run-title')).toBeNull();
    expect(container.querySelector('[data-testid="team-work-counts"]')).toBeNull();
  });
  it.each([
    ['running', '作業中', '作業中 1人 · 統合待ち 0人 · 統合中 0人'],
    ['waiting_integration', '統合待ち', '作業中 0人 · 統合待ち 1人 · 統合中 0人'],
    ['integrating', '統合中', '作業中 0人 · 統合待ち 0人 · 統合中 1人'],
  ] as const)(
    'shows %s consistently on the badge, accessible name and headcount',
    (phase, label, counts) => {
      const row = execution(phase);
      useAppStore.setState({ teamByTask: { [task.id]: detail(row) } });
      act(() =>
        root.render(
          view === 'list' ? (
            <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
          ) : (
            <TeamCanvas
              task={task}
              leaderRef={createRef()}
              leaderAnchorRef={createRef()}
              onRequestExit={() => {}}
              onSwitchToListView={() => {}}
            />
          ),
        ),
      );
      const card = container.querySelector('[data-testid="team-worker"]')!;
      expect(card.getAttribute('aria-label')).toBe(`担当 担当 · ${label}`);
      expect(card.querySelector('.team-status')?.textContent).toBe(label);
      if (view === 'canvas') {
        expect(card.querySelector('.w-glance-state')?.textContent).toBe(
          phase === 'running' ? '思考中' : label,
        );
        if (phase !== 'running') expect(card.querySelector('.w-glance-line')).toBeNull();
      }
      expect(container.querySelector('[data-testid="team-work-counts"]')?.textContent).toBe(counts);
      if (phase !== 'running') {
        expect(
          card.querySelector('.w-run-title')?.textContent ??
            card.querySelector('.tlv-activity')?.textContent,
        ).toContain(label);
        expect(card.querySelector('.w-run-detail')).toBeNull();
      }
      expect(row.state).toBe('running');
    },
  );
});

describe('Timeline phase parity', () => {
  it.each([
    ['running', 'running', '作業中'],
    ['waiting_integration', 'running', '統合待ち'],
    ['integrating', 'running', '統合中'],
    ['integrating', 'waiting_resume', '統合中'],
    ['waiting_integration', 'waiting_resume', '再開待ち'],
  ] as const)(
    'describes %s / %s using the shared phase without losing resume attention',
    (phase, state, label) => {
      const row = execution(phase);
      row.state = state;
      useAppStore.setState({
        teamByTask: { [task.id]: detail(row) },
        messagesByTask: {
          [task.id]: [
            {
              id: 'user-phase',
              taskId: task.id,
              turnId: 'turn-phase',
              author: 'user',
              content: 'synthetic request',
              attachments: [],
              createdAt: at,
            },
            {
              id: 'reply-phase',
              taskId: task.id,
              turnId: 'turn-phase',
              author: 'assistant',
              content: 'synthetic response',
              attachments: [],
              createdAt: at,
            },
          ],
        },
        turnDiffByTask: {
          [task.id]: {
            turnId: 'turn-phase',
            entries: [
              {
                ordinal: 1,
                kind: 'update',
                path: 'result.txt',
                destination: null,
                preHash: null,
                postHash: null,
                provenance: 'agent_edit',
                status: 'applied',
                actualHash: null,
              },
            ],
          },
        },
      });
      act(() => root.render(<Timeline taskId={task.id} />));
      expect(container.innerHTML).toContain(`<span>担当</span><span>${label}</span>`);
    },
  );
});

it('does not show an outdated thinking indicator outside an active work phase', () => {
  const row = execution('completed');
  useAppStore.setState({ teamByTask: { [task.id]: detail(row) } });
  act(() =>
    root.render(
      <TeamCanvas
        task={task}
        leaderRef={createRef()}
        leaderAnchorRef={createRef()}
        onRequestExit={() => {}}
        onSwitchToListView={() => {}}
      />,
    ),
  );
  expect(container.querySelector('[data-testid="team-worker"] .w-run-title')).toBeNull();
  expect(container.querySelector('[data-testid="team-worker"] .w-glance-state')?.textContent).toBe(
    '処理中',
  );
  expect(container.querySelector('[data-testid="team-worker"] .team-status')?.textContent).toBe(
    '処理中',
  );
  expect(container.querySelector('[data-testid="team-worker"] .w-glance-line')).toBeNull();
  expect(container.querySelector('[data-testid="team-work-counts"]')).toBeNull();
  expect(row.state).toBe('running');
});

describe.each(['canvas', 'list'] as const)('%s desktop-control mark', (view) => {
  function renderWith(team: TeamDetail) {
    useAppStore.setState({ teamByTask: { [task.id]: team } });
    act(() =>
      root.render(
        view === 'list' ? (
          <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
        ) : (
          <TeamCanvas
            task={task}
            leaderRef={createRef()}
            leaderAnchorRef={createRef()}
            onRequestExit={() => {}}
            onSwitchToListView={() => {}}
          />
        ),
      ),
    );
    return container.querySelector('[data-testid="team-worker"]')!;
  }
  const heading = view === 'canvas' ? '.w-head' : '.tlv-worker-heading > div';

  it('marks a Worker holding desktop control with its cursor color and the words', () => {
    const team = detail(execution('running'));
    team.workers = [{ ...worker, desktopControl: { label: '担当', colorIndex: 1 } }];
    const mark = renderWith(team).querySelector(`${heading} [data-testid="team-worker-desktop"]`)!;
    expect(mark.textContent).toBe('デスクトップ操作');
    expect(mark.getAttribute('title')).toBe('デスクトップ操作のカーソル: 担当');
    expect(mark.getAttribute('data-cursor-color-index')).toBe('1');
    const swatch = mark.querySelector('.desktop-cursor-swatch')!;
    // Main's palette, as Main draws the Worker's cursor with it.
    expect(swatch.getAttribute('data-cursor-color')).toBe(desktopControlWorkerAccent(1));
    expect(swatch.getAttribute('aria-hidden')).toBe('true');
  });

  it('draws the Worker’s face in the same color as its cursor, beside its name', () => {
    const team = detail(execution('running'));
    team.workers = [{ ...worker, desktopControl: { label: '担当', colorIndex: 1 } }];
    const card = renderWith(team);
    const avatar = card.querySelector<HTMLElement>(`${heading} > .w-avatar`)!;
    // The face, the mark's dot and the cursor on the desktop are one color of Main's palette.
    expect(avatar.getAttribute('data-worker-color')).toBe(desktopControlWorkerAccent(1));
    expect(avatar.getAttribute('data-worker-color')).toBe(
      card.querySelector('.desktop-cursor-swatch')!.getAttribute('data-cursor-color'),
    );
    expect(avatar.style.backgroundColor).not.toBe('');
    expect(avatar.getAttribute('data-ink')).toBe('dark');
    // Decorative: the first character of the role, hidden from assistive tech, the role beside it.
    expect(avatar.textContent).toBe('担');
    expect(avatar.getAttribute('aria-hidden')).toBe('true');
    expect(card.querySelector(`${heading} .role-name`)!.textContent).toBe('担当');
  });

  it('draws a Worker with no cursor neutral, and otherwise leaves it as it was', () => {
    const card = renderWith(detail(execution('running')));
    expect(card.querySelector('[data-testid="team-worker-desktop"]')).toBeNull();
    expect(card.querySelector('.desktop-cursor-swatch')).toBeNull();
    expect([...card.querySelector(heading)!.children].map((child) => child.className)).toEqual(
      view === 'canvas'
        ? ['w-avatar', 'role-line', 'w-status busy', 'w-stop-btn']
        : ['w-avatar', 'role-name', 'w-status team-status busy'],
    );
    const avatar = card.querySelector<HTMLElement>(`${heading} > .w-avatar`)!;
    expect(avatar.getAttribute('data-worker-color')).toBe('none');
    expect(avatar.hasAttribute('data-ink')).toBe(false);
    expect(avatar.style.backgroundColor).toBe('');
    expect(avatar.textContent).toBe('担');
  });
});

it('says on the Canvas card, in the List and on the status line that a Worker has gone silent', async () => {
  const row = execution('running');
  const show = (quietSinceMs?: number) =>
    act(async () => {
      const next = detail(row);
      next.workers = [{ ...worker, ...(quietSinceMs === undefined ? {} : { quietSinceMs }) }];
      useAppStore.setState({ teamByTask: { [task.id]: next } });
    });
  const card = {
    turnId: 'turn-leader',
    startedAt: Date.now(),
    status: 'running',
    stage: 'executing',
    reachedStageIndex: 2,
    runtimeStarting: false,
    streamingMessageId: null,
    streamingContent: '',
  } as const;
  await show();
  await act(async () =>
    root.render(
      <>
        <TeamCanvas
          task={task}
          leaderRef={createRef()}
          leaderAnchorRef={createRef()}
          onRequestExit={() => {}}
          onSwitchToListView={() => {}}
        />
        <TeamListView task={task} onBack={() => {}} onSwitchToCanvasView={() => {}} />
        <RunCard taskId={task.id} turn={card} onStop={() => {}} />
      </>,
    ),
  );
  const notices = () =>
    [...container.querySelectorAll('[data-testid="team-worker-quiet"]')].map(
      ({ textContent }) => textContent,
    );
  const onStatusLine = () =>
    container.querySelector('[data-testid="run-card-quiet-worker"]')?.textContent;
  expect(notices()).toEqual([]);
  expect(onStatusLine()).toBeUndefined();

  await show(Date.now() - 6 * 60_000 - 1_000);
  const text = '6分間、新しい反応がありません。待つことも、解雇して止めることもできます。';
  expect(notices()).toEqual([text, text]);
  expect(onStatusLine()).toBe(
    'Worker「担当」から6分間、新しい反応がありません。待つことも、Team画面で止めることもできます。',
  );

  await show();
  expect(notices()).toEqual([]);
  expect(onStatusLine()).toBeUndefined();
});
