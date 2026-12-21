import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LOCAL_PROVIDER_TEST_SELECTION as selection } from '../../main/provider-connection-test-fixture';
import { projectSidebarProjection } from '../lib/project-sidebar';
import { useAppStore } from './appStore';

const taskId = 'task';
const emptyTask = {
  id: taskId,
  projectId: null,
  title: '新しいタスク',
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: false,
  hasConversation: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const start = vi.fn(),
  cancel = vi.fn(),
  history = vi.fn(),
  ordinary = vi.fn(),
  supplement = vi.fn(),
  getDraft = vi.fn(),
  setDraft = vi.fn();
const initial = useAppStore.getInitialState();
const send = () => useAppStore.getState().startTurn(taskId, '質問', [], [], undefined, false, true);
beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  setDraft.mockResolvedValue(undefined);
  cancel.mockResolvedValue(undefined);
  vi.stubGlobal('window', {
    sprintCoder: {
      tasks: { setDraft, getDraft, messages: async () => [] },
      turns: { start: ordinary, subscribe: () => () => undefined },
      modelSupplement: { start: supplement },
      webSearch: { start, cancel, history },
    },
  });
  useAppStore.setState(
    {
      ...initial,
      selectedTaskId: taskId,
      modelPicker: { ...initial.modelPicker, taskId, selection },
      draftByTask: { task: '質問' },
    },
    true,
  );
});
afterEach(async () => {
  await vi.runOnlyPendingTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  useAppStore.setState(initial, true);
});
it.each([
  'blocked',
  'failed',
  'canceled',
  'search_only',
  'budget_exceeded',
  'completed',
  'rejected',
])('finishes %s without an ordinary message', async (result) => {
  if (result === 'rejected') start.mockRejectedValue(new Error());
  else start.mockResolvedValue(result === 'completed' ? { completed: 'turn' } : result);
  const error = await send();
  await vi.advanceTimersByTimeAsync(500);
  expect(start).toHaveBeenCalledExactlyOnceWith({
    taskId,
    text: '質問',
    connectionId: selection.connectionId,
    modelId: selection.requestedModel,
    generation: expect.any(Number),
    attempt: expect.any(String),
  });
  const state = useAppStore.getState();
  expect(state.webSearchByTask.task).toBeUndefined();
  expect(state.sendingByTask.task).toBe(false);
  expect(state.messagesByTask.task).toBeUndefined();
  expect(state.contextInput).toBeNull();
  expect(Boolean(error)).toBe(['blocked', 'rejected'].includes(result));
  expect(state.draftByTask.task).toBe(['completed', 'search_only'].includes(result) ? '' : '質問');
  expect(setDraft).toHaveBeenCalledExactlyOnceWith(taskId, '質問');
  expect(ordinary).not.toHaveBeenCalled();
});
it.each([false, true])(
  'restores the right draft immediately after completion, edited=%s',
  async (edited) => {
    let saved = '';
    setDraft.mockImplementation(async (_id: string, text: string) => {
      saved = text;
    });
    getDraft.mockImplementation(async () => saved);
    start.mockImplementation(async () => {
      if (edited) useAppStore.getState().setDraft(taskId, '次の質問');
      // Main commits the matching draft and history together before start resolves.
      if (saved === '質問') saved = '';
      return { completed: 'turn' };
    });
    expect(await send()).toBeNull();
    const expected = edited ? '次の質問' : '';
    expect(useAppStore.getState().draftByTask.task).toBe(expected);
    expect(vi.getTimerCount()).toBe(0);
    useAppStore.setState(initial, true);
    await useAppStore.getState().selectTask(taskId);
    expect(getDraft).toHaveBeenCalledWith(taskId);
    expect(useAppStore.getState().draftByTask.task).toBe(expected);
  },
);
it('keeps a first search in the sidebar so it can be stopped after switching tasks', async () => {
  useAppStore.setState({ tasks: [emptyTask, { ...emptyTask, id: 'other' }] });
  let finish!: (result: string) => void;
  start.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const pending = send();
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenCalledOnce();
  const state = useAppStore.getState();
  const attempt = state.webSearchByTask.task!.attempt;
  expect(state.tasks[0]?.hasConversation).toBe(true);
  expect(state.tasks[1]?.hasConversation).toBe(false);
  await state.selectTask('other');
  const { tasks, selectedTaskId } = useAppStore.getState();
  expect(selectedTaskId).toBe('other');
  expect(projectSidebarProjection([], tasks, '', selectedTaskId).unassignedTasks).toContainEqual(
    expect.objectContaining({ id: taskId }),
  );
  await state.selectTask(taskId);
  expect(useAppStore.getState().selectedTaskId).toBe(taskId);
  useAppStore.getState().stopWebSearch(taskId, attempt);
  expect(cancel).toHaveBeenLastCalledWith({ taskId, attempt });
  finish('canceled');
  await pending;
  expect(useAppStore.getState().tasks[0]?.hasConversation).toBe(true);
});

