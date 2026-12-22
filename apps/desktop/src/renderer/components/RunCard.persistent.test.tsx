// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { PersistentHistoryEntry } from '@sprint-coder/contracts';
import { RunCard } from './RunCard';
import { useAppStore, type TurnRuntimeState } from '../store/appStore';

const initial = useAppStore.getState();
afterEach(() => {
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

it('shows a live persistent clock only after recorded evidence for this turn', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const taskId = 'task-a';
  const turnId = 'turn-a';
  const now = Date.now();
  const run: TurnRuntimeState = {
    turnId,
    startedAt: now - 300_000,
    status: 'running',
    stage: 'waiting_approval',
    reachedStageIndex: 2,
    runtimeStarting: false,
    streamingMessageId: null,
    streamingContent: '',
  };
  const entry: PersistentHistoryEntry = {
    acceptance: {
      type: 'turn.codex_persistent_accepted',
      taskId,
      turnId,
      seq: 2,
      startedAtMs: now - 10_000,
      deadlineAtMs: now + 120_000,
    },
  };
  const read = vi
    .fn()
    .mockResolvedValueOnce([{ acceptance: { ...entry.acceptance, turnId: 'different' } }])
    .mockResolvedValueOnce([entry])
    .mockResolvedValueOnce([{ ...entry, terminal: { state: 'canceled', seq: 3 } }]);
  vi.stubGlobal('sprintCoder', { turns: { readPersistentHistory: read } });

  const container = document.createElement('div');
  const root = createRoot(container);
  const stop = vi.fn();
  const draw = (turn: TurnRuntimeState) =>
    act(async () => root.render(<RunCard taskId={taskId} turn={turn} onStop={stop} />));
  try {
    await draw(run);
    expect(container.textContent).not.toContain('持続モード');
    await act(async () =>
      useAppStore.setState({
        lastSeqByTask: { [taskId]: 2 },
        persistentTurnByTask: { [taskId]: turnId },
      }),
    );
    expect(container.textContent).toContain('持続モード · 承認待ち');
    expect(container.textContent).toContain('期限まで残り');
    expect(container.textContent).not.toContain('停止確認済');
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="run-card-stop-button"]',
    )!;
    await act(async () => button.click());
    expect(stop).toHaveBeenCalledOnce();
    await act(async () => useAppStore.setState({ lastSeqByTask: { [taskId]: 3 } }));
    await draw({ ...run, status: 'canceled', finishedAt: now });
    expect(container.textContent).not.toContain('停止確認済');
    expect(container.textContent).not.toContain('期限まで残り');
  } finally {
    await act(async () => root.unmount());
  }
});

it.each([
  ['stop_confirmed', '停止確認済'],
  ['stop_unconfirmed', '停止未確認'],
] as const)(
  'renders %s for the matching saved cancellation without a running clock',
  async (stopOutcome, label) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const taskId = 'fixture';
    const turnId = 'saved-turn';
    const entry: PersistentHistoryEntry = {
      acceptance: { type: 'turn.codex_persistent_accepted', taskId, turnId, seq: 3 },
      terminal: { state: 'canceled', seq: 5, stopOutcome },
    };
    vi.stubGlobal('sprintCoder', {
      turns: { readPersistentHistory: vi.fn().mockResolvedValue([entry]) },
    });
    useAppStore.setState({ lastSeqByTask: { [taskId]: 4 } });
    const container = document.createElement('div');
    const root = createRoot(container);
    const turn: TurnRuntimeState = {
      turnId,
      status: 'canceled',
      startedAt: 1000,
      finishedAt: 2000,
      stage: 'executing',
      reachedStageIndex: 2,
      runtimeStarting: false,
      streamingContent: '',
      streamingMessageId: null,
    };
    try {
      await act(async () => root.render(<RunCard taskId={taskId} turn={turn} onStop={vi.fn()} />));
      expect(container.textContent).not.toContain(label);
      await act(async () => useAppStore.setState({ lastSeqByTask: { [taskId]: 5 } }));
      expect(container.textContent).toContain(label);
      expect(container.textContent).not.toContain('期限まで残り');
      expect(container.querySelector('[data-testid="run-card-stop-button"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  },
);

it('says how long the running Turn has been silent, until it speaks again or ends', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const taskId = 'task-a';
  const run: TurnRuntimeState = {
    turnId: 'turn-a',
    startedAt: Date.now() - 30 * 60_000,
    status: 'running',
    stage: 'executing',
    reachedStageIndex: 2,
    runtimeStarting: false,
    streamingMessageId: null,
    streamingContent: '',
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  const draw = (turn: TurnRuntimeState) =>
    act(async () => root.render(<RunCard taskId={taskId} turn={turn} onStop={() => undefined} />));
  const report = (turnId: string, quietSinceMs: number | null) =>
    act(async () =>
      useAppStore.getState().receiveRuntimeStatus({
        kind: 'codex',
        state: 'running',
        taskId,
        turnId,
        quietSinceMs,
        diagnosticId: null,
        errorCode: null,
        userMessage: null,
      }),
    );
  const notice = () => container.querySelector('[data-testid="run-card-quiet-notice"]');
  try {
    await draw(run);
    expect(notice()).toBeNull();
    await report('turn-old', Date.now() - 4 * 60_000);
    expect(notice()).toBeNull();
    await report('turn-a', Date.now() - 4 * 60_000 - 1_000);
    expect(notice()?.textContent).toBe(
      '4分間、新しい反応がありません。待つことも、停止することもできます。',
    );
    expect(container.querySelector('[data-testid="run-card-stop-button"]')).not.toBeNull();
    await report('turn-a', null);
    expect(notice()).toBeNull();
    await report('turn-a', Date.now() - 4 * 60_000);
    await draw({ ...run, status: 'failed', finishedAt: Date.now() });
    expect(notice()).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});
