// @vitest-environment jsdom
// 公開前の言葉の直し。常設の画面に、英語や内部の言葉と、事実と違う人数を出さない。
import { act, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore';
import type { TaskSummary, TeamDetail, WorkerSummary } from '../types/sprint-coder';
import { ContextBar } from './ChatSurface/ContextBar';
import { SurfaceHeader } from './ChatSurface/SurfaceHeader';
import { UpdateHealthGroup, WorkspaceBody } from './SettingsDialog';
import { TeamCanvas } from './TeamCanvas/TeamCanvas';
import { TeamListView } from './TeamListView';

const task: TaskSummary = {
  id: 'words-task',
  projectId: null,
  title: '言葉の確認',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: '2026-12-23T00:00:00Z',
  updatedAt: '2026-12-23T00:00:00Z',
};

const worker = (id: string, state: WorkerSummary['state']): WorkerSummary => ({
  id,
  teamId: 'words-team',
  threadId: `thread-${id}`,
  taskId: task.id,
  kind: 'worker',
  role: id,
  state,
  objective: '確認',
  writeCapable: false,
  currentActivity: null,
  engine: 'mock',
  connectionId: null,
  requestedProvider: null,
  requestedModel: null,
  parentAgentId: 'leader',
  depth: 1,
  canDelegate: false,
  managerPolicy: null,
  liveOutput: '',
  reasoningActive: false,
  usage: { costCents: 0, tokens: 0, timeMs: 0, toolCalls: 0 },
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
});

// 4 人でした仕事。3 人は終わって外され、後任の 1 人だけが画面に残る。
const team: TeamDetail = {
  team: {
    id: 'words-team',
    taskId: task.id,
    leaderAgentId: 'leader',
    state: 'completed',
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
  workers: [
    worker('a', 'stopped'),
    worker('b', 'stopped'),
    worker('c', 'stopped'),
    worker('d', 'done'),
  ],
  messages: [],
  executions: [],
  missions: [],
  activities: [],
  budgets: [],
};

const initial = useAppStore.getInitialState();
let container: HTMLDivElement;
let root: Root;

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  useAppStore.setState(initial, true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

describe.each(['canvas', 'list'] as const)('Team の画面（%s）', (view) => {
  it('総数と稼働中を分けて出し、外した担当がいる事を知らせる', async () => {
    useAppStore.setState({ teamByTask: { [task.id]: team } });
    await render(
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
    );
    expect(container.querySelector('.team-status-chip')?.textContent).toBe(
      '完了 · 担当 4人 · 稼働中 0人 · 終了した担当 3人',
    );
    const spoken = [...container.querySelectorAll('[aria-label]')].map((element) =>
      element.getAttribute('aria-label'),
    );
    const everything = `${container.textContent} ${spoken.join(' ')}`;
    expect(everything).not.toMatch(/workers|Worker|Leader|completed|Fit view|List|Canvas|Chat/);
    expect(everything).toContain('会話に戻る');
    if (view === 'canvas') expect(everything).toContain('全体を表示');
  });
});

it('Team の画面の会話欄は、まとめ役と呼ぶ', async () => {
  await render(<SurfaceHeader variant="node" title="言葉の確認" />);
  expect(container.textContent).toContain('まとめ役');
  expect(container.textContent).not.toMatch(/Assistant|Leader|Team/);
});

it('入力欄の下は、値が分からない間は何も出さない', async () => {
  await render(<ContextBar taskId={task.id} />);
  expect(container.querySelector('.ctx-usage-wrap')).toBeNull();
  await act(async () =>
    useAppStore.setState({
      contextUsageByTask: {
        [task.id]: { usedTokens: 2560, hardCapTokens: 32000, projectTokens: 0, fragments: [] },
      },
    }),
  );
  expect(container.querySelector('.ctx-usage-wrap')?.textContent).toBe(' 引き継ぎ 8%');
});

it('設定に、英語の説明と内部の言葉を出さない', async () => {
  Object.defineProperty(window, 'sprintCoder', { configurable: true, value: { settings: {} } });
  useAppStore.setState({
    runtime: {
      ...initial.runtime,
      kind: 'codex',
      model: 'gpt-x',
      models: [
        { id: 'gpt-x', displayName: 'GPT-X', description: 'For complex work and everyday tasks' },
      ],
    },
  });
  await render(<WorkspaceBody open={false} supported onClose={() => {}} />);
  expect(container.textContent).toContain('GPT-X');
  expect(container.textContent).toContain('考える深さ');
  expect(container.textContent).not.toMatch(
    /For complex|Effort|Medium|Mainプロセス|Turn|Worker|Leader|Manager/,
  );
  Reflect.deleteProperty(window, 'sprintCoder');
});

it('更新の回数は、何の回数かを書く', async () => {
  useAppStore.setState({
    updateHealth: {
      successfulChecks: 0,
      failedChecks: 0,
      consecutiveFailures: 0,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCategory: null,
    },
  });
  await render(<UpdateHealthGroup />);
  expect(container.textContent).toContain('更新の確認: 成功 0回・失敗 0回');
});
