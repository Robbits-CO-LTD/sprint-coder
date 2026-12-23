// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import type { TaskSummary } from '../types/sprint-coder';
import { useAppStore, type TurnRuntimeState } from '../store/appStore';
import { TaskHeader } from './TaskHeader';
import { RunCard } from './RunCard';
import type { CommandSummary } from '@sprint-coder/contracts';

const task: TaskSummary = {
  id: 'task-1',
  projectId: null,
  title: 'UIを整える',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: '2026-08-17T00:00:00.000Z',
  updatedAt: '2026-08-17T00:00:00.000Z',
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Client rendering: a server render would read the store's initial state, not the Team set below.
function renderToStaticMarkup(element: ReactElement): string {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(element));
  const html = host.innerHTML;
  act(() => root.unmount());
  return html;
}

function withTeam(present: boolean, loadFailed = false) {
  useAppStore.setState({
    teamByTask: present ? ({ [task.id]: {} } as never) : {},
    teamLoadFailedByTask: loadFailed ? { [task.id]: true } : {},
  });
}

describe('TaskHeader Team button', () => {
  it('is not shown while the task has no Team (a Team starts from the conversation)', () => {
    withTeam(false);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('team-toggle');
  });

  it('stays shown when loading the Team failed, so opening it can reconnect', () => {
    withTeam(false, true);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).toContain('team-toggle');
  });

  it('shows only the Team label without an icon or Canvas subtitle', () => {
    withTeam(true);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    const button = html.match(/<button[^>]*data-testid="team-toggle"[^>]*>[\s\S]*?<\/button>/)?.[0];

    expect(button).toBeDefined();
    expect(button).toContain('aria-label="Teamを開く"');
    expect(button).toContain('title="Teamを開く"');
    expect(button).toMatch(/>Team<\/button>$/);
    expect(button).not.toContain('Canvas');
    expect(button).not.toContain('<img');
    expect(button).not.toContain('<svg');
    expect(button).not.toContain('<small');
  });

  it('keeps reply graphs out of the header and shows work history only for a Team', () => {
    withTeam(false);
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('graph-toggle');
    expect(html).not.toContain('グラフ');
    withTeam(true);
    const team = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(team).not.toContain('graph-toggle');
    expect(team).toContain('aria-label="Teamの作業グラフ"');
    const hidden = renderToStaticMarkup(<TaskHeader task={task} inert onToggleTeam={() => {}} />);
    expect(hidden).not.toContain('作業グラフ');
  });

  it('omits the placeholder overflow control', () => {
    const html = renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);
    expect(html).not.toContain('その他の操作');
    expect(html).not.toContain('今回のスコープ外です');
  });
});

describe('confirmed command progress (#1645)', () => {
  it('labels both surfaces only for a running command of the active turn', () => {
    const turn: TurnRuntimeState = {
      turnId: 'turn-active',
      stage: 'executing',
      runtimeStarting: false,
      reachedStageIndex: 2,
      status: 'running',
      startedAt: 0,
      streamingMessageId: null,
      streamingContent: '',
    };
    const command: CommandSummary = {
      id: 'command-active',
      taskId: task.id,
      turnId: turn.turnId,
      callId: 'call-active',
      specDigest: 'a'.repeat(64),
      executable: 'git',
      argv: ['--version'],
      cwd: 'C:/fixture',
      envDelta: {},
      purpose: 'Fixture',
      risk: 'low',
      state: 'running',
      pid: 42,
      exitCode: null,
      signal: null,
      outputBytes: 0,
      truncated: false,
      createdAt: task.createdAt,
      startedAt: task.createdAt,
      finishedAt: null,
    };
    const progress = (currentTurn: TurnRuntimeState, currentCommand?: CommandSummary) => {
      withTeam(false);
      useAppStore.setState({
        turnByTask: { [task.id]: currentTurn },
        approvalsByTask: {},
        commandsByTask: currentCommand
          ? { [task.id]: [{ command: currentCommand, tail: { lines: [], lastOutputSeq: 0 } }] }
          : {},
      });
      return [
        renderToStaticMarkup(
          <TaskHeader task={{ ...task, activeTurnId: turn.turnId }} onToggleTeam={() => {}} />,
        ),
        renderToStaticMarkup(<RunCard turn={currentTurn} taskId={task.id} onStop={() => {}} />),
      ];
    };
    const label = 'コマンドを実行中';
    try {
      const waiting = { ...turn, progress: { phase: 'waiting', round: 2 } } as const;
      const foreground = {
        ...turn,
        progress: {
          phase: 'operation',
          round: 2,
          kind: 'command',
          state: 'starting',
          id: command.id,
        },
      } as const;
      for (const html of progress(waiting, command)) {
        expect(html).toContain('応答待ち');
        expect(html).not.toContain(label);
      }
      expect(progress(foreground, command).every((html) => html.includes(label))).toBe(true);
      expect(
        progress(foreground, { ...command, pid: null, startedAt: null }).every(
          (html) => !html.includes(label),
        ),
      ).toBe(true);
      expect(
        progress(foreground, { ...command, id: 'other' }).every(
          (html) => html.includes('開始待ち') && !html.includes(label),
        ),
      ).toBe(true);
      expect(
        progress(
          { ...turn, progress: { ...foreground.progress, kind: 'write', state: 'running' } },
          command,
        ).every((html) => html.includes('ファイルを書き込み中') && !html.includes(label)),
      ).toBe(true);
      expect(progress(turn).every((html) => !html.includes(label))).toBe(true);
      expect(
        progress(turn, { ...command, state: 'starting' }).every((html) => !html.includes(label)),
      ).toBe(true);
      expect(
        progress(turn, { ...command, turnId: 'turn-old' }).every((html) => !html.includes(label)),
      ).toBe(true);
      expect(
        progress({ ...turn, stage: 'waiting_approval' }, command).every(
          (html) => !html.includes(label),
        ),
      ).toBe(true);
      expect(progress(turn, command).every((html) => html.includes(label))).toBe(true);
      expect(
        progress(turn, { ...command, state: 'exited', finishedAt: task.createdAt }).every(
          (html) => !html.includes(label),
        ),
      ).toBe(true);
      expect(
        progress({ ...turn, status: 'canceling' }, command).every((html) => !html.includes(label)),
      ).toBe(true);
      expect(
        progress({ ...turn, status: 'failed' }, command).every((html) => !html.includes(label)),
      ).toBe(true);
    } finally {
      useAppStore.setState({ turnByTask: {}, commandsByTask: {}, approvalsByTask: {} });
    }
  });
});

