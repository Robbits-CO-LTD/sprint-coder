// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composer } from './Composer';
import { handleTurnEvent, useAppStore } from '../../store/appStore';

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

it.each(['body', 'add-action'] as const)(
  'keeps the expected focus when the start reply arrives before acceptance with focus on %s',
  async (focus) => {
    const taskId = 'task-a';
    const turnId = 'turn-first-reply';
    const messageId = 'accepted-message';
    let resolveStart!: (result: { turnId: string }) => void;
    start.mockReturnValueOnce(
      new Promise<{ turnId: string }>((resolve) => {
        resolveStart = resolve;
      }),
    );
    await act(async () => root.render(<Composer taskId={taskId} />));

    const textarea = container.querySelector('textarea')!;
    const content = textarea.value;
    const addAction = container.querySelector<HTMLButtonElement>(
      'button[aria-label="操作を追加"]',
    )!;
    textarea.focus();
    expect(document.activeElement).toBe(textarea);
    await send();
    expect(start).toHaveBeenCalledOnce();
    expect(textarea.disabled).toBe(true);
    const optimisticId = useAppStore.getState().pendingOptimisticIdByTask[taskId];
    expect(optimisticId).toBeDefined();

    addAction.focus();
    // jsdom does not reproduce the browser's automatic blur when the textarea is disabled.
    if (focus === 'body') addAction.blur();
    expect(textarea.disabled).toBe(true);
    expect(document.activeElement).toBe(focus === 'body' ? document.body : addAction);

    await act(async () => resolveStart({ turnId }));
    const expectedFocus = focus === 'body' ? textarea : addAction;
    expect(textarea.disabled).toBe(false);
    expect(document.activeElement).toBe(expectedFocus);
    expect(useAppStore.getState().pendingOptimisticIdByTask[taskId]).toBe(optimisticId);

    await act(async () =>
      handleTurnEvent(
        taskId,
        {
          type: 'turn.accepted',
          taskId,
          turnId,
          seq: 1,
          userMessage: {
            id: messageId,
            taskId,
            turnId,
            author: 'user',
            content,
            attachments: [],
            createdAt: '2026-12-16T00:00:00.000Z',
          },
        },
        useAppStore.setState,
      ),
    );
    expect(textarea.disabled).toBe(false);
    expect(document.activeElement).toBe(expectedFocus);
    expect(useAppStore.getState().pendingOptimisticIdByTask[taskId]).toBeUndefined();
    expect(useAppStore.getState().messagesByTask[taskId]?.map(({ id }) => id)).toEqual([messageId]);
  },
);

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

const token = '00000000-0000-4000-8000-000000000009';

function selectOfficial(taskId = 'task-a', connectionId = 'openai:primary', offerToken = token) {
  useAppStore.setState({
    runtime: {
      ...initial.runtime,
      officialPersistentOffer: {
        taskId,
        connectionId,
        token: offerToken,
        expiresAtMs: Date.now() + 300000,
      },
    },
    modelPicker: {
      taskId,
      enabled: true,
      selection: {
        connectionId,
        requestedProvider: 'openai',
        requestedModel: 'gpt-6.3-astra',
      },
    },
  });
}

const summary = () => container.querySelector('details summary') as HTMLElement;
const consent = () => container.querySelector('details input[type=checkbox]') as HTMLInputElement;
const paid = () => container.querySelector('details button') as HTMLButtonElement;
async function openOffer() {
  if (!container.querySelector('details')?.open) await act(async () => summary().click());
  expect(paid().disabled).toBe(true);
  expect(consent().checked).toBe(false);
}
async function confirmOffer() {
  await openOffer();
  await act(async () => consent().click());
  expect(paid().disabled).toBe(false);
}

it('sends official consent only with the dedicated action', async () => {
  selectOfficial();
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
  const replacement = '00000000-0000-4000-8000-000000000010';
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const getRuntime = vi.fn(async () => {
    await pending;
    return {
      ...runtime,
      modelFallbackNotice: null,
      officialPersistentOffer: { ...runtime.officialPersistentOffer!, token: replacement },
    };
  });
  Object.assign(window.sprintCoder!, { settings: { getRuntime } });
  start.mockRejectedValueOnce(new Error('retry')).mockResolvedValueOnce({ turnId: 'turn-2' });
  await act(async () => root.render(<Composer taskId="task-a" />));
  await openOffer();
  // At 140% zoom the second click on the disclosure can land on its newly visible label.
  await act(async () => {
    consent().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }));
  });
  expect(consent().checked).toBe(false);
  expect(paid().disabled).toBe(true);
  await act(async () => {
    paid().click();
    paid().click();
  });
  expect(start).not.toHaveBeenCalled();
  await confirmOffer();
  expect(container.textContent).toContain('ラウンドごとに履歴を再送');
  await send();
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty('officialPersistentToken');
  expect(getRuntime).toHaveBeenCalledExactlyOnceWith('task-a');
  expect(summary()).toBeNull();
  expect(start).toHaveBeenCalledOnce();
  await act(async () => release());
  await openOffer();
  await act(async () => paid().click());
  expect(start).toHaveBeenCalledOnce();
  await confirmOffer();
  await act(async () => {
    paid().click();
    paid().click();
  });
  expect(start).toHaveBeenCalledTimes(2);
  expect(start.mock.calls[1]?.[0]).toMatchObject({ officialPersistentToken: replacement });
  expect(consent().checked).toBe(false);
});

