// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskSummary } from '@sprint-coder/contracts';
import { createImageDropCapture } from '../../../preload/image-drop';
import { Composer } from './Composer';
import { attachmentDraftIsUnresolved, handleTurnEvent, useAppStore } from '../../store/appStore';
import type { ImageAttachmentMetadata } from '../../types/sprint-coder';

const taskId = 'attachment-pending';
const task: TaskSummary = {
  id: taskId,
  title: 'Attachment test',
  projectId: null,
  pinned: false,
  archived: false,
  goal: null,
  goalState: null,
  workspacePath: null,
  localOnly: false,
  createdAt: '2026-10-27T00:00:00.000Z',
  updatedAt: '2026-10-27T00:00:00.000Z',
};
const image: ImageAttachmentMetadata = {
  id: 'image-one',
  fileName: 'one.png',
  mimeType: 'image/png',
  byteLength: 100,
  createdAt: '2026-10-27T00:00:00.000Z',
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
let container: HTMLDivElement;
let root: Root;
let paste: ReturnType<typeof deferred<ImageAttachmentMetadata | null>>;
let listDraft: ReturnType<typeof vi.fn>;
let start: ReturnType<typeof vi.fn>;
let goalsStart: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  paste = deferred();
  listDraft = vi.fn().mockResolvedValue([image]);
  start = vi.fn().mockResolvedValue({ turnId: 'accepted' });
  goalsStart = vi.fn();
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      tasks: {},
      goals: { start: goalsStart },
      turns: { start, cancel: vi.fn().mockResolvedValue(undefined) },
      attachments: {
        paste: vi.fn().mockReturnValue(paste.promise),
        subscribeDrop: vi.fn(),
        listDraft,
        capability: vi.fn().mockResolvedValue({
          status: 'supported',
          reason: null,
          selectionIdentity: 'selection-one',
        }),
      },
    },
  });
  useAppStore.setState(
    {
      ...useAppStore.getInitialState(),
      tasks: [task],
      selectedTaskId: taskId,
      desktopControlDropActivity: { active: false, generation: 0 },
      draftByTask: { [taskId]: 'describe image' },
      attachmentCapabilityByTask: {
        [taskId]: { status: 'supported', reason: null, selectionIdentity: 'selection-one' },
      },
    },
    true,
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<Composer taskId={taskId} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.getState().dismissToast();
  useAppStore.setState(useAppStore.getInitialState(), true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});
const send = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="composer-send-button"]')!;
const editor = () => container.querySelector<HTMLDivElement>('.composer-editor')!;

function dragEvent(
  type: string,
  target: Element,
  options: {
    files?: boolean;
    emptyFiles?: boolean;
    relatedTarget?: Element;
  } = {},
): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, {
    dataTransfer: {
      types: options.files ? ['Files'] : ['text/plain'],
      files: options.files && !options.emptyFiles ? [new File([], 'example.png')] : [],
      items: [],
      dropEffect: 'none',
    },
    relatedTarget: options.relatedTarget ?? null,
  });
  target.dispatchEvent(event);
  return event;
}

function capturedFileDrag(
  capture: ReturnType<typeof createImageDropCapture>,
  type: 'dragenter' | 'dragover' | 'drop',
  target: HTMLElement,
) {
  const event = dragEvent(type, target, { files: true });
  // JSDOM cannot mark a dispatched event as trusted. Feed the same target and cancellation to
  // the isolated consumer after React, matching the document-bubble ordering in Preload.
  capture[type]({
    target,
    isTrusted: true,
    defaultPrevented: event.defaultPrevented,
    dataTransfer: {
      types: ['Files'],
      items: [],
      files: { length: 1, item: () => new File([], 'example.png') },
    },
  } as unknown as DragEvent);
}

