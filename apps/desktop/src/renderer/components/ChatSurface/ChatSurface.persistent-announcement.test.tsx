// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { PersistentHistoryEntry, TurnEvent } from '@sprint-coder/contracts';
import { handleTurnEvent, useAppStore } from '../../store/appStore';
import { ChatSurface } from './ChatSurface';

const initial = useAppStore.getState();
const taskId = 'task-a';
const turnId = 'turn-a';
const now = '2026-08-17T00:00:00.000Z';
const task = {
  id: taskId,
  projectId: null,
  title: 'Test',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: true,
  createdAt: now,
  updatedAt: now,
};
const acceptance = {
  type: 'turn.codex_persistent_accepted',
  taskId,
  turnId,
  seq: 2,
  startedAtMs: Date.parse(now),
  deadlineAtMs: Date.parse(now) + 1000,
} as const;
const emit = (event: TurnEvent) => handleTurnEvent(taskId, event, useAppStore.setState);
function snapshot(activeId: string, lastSeq = 6) {
  return {
    lastSeq,
    activeTurn: {
      turnId: activeId,
      stage: 'planning',
      startedAtEpochMs: Date.parse(now),
      messageId: 'reply',
      streamedText: '',
    },
    queued: [],
    pendingApprovals: [],
    activatedSkills: [],
    latestTurnDiff: null,
    interruptedTurnIds: [],
    canceledTurnIds: [],
    autoDecisions: [],
    autoDecisionCounts: [],
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const start = (id: string, seq: number) =>
  emit({
    type: 'turn.accepted',
    taskId,
    turnId: id,
    seq,
    userMessage: {
      id: 'msg-' + id,
      taskId,
      turnId: id,
      author: 'user',
      content: '依頼',
      attachments: [],
      createdAt: now,
    },
  });
let dispose: () => void;
afterEach(() => {
  dispose?.();
  useAppStore.setState(initial, true);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount(persistent = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date(now));
  const read = vi.fn(async (): Promise<PersistentHistoryEntry[]> =>
    persistent ? [{ acceptance }] : [],
  );
  vi.stubGlobal('sprintCoder', { turns: { readPersistentHistory: read } });
  useAppStore.setState({ selectedTaskId: taskId });
  const host = document.createElement('div');
  const root = createRoot(host);
  dispose = () => act(() => root.unmount());
  await act(async () => root.render(<ChatSurface task={task} />));
  await act(async () => {
    start(turnId, 1);
    if (persistent) {
      emit(acceptance);
      useAppStore.getState().receiveRuntimeStatus({
        kind: 'codex',
        state: 'running',
        taskId,
        turnId,
        persistentAccepted: true,
        diagnosticId: null,
        errorCode: null,
        userMessage: null,
      });
    }
    emit({ type: 'stage.changed', taskId, turnId, seq: 3, stage: 'executing' });
  });
  const regions = host.querySelectorAll<HTMLElement>('.surface > [aria-live="polite"]');
  expect(regions).toHaveLength(1);
  const region = regions[0]!;
  expect(region.textContent).toBe('処理中');
  const changes: string[] = [];
  const observer = new MutationObserver(() => changes.push(region.textContent ?? ''));
  observer.observe(region, { childList: true, characterData: true, subtree: true });
  dispose = () => {
    observer.disconnect();
    act(() => root.unmount());
  };
  const {
    promise: response,
    resolve: deliver,
    reject: fail,
  } = deferred<PersistentHistoryEntry[]>();
  const finish = async (state: 'failed' | 'canceled', seq = 4) => {
    read.mockReturnValueOnce(response);
    await act(async () => emit({ type: 'turn.completed', taskId, turnId, seq, state, diff: [] }));
  };
  return { region, changes, finish, read, deliver, fail, root };
}

it('resumes the latest progress after a failed stop and announces the persistent result once', async () => {
  const { region, changes, read, finish, deliver } = await mount();
  const failure = deferred<void>();
  vi.stubGlobal('sprintCoder', {
    turns: { readPersistentHistory: read, cancel: () => failure.promise },
  });
  const base = { type: 'turn.progress', taskId, turnId } as const;
  const operation = {
    phase: 'operation',
    round: 1,
    id: '4d202f2d-fc19-4532-9e6c-1b8242b2d72f',
    kind: 'read',
  } as const;
  await act(async () => emit({ ...base, seq: 4, progress: { round: 1, phase: 'waiting' } }));
  await act(async () => emit({ ...base, seq: 5, progress: { round: 1, phase: 'generating' } }));
  await act(async () => emit({ ...base, seq: 6, progress: { ...operation, state: 'requested' } }));
  await act(async () => emit({ ...base, seq: 7, progress: { ...operation, state: 'starting' } }));
  expect(changes).toEqual(['応答待ち', '回答を生成中', '操作を要求中', '開始待ち']);

  let stopping!: Promise<boolean>;
  await act(async () => {
    stopping = useAppStore.getState().cancelActiveTurn(taskId);
  });
  await act(async () => emit({ ...base, seq: 8, progress: { ...operation, state: 'running' } }));
  expect(region.textContent).toBe('');
  await act(async () => {
    failure.reject(new Error('synthetic cancellation failure'));
    expect(await stopping).toBe(false);
  });
  expect(region.textContent).toBe('ファイルを読み取り中');
  await act(async () =>
    emit({ type: 'stage.changed', taskId, turnId, seq: 9, stage: 'synthesizing' }),
  );
  expect(region.textContent).toBe('回答をまとめ中');
  await finish('failed', 10);
  expect(region.textContent).toBe('');
  await act(async () =>
    deliver([{ acceptance, terminal: { state: 'failed', seq: 10, deadlineReached: true } }]),
  );
  expect(changes.slice(4)).toEqual([
    '',
    'ファイルを読み取り中',
    '回答をまとめ中',
    '',
    '持続モード · 期限に到達',
  ]);
});

it.each([
  ['canceled', { stopOutcome: 'stop_confirmed' }, '持続モード · 停止確認済み'],
  ['canceled', { stopOutcome: 'stop_unconfirmed' }, '持続モード · 停止未確認'],
  ['failed', { deadlineReached: true }, '持続モード · 期限に到達'],
  ['failed', {}, '失敗しました'],
  ['canceled', {}, '中止しました'],
] as const)('announces one correlated terminal result: %s %j', async (state, details, expected) => {
  const { region, changes, finish, deliver, read } = await mount();
  await act(async () => {
    vi.advanceTimersByTime(2000);
  });
  expect(changes).toEqual([]);
  const calls = read.mock.calls.length;
  await finish(state);
  expect(read.mock.calls.length).toBe(calls + 1);
  await act(async () => deliver([{ acceptance, terminal: { state, seq: 4, ...details } }]));
  expect(region.textContent).toBe(expected);
  expect(changes.filter(Boolean)).toEqual([expected]);
});
it('keeps ordinary cancellation immediate even when the history reader is pending', async () => {
  const { region, finish } = await mount(false);
  await finish('canceled');
  expect(region.textContent).toBe('中止しました');
});

it.each([
  ['canceled', { stopOutcome: 'stop_confirmed' }, '持続モード · 停止確認済み'],
  ['canceled', null, '中止しました'],
  ['failed', { deadlineReached: true }, '持続モード · 期限に到達'],
] as const)(
  'waits for history when a restored turn ends before the first read: %s %j',
  async (state, details, expected) => {
    const { region, changes, root, read } = await mount(false);
    const target = 'task-b';
    const message = useAppStore.getState().messagesByTask[taskId]![0]!;
    const first = deferred<PersistentHistoryEntry[]>();
    const terminal = deferred<PersistentHistoryEntry[]>();
    read.mockClear().mockReturnValueOnce(first.promise).mockReturnValueOnce(terminal.promise);
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [{ ...message, taskId: target }] },
      turns: {
        snapshot: async () => snapshot(turnId, 3),
        subscribe: () => () => {},
        readPersistentHistory: read,
      },
    });
    await act(async () => {
      root.render(<ChatSurface task={{ ...task, id: target }} />);
      await useAppStore.getState().selectTask(target);
    });
    expect(region.textContent).toBe('方針を組み立て中');
    expect(read).toHaveBeenCalledOnce();
    await act(async () =>
      handleTurnEvent(
        target,
        { type: 'turn.completed', taskId: target, turnId, seq: 4, state, diff: [] },
        useAppStore.setState,
      ),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(region.textContent).toBe('');
    const accepted = { ...acceptance, taskId: target };
    await act(async () => first.resolve(details ? [{ acceptance: accepted }] : []));
    expect(region.textContent).toBe('');
    await act(async () =>
      terminal.resolve(
        details ? [{ acceptance: accepted, terminal: { state, seq: 4, ...details } }] : [],
      ),
    );
    expect(changes.filter(Boolean)).toEqual(['方針を組み立て中', expected]);
  },
);

it.each([
  ['executing', 'restored'],
  ['waiting_approval', 'restored'],
  ['executing', 'rejected'],
  ['waiting_approval', 'rejected'],
] as const)(
  'suppresses cached %s until confirmed by a snapshot (%s) or replay',
  async (stage, result) => {
    const { region, changes, root, read } = await mount(false);
    const target = 'task-b';
    const ready = deferred<void>();
    const subscribe = vi.fn((_id: string, _listener: (event: TurnEvent) => void) => () => {});
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [] },
      turns: {
        snapshot: async () => {
          await ready.promise;
          return { ...snapshot('turn-b'), activeTurn: null, canceledTurnIds: ['turn-b'] };
        },
        subscribe,
        readPersistentHistory: read,
      },
    });
    let selection!: Promise<void>;
    await act(async () => {
      useAppStore.setState(({ turnByTask }) => ({
        turnByTask: {
          ...turnByTask,
          [target]: { ...turnByTask[taskId]!, turnId: 'turn-b', stage },
        },
      }));
      root.render(<ChatSurface task={{ ...task, id: target }} />);
      selection = useAppStore.getState().selectTask(target);
    });
    expect(useAppStore.getState().loadingMessages).toBe(true);
    expect(region.textContent).toBe('');
    const cachedTurn = useAppStore.getState().turnByTask[target];
    expect(cachedTurn?.stage).toBe(stage);
    await act(async () => {
      if (result === 'rejected') ready.reject(new Error('snapshot unavailable'));
      else ready.resolve();
      await selection;
    });
    expect(useAppStore.getState().loadingMessages).toBe(false);
    expect(region.textContent).toBe('');
    expect(changes).toEqual(['']);
    if (result === 'restored') {
      expect(useAppStore.getState().turnByTask[target]).toBeUndefined();
      return;
    }
    expect(useAppStore.getState().turnByTask[target]).toBe(cachedTurn);
    const event = { taskId: target, turnId: 'turn-b', seq: 1 };
    await act(async () =>
      subscribe.mock.calls[0]![1](
        stage === 'executing'
          ? { ...event, type: 'stage.changed', stage }
          : { ...event, type: 'turn.completed', state: 'completed', diff: [] },
      ),
    );
    const expected = stage === 'executing' ? '処理中' : '完了しました';
    expect(region.textContent).toBe(expected);
    expect(changes).toEqual(['', expected]);
  },
);

