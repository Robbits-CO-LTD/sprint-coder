import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { contextInputEventSchema, type ContextInputEvent } from '@sprint-coder/contracts';
import { useAppStore } from './appStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { resolve, reject, promise };
}
const taskId = 'task';
const task = {
  id: taskId,
  title: 'empty',
  archived: false,
  projectId: null,
  workspacePath: null,
  goal: null,
  goalState: null,
  localOnly: true,
  pinned: false,
  hasConversation: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const selection = {
  connectionId: 'example:connection',
  requestedProvider: 'example',
  requestedModel: 'alias-a',
};
const send = () => useAppStore.getState().startTurn(taskId, 'original', [], [], undefined, true);
let receive: (event: ContextInputEvent) => void;
const unsubscribe = vi.fn();
const start = vi.fn(),
  cancel = vi.fn(),
  unstarted = vi.fn(),
  ordinary = vi.fn(),
  create = vi.fn(),
  setDraft = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  start.mockResolvedValue('completed');
  cancel.mockResolvedValue(undefined);
  setDraft.mockResolvedValue(undefined);
  ordinary.mockResolvedValue({});
  vi.stubGlobal('window', {
    sprintCoder: {
      modelSupplement: { start, cancel, unstarted },
      projects: { assignTask: vi.fn(), unassignTask: vi.fn() },
      contextInput: {
        subscribe: (listener: typeof receive) => {
          receive = listener;
          return unsubscribe;
        },
      },
      tasks: { setDraft, create },
      turns: { start: ordinary },
    },
  });
  const init = useAppStore.getInitialState();
  useAppStore.setState(
    {
      ...init,
      selectedTaskId: taskId,
      tasks: [task],
      // restoreDraft loads only the text until the first local edit.
      draftByTask: { [taskId]: 'original' },
      modelPicker: { ...init.modelPicker, taskId, selection },
    },
    true,
  );
});
afterEach(async () => {
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
it('sends only the ordinary turn without explicit opt-in', async () => {
  await useAppStore.getState().startTurn(taskId, 'original', [], []);
  expect(start).not.toHaveBeenCalled();
  expect(ordinary).toHaveBeenCalledTimes(1);
  expect(ordinary.mock.calls[0]?.[0]).toMatchObject({ text: 'original', taskId });
});
it.each(['missing', 'builtin', 'attachment', 'unavailable', 'cloud'])(
  'never falls through to a regular turn for an ineligible opt-in (%s)',
  async (kind) => {
    if (kind === 'unavailable') Reflect.deleteProperty(window.sprintCoder!, 'modelSupplement');
    if (kind === 'missing' || kind === 'builtin')
      useAppStore.setState((state) => ({
        modelPicker: {
          ...state.modelPicker,
          selection:
            kind === 'missing' ? null : { ...selection, connectionId: 'builtin:codex-cli' },
        },
      }));
    start.mockResolvedValue('blocked');
    const error = await useAppStore
      .getState()
      .startTurn(taskId, 'original', [], kind === 'attachment' ? ['image'] : [], undefined, true);
    expect(error).toBeTruthy();
    expect(start).toHaveBeenCalledTimes(kind === 'cloud' ? 1 : 0);
    expect(ordinary).not.toHaveBeenCalled();
    expect(useAppStore.getState().draftByTask[taskId]).toBe('original');
  },
);
it.each(['completed', 'ordinary', 'blocked', 'failed', 'canceled', 'uncertain'])(
  'does not duplicate a %s attempt',
  async (result) => {
    useAppStore.getState().setDraft(taskId, 'original');
    if (result === 'uncertain') start.mockRejectedValue(new Error('unknown'));
    else start.mockResolvedValue(result === 'completed' ? { completed: 'turn' } : result);
    await send();
    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(1);
    expect(ordinary).toHaveBeenCalledTimes(result === 'ordinary' ? 1 : 0);
    if (result === 'ordinary') {
      expect(ordinary.mock.calls[0]?.[0]).toMatchObject({ text: 'original', taskId });
      expect(JSON.stringify(ordinary.mock.calls).includes('alias-a')).toBe(false);
    } else {
      expect(useAppStore.getState().messagesByTask[taskId] ?? []).toEqual([]);
      expect(setDraft).toHaveBeenCalledTimes(1);
      const input = useAppStore.getState().contextInput;
      if (result === 'completed')
        expect(input).toMatchObject({
          accepted: 'turn',
          result: 'turn',
          sendId: start.mock.calls[0]?.[0].attempt,
        });
      else expect(input).toBeNull();
      const consumed = !['blocked', 'uncertain'].includes(result);
      expect(useAppStore.getState().tasks[0]?.hasConversation).toBe(consumed);
      expect(useAppStore.getState().draftByTask[taskId]).toBe(consumed ? '' : 'original');
    }
  },
);
it.each(['completed', 'failed', 'canceled', 'blocked', 'uncertain'])(
  'clears a restored draft only when consumed (%s)',
  async (result) => {
    expect(useAppStore.getState().draftRevisionByTask[taskId]).toBeUndefined();
    if (result === 'uncertain') start.mockRejectedValue(new Error('unknown'));
    else start.mockResolvedValue(result === 'completed' ? { completed: 'turn' } : result);
    await send();
    const consumed = !['blocked', 'uncertain'].includes(result);
    const state = useAppStore.getState();
    expect(state.draftByTask[taskId]).toBe(consumed ? '' : 'original');
    expect(state.draftRevisionByTask[taskId]).toBe(consumed ? 1 : undefined);
    expect(start).toHaveBeenCalledTimes(1);
    expect(ordinary).not.toHaveBeenCalled();
  },
);
it.each(['edited', 'retyped', 'other task'])(
  'preserves a newer or unrelated draft after a restored draft is consumed (%s)',
  async (change) => {
    const pending = deferred<unknown>();
    start.mockReturnValue(pending.promise);
    const sending = send();
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);
    if (change === 'other task') {
      useAppStore.setState((s) => ({
        selectedTaskId: 'other',
        draftByTask: { ...s.draftByTask, other: 'original' },
      }));
    } else {
      const store = useAppStore.getState();
      store.setDraft(taskId, 'edited');
      if (change === 'retyped') store.setDraft(taskId, 'original');
    }
    pending.resolve('canceled');
    await sending;
    const state = useAppStore.getState();
    if (change === 'other task') {
      expect(state.draftByTask).toEqual({ [taskId]: '', other: 'original' });
      expect(state.draftRevisionByTask.other).toBeUndefined();
    } else {
      expect(state.draftByTask[taskId]).toBe(change === 'edited' ? 'edited' : 'original');
      expect(state.draftRevisionByTask[taskId]).toBe(change === 'edited' ? 1 : 2);
    }
    expect(ordinary).not.toHaveBeenCalled();
  },
);
it.each(['draft', 'task', 'stop'])(
  'only explicit stop cancels after dispatch (%s)',
  async (change) => {
    const pending = deferred<unknown>();
    start.mockReturnValue(pending.promise);
    const sending = send();
    await vi.advanceTimersByTimeAsync(0);
    const attempt = start.mock.calls[0]![0].attempt;
    receive(
      contextInputEventSchema.parse({
        type: 'start',
        taskId,
        turnId: 'turn',
        sequence: 1,
        generation: 1,
        supplementAttempt: attempt,
      }),
    );
    const store = useAppStore.getState();
    if (change === 'stop') {
      store.stopSupplement(taskId, attempt);
      expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId, attempt });
      pending.resolve('canceled');
      expect(await sending).toBe('回答を停止しました。');
    } else {
      if (change === 'task') useAppStore.setState({ selectedTaskId: 'other', contextInput: null });
      const editedTask = change === 'task' ? 'other' : taskId;
      store.setDraft(editedTask, 'edited');
      pending.resolve({ completed: 'turn' });
      expect(await sending).toBeNull();
      expect(cancel).not.toHaveBeenCalled();
      expect(useAppStore.getState().draftByTask[editedTask]).toBe('edited');
      expect(useAppStore.getState().tasks[0]?.hasConversation).toBe(true);
    }
    expect(unsubscribe).toHaveBeenCalledOnce();
    expect(ordinary).not.toHaveBeenCalled();
  },
);
it.each(['draft', 'selection', 'task', 'project'])(
  'invalidates %s A-B-A even before the fallback',
  async (kind) => {
    start.mockImplementation(async () => {
      receive({
        type: 'start',
        taskId,
        turnId: 'stale',
        sequence: 1,
        generation: 1,
        supplementAttempt: crypto.randomUUID(),
      });
      const store = useAppStore.getState();
      if (kind === 'draft') {
        store.setDraft(taskId, 'edited');
        store.setDraft(taskId, 'original');
      }
      if (kind === 'selection') {
        useAppStore.setState({ modelPicker: { ...store.modelPicker, selection: null } });
        useAppStore.setState({ modelPicker: store.modelPicker });
      }
      if (kind === 'task') {
        useAppStore.setState({ selectedTaskId: 'other' });
        useAppStore.setState({ selectedTaskId: taskId });
      }
      if (kind === 'project') {
        store.setProjectSwitching(taskId, true);
        store.setProjectSwitching(taskId, false);
      }
      return 'ordinary';
    });
    await send();
    expect(cancel).toHaveBeenCalledExactlyOnceWith({
      taskId,
      attempt: start.mock.calls[0]?.[0].attempt,
      beforeStartOnly: true,
    });
    expect(ordinary).not.toHaveBeenCalled();
  },
);
it.each([
  { expectedProjectId: null, projectId: 'next' },
  { expectedProjectId: 'previous', projectId: null },
])(
  'reports a rejected project change to $projectId and marks only that task started',
  async ({ expectedProjectId, projectId }) => {
    const current = { ...task, projectId: expectedProjectId };
    const other = { ...task, id: 'other' };
    useAppStore.setState({ tasks: [current, other] });
    unstarted.mockResolvedValue(null);
    const store = useAppStore.getState();
    const result =
      projectId === null
        ? await store.unassignTaskFromProject(taskId, true)
        : await store.assignTaskToProject(taskId, projectId, true);
    expect(result).toBeNull();
    expect(unstarted).toHaveBeenCalledExactlyOnceWith({ taskId, expectedProjectId, projectId });
    expect(useAppStore.getState().tasks).toEqual([{ ...current, hasConversation: true }, other]);
    expect(useAppStore.getState().error).toContain('プロジェクトを変更できません');
    expect(create).not.toHaveBeenCalled();
  },
);
it('creates a new task if Main no longer considers the cached task unstarted', async () => {
  const next = { ...task, id: 'new' };
  const selectTask = vi.fn().mockResolvedValue(undefined);
  useAppStore.setState({ selectTask });
  create.mockResolvedValue(next);
  unstarted.mockResolvedValue(null);
  expect(await useAppStore.getState().createTask()).toEqual(next);
  expect(unstarted).toHaveBeenCalledExactlyOnceWith({ taskId, expectedProjectId: null });
  expect(create).toHaveBeenCalledOnce();
  expect(selectTask).toHaveBeenCalledExactlyOnceWith(next.id);
  expect(useAppStore.getState().error).toBeNull();
});
it('reports a failed unstarted check without creating a task', async () => {
  unstarted.mockRejectedValue(new Error('check failed'));
  expect(await useAppStore.getState().createTask()).toBeNull();
  expect(useAppStore.getState().error).toBe('check failed');
  expect(create).not.toHaveBeenCalled();
});
it.each(['completed', 'failed', 'canceled', 'ordinary', 'reject'] as const)(
  'limits stop to one active attempt and waits for %s',
  async (result) => {
    const pending = deferred<unknown>();
    start.mockReturnValue(pending.promise);
    const sending = send();
    await vi.advanceTimersByTimeAsync(0);
    const store = useAppStore.getState();
    const attempt = start.mock.calls[0]?.[0].attempt;
    expect(store.supplementByTask[taskId]?.attempt).toBe(attempt);
    store.stopSupplement('other', attempt);
    store.stopSupplement(taskId, 'stale');
    expect(cancel).not.toHaveBeenCalled();
    store.stopSupplement(taskId, attempt);
    store.stopSupplement(taskId, attempt);
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId, attempt });
    expect(useAppStore.getState().supplementByTask[taskId]?.stopping).toBe(true);
    expect(useAppStore.getState().sendingByTask[taskId]).toBe(true);
    if (result === 'reject') pending.reject(new Error('failed'));
    else pending.resolve(result === 'completed' ? { completed: 'turn' } : result);
    await sending;
    expect(useAppStore.getState().supplementByTask[taskId]).toBeUndefined();
    expect(useAppStore.getState().sendingByTask[taskId]).toBe(false);
    expect(ordinary).not.toHaveBeenCalled();
    store.stopSupplement(taskId, attempt);
    expect(cancel).toHaveBeenCalledTimes(1);
  },
);
it('cancels while draining the draft without dispatching a request', async () => {
  const pending = deferred<void>();
  setDraft.mockReturnValue(pending.promise);
  const sending = send();
  await vi.advanceTimersByTimeAsync(0);
  const store = useAppStore.getState();
  store.stopSupplement(taskId, store.supplementByTask[taskId]!.attempt);
  pending.resolve();
  await sending;
  expect(cancel).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
  expect(useAppStore.getState().draftByTask[taskId]).toBe('original');
});
it('offers another stop after a failed cancel without starting another turn', async () => {
  const pending = deferred<unknown>();
  start.mockReturnValue(pending.promise);
  cancel.mockRejectedValueOnce(new Error('refused'));
  const sending = send();
  await vi.advanceTimersByTimeAsync(0);
  const store = useAppStore.getState();
  const attempt = store.supplementByTask[taskId]!.attempt;
  store.stopSupplement(taskId, attempt);
  await vi.advanceTimersByTimeAsync(0);
  expect(useAppStore.getState().supplementByTask[taskId]?.stopping).toBe(false);
  store.stopSupplement(taskId, attempt);
  expect(cancel).toHaveBeenCalledTimes(2);
  pending.resolve('canceled');
  await sending;
  expect(ordinary).not.toHaveBeenCalled();
});