it('highlights file drags in the editor, preserves text drops and lets a file drop bubble', async () => {
  const highlighted = () => editor().hasAttribute('data-image-drop-highlighted');
  expect(editor().dataset.imageDropTask).toBe(taskId);
  expect(editor().dataset.imageDropSelection).toBe('selection-one');
  const textarea = editor().querySelector('textarea')!;
  await act(async () => {
    expect(dragEvent('dragover', textarea).defaultPrevented).toBe(false);
    expect(dragEvent('drop', textarea).defaultPrevented).toBe(false);
  });
  expect(highlighted()).toBe(false);
  await act(async () => dragEvent('dragenter', textarea, { files: true }));
  expect(highlighted()).toBe(true);
  await act(async () => dragEvent('dragleave', textarea, { relatedTarget: editor() }));
  expect(highlighted()).toBe(true);
  await act(async () => dragEvent('dragleave', textarea, { relatedTarget: container }));
  expect(highlighted()).toBe(false);
  await act(async () => dragEvent('dragenter', editor(), { files: true }));
  expect(highlighted()).toBe(true);
  const observed = vi.fn();
  document.addEventListener('drop', observed, { once: true });
  await act(async () => {
    expect(dragEvent('drop', textarea, { files: true }).defaultPrevented).toBe(true);
  });
  expect(observed).toHaveBeenCalledOnce();
  expect(highlighted()).toBe(false);
  expect(start).not.toHaveBeenCalled();
});

it('explains when a file drag ends without a readable file', async () => {
  await act(async () => dragEvent('dragenter', editor(), { files: true }));
  await act(async () => dragEvent('drop', editor(), { files: true, emptyFiles: true }));
  expect(container.textContent).toContain('端末に保存した画像を選び直してください');
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);
  expect(start).not.toHaveBeenCalled();
});

it('clears a highlight if the same Composer is moved to another portal host', async () => {
  const nextHost = document.createElement('div');
  document.body.append(nextHost);
  const original = editor();
  await act(async () => dragEvent('dragenter', original, { files: true }));
  expect(original.hasAttribute('data-image-drop-highlighted')).toBe(true);
  await act(async () => nextHost.append(container));
  expect(editor()).toBe(original);
  expect(original.hasAttribute('data-image-drop-highlighted')).toBe(false);
  document.body.append(container);
  nextHost.remove();
});

it('requires a fresh drag when a replacement Task editor receives an old gesture directly', async () => {
  const importDrop = vi
    .fn()
    .mockResolvedValue({ taskId: 'replacement-task', added: 1, rejected: [] });
  const capture = createImageDropCapture(document, {
    pathForFile: (file) => file.name,
    newOperationId: () => 'drop-test',
    importDrop,
  });
  capture.updateActivity({ active: false, generation: 0 });
  const drag = (type: 'dragenter' | 'drop', target: HTMLElement) =>
    capturedFileDrag(capture, type, target);
  const canHighlight = (target: Element) =>
    target.matches('[data-image-drop-highlighted]:not([data-image-drop-rearm-required])');
  const original = editor();
  await act(async () => drag('dragenter', original));
  expect(canHighlight(original)).toBe(true);

  const replacement = { ...task, id: 'replacement-task' };
  await act(async () => {
    useAppStore.setState((state) => ({
      tasks: [task, replacement],
      selectedTaskId: replacement.id,
      attachmentCapabilityByTask: {
        ...state.attachmentCapabilityByTask,
        [replacement.id]: { status: 'supported', reason: null, selectionIdentity: 'selection-two' },
      },
    }));
    root.render(<Composer key={replacement.id} taskId={replacement.id} />);
  });
  expect(original.isConnected).toBe(false);
  await act(async () => drag('dragenter', editor()));
  const replacementHighlighted = canHighlight(editor());
  await act(async () => drag('drop', editor()));
  expect(importDrop).not.toHaveBeenCalled();
  expect(replacementHighlighted).toBe(false);
  expect(container.textContent).toContain('もう一度ドラッグしてください');

  await act(async () => drag('dragenter', editor()));
  expect(canHighlight(editor())).toBe(true);
  await act(async () => drag('drop', editor()));
  expect(importDrop).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskId: replacement.id }),
    'drop-test',
  );
});