it('clears consent on close, text, offer, connection and task changes', async () => {
  selectOfficial();
  await act(async () => root.render(<Composer taskId="task-a" />));
  await confirmOffer();
  await act(async () => summary().click());
  await confirmOffer();
  await act(async () => useAppStore.setState({ draftByTask: { 'task-a': '変更後' } }));
  await confirmOffer();
  const next = '00000000-0000-4000-8000-000000000012';
  await act(async () => selectOfficial('task-a', 'openai:primary', next));
  await confirmOffer();
  await act(async () => selectOfficial('task-a', 'openai:second', next));
  await confirmOffer();
  await act(async () => {
    useAppStore.setState({ selectedTaskId: 'task-b', draftByTask: { 'task-b': '変更後' } });
    selectOfficial('task-b', 'openai:second', next);
    root.render(<Composer taskId="task-b" />);
  });
  await openOffer();
  expect(start).not.toHaveBeenCalled();
});

it('Enter in the draft never uses the checked offer', async () => {
  selectOfficial();
  start.mockRejectedValueOnce(new Error('retry'));
  await act(async () => root.render(<Composer taskId="task-a" />));
  await confirmOffer();
  await act(async () => {
    container
      .querySelector('textarea')!
      .dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
  });
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]?.[0]).not.toHaveProperty('officialPersistentToken');
  expect(summary()).toBeNull();
});

it('does not replace a newer offer when an ordinary start fails late', async () => {
  selectOfficial();
  const loadRuntime = vi.fn(async () => true);
  useAppStore.setState({ loadRuntime });
  let reject!: (reason: Error) => void;
  start.mockReturnValueOnce(
    new Promise((_resolve, fail) => {
      reject = fail;
    }),
  );
  await act(async () => root.render(<Composer taskId="task-a" />));
  await send();
  const fresh = '00000000-0000-4000-8000-000000000011';
  await act(async () => selectOfficial('task-a', 'openai:primary', fresh));
  await act(async () => reject(new Error('offline')));
  expect(loadRuntime).not.toHaveBeenCalled();
  expect(useAppStore.getState().runtime.officialPersistentOffer?.token).toBe(fresh);
  await openOffer();
  expect(start).toHaveBeenCalledOnce();
});

it('preserves a CLI Astra selection when the model catalog arrives late', async () => {
  const loadRuntime = vi.fn(async () => true);
  useAppStore.setState({ loadRuntime, persistentToken: token });
  Object.assign(window.sprintCoder!, {
    models: {
      query: async () => ({
        multiProviderModelPickerV2: true,
        selection: {
          requestedProvider: 'openai',
          requestedModel: 'gpt-6.3-astra',
          connectionId: 'builtin:codex-cli',
        },
      }),
    },
  });
  await useAppStore.getState().loadModelPicker('task-a');
  expect(loadRuntime).not.toHaveBeenCalled();
  expect(useAppStore.getState().persistentToken).toBe(token);
});
it('reads settings again after a late official catalog supplies the selection', async () => {
  const getRuntime = vi
    .fn()
    .mockResolvedValueOnce({ ...initial.runtime, modelFallbackNotice: null })
    .mockResolvedValueOnce({
      ...initial.runtime,
      modelFallbackNotice: null,
      officialPersistentOffer: {
        taskId: 'task-a',
        connectionId: 'openai:primary',
        token,
        expiresAtMs: Date.now() + 300000,
      },
    });
  Object.assign(window.sprintCoder!, {
    settings: { getRuntime },
    models: {
      query: async () => ({
        multiProviderModelPickerV2: true,
        selection: {
          requestedProvider: 'openai',
          requestedModel: 'gpt-6.3-astra',
          connectionId: 'openai:primary',
        },
      }),
    },
  });
  await useAppStore.getState().loadRuntime();
  await useAppStore.getState().loadModelPicker('task-a');
  expect(useAppStore.getState().runtime.officialPersistentOffer?.token).toBe(token);
  expect(start).not.toHaveBeenCalled();
});
it('expires even while checked and only refreshes on explicit request', async () => {
  vi.useFakeTimers();
  try {
    selectOfficial();
    const loadRuntime = vi.fn(async () => {
      selectOfficial('task-a', 'openai:primary', '00000000-0000-4000-8000-000000000013');
      return true;
    });
    useAppStore.setState({ loadRuntime });
    await act(async () => root.render(<Composer taskId="task-a" />));
    await confirmOffer();
    await act(async () => vi.advanceTimersByTimeAsync(300001));
    expect(paid().disabled).toBe(true);
    expect(consent().checked).toBe(false);
    expect(loadRuntime).not.toHaveBeenCalled();
    expect(await useAppStore.getState().startTurn('task-a', 'hello', [], [], token)).toContain(
      '送信しませんでした',
    );
    await act(async () =>
      container.querySelector<HTMLButtonElement>('.official-offer-refresh')!.click(),
    );
    expect(loadRuntime).toHaveBeenCalledOnce();
    await openOffer();
    expect(start).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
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
        expiresAtMs: Date.now() + 300000,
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
  await act(async () => {
    useAppStore.setState({ runtime: initial.runtime });
    root.render(<Composer key="return" taskId="task-a" />);
  });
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
