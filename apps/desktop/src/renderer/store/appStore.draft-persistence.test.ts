import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from './appStore';

const taskId = 'task-draft-persistence';
const originalDraft = '    担当を雇ってください。\n\nこの例文を添削してください。\n';

type SendKind = 'startTurn' | 'queueMessage' | 'steerMessage' | 'stopAndSend';

function deferredFailure() {
  let reject!: (reason: Error) => void;
  const promise = new Promise<never>((_resolve, rejectPromise) => {
    reject = rejectPromise;
  });
  return { promise, reject };
}

function invokeSend(kind: SendKind, text = originalDraft) {
  const store = useAppStore.getState();
  switch (kind) {
    case 'startTurn':
      return store.startTurn(taskId, text);
    case 'queueMessage':
      return store.queueMessage(taskId, text);
    case 'steerMessage':
      return store.steerMessage(taskId, text, 'turn-active');
    case 'stopAndSend':
      return store.stopAndSend(taskId, text);
  }
}

describe('failed Goal draft ownership', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAppStore.setState(useAppStore.getInitialState(), true);
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        turns: Object.fromEntries(
          ['start', 'queue', 'steer', 'stopAndSend'].map((name) => [
            name,
            vi.fn().mockRejectedValue(new Error('ordinary send failed')),
          ]),
        ),
      },
    });
  });
  afterEach(async () => {
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function recover() {
    useAppStore.getState().setDraft(taskId, '');
    const revision = useAppStore.getState().draftRevisionByTask[taskId]!;
    expect(useAppStore.getState().restoreFailedGoalDraft(taskId, revision, originalDraft)).toBe(
      true,
    );
    return revision;
  }

  it('rejects stale or duplicate recovery without persisting the old value', async () => {
    const revision = recover();
    useAppStore.getState().setDraft(taskId, 'new draft');
    expect(useAppStore.getState().restoreFailedGoalDraft(taskId, revision, 'old goal')).toBe(false);
    expect(useAppStore.getState().goalDraftRecoveryRevisionByTask[taskId]).toBeUndefined();
    await vi.advanceTimersByTimeAsync(400);
    expect(window.sprintCoder?.tasks.setDraft).toHaveBeenLastCalledWith(taskId, 'new draft');
  });

  it.each(['startTurn', 'queueMessage', 'steerMessage', 'stopAndSend'] as const)(
    'consumes Goal recovery intent on ordinary %s even when it fails',
    async (kind) => {
      recover();
      expect(useAppStore.getState().goalDraftRecoveryRevisionByTask[taskId]).toBe(
        useAppStore.getState().draftRevisionByTask[taskId],
      );
      await invokeSend(kind);
      expect(useAppStore.getState().draftByTask[taskId]).toBe(originalDraft);
      expect(useAppStore.getState().goalDraftRecoveryRevisionByTask[taskId]).toBeUndefined();
    },
  );
});

describe.each<SendKind>(['startTurn', 'queueMessage', 'steerMessage', 'stopAndSend'])(
  '%s draft recovery',
  (kind) => {
    let rejectRequest: (reason: Error) => void;
    let request: ReturnType<typeof vi.fn>;
    let setDraft: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      vi.useFakeTimers();
      const failure = deferredFailure();
      rejectRequest = failure.reject;
      setDraft = vi.fn().mockResolvedValue(undefined);
      request = vi.fn().mockReturnValue(failure.promise);
      vi.stubGlobal('window', {
        sprintCoder: {
          tasks: { setDraft },
          turns: {
            start: request,
            queue: request,
            steer: request,
            stopAndSend: request,
          },
        },
      });
      useAppStore.setState({
        draftByTask: {},
        skillSelectionByTask: {},
        messagesByTask: {},
        pendingOptimisticIdByTask: {},
        sendingByTask: {},
        turnByTask: {},
        error: null,
      });
      useAppStore.getState().setDraft(taskId, originalDraft);
      await vi.advanceTimersByTimeAsync(400);
      setDraft.mockClear();
    });

    afterEach(async () => {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    it('persists the restored draft after the IPC request fails', async () => {
      const send = invokeSend(kind);

      expect(useAppStore.getState().draftByTask[taskId]).toBe('');
      rejectRequest(new Error('IPC unavailable'));
      await send;

      expect(useAppStore.getState().draftByTask[taskId]).toBe(originalDraft);
      await vi.advanceTimersByTimeAsync(400);
      expect(setDraft).toHaveBeenLastCalledWith(taskId, originalDraft);
    });

    it('does not replace a newer draft when an older request fails', async () => {
      const send = invokeSend(kind);
      const newerDraft = kind === 'stopAndSend' ? originalDraft : '送信中に書き始めた新しい指示';
      useAppStore.getState().setDraft(taskId, newerDraft);

      rejectRequest(new Error('IPC unavailable'));
      const result = await send;

      expect(useAppStore.getState().draftByTask[taskId]).toBe(newerDraft);
      if (kind === 'stopAndSend') {
        expect(result).toEqual({ completed: false, draftRestored: false });
      }
      await vi.advanceTimersByTimeAsync(400);
      expect(setDraft).toHaveBeenLastCalledWith(taskId, newerDraft);
    });

    it('keeps the persisted draft empty after a successful send', async () => {
      request.mockResolvedValueOnce(undefined);

      await invokeSend(kind);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ text: originalDraft }));
      await vi.advanceTimersByTimeAsync(400);

      expect(useAppStore.getState().draftByTask[taskId]).toBe('');
      expect(setDraft).toHaveBeenLastCalledWith(taskId, '');
    });

    it('rejects whitespace-only input without clearing the current draft', async () => {
      await invokeSend(kind, ' \t\r\n　');
      expect(request).not.toHaveBeenCalled();
      expect(useAppStore.getState().draftByTask[taskId]).toBe(originalDraft);
    });
  },
);