it.each([false, true])(
  'requires a drag started during sending to restart (nested enter: %s)',
  async (nestedEnter) => {
    const importDrop = vi.fn().mockResolvedValue({ taskId, added: 1, rejected: [] });
    const pathForFile = vi.fn((file: File) => file.name);
    const capture = createImageDropCapture(document, {
      pathForFile,
      newOperationId: () => 'drop-test',
      importDrop,
    });
    capture.updateActivity({ active: false, generation: 0 });

    await act(async () => useAppStore.setState({ sendingByTask: { [taskId]: true } }));
    const target = editor();
    expect(target.dataset.imageDropSelection).toBeUndefined();
    await act(async () => capturedFileDrag(capture, 'dragenter', target));
    await act(async () => useAppStore.setState({ sendingByTask: { [taskId]: false } }));
    expect(editor()).toBe(target);
    expect(target.dataset.imageDropSelection).toBe('selection-one');

    await act(async () => capturedFileDrag(capture, 'dragover', target));
    if (nestedEnter)
      await act(async () =>
        capturedFileDrag(capture, 'dragenter', target.querySelector('textarea')!),
      );
    expect(
      target.matches('[data-image-drop-highlighted]:not([data-image-drop-rearm-required])'),
    ).toBe(false);
    await act(async () => capturedFileDrag(capture, 'drop', target));
    expect(importDrop).not.toHaveBeenCalled();
    expect(pathForFile).not.toHaveBeenCalled();
    expect(container.querySelector('.composer-attachment-error')?.textContent ?? '').toContain(
      'もう一度ドラッグしてください',
    );

    await act(async () => {
      capturedFileDrag(capture, 'dragenter', target);
      capturedFileDrag(capture, 'drop', target);
    });
    expect(importDrop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ taskId, selectionIdentity: 'selection-one' }),
      'drop-test',
    );
  },
);

it('clears the highlight when the guard turns on and shows a reason for rejected file drops', async () => {
  await act(async () => dragEvent('dragenter', editor(), { files: true }));
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(true);
  await act(async () =>
    useAppStore.setState({ desktopControlDropActivity: { active: true, generation: 1 } }),
  );
  expect(editor().dataset.imageDropSelection).toBeUndefined();
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);
  await act(async () =>
    useAppStore.setState({ desktopControlDropActivity: { active: false, generation: 1 } }),
  );
  expect(editor().dataset.imageDropSelection).toBe('selection-one');
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);

  await act(async () => {
    dragEvent('dragover', editor(), { files: true });
    dragEvent('dragenter', editor().querySelector('textarea')!, { files: true });
  });
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);
  await act(async () => dragEvent('dragleave', editor(), { relatedTarget: container }));
  await act(async () => dragEvent('dragenter', editor(), { files: true }));
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(true);
  await act(async () => {
    useAppStore.setState({ desktopControlDropActivity: { active: true, generation: 2 } });
    useAppStore.setState({ desktopControlDropActivity: { active: false, generation: 2 } });
  });
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);

  await act(async () => {
    dragEvent('dragenter', editor(), { files: true });
    useAppStore.setState({
      attachmentCapabilityByTask: {
        [taskId]: {
          status: 'unsupported',
          reason: 'このモデルは画像入力に対応していません',
          selectionIdentity: null,
        },
      },
    });
  });
  expect(editor().dataset.imageDropSelection).toBeUndefined();
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);
  await act(async () => dragEvent('drop', editor(), { files: true }));
  expect(container.querySelector('.composer-attachment-error')?.textContent).toContain(
    'このモデルは画像入力に対応していません',
  );
  expect(window.sprintCoder?.attachments.paste).not.toHaveBeenCalled();
});

