// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composer } from './Composer';
import { useAppStore } from '../../store/appStore';

const initial = useAppStore.getInitialState();
const retiredMessage =
  '内蔵ローカルAI機能は廃止されました。モデルと接続から別のProviderを選択してください。';
let container: HTMLDivElement;
let root: Root;
let start: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState(initial, true);
  useAppStore.setState({
    selectedTaskId: 'task-a',
    draftByTask: { 'task-a': '保持する依頼', 'task-b': '別の依頼' },
    error: '別の操作の古いエラー',
  });
  start = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { tasks: {}, turns: { start } },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.getState().dismissToast();
  useAppStore.setState(initial, true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

async function send() {
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!.click(),
  );
}

it('shows the rejected start reason, preserves the draft, and clears the alert on retry', async () => {
  const raw = '    担当を雇ってください。\n\nこの例文を添削してください。\n';
  useAppStore.setState({ draftByTask: { 'task-a': raw } });
  start
    .mockRejectedValueOnce(new Error(retiredMessage))
    .mockResolvedValueOnce({ turnId: 'turn-retry' });
  await act(async () => root.render(<Composer taskId="task-a" />));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await send();
  expect(start).toHaveBeenCalledOnce();
  expect(start).toHaveBeenNthCalledWith(1, expect.objectContaining({ text: raw }));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(retiredMessage);
  expect(container.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(raw);
  expect(useAppStore.getState().messagesByTask['task-a']).toEqual([]);
  await send();
  expect(start).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenNthCalledWith(2, expect.objectContaining({ text: raw }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('keeps a late failure from another Task from replacing the current request error', async () => {
  let rejectA!: (error: Error) => void;
  let rejectB!: (error: Error) => void;
  start.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectA = reject;
    }),
  );
  start.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectB = reject;
    }),
  );
  await act(async () => root.render(<Composer taskId="task-a" />));
  await send();
  await act(async () => {
    useAppStore.setState({ selectedTaskId: 'task-b' });
    root.render(<Composer taskId="task-b" />);
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await send();
  await act(async () => rejectB(new Error('現在のTaskの送信拒否')));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('現在のTaskの送信拒否');
  await act(async () => rejectA(new Error(retiredMessage)));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('現在のTaskの送信拒否');
  expect(useAppStore.getState().draftByTask['task-a']).toBe('保持する依頼');
});

it('sends official consent only with the dedicated action', async () => {
  const token = '00000000-0000-4000-8000-000000000009';
  useAppStore.setState({
    runtime: {
      ...initial.runtime,
      officialPersistentOffer: { taskId: 'task-a', connectionId: 'openai:primary', token },
    },
    modelPicker: {
      taskId: 'task-a',
      enabled: true,
      selection: {
        connectionId: 'openai:primary',
        requestedProvider: 'openai',
        requestedModel: 'gpt-6.3-astra',
      },
    },
  });
  const runtime = useAppStore.getState().runtime;
  useAppStore.setState({
    persistentToken: token,
    runtime: { ...runtime, persistentOffer: { taskId: 'task-a', token } },
  });
  expect(await useAppStore.getState().startTurn('task-a', 'hello', [], [], token)).toContain(
    '送信しませんでした',
  );
  expect(start).not.toHaveBeenCalled();
  useAppStore.setState({ persistentToken: null, runtime });
  start.mockRejectedValueOnce(new Error('retry')).mockResolvedValueOnce({ turnId: 'turn-2' });
  await act(async () => root.render(<Composer taskId="task-a" />));
  const button = Array.from(container.querySelectorAll('button')).find((b) =>
    b.textContent?.includes('費用に同意'),
  );
  expect(button).toBeDefined();
  expect(container.textContent).toContain('ラウンドごとに履歴を再送');
  await send();
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty('officialPersistentToken');
  await act(async () => button!.click());
  expect(start.mock.calls[1]?.[0]).toMatchObject({ officialPersistentToken: token });
});

it('refreshes the one-turn offer after completion and hides it for another model', async () => {
  const selection = {
    connectionId: 'openai:primary',
    requestedProvider: 'openai',
    requestedModel: 'gpt-6.3-astra',
  };
  const loadRuntime = vi.fn(async () => true);
  useAppStore.setState({
    loadRuntime,
    runtime: {
      ...initial.runtime,
      officialPersistentOffer: {
        taskId: 'task-a',
        connectionId: 'openai:primary',
        token: '00000000-0000-4000-8000-000000000011',
      },
    },
    modelPicker: { taskId: 'task-a', enabled: true, selection },
  });
  await act(async () => root.render(<Composer taskId="task-a" />));
  expect(container.textContent).toContain('今回だけ送信');
  await act(async () =>
    useAppStore.setState({
      turnByTask: {
        'task-a': {
          turnId: 'turn',
          stage: 'executing',
          reachedStageIndex: 2,
          status: 'running',
          startedAt: 1,
          streamingMessageId: null,
          streamingContent: '',
          runtimeStarting: false,
        },
      },
    }),
  );
  expect(container.textContent).not.toContain('今回だけ送信');
  await act(async () => useAppStore.setState({ turnByTask: {} }));
  expect(loadRuntime).toHaveBeenCalledOnce();
  await act(async () =>
    useAppStore.setState({
      modelPicker: {
        taskId: 'task-a',
        enabled: true,
        selection: { ...selection, requestedModel: 'other' },
      },
    }),
  );
  expect(container.textContent).not.toContain('今回だけ送信');
});