describe.each(['queueMessage', 'stopAndSend'] as const)('%s skill recovery', (kind) => {
  it('leaves the selected Skill in place when the request fails', async () => {
    const failure = deferredFailure();
    const request = vi.fn().mockReturnValue(failure.promise);
    const selection = {
      kind: 'chat' as const,
      ref: {
        source: 'builtin' as const,
        skillId: 'review',
        digest: 'a'.repeat(64),
      },
    };
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        skills: { setDraftSelection: vi.fn().mockResolvedValue(undefined) },
        turns: { queue: request, stopAndSend: request },
      },
    });
    useAppStore.setState({
      draftByTask: { [taskId]: originalDraft },
      skillSelectionByTask: { [taskId]: [selection] },
      error: null,
    });

    const send = useAppStore.getState()[kind](taskId, originalDraft);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([selection]);
    failure.reject(new Error('IPC unavailable'));
    await send;

    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([selection]);
    vi.unstubAllGlobals();
  });

  it('does not replace a newer Skill selection when the older request fails', async () => {
    const failure = deferredFailure();
    const request = vi.fn().mockReturnValue(failure.promise);
    const originalSelection = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
    };
    const newerSelection = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'security', digest: 'b'.repeat(64) },
    };
    const persistSelection = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        skills: { setDraftSelection: persistSelection },
        turns: { queue: request, stopAndSend: request },
      },
    });
    useAppStore.setState({
      draftByTask: { [taskId]: originalDraft },
      skillSelectionByTask: { [taskId]: [originalSelection] },
      error: null,
    });

    const send = useAppStore.getState()[kind](taskId, originalDraft);
    await useAppStore.getState().setSkillSelection(taskId, [newerSelection]);
    failure.reject(new Error('late IPC failure'));
    const result = await send;
    expect(typeof result === 'boolean' ? result : result.completed).toBe(false);

    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([newerSelection]);
    expect(persistSelection).not.toHaveBeenCalledWith(taskId, [originalSelection]);
    vi.unstubAllGlobals();
  });

  it('does not restore an old Skill after a newer selection is deliberately cleared', async () => {
    const failure = deferredFailure();
    const request = vi.fn().mockReturnValue(failure.promise);
    const originalSelection = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
    };
    const newerSelection = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'security', digest: 'b'.repeat(64) },
    };
    const persistSelection = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        skills: { setDraftSelection: persistSelection },
        turns: { queue: request, stopAndSend: request },
      },
    });
    useAppStore.setState({
      draftByTask: { [taskId]: originalDraft },
      skillSelectionByTask: { [taskId]: [originalSelection] },
      skillSelectionRevisionByTask: { [taskId]: 0 },
      error: null,
    });

    const send = useAppStore.getState()[kind](taskId, originalDraft);
    await useAppStore.getState().setSkillSelection(taskId, [newerSelection]);
    await useAppStore.getState().setSkillSelection(taskId, []);
    failure.reject(new Error('late IPC failure'));
    await send;

    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    expect(persistSelection).not.toHaveBeenCalledWith(taskId, [originalSelection]);
    vi.unstubAllGlobals();
  });

  it('keeps send recovery coherent when the preceding Skill persistence fails late', async () => {
    const selectionFailure = deferredFailure();
    const sendFailure = deferredFailure();
    const selection = {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'security', digest: 'b'.repeat(64) },
    };
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        skills: { setDraftSelection: vi.fn().mockReturnValue(selectionFailure.promise) },
        turns: {
          queue: vi.fn().mockReturnValue(sendFailure.promise),
          stopAndSend: vi.fn().mockReturnValue(sendFailure.promise),
        },
      },
    });
    useAppStore.setState({
      draftByTask: { [taskId]: originalDraft },
      skillSelectionByTask: { [taskId]: [] },
      skillSelectionRevisionByTask: { [taskId]: 0 },
      error: null,
    });

    const selectionWrite = useAppStore.getState().setSkillSelection(taskId, [selection]);
    const send = useAppStore.getState()[kind](taskId, originalDraft);
    selectionFailure.reject(new Error('late Skill persistence failure'));
    await selectionWrite;
    sendFailure.reject(new Error('late send failure'));
    await send;

    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    vi.unstubAllGlobals();
  });
});