it('keeps a drop pending through its exact Task refresh and reports partial failures', async () => {
  const hydrate = deferred<ImageAttachmentMetadata[]>();
  listDraft.mockClear().mockReturnValueOnce(hydrate.promise);
  const readCapability = vi.mocked(window.sprintCoder!.attachments.capability);
  readCapability.mockClear();
  await act(async () =>
    useAppStore.getState().receiveAttachmentDrop({ phase: 'start', taskId, operationId: 'drop-1' }),
  );
  expect(send().disabled).toBe(true);
  expect(editor().dataset.imageDropSelection).toBeUndefined();
  await act(async () =>
    useAppStore.getState().receiveAttachmentDrop({
      phase: 'result',
      taskId: 'different-task',
      operationId: 'drop-1',
      added: 1,
      rejected: [],
    }),
  );
  expect(listDraft).not.toHaveBeenCalled();
  let receipt!: Promise<void>;
  await act(async () => {
    receipt = useAppStore.getState().receiveAttachmentDrop({
      phase: 'result',
      taskId,
      operationId: 'drop-1',
      added: 1,
      rejected: ['無効な画像です'],
      refreshCapability: true,
    });
  });
  expect(send().disabled).toBe(true);
  expect(listDraft).toHaveBeenCalledExactlyOnceWith(taskId);
  expect(readCapability).not.toHaveBeenCalled();
  await act(async () => {
    hydrate.resolve([image]);
    await receipt;
  });
  expect(send().disabled).toBe(false);
  expect(editor().dataset.imageDropSelection).toBeUndefined();
  expect(container.querySelector('.composer-attachment-error')?.textContent).toContain(
    '無効な画像です',
  );
  expect(container.textContent).toContain('画像を1件追加しました');
  expect(useAppStore.getState().draftAttachmentsByTask).toEqual({ [taskId]: [image] });
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="composer-plus"]')!.click(),
  );
  const retry = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (button) => button.textContent?.includes('画像添付の対応を再確認'),
  );
  expect(retry).toBeDefined();
  await act(async () => retry!.click());
  expect(readCapability).toHaveBeenCalledExactlyOnceWith(taskId);
  expect(editor().dataset.imageDropSelection).toBe('selection-one');
  expect(start).not.toHaveBeenCalled();
});

it('does not require rechecking a new model because the previous drop lost capability', async () => {
  await act(async () =>
    useAppStore
      .getState()
      .receiveAttachmentDrop({ phase: 'start', taskId, operationId: 'old-model' }),
  );
  await act(async () =>
    useAppStore.setState({
      attachmentCapabilityByTask: {
        [taskId]: { status: 'supported', reason: null, selectionIdentity: 'selection-two' },
      },
    }),
  );
  await act(async () =>
    useAppStore.getState().receiveAttachmentDrop({
      phase: 'result',
      taskId,
      operationId: 'old-model',
      added: 0,
      rejected: ['モデルの選択が変わりました'],
      refreshCapability: true,
    }),
  );
  expect(editor().dataset.imageDropSelection).toBe('selection-two');
  expect(container.querySelector('.composer-attachment-error')?.textContent).toContain(
    'モデルの選択が変わりました',
  );
});