it('keeps the same stage through a sequence gap and announces only a changed snapshot', async () => {
  const { region, changes, read } = await mount(false);
  const ready = deferred<void>();
  const subscribe = vi.fn((_id: string, _listener: (event: TurnEvent) => void) => () => {});
  const restored = snapshot(turnId);
  const restore = vi
    .fn()
    .mockResolvedValueOnce(restored)
    .mockReturnValueOnce(ready.promise.then(() => snapshot(turnId, 9)))
    .mockResolvedValueOnce({
      ...snapshot(turnId, 12),
      activeTurn: { ...restored.activeTurn, stage: 'executing' },
    });
  vi.stubGlobal('sprintCoder', {
    tasks: { messages: async () => [] },
    turns: { snapshot: restore, subscribe, readPersistentHistory: read },
  });
  await act(async () => useAppStore.getState().selectTask(taskId));
  expect(region.textContent).toBe('方針を組み立て中');
  await act(async () =>
    subscribe.mock.calls[0]![1]({ type: 'queue.changed', taskId, seq: 9, queued: [] }),
  );
  expect(useAppStore.getState().loadingMessages).toBe(true);
  expect(region.textContent).toBe('方針を組み立て中');
  await act(async () => ready.resolve());
  expect(subscribe).toHaveBeenCalledTimes(2);
  expect(changes).toEqual(['方針を組み立て中']);
  await act(async () =>
    subscribe.mock.calls[1]![1]({ type: 'queue.changed', taskId, seq: 12, queued: [] }),
  );
  expect(changes).toEqual(['方針を組み立て中', '処理中']);
});