it('does not let an older Skill persistence failure replace a newer successful selection', async () => {
  const olderFailure = deferredFailure();
  const persistSelection = vi
    .fn()
    .mockReturnValueOnce(olderFailure.promise)
    .mockResolvedValueOnce(undefined);
  const olderSelection = {
    kind: 'chat' as const,
    ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
  };
  const newerSelection = {
    kind: 'chat' as const,
    ref: { source: 'builtin' as const, skillId: 'security', digest: 'b'.repeat(64) },
  };
  vi.stubGlobal('window', { sprintCoder: { skills: { setDraftSelection: persistSelection } } });
  useAppStore.setState({
    skillSelectionByTask: { [taskId]: [] },
    skillSelectionRevisionByTask: { [taskId]: 0 },
    error: null,
  });

  const olderWrite = useAppStore.getState().setSkillSelection(taskId, [olderSelection]);
  const newerWrite = useAppStore.getState().setSkillSelection(taskId, [newerSelection]);
  await Promise.resolve();
  expect(persistSelection).toHaveBeenCalledOnce();
  olderFailure.reject(new Error('older persistence failed'));
  await Promise.all([olderWrite, newerWrite]);

  expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([newerSelection]);
  vi.unstubAllGlobals();
});

it('restores the last saved Skill state when consecutive edits both fail', async () => {
  const initial = {
    kind: 'chat' as const,
    ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
  };
  const next = {
    kind: 'chat' as const,
    ref: { source: 'builtin' as const, skillId: 'security', digest: 'b'.repeat(64) },
  };
  const write = vi.fn().mockRejectedValue(new Error('保存できません'));
  vi.stubGlobal('window', { sprintCoder: { skills: { setDraftSelection: write } } });
  useAppStore.setState({ skillSelectionByTask: { [taskId]: [initial] }, error: null });
  try {
    const store = useAppStore.getState();
    await Promise.all([
      store.setSkillSelection(taskId, [next]),
      store.setSkillSelection(taskId, []),
    ]);
    expect(write.mock.calls).toEqual([
      [taskId, [next]],
      [taskId, []],
    ]);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([initial]);
    expect(useAppStore.getState().error).toBe('保存できません');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('ignores a delayed Skill read after an explicit removal and a Task round trip', async () => {
  const initial = {
    kind: 'chat' as const,
    ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
  };
  const otherTask = 'task-other-skill-draft';
  let finishRead!: (skills: (typeof initial)[]) => void;
  const stale = new Promise<(typeof initial)[]>((resolve) => {
    finishRead = resolve;
  });
  const read = vi.fn().mockReturnValueOnce(stale).mockResolvedValue([]);
  const write = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('window', {
    sprintCoder: {
      skills: { getDraftSelection: read, setDraftSelection: write },
      tasks: { messages: vi.fn().mockResolvedValue([]) },
      turns: { subscribe: () => () => undefined },
    },
  });
  useAppStore.setState({ selectedTaskId: null, skillSelectionByTask: {} });
  try {
    const store = useAppStore.getState();
    await store.selectTask(taskId);
    await store.setSkillSelection(taskId, []);
    await store.selectTask(otherTask);
    await store.selectTask(taskId);
    finishRead([initial]);
    await stale;
    expect(write).toHaveBeenCalledExactlyOnceWith(taskId, []);
    expect(read.mock.calls).toEqual([[taskId], [otherTask]]);
    expect(useAppStore.getState().skillSelectionByTask).toMatchObject({
      [taskId]: [],
      [otherTask]: [],
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('waits for saved Skill refs on send and guards an edit using an unhydrated list', async () => {
  const pinned = [
    {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
    },
  ];
  let finishRead!: (skills: typeof pinned) => void;
  const read = vi.fn(
    () =>
      new Promise<typeof pinned>((resolve) => {
        finishRead = resolve;
      }),
  );
  const start = vi.fn().mockResolvedValue({ turnId: 'turn-skill-read' });
  const write = vi.fn();
  vi.stubGlobal('window', {
    setTimeout: vi.fn(),
    sprintCoder: {
      skills: { getDraftSelection: read, setDraftSelection: write },
      tasks: { messages: vi.fn().mockResolvedValue([]) },
      turns: { start, subscribe: () => () => undefined },
    },
  });
  useAppStore.setState({ selectedTaskId: null, skillSelectionByTask: {}, turnByTask: {} });
  try {
    const store = useAppStore.getState();
    await store.selectTask(taskId);
    const send = store.startTurn(taskId, '確認して');
    const edit = store.setSkillSelection(taskId, [
      {
        kind: 'chat',
        ref: { source: 'builtin', skillId: 'security', digest: 'b'.repeat(64) },
      },
    ]);
    expect(useAppStore.getState().skillSelectionLoadingByTask[taskId]).toBe(true);
    expect(start).not.toHaveBeenCalled();
    finishRead(pinned);
    await Promise.all([send, edit]);
    expect(read).toHaveBeenCalledExactlyOnceWith(taskId);
    expect(write).toHaveBeenCalledExactlyOnceWith(taskId, []);
    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId, skills: pinned }),
    );
    expect(useAppStore.getState().skillSelectionLoadingByTask[taskId]).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('uses each explicit Goal selection only once', async () => {
  const pinned = [
    {
      kind: 'chat' as const,
      ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
    },
  ];
  const start = vi.fn().mockResolvedValue({ task: { id: taskId } });
  const resume = vi.fn().mockResolvedValue({ task: { id: taskId } });
  const write = vi.fn();
  vi.stubGlobal('window', {
    sprintCoder: { goals: { start, resume }, skills: { setDraftSelection: write } },
  });
  useAppStore.setState({ skillSelectionByTask: { [taskId]: pinned }, error: null });
  try {
    const store = useAppStore.getState();
    expect(await store.startGoal(taskId, '確認')).toBe(true);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
    await store.resumeGoal(taskId);
    expect(start).toHaveBeenCalledWith({ taskId, objective: '確認', skills: pinned });
    expect(resume).toHaveBeenCalledWith(taskId, []);
    expect(write).toHaveBeenCalledExactlyOnceWith(taskId, []);
    await store.setSkillSelection(taskId, pinned);
    await store.resumeGoal(taskId);
    expect(resume).toHaveBeenLastCalledWith(taskId, pinned);
    expect(useAppStore.getState().skillSelectionByTask[taskId]).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['startTurn', 'queueMessage', 'stopAndSend'] as const)(
  'preserves a draft edited while %s retries Skill selection',
  async (action) => {
    const edited = 'Skill確認中に書いた次の下書き';
    let finishRead!: (skills: []) => void;
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('最初の読み込み失敗'))
      .mockReturnValueOnce(
        new Promise<[]>((resolve) => {
          finishRead = resolve;
        }),
      );
    const send = vi.fn().mockResolvedValue({ turnId: 'turn-retry' });
    const setDraft = vi.fn().mockResolvedValue(undefined);
    vi.useFakeTimers();
    vi.stubGlobal('window', {
      sprintCoder: {
        skills: { getDraftSelection: read },
        tasks: { setDraft },
        turns: { start: send, queue: send, stopAndSend: send },
      },
    });
    useAppStore.setState({
      selectedTaskId: taskId,
      skillSelectionByTask: {},
      turnByTask: {},
      draftByTask: { [taskId]: originalDraft },
    });
    try {
      const store = useAppStore.getState();
      expect(await store.refreshSkillSelection(taskId)).toBe(false);
      const sending = store[action](taskId, originalDraft);
      expect(send).not.toHaveBeenCalled();
      store.setDraft(taskId, edited);
      finishRead([]);
      await sending;
      await vi.advanceTimersByTimeAsync(400);
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ taskId, text: originalDraft }),
      );
      expect(useAppStore.getState().draftByTask[taskId]).toBe(edited);
      expect(setDraft).toHaveBeenLastCalledWith(taskId, edited);
    } finally {
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

describe.each(['queueMessage', 'stopAndSend'] as const)('%s draft ABA recovery', (kind) => {
  it('does not restore an old draft after a newer draft is typed and deliberately cleared', async () => {
    vi.useFakeTimers();
    const failure = deferredFailure();
    vi.stubGlobal('window', {
      sprintCoder: {
        tasks: { setDraft: vi.fn().mockResolvedValue(undefined) },
        turns: {
          queue: vi.fn().mockReturnValue(failure.promise),
          stopAndSend: vi.fn().mockReturnValue(failure.promise),
        },
      },
    });
    useAppStore.setState({
      draftByTask: { [taskId]: originalDraft },
      draftRevisionByTask: { [taskId]: 0 },
      skillSelectionByTask: { [taskId]: [] },
      skillSelectionRevisionByTask: { [taskId]: 0 },
      error: null,
    });

    const send = useAppStore.getState()[kind](taskId, originalDraft);
    useAppStore.getState().setDraft(taskId, '新しい下書き');
    useAppStore.getState().setDraft(taskId, '');
    failure.reject(new Error('late IPC failure'));
    const result = await send;

    expect(useAppStore.getState().draftByTask[taskId]).toBe('');
    if (kind === 'stopAndSend') {
      expect(result).toEqual({ completed: false, draftRestored: false });
    }
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});

describe.each(['startTurn', 'queueMessage', 'stopAndSend'] as const)(
  'one-shot selections on %s',
  (kind) => {
    const skill = {
      kind: 'chat' as const,
      ref: { source: 'created' as const, skillId: 'demo', digest: 'a'.repeat(64) },
    };
    const next = { ...skill, ref: { ...skill.ref, skillId: 'next' } };
    it.each(['success', 'failure', 'changed', 'added', 'reselected', 'cleanupFailed'] as const)(
      'handles %s without clobbering another draft',
      async (scenario) => {
        const save = vi.fn().mockResolvedValue(undefined);
        let accept!: () => void;
        let reject!: () => void;
        const request = vi.fn(
          () =>
            new Promise((resolve, fail) => {
              accept = () => resolve({ turnId: 'sent' });
              reject = () => fail(new Error('send failed'));
            }),
        );
        vi.stubGlobal('window', {
          sprintCoder: {
            tasks: {},
            skills: { setDraftSelection: save },
            turns: { start: request, queue: request, stopAndSend: request },
          },
        });
        useAppStore.setState(
          {
            ...useAppStore.getInitialState(),
            skillSelectionByTask: { [taskId]: [skill], other: [next] },
          },
          true,
        );
        try {
          if (scenario === 'cleanupFailed') save.mockRejectedValueOnce(new Error('cleanup failed'));
          const sent = invokeSend(kind);
          expect(request).toHaveBeenCalledWith(expect.objectContaining({ skills: [skill] }));
          if (scenario === 'added')
            await useAppStore.getState().setSkillSelection(taskId, [skill, next]);
          if (scenario === 'changed')
            await useAppStore.getState().setSkillSelection(taskId, [next]);
          if (scenario === 'reselected') {
            await useAppStore.getState().setSkillSelection(taskId, []);
            await useAppStore.getState().setSkillSelection(taskId, [skill]);
          }
          if (scenario === 'failure') reject();
          else accept();
          await sent;
          if (scenario === 'cleanupFailed')
            await vi.waitFor(() => expect(useAppStore.getState().error).toBeTruthy());
          const expected = {
            success: [],
            failure: [skill],
            changed: [next],
            added: [next],
            reselected: [skill],
            cleanupFailed: [],
          };
          expect(useAppStore.getState().skillSelectionByTask).toEqual({
            [taskId]: expected[scenario],
            other: [next],
          });
          if (scenario === 'success') expect(save).toHaveBeenCalledExactlyOnceWith(taskId, []);
          if (scenario === 'failure') expect(save).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
          useAppStore.setState(useAppStore.getInitialState(), true);
        }
      },
    );
  },
);