it.each<{ state: string; summary: TaskSummary | null; reason: string }>([
  { state: 'the task is missing', summary: null, reason: 'タスクを確認できません' },
  {
    state: 'the task is archived',
    summary: { ...task, archived: true },
    reason: 'アーカイブ済みのタスク',
  },
  {
    state: 'a Goal is active',
    summary: {
      ...task,
      goalState: {
        status: 'active',
        objective: 'Inspect the draft',
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        startedAt: task.createdAt,
        updatedAt: task.updatedAt,
      },
    },
    reason: 'Goal実行中',
  },
  {
    state: 'a Turn is active',
    summary: { ...task, activeTurnId: 'turn-in-progress' },
    reason: 'タスクの実行が完了してから',
  },
  {
    state: 'a background command is running',
    summary: { ...task, runningWork: { turn: false, team: false, workers: 0, commands: 1 } },
    reason: 'タスクの実行が完了してから',
  },
])('defers an image drop when $state', async ({ summary, reason }) => {
  await act(async () => useAppStore.setState({ tasks: summary === null ? [] : [summary] }));
  expect(editor().dataset.imageDropSelection).toBeUndefined();
  await act(async () => dragEvent('dragenter', editor(), { files: true }));
  expect(editor().hasAttribute('data-image-drop-highlighted')).toBe(false);
  await act(async () => dragEvent('drop', editor(), { files: true }));
  expect(container.querySelector('.composer-attachment-error')?.textContent).toContain(reason);
  await act(async () => useAppStore.setState({ tasks: [task] }));
  expect(editor().dataset.imageDropSelection).toBe('selection-one');
});

it.each([
  '選択中のモデルは画像入力対応を確認できません',
  '接続の認証を確認できません。ログインやAPIキーの設定を確認してください。',
  '接続の確認が時間内に終わりませんでした。接続状態を確認して再確認してください。',
])('shows the reason and lets the user recheck the current task: %s', async (reason) => {
  await act(async () =>
    useAppStore.setState({
      attachmentCapabilityByTask: {
        [taskId]: {
          status: 'unsupported',
          reason,
          selectionIdentity: null,
          retryable: true,
        },
      },
    }),
  );
  await act(async () =>
    container.querySelector<HTMLButtonElement>('[data-testid="composer-plus"]')!.click(),
  );
  const retry = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (button) => button.textContent?.includes('画像添付の対応を再確認'),
  );
  expect(retry).toBeDefined();
  expect(container.textContent).toContain(reason);
  await act(async () => retry!.click());
  expect(window.sprintCoder?.attachments.capability).toHaveBeenCalledWith(taskId);
  expect(useAppStore.getState().attachmentCapabilityByTask[taskId]?.status).toBe('supported');
  expect(start).not.toHaveBeenCalled();
});

it('blocks click, Enter and store admission until the displayed image metadata is ready', async () => {
  let operation!: Promise<void>;
  await act(async () => {
    operation = useAppStore.getState().pasteDraftAttachment(taskId);
  });
  expect(send().disabled).toBe(true);
  expect(container.textContent).toContain('画像を準備しています');
  await act(async () => {
    send().click();
    container
      .querySelector('textarea')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await useAppStore.getState().startTurn(taskId, 'direct');
    await useAppStore.getState().startGoal(taskId, 'direct goal');
  });
  expect(start).not.toHaveBeenCalled();
  expect(goalsStart).not.toHaveBeenCalled();
  expect(useAppStore.getState().draftByTask[taskId]).toBe('describe image');
  await act(async () => {
    paste.resolve(image);
    await operation;
  });
  expect(send().disabled).toBe(false);
  await act(async () => send().click());
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      attachmentIds: [image.id],
      attachmentSelectionIdentity: 'selection-one',
    }),
  );
  expect(useAppStore.getState().messagesByTask[taskId]?.[0]?.attachments).toEqual([image]);
});

it('does not let superseded hydration release protection and permits an explicit retry after failure', async () => {
  const old = deferred<ImageAttachmentMetadata[]>();
  const latest = deferred<ImageAttachmentMetadata[]>();
  listDraft.mockReturnValueOnce(old.promise).mockReturnValueOnce(latest.promise);
  let operation!: Promise<void>;
  await act(async () => {
    operation = useAppStore.getState().pasteDraftAttachment(taskId);
    paste.resolve(image);
  });
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = useAppStore.getState().refreshDraftAttachments(taskId);
  });
  await act(async () => {
    old.resolve([image]);
    await operation;
  });
  expect(send().disabled).toBe(true);
  await act(async () => {
    latest.reject(new Error('metadata offline'));
    await refresh;
  });
  expect(send().disabled).toBe(true);
  const retry = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '画像の状態を再読み込み',
  );
  expect(retry?.disabled).toBe(false);
  await act(async () => retry!.click());
  expect(send().disabled).toBe(false);
  expect(useAppStore.getState().draftAttachmentsByTask[taskId]).toEqual([image]);
  expect(start).not.toHaveBeenCalled();
});