it.each(['task', 'turn'])('discards a late confirmation after switching %s', async (mode) => {
  const { changes, finish, deliver } = await mount();
  await finish('canceled');
  await act(async () => {
    if (mode === 'task') useAppStore.setState({ selectedTaskId: 'task-b' });
    else start('turn-b', 5);
  });
  await act(async () =>
    deliver([
      { acceptance, terminal: { state: 'canceled', seq: 4, stopOutcome: 'stop_confirmed' } },
    ]),
  );
  if (mode === 'task') await act(async () => useAppStore.setState({ selectedTaskId: taskId }));
  expect(changes.filter(Boolean)).toEqual(mode === 'task' ? [] : ['Runtime起動待ち']);
});
it.each(['foreign', 'future', 'duplicate', 'unavailable'])(
  'falls back once for %s history',
  async (mode) => {
    const { changes, finish, deliver, fail } = await mount();
    await finish('canceled');
    const entry = {
      acceptance: mode === 'foreign' ? { ...acceptance, taskId: 'task-b' } : acceptance,
      terminal: {
        state: 'canceled',
        seq: mode === 'future' ? 5 : 4,
        stopOutcome: 'stop_confirmed',
      },
    } as const;
    await act(async () => {
      if (mode === 'unavailable') fail(new Error('not available'));
      else deliver(mode === 'duplicate' ? [entry, entry] : [entry]);
    });
    expect(changes.filter(Boolean)).toEqual(['中止しました']);
  },
);

