// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore, type RuntimeState } from './appStore';

const initial = useAppStore.getInitialState();

function runtimeState(overrides: Partial<RuntimeState> = {}): RuntimeState {
  return { ...initial.runtime, kind: 'claude', model: 'm1', ...overrides };
}

function deferred<T = void>() {
  let reject!: (reason: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

describe('runtime selection rollback across Task switches', () => {
  beforeEach(() => {
    useAppStore.setState(initial, true);
  });
  afterEach(() => {
    Reflect.deleteProperty(window, 'sprintCoder');
  });

  function install(settings: Record<string, unknown>) {
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      writable: true,
      value: { settings },
    });
  }

  it('setRuntime does not overwrite the runtime of a Task opened while the switch was failing', async () => {
    const pending = deferred();
    install({ setRuntime: vi.fn(() => pending.promise) });
    useAppStore.setState({ selectedTaskId: 'task-a', runtime: runtimeState({ kind: 'mock' }) });
    const switching = useAppStore.getState().setRuntime('claude');

    const taskBRuntime = runtimeState({ kind: 'codex', model: 'b-model' });
    useAppStore.setState({ selectedTaskId: 'task-b', runtime: taskBRuntime, error: null });
    pending.reject(new Error('boom'));
    await switching;

    expect(useAppStore.getState().runtime).toBe(taskBRuntime);
    expect(useAppStore.getState().error).toBeNull();
  });

  it('setModel does not overwrite the runtime of a Task opened while the change was failing', async () => {
    const pending = deferred();
    install({ setModel: vi.fn(() => pending.promise) });
    useAppStore.setState({
      selectedTaskId: 'task-a',
      runtime: runtimeState({
        model: 'm1',
        models: [
          { id: 'm1', displayName: 'm1', description: '' },
          { id: 'm2', displayName: 'm2', description: '' },
        ],
      }),
    });
    const changing = useAppStore.getState().setModel('m2');

    const taskBRuntime = runtimeState({ kind: 'codex', model: 'b-model' });
    useAppStore.setState({ selectedTaskId: 'task-b', runtime: taskBRuntime });
    pending.reject(new Error('boom'));
    await changing;

    expect(useAppStore.getState().runtime).toBe(taskBRuntime);
  });

  it('setEffort does not overwrite the runtime of a Task opened while the change was failing', async () => {
    const pending = deferred();
    install({ setEffort: vi.fn(() => pending.promise) });
    useAppStore.setState({
      selectedTaskId: 'task-a',
      runtime: runtimeState({ effort: 'low' }),
    });
    const changing = useAppStore.getState().setEffort('high');

    const taskBRuntime = runtimeState({ kind: 'codex', model: 'b-model' });
    useAppStore.setState({ selectedTaskId: 'task-b', runtime: taskBRuntime });
    pending.reject(new Error('boom'));
    await changing;

    expect(useAppStore.getState().runtime).toBe(taskBRuntime);
  });

  it('rolls back only the model when a Turn completed while the change was failing', async () => {
    const pending = deferred();
    const setModel = vi.fn(() => pending.promise);
    install({ setModel });
    useAppStore.setState({
      selectedTaskId: 'task-a',
      runtime: runtimeState({
        model: 'm1',
        models: [
          { id: 'm1', displayName: 'm1', description: '' },
          { id: 'm2', displayName: 'm2', description: '' },
        ],
      }),
    });
    const changing = useAppStore.getState().setModel('m2');

    // What the turn.completed projection does with a resolved model.
    useAppStore.setState((state) => ({
      runtime: { ...state.runtime, resolvedModel: 'm1-resolved' },
    }));
    pending.reject(new Error('rejected'));
    await changing;

    expect(useAppStore.getState().runtime).toMatchObject({
      model: 'm1',
      resolvedModel: 'm1-resolved',
    });
    expect(useAppStore.getState().error).toContain('rejected');

    // The same model can be chosen again.
    void useAppStore.getState().setModel('m2');
    expect(setModel).toHaveBeenCalledTimes(2);
  });

  it('a superseded change does not roll back the later one', async () => {
    const first = deferred();
    const second = deferred();
    const third = deferred();
    const calls = [first, second, third];
    install({ setEffort: vi.fn(() => calls.shift()!.promise) });
    useAppStore.setState({ selectedTaskId: 'task-a', runtime: runtimeState({ effort: 'low' }) });
    const changing = useAppStore.getState().setEffort('high');
    void useAppStore.getState().setEffort('medium');
    void useAppStore.getState().setEffort('high');
    first.reject(new Error('rejected'));
    await changing;

    expect(useAppStore.getState().runtime.effort).toBe('high');
  });

  it('still rolls back and reports the error when the Task did not change', async () => {
    install({ setModel: vi.fn(async () => Promise.reject(new Error('rejected'))) });
    const before = runtimeState({
      model: 'm1',
      models: [
        { id: 'm1', displayName: 'm1', description: '' },
        { id: 'm2', displayName: 'm2', description: '' },
      ],
    });
    useAppStore.setState({ selectedTaskId: 'task-a', runtime: before });
    await useAppStore.getState().setModel('m2');

    expect(useAppStore.getState().runtime).toBe(before);
    expect(useAppStore.getState().error).toContain('rejected');
  });
});