it('describes only the available input actions while a task is running or stopping', async () => {
  const placeholder = () => container.querySelector('textarea')?.placeholder;
  expect(placeholder()).toBe('作業を依頼（/ で Skill）');
  const runningTurn = {
    turnId: 'running-turn',
    stage: 'executing',
    reachedStageIndex: 2,
    status: 'running',
    startedAt: 1,
    streamingMessageId: null,
    streamingContent: '',
    runtimeStarting: false,
  } as const;
  await act(async () => useAppStore.setState({ turnByTask: { [taskId]: runningTurn } }));
  expect(placeholder()).toBe('実行中（完了後に送信できます）');

  Object.assign(window.sprintCoder!.turns, { queue: vi.fn() });
  await act(async () => useAppStore.setState({ turnByTask: { [taskId]: { ...runningTurn } } }));
  expect(placeholder()).toBe('実行中（Enterでキューに追加）');

  await act(async () => useAppStore.setState({ sendingByTask: { [taskId]: true } }));
  expect(send().disabled).toBe(true);
  expect(placeholder()).toBe('実行中（完了後に送信できます）');

  await act(async () => useAppStore.setState({ sendingByTask: { [taskId]: false } }));
  expect(send().disabled).toBe(false);
  expect(placeholder()).toBe('実行中（Enterでキューに追加）');

  await act(async () =>
    useAppStore.setState({ turnByTask: { [taskId]: { ...runningTurn, status: 'canceling' } } }),
  );
  expect(placeholder()).toBe('停止中（完了後に送信できます）');
});

it.each(['completed', 'failed', 'canceled'] as const)(
  'restores the idle placeholder and description after a %s event without replacing the textarea',
  async (state) => {
    Object.assign(window.sprintCoder!.turns, { queue: vi.fn() });
    const textarea = container.querySelector('textarea')!;
    const turnId = 'running-turn';
    await act(async () =>
      useAppStore.setState({
        draftByTask: { [taskId]: '' },
        turnByTask: {
          [taskId]: {
            turnId,
            stage: 'executing',
            reachedStageIndex: 2,
            status: state === 'canceled' ? 'canceling' : 'running',
            startedAt: 1,
            streamingMessageId: null,
            streamingContent: '',
            runtimeStarting: false,
          },
        },
      }),
    );
    expect(textarea.placeholder).toBe(
      state === 'canceled' ? '停止中（完了後に送信できます）' : '実行中（Enterでキューに追加）',
    );
    const description = () =>
      document.getElementById(textarea.getAttribute('aria-describedby') ?? '')?.textContent;
    expect(description()).toBe(textarea.placeholder);

    await act(async () =>
      handleTurnEvent(
        taskId,
        { type: 'turn.completed', seq: 1, taskId, turnId, state, diff: [] },
        useAppStore.setState,
      ),
    );

    expect(container.querySelector('textarea')).toBe(textarea);
    expect(textarea.placeholder).toBe('作業を依頼（/ で Skill）');
    expect(description()).toBe(textarea.placeholder);
    expect(send().getAttribute('aria-label')).toBe('送信');
    expect(send().disabled).toBe(true);
  },
);