it('clears a settled announcement on selection and does not replay it on return', async () => {
  const { region, changes, root, finish, deliver } = await mount();
  await finish('canceled');
  await act(async () =>
    deliver([
      { acceptance, terminal: { state: 'canceled', seq: 4, stopOutcome: 'stop_confirmed' } },
    ]),
  );
  const settled = useAppStore.getState().turnByTask[taskId]!;
  for (const id of ['task-b', taskId]) {
    await act(async () => {
      useAppStore.setState({
        selectedTaskId: id,
        turnByTask: { [taskId]: settled, 'task-b': { ...settled, turnId: 'turn-b' } },
      });
      root.render(<ChatSurface task={{ ...task, id }} />);
    });
    expect(region.textContent).toBe('');
  }
  expect(changes.filter(Boolean)).toEqual(['持続モード · 停止確認済み']);
});

it('announces a fast next turn even without a rendered running frame', async () => {
  const { changes, read } = await mount();
  const id = 'turn-b';
  read.mockResolvedValue([
    {
      acceptance: { ...acceptance, turnId: id, seq: 6 },
      terminal: { state: 'failed', seq: 7, deadlineReached: true },
    },
  ]);
  await act(async () => {
    emit({ type: 'turn.completed', taskId, turnId, seq: 4, state: 'completed', diff: [] });
    start(id, 5);
    emit({ ...acceptance, turnId: id, seq: 6 });
    emit({ type: 'turn.completed', taskId, turnId: id, seq: 7, state: 'failed', diff: [] });
  });
  expect(changes.filter(Boolean)).toEqual(['持続モード · 期限に到達']);
});

