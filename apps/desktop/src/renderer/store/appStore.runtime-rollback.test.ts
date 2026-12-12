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