it.each([true, false])('reconciles a blocked first search with saved history=%s', async (saved) => {
  useAppStore.setState({ tasks: [emptyTask] });
  start.mockResolvedValue('blocked');
  history.mockResolvedValue(saved ? [{ reasonCode: 'declined' }] : []);
  expect(await send()).toBeTruthy();
  expect(useAppStore.getState().tasks[0]?.hasConversation).toBe(saved);
});

it('keeps the active attempt until start resolves and permits a stop retry', async () => {
  let finish!: (result: string) => void;
  start.mockReturnValue(
    new Promise<string>((resolve) => {
      finish = resolve;
    }),
  );
  const pending = send();
  await vi.advanceTimersByTimeAsync(0);
  const { stopWebSearch, webSearchByTask, startTurn } = useAppStore.getState();
  const attempt = webSearchByTask.task!.attempt;
  await startTurn(taskId, '質問', [], [], undefined, true);
  await startTurn(taskId, '質問');
  expect(supplement).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
  cancel.mockRejectedValueOnce(new Error());
  stopWebSearch(taskId, 'stale');
  stopWebSearch(taskId, attempt);
  stopWebSearch(taskId, attempt);
  await vi.advanceTimersByTimeAsync(0);
  expect(cancel).toHaveBeenCalledExactlyOnceWith({ taskId, attempt });
  expect(useAppStore.getState().error).toContain('停止を確認できません');
  expect(useAppStore.getState().webSearchByTask.task?.stopping).toBe(false);
  stopWebSearch(taskId, attempt);
  expect(cancel).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().webSearchByTask.task?.stopping).toBe(true);
  useAppStore.getState().setDraft(taskId, '次の質問');
  finish('canceled');
  await pending;
  expect(useAppStore.getState().draftByTask.task).toBe('次の質問');
  expect(useAppStore.getState().webSearchByTask.task).toBeUndefined();
});
it('refuses concurrent supplement and search in either selection order', async () => {
  await useAppStore.getState().startTurn(taskId, '質問', [], [], undefined, true, true);
  useAppStore.setState({
    supplementByTask: { task: { attempt: 'supplement', requested: true, stopping: false } },
  });
  await send();
  expect(start).not.toHaveBeenCalled();
  expect(supplement).not.toHaveBeenCalled();
  expect(ordinary).not.toHaveBeenCalled();
});
it.each(['stop', 'selection'])(
  'does not start after %s during draft persistence',
  async (change) => {
    useAppStore.setState({ tasks: [emptyTask] });
    let finish!: () => void;
    setDraft.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = send();
    const state = useAppStore.getState();
    if (change === 'stop') state.stopWebSearch(taskId, state.webSearchByTask.task!.attempt);
    else useAppStore.setState({ modelPicker: { ...state.modelPicker, selection: null } });
    finish();
    expect(await pending).toBeTruthy();
    expect(start).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(useAppStore.getState().tasks[0]?.hasConversation).toBe(false);
    expect(useAppStore.getState().draftByTask.task).toBe('質問');
  },
);
