// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAppStore, type TurnRuntimeState } from '../../store/appStore';
import { Composer } from '../ChatSurface/Composer';
import { filterSlashCommands, SLASH_COMMANDS } from '../ChatSurface/slash-commands';
import { SideChatPanel } from './SideChatPanel';
import { TimelineSelection } from './TimelineSelection';
import { receiveSideChat, runSideCommand, sideChatShortcut } from './actions';

const view = { taskId: 'a', revision: 1, running: false, messages: [] };
const running: TurnRuntimeState = {
  turnId: 'turn',
  stage: 'executing',
  runtimeStarting: false,
  reachedStageIndex: 1,
  status: 'running',
  startedAt: 1,
  streamingMessageId: null,
  streamingContent: '',
};
const turns = { start: vi.fn(), queue: vi.fn(), stopAndSend: vi.fn(), steer: vi.fn() };
const send = vi.fn(async () => view);
const setDraft = vi.fn(async () => undefined);
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', () => 0);
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: {
      sideChat: { send, get: async () => view },
      turns,
      tasks: { setDraft },
      teams: {},
    },
  });
  useAppStore.setState({
    selectedTaskId: 'a',
    sideChatOpen: true,
    sideChatDraftByTask: { a: '助言' },
    draftByTask: { a: '下書き' },
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function key(key: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  return act(async () => {
    host.querySelector('textarea')!.dispatchEvent(event);
  });
}
function button(text: string) {
  return Array.from(host.querySelectorAll('button')).find((el) => el.textContent === text)!;
}
async function renderPanel() {
  await act(async () => root.render(<SideChatPanel taskId="a" />));
}

it('toggles with Ctrl+; except while composing or in a dialog, then Escape closes', async () => {
  const shortcut = (isComposing = false) =>
    sideChatShortcut(new KeyboardEvent('keydown', { key: ';', ctrlKey: true, isComposing }));
  const open = () => useAppStore.getState().sideChatOpen;
  shortcut();
  expect(open()).toBe(false);
  shortcut(true);
  expect(open()).toBe(false);
  const dialog = document.createElement('dialog');
  dialog.open = true;
  document.body.append(dialog);
  shortcut();
  expect(open()).toBe(false);
  dialog.remove();
  shortcut();
  expect(open()).toBe(true);
  await renderPanel();
  expect(document.activeElement).toBe(host.querySelector('textarea'));
  await key('Escape');
  expect(open()).toBe(false);
  expect(useAppStore.getState().sideChatDraftByTask.a).toBe('助言');
});
it('does not submit during composition or on Shift+Enter and ignores stale revisions', async () => {
  await renderPanel();
  await key('Enter', { isComposing: true });
  await key('Enter', { shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  await key('Enter');
  expect(send).toHaveBeenCalledExactlyOnceWith({ taskId: 'a', text: '助言' });
  act(() => {
    receiveSideChat({ ...view, revision: 4, running: true });
    receiveSideChat({ ...view, revision: 2 });
  });
  expect(button('停止')).toBeDefined();
  expect(turns.start).not.toHaveBeenCalled();
});
it('quotes only a timeline selection and only forwards edited answer text after confirmation', async () => {
  await act(async () =>
    root.render(
      <>
        <div className="timeline-scroll">引用元</div>
        <TimelineSelection taskId="a" />
        <SideChatPanel taskId="a" />
      </>,
    ),
  );
  act(() =>
    receiveSideChat({
      ...view,
      revision: 2,
      messages: [
        {
          id: 'reply',
          role: 'assistant',
          text: '前半と後半',
          createdAt: '2026-01-01T00:00:00.000Z',
          state: 'done',
          error: null,
          quote: null,
        },
      ],
    }),
  );
  const select = (node: Node, start: number, end: number) => {
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    range.getBoundingClientRect = () => new DOMRect(120, 150, 100, 12);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
    });
  };
  const timeline = host.querySelector('.timeline-scroll')!;
  select(timeline.firstChild!, 0, 2);
  expect(button('サイドチャットで聞く')).toBeDefined();
  act(() => {
    timeline.dispatchEvent(new Event('scroll'));
  });
  expect(button('サイドチャットで聞く')).toBeUndefined();
  select(timeline.firstChild!, 0, 2);
  act(() => button('サイドチャットで聞く').click());
  expect(useAppStore.getState().sideChatQuoteByTask.a).toBe('引用');
  select(host.querySelector('.side-answer p')!.firstChild!, 3, 5);
  expect(button('サイドチャットで聞く')).toBeUndefined();
  act(() => button('メインに伝える').click());
  const editor = host.querySelector('textarea')!;
  expect(editor.value).toBe('後半');
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      editor,
      '編集後',
    );
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(turns.start).not.toHaveBeenCalled();
  await act(async () => button('メインに送る').click());
  expect(turns.start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ text: 'サイドチャットからの助言:\n編集後' }),
  );
});