it('waits when acceptance and cancellation share a frame, then ignores refreshes', async () => {
  const { changes, read } = await mount(false);
  read.mockResolvedValue([
    {
      acceptance: { ...acceptance, seq: 4 },
      terminal: { state: 'canceled', seq: 5, stopOutcome: 'stop_unconfirmed' },
    },
  ]);
  await act(async () => {
    emit({ ...acceptance, seq: 4 });
    useAppStore.getState().receiveRuntimeStatus({
      kind: 'codex',
      state: 'running',
      taskId,
      turnId,
      persistentAccepted: true,
      diagnosticId: null,
      errorCode: null,
      userMessage: null,
    });
    emit({ type: 'turn.completed', taskId, turnId, seq: 5, state: 'canceled', diff: [] });
  });
  await act(async () => {
    useAppStore.setState({ terminalTurnsByTask: { [taskId]: new Map() } });
  });
  expect(changes.filter(Boolean)).toEqual(['持続モード · 停止未確認']);
});

it.each(['task', 'turn'])(
  'uses the restored running stage after persistent cancellation on another %s',
  async (mode) => {
    const { region, changes, root, finish, deliver, read } = await mount();
    await finish('canceled');
    await act(async () =>
      deliver([
        { acceptance, terminal: { state: 'canceled', seq: 4, stopOutcome: 'stop_confirmed' } },
      ]),
    );
    expect(region.textContent).toBe('持続モード · 停止確認済み');
    const target = mode === 'task' ? 'task-b' : taskId;
    const activeId = mode === 'task' ? turnId : 'turn-b';
    const restored = snapshot(activeId);
    const { promise: ready, resolve: restore } = deferred<void>();
    if (mode === 'task') {
      // An already-running B is still in memory while selection awaits its snapshot.
      await act(async () => {
        useAppStore.setState(({ turnByTask }) => ({
          turnByTask: {
            ...turnByTask,
            [target]: {
              turnId: activeId,
              status: 'running',
              stage: 'planning',
              runtimeStarting: false,
              reachedStageIndex: 1,
              startedAt: Date.parse(now),
              streamingMessageId: null,
              streamingContent: '',
            },
          },
        }));
      });
    }
    const subscribe = vi.fn(() => () => {});
    vi.stubGlobal('sprintCoder', {
      tasks: { messages: async () => [] },
      turns: {
        readPersistentHistory: read,
        snapshot: async (id: string) => {
          await ready;
          return id === target ? restored : { ...restored, activeTurn: null };
        },
        subscribe,
      },
    });
    let selection!: Promise<void>;
    await act(async () => {
      root.render(<ChatSurface task={{ ...task, id: target }} />);
      selection = useAppStore.getState().selectTask(target);
    });
    if (mode === 'task') {
      expect(useAppStore.getState().loadingMessages).toBe(true);
      expect(region.textContent).toBe('');
      expect(changes.filter(Boolean)).toEqual(['持続モード · 停止確認済み']);
    }
    await act(async () => {
      restore();
      await selection;
    });
    expect(useAppStore.getState().turnByTask[target]).toMatchObject({
      turnId: activeId,
      status: 'running',
      runtimeStarting: false,
      stage: 'planning',
    });
    expect(region.textContent).toBe('方針を組み立て中');
    for (const [seq, stage] of [
      [7, 'planning'],
      [8, 'executing'],
    ] as const) {
      await act(async () =>
        handleTurnEvent(
          target,
          { type: 'stage.changed', taskId: target, turnId: activeId, seq, stage },
          useAppStore.setState,
        ),
      );
    }
    if (mode === 'task') {
      await act(async () => {
        root.render(<ChatSurface task={task} />);
        await useAppStore.getState().selectTask(taskId);
      });
      expect(region.textContent).toBe('');
    }
    expect(changes.filter(Boolean)).toEqual([
      '持続モード · 停止確認済み',
      '方針を組み立て中',
      '処理中',
    ]);
  },
);