it('describes an empty textarea and keeps the attachment error when the draft changes', async () => {
  const textarea = container.querySelector('textarea')!;
  const attachmentError = '画像を追加できませんでした';
  const descriptions = () =>
    (textarea.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent);

  expect(descriptions()).toEqual([]);
  await act(async () =>
    useAppStore.setState({
      draftByTask: { [taskId]: '' },
      attachmentErrorByTask: { [taskId]: attachmentError },
    }),
  );
  expect(descriptions()).toEqual([textarea.placeholder, attachmentError]);

  await act(async () => useAppStore.setState({ draftByTask: { [taskId]: 'next request' } }));
  expect(descriptions()).toEqual([attachmentError]);

  await act(async () => useAppStore.setState({ attachmentErrorByTask: {} }));
  expect(descriptions()).toEqual([]);
});

it('allows pure Stop while image processing is pending and leaves other Tasks independent', async () => {
  await act(async () =>
    useAppStore.setState({
      draftByTask: { [taskId]: '' },
      turnByTask: {
        [taskId]: {
          turnId: 'running-turn',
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
  let operation!: Promise<void>;
  await act(async () => {
    operation = useAppStore.getState().pasteDraftAttachment(taskId);
  });
  expect(send().disabled).toBe(false);
  await act(async () => send().click());
  expect(window.sprintCoder?.turns.cancel).toHaveBeenCalledTimes(1);
  await act(async () => useAppStore.getState().startTurn('another-task', 'independent'));
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ taskId: 'another-task', attachmentIds: [] }),
  );
  await act(async () => {
    paste.resolve(null);
    await operation;
  });
  expect(attachmentDraftIsUnresolved(useAppStore.getState(), taskId)).toBe(false);
});

it.each(['pick', 'paste', 'remove'] as const)(
  'reconciles uncertain %s failures before allowing another send',
  async (kind) => {
    const metadata = deferred<ImageAttachmentMetadata[]>();
    listDraft.mockReturnValueOnce(metadata.promise);
    const rejected = vi.fn().mockRejectedValue(new Error('mutation failed'));
    Object.assign(window.sprintCoder!.attachments, { [kind]: rejected });
    let operation!: Promise<unknown>;
    await act(async () => {
      const store = useAppStore.getState();
      operation =
        kind === 'pick'
          ? store.pickDraftAttachment(taskId)
          : kind === 'paste'
            ? store.pasteDraftAttachment(taskId)
            : store.removeDraftAttachment(taskId, image.id);
    });
    expect(send().disabled).toBe(true);
    await act(async () => {
      metadata.resolve([]);
      await operation;
    });
    expect(send().disabled).toBe(false);
    expect(container.textContent).toContain('mutation failed');
    expect(useAppStore.getState().draftByTask[taskId]).toBe('describe image');
  },
);

it.each(['pick', 'paste'] as const)(
  'releases unchanged %s cancellation without losing the draft',
  async (kind) => {
    Object.assign(window.sprintCoder!.attachments, { [kind]: vi.fn().mockResolvedValue(null) });
    await act(async () =>
      kind === 'pick'
        ? useAppStore.getState().pickDraftAttachment(taskId)
        : useAppStore.getState().pasteDraftAttachment(taskId),
    );
    expect(send().disabled).toBe(false);
    expect(useAppStore.getState().draftByTask[taskId]).toBe('describe image');
    expect(listDraft).not.toHaveBeenCalled();
  },
);

it('ends the spinner on the newest hydration failure even while an old read is pending', async () => {
  const old = deferred<ImageAttachmentMetadata[]>();
  listDraft.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error('new failure'));
  let operation!: Promise<void>;
  await act(async () => {
    operation = useAppStore.getState().pasteDraftAttachment(taskId);
    paste.resolve(image);
  });
  await act(async () => useAppStore.getState().refreshDraftAttachments(taskId));
  expect(container.textContent).not.toContain('画像を準備しています');
  expect(send().disabled).toBe(true);
  const retry = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === '画像の状態を再読み込み',
  )!;
  expect(retry.disabled).toBe(false);
  await act(async () => {
    old.resolve([image]);
    await operation;
  });
  expect(send().disabled).toBe(true);
  await act(async () => retry.click());
  expect(send().disabled).toBe(false);
});