it.each(['/side', '/btw', '/side 進捗', '/btw 進捗'])(
  'routes %s from a busy Composer only to the side',
  async (draft) => {
    useAppStore.setState({
      sideChatOpen: false,
      draftByTask: { a: draft },
      turnByTask: { a: running },
    });
    await act(async () => root.render(<Composer taskId="a" />));
    await key('Enter', { isComposing: true });
    expect(useAppStore.getState().sideChatOpen).toBe(false);
    await key('Enter');
    expect(useAppStore.getState().sideChatOpen).toBe(true);
    expect(useAppStore.getState().draftByTask.a).toBe('');
    if (draft.includes('進捗'))
      expect(send).toHaveBeenCalledExactlyOnceWith({ taskId: 'a', text: '進捗' });
    else expect(send).not.toHaveBeenCalled();
    for (const fn of Object.values(turns)) expect(fn).not.toHaveBeenCalled();
    expect(filterSlashCommands(SLASH_COMMANDS, 'btw').map((c) => c.id)).toEqual(['side']);
  },
);

it.each([
  ['start', 'メインに送る'],
  ['queue', '今の作業のあとに伝える'],
  ['stopAndSend', '作業を止めて今すぐ伝える'],
] as const)(
  'confirms one %s without touching Composer state even when the turn changes',
  async (route, label) => {
    const attachments = [
      {
        id: 'img',
        fileName: 'x.png',
        mimeType: 'image/png' as const,
        byteLength: 12,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const skills = [
      {
        kind: 'chat' as const,
        ref: { source: 'builtin' as const, skillId: 'review', digest: 'a'.repeat(64) },
      },
    ];
    useAppStore.setState({
      turnByTask: route === 'start' ? {} : { a: running },
      draftAttachmentsByTask: { a: attachments },
      skillSelectionByTask: { a: skills },
    });
    let finish!: () => void;
    turns[route].mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    await renderPanel();
    act(() => button('メインに伝える').click());
    expect(host.querySelector('textarea')?.value).toBe('助言');
    for (const fn of Object.values(turns)) expect(fn).not.toHaveBeenCalled();
    const confirm = button(label);
    act(() => {
      confirm.click();
      confirm.click();
      useAppStore.setState({ turnByTask: route === 'start' ? { a: running } : {} });
    });
    expect(turns[route]).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        taskId: 'a',
        text: 'サイドチャットからの助言:\n助言',
        skills: [],
        ...(route === 'start' ? { attachmentIds: [] } : {}),
      }),
    );
    await act(async () => finish());
    expect(Object.values(turns).flatMap((fn) => fn.mock.calls)).toHaveLength(1);
    expect(useAppStore.getState()).toMatchObject({
      draftByTask: { a: '下書き' },
      draftAttachmentsByTask: { a: attachments },
      skillSelectionByTask: { a: skills },
    });
    expect(host.querySelector('[role=status]')?.textContent).toBe(
      route === 'queue' ? '今の作業のあとに伝わります' : 'メインに送りました',
    );
    expect(useAppStore.getState().sideChatDraftByTask.a).toBe('');
  },
);
it('keeps the editable text when a turn wins the race with start', async () => {
  turns.start.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'TURN_ACTIVE' }));
  await renderPanel();
  act(() => button('メインに伝える').click());
  await act(async () => button('メインに送る').click());
  expect(host.querySelector('[role=alert]')).not.toBeNull();
  expect(host.querySelector('textarea')?.value).toBe('助言');
  expect(turns.queue).not.toHaveBeenCalled();
  expect(useAppStore.getState().draftByTask.a).toBe('下書き');
});
it('holds panel and slash questions until a model change is saved', async () => {
  let save!: () => void;
  const selection = {
    connectionId: 'local',
    requestedProvider: 'provider',
    requestedModel: 'model',
  };
  Object.assign(window.sprintCoder!, {
    models: {
      setSelection: () => new Promise((resolve) => (save = () => resolve(selection))),
    },
  });
  await renderPanel();
  let change!: Promise<void>;
  act(() => {
    change = useAppStore.getState().setModelSelection('a', selection);
  });
  await key('Enter');
  await act(async () => runSideCommand('a', '/btw 進捗', '進捗'));
  expect(send).not.toHaveBeenCalled();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('モデルを切り替えています');
  expect(useAppStore.getState().sideChatDraftByTask.a).toBe('助言');
  await act(async () => {
    save();
    await change;
  });
  await key('Enter');
  expect(send).toHaveBeenCalledExactlyOnceWith({ taskId: 'a', text: '助言' });
});
it('leaves the advice box on Escape without closing the panel or losing the draft', async () => {
  await renderPanel();
  act(() => button('メインに伝える').click());
  await key('Escape');
  expect(button('メインに送る')).toBeUndefined();
  expect(useAppStore.getState().sideChatOpen).toBe(true);
  expect(host.querySelector('textarea')?.value).toBe('助言');
});