it('keeps live stage and fast terminal labels local when another task updates the shared message', async () => {
  const { changes, region } = await mount(false);
  await act(async () => useAppStore.setState({ stageAnnouncement: '中止しました' }));
  expect(region.textContent).toBe('処理中');
  await act(async () => {
    emit({ type: 'turn.completed', taskId, turnId, seq: 4, state: 'completed', diff: [] });
    useAppStore.setState({ stageAnnouncement: '失敗しました' });
  });
  expect(changes.filter(Boolean)).toEqual(['完了しました']);
});

const command = {
  taskId,
  turnId,
  id: 'cmd',
  callId: 'call',
  specDigest: 'a'.repeat(64),
  executable: 'fixture',
  argv: [],
  cwd: '/',
  envDelta: {},
  purpose: 'fixture',
  risk: 'low' as const,
  state: 'running' as const,
  pid: 123,
  exitCode: null,
  signal: null,
  outputBytes: 0,
  truncated: false,
  createdAt: now,
  startedAt: now,
  finishedAt: null,
};

it('announces a confirmed command, resumes after a failed stop and returns to the stage', async () => {
  const { region, changes, read } = await mount(false);
  const failure = deferred<void>();
  vi.stubGlobal('sprintCoder', {
    turns: { readPersistentHistory: read, cancel: () => failure.promise },
  });
  await act(async () => emit({ type: 'command.started', taskId, turnId, seq: 4, command }));
  expect(region.textContent).toBe('コマンドを実行中');
  let stopping!: Promise<boolean>;
  await act(async () => {
    stopping = useAppStore.getState().cancelActiveTurn(taskId);
  });
  expect(region.textContent).toBe('');
  expect(region.parentElement?.textContent).toContain('実行を停止しています');
  await act(async () => {
    failure.reject(new Error('synthetic cancellation failure'));
    expect(await stopping).toBe(false);
  });
  expect(region.textContent).toBe('コマンドを実行中');
  await act(async () =>
    emit({
      type: 'command.completed',
      taskId,
      turnId,
      seq: 5,
      command: { ...command, state: 'exited', finishedAt: now, exitCode: 0 },
    }),
  );
  expect(changes).toEqual(['コマンドを実行中', '', 'コマンドを実行中', '処理中']);
});

it('does not announce an unconfirmed cached command as running', async () => {
  const { region, changes } = await mount(false);
  await act(async () =>
    useAppStore.setState({
      commandsByTask: {
        [taskId]: [{ command, tail: { lines: [], lastOutputSeq: 0 }, unconfirmedRunning: true }],
      },
    }),
  );
  expect(region.textContent).toBe('処理中');
  expect(changes).toEqual([]);
});

it('distinguishes a fresh startup from a restored stage and leaves pending stop to Composer', async () => {
  const { region, changes } = await mount(false);
  await act(async () => start('new', 4));
  expect(region.textContent).toBe('Runtime起動待ち');
  await act(async () =>
    emit({
      type: 'approval.requested',
      taskId,
      turnId: 'new',
      seq: 5,
      approvalId: 'request',
      approval: {
        id: 'request',
        taskId,
        turnId: 'new',
        callId: 'call',
        state: 'pending',
        decision: null,
        revision: 0,
        policyEpoch: 0,
        toolName: 'read',
        reason: 'synthetic',
        target: 'sample',
        impact: 'read',
        execution: 'synthetic',
        risk: 'low',
        capability: 'workspace.read',
        challenge: 'challenge',
        createdAt: now,
        expiresAt: '2026-08-17T01:00:00.000Z',
      },
    }),
  );
  expect(region.textContent).toBe('承認を待っています');
  const running = useAppStore.getState().turnByTask[taskId]!;
  await act(async () =>
    useAppStore.setState({ turnByTask: { [taskId]: { ...running, status: 'canceling' } } }),
  );
  expect(region.textContent).toBe('');
  expect(region.parentElement?.textContent).toContain('実行を停止しています');
  await act(async () => useAppStore.setState({ turnByTask: { [taskId]: running } }));
  expect(changes.filter(Boolean)).toEqual([
    'Runtime起動待ち',
    '承認を待っています',
    '承認を待っています',
  ]);
});