describe('one-shot persistent selection', () => {
  afterEach(() => {
    useAppStore.setState(initial, true);
    Reflect.deleteProperty(window, 'sprintCoder');
  });
  it.each([true, false])(
    'refreshes the offer after image reprobe (rejected send: %s)',
    async (rejected) => {
      const taskId = 'task-a';
      const runtime = (token: string) =>
        runtimeState({
          kind: 'codex',
          model: 'gpt-6.3-astra',
          codexReadiness: 'ready',
          persistentOffer: { taskId, token },
        });
      const image = (selectionIdentity: string) => ({
        status: 'supported' as const,
        reason: null,
        selectionIdentity,
      });
      const refreshed = deferred<ReturnType<typeof image>>();
      const start = vi.fn().mockResolvedValue({});
      if (rejected) start.mockRejectedValueOnce(new Error('stale'));
      const getRuntime = vi.fn(async () => ({ ...runtime('new'), modelFallbackNotice: null }));
      Object.defineProperty(window, 'sprintCoder', {
        configurable: true,
        value: {
          tasks: {},
          settings: { getRuntime },
          turns: { start },
          attachments: { capability: () => refreshed.promise, listDraft: async () => [] },
        },
      });
      useAppStore.setState(
        {
          ...initial,
          selectedTaskId: taskId,
          runtime: runtime('old'),
          attachmentCapabilityByTask: { [taskId]: image('previous') },
        },
        true,
      );
      const state = useAppStore.getState;
      state().setPersistent(true);
      const pending = rejected
        ? state().startTurn(taskId, 'image', [], ['one'])
        : state().refreshDraftAttachments(taskId);
      await Promise.resolve();
      await Promise.resolve();
      expect(getRuntime).not.toHaveBeenCalled();
      refreshed.resolve(image('current'));
      await pending;
      expect(state().persistentToken).toBeNull();
      expect(start).toHaveBeenCalledTimes(rejected ? 1 : 0);
      state().setPersistent(true);
      expect(state().persistentToken).toBe('new');
      await state().startTurn(taskId, 'image', [], ['one']);
      expect(start.mock.lastCall?.[0]).toMatchObject({
        attachmentIds: ['one'],
        attachmentSelectionIdentity: 'current',
        persistentToken: 'new',
      });
      expect(state().persistentToken).toBeNull();
    },
  );
  it('requires re-selection after rejection and never writes a fixed preference', async () => {
    const taskId = 'task-a';
    const snapshot = (token: string) =>
      runtimeState({
        kind: 'codex',
        codexReadiness: 'ready',
        model: 'gpt-6.3-astra',
        persistentOffer: { taskId, token },
        codexEffort: 'high',
        models: [
          {
            id: 'gpt-6.3-astra',
            displayName: 'Astra',
            description: 'test',
            efforts: [{ id: 'persistent', description: 'long' }],
          },
        ],
      });
    const start = vi.fn().mockRejectedValue(new Error('rejected'));
    const setCodexEffort = vi.fn();
    Object.defineProperty(window, 'sprintCoder', {
      configurable: true,
      value: {
        tasks: {},
        settings: {
          getRuntime: async () => ({ ...snapshot('new'), modelFallbackNotice: null }),
          setCodexEffort,
        },
        turns: { start },
      },
    });
    useAppStore.setState({ ...initial, selectedTaskId: taskId, runtime: snapshot('first') }, true);
    const state = useAppStore.getState;
    expect(state().persistentToken).toBeNull();
    state().setPersistent(true);
    await state().startTurn(taskId, 'text', []);
    expect(start.mock.calls[0]?.[0]).toMatchObject({ persistentToken: 'first' });
    expect(state().persistentToken).toBeNull();
    expect(state().runtime.codexEffort).toBe('high');
    await state().startTurn(taskId, 'normal', []);
    expect(start.mock.calls[1]?.[0]).not.toHaveProperty('persistentToken');
    state().setPersistent(true);
    expect(state().persistentToken).toBe('new');
    await state().loadRuntime();
    expect(state().persistentToken).toBeNull();
    expect(setCodexEffort).not.toHaveBeenCalled();
  });
});