describe('TaskHeader of a Task opened again', () => {
  const render = () => renderToStaticMarkup(<TaskHeader task={task} onToggleTeam={() => {}} />);

  it('says what the live stage says, and keeps 待機中 for a Task never asked anything', () => {
    withTeam(false);
    useAppStore.setState({ turnByTask: {}, messagesByTask: {}, turnOutcomesByTask: {} });
    expect(render()).toContain('待機中');
    const said = (author: 'user' | 'assistant') => ({
      id: author,
      taskId: task.id,
      turnId: 'turn-1',
      author,
      content: 'text',
      attachments: [],
      createdAt: task.createdAt,
    });
    try {
      useAppStore.setState({
        messagesByTask: { [task.id]: [said('user'), said('assistant')] },
      });
      expect(render()).toContain('完了');
      expect(render()).not.toContain('待機中');
      useAppStore.setState({
        turnOutcomesByTask: { [task.id]: new Map([['turn-1', 'failed' as const]]) },
      });
      expect(render()).toContain('エラー');
    } finally {
      useAppStore.setState({ messagesByTask: {}, turnOutcomesByTask: {} });
    }
  });

  it('calls work still in line 進行中, as the live stage does', () => {
    const at = task.createdAt;
    useAppStore.setState({
      turnByTask: {},
      messagesByTask: {
        [task.id]: [
          {
            id: 'user',
            taskId: task.id,
            turnId: 'turn-1',
            author: 'user',
            content: 'text',
            attachments: [],
            createdAt: at,
          },
        ],
      },
      teamByTask: {
        [task.id]: {
          team: { id: 'team', leaderAgentId: 'lead' },
          workers: [
            {
              id: 'w',
              kind: 'worker',
              role: '担当',
              state: 'waiting',
              parentAgentId: 'lead',
              createdAt: at,
            },
          ],
          executions: [
            {
              id: 'e',
              assigneeAgentId: 'w',
              state: 'queued',
              queueReason: null,
              missionId: null,
              isolation: null,
              assignedAt: at,
              queuedAt: at,
              startedAt: null,
              completedAt: null,
              updatedAt: at,
            },
          ],
          activities: [],
          messages: [],
        },
      } as never,
    });
    try {
      expect(render()).toContain('進行中');
      expect(render()).not.toContain('待機中');
    } finally {
      useAppStore.setState({ messagesByTask: {}, teamByTask: {} });
    }
  });
});

describe('TaskHeader while the app holds back its own continuation', () => {
  const said = (author: 'user' | 'assistant') => ({
    id: author,
    taskId: task.id,
    turnId: 'turn-1',
    author,
    content: 'text',
    attachments: [],
    createdAt: task.createdAt,
  });

  async function shown(view: string, turn?: TurnRuntimeState): Promise<string> {
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: {
        teams: {
          getAutoContinue: async () => ({ taskId: task.id, view, runningWorkers: 0 }),
          onAutoContinueChanged: () => () => {},
        },
      },
    });
    withTeam(false);
    useAppStore.setState({
      turnByTask: turn ? { [task.id]: turn } : {},
      messagesByTask: { [task.id]: [said('user'), said('assistant')] },
      turnOutcomesByTask: {},
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(<TaskHeader task={task} onToggleTeam={() => {}} />));
      return host.querySelector('.task-header-status')!.textContent!;
    } finally {
      act(() => root.unmount());
      Reflect.deleteProperty(window, 'sprintCoder');
      useAppStore.setState({ turnByTask: {}, messagesByTask: {} });
    }
  }

  it('says what the live stage says of a Task opened again', async () => {
    expect(await shown('held')).toBe('再開待ち');
    expect(await shown('changed')).toBe('再開待ち');
    expect(await shown('soon')).toBe('進行中');
    expect(await shown('idle')).toBe('完了');
  });

  it('says the same of a Turn completed in this session', async () => {
    const turn = { turnId: 'turn-1', status: 'completed' } as unknown as TurnRuntimeState;
    expect(await shown('held', turn)).toBe('再開待ち');
    expect(await shown('waiting', turn)).toBe('進行中');
    expect(await shown('idle', turn)).toBe('完了');
  });
});
