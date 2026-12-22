// @vitest-environment jsdom
import { RESUME_TURN_REQUEST } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Composer } from './Composer';
import { useAppStore } from '../../store/appStore';

let root: Root;
let container: HTMLDivElement;
const startTurn = vi.fn<ReturnType<typeof useAppStore.getState>['startTurn']>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  startTurn.mockReset().mockReturnValue(new Promise(() => undefined));
  Object.defineProperty(window, 'sprintCoder', {
    configurable: true,
    value: { tasks: { setDraft: vi.fn().mockResolvedValue(undefined) } },
  });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useAppStore.setState(useAppStore.getInitialState(), true);
  Reflect.deleteProperty(window, 'sprintCoder');
  vi.unstubAllGlobals();
});

type State = ReturnType<typeof useAppStore.getState>;

async function render(overrides: Partial<State>) {
  useAppStore.setState(
    {
      ...useAppStore.getInitialState(),
      selectedTaskId: 'task-a',
      // Only the request was saved: the Turn ended before it answered.
      messagesByTask: {
        'task-a': [
          {
            id: 'message-1',
            taskId: 'task-a',
            turnId: 'turn-1',
            author: 'user',
            content: '直して',
            attachments: [],
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      },
      startTurn,
      ...overrides,
    },
    true,
  );
  await act(async () => root.render(<Composer key="task-a" taskId="task-a" />));
}
const button = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="resume-turn"] button');
const ended = (state: 'failed' | 'interrupted' | 'canceled') => ({
  turnOutcomesByTask: { 'task-a': new Map([['turn-1', state]]) },
});

it.each(['failed', 'interrupted', 'canceled'] as const)(
  'continues a %s Turn once with one click',
  async (state) => {
    await render(ended(state));
    expect(button()?.textContent).toBe('続きから再開');
    const target = button()!;
    await act(async () => {
      target.click();
      target.click();
    });
    expect(startTurn).toHaveBeenCalledOnce();
    expect(startTurn).toHaveBeenCalledWith('task-a', RESUME_TURN_REQUEST, undefined, undefined);
  },
);

it('continues a Turn that a restart interrupted', async () => {
  await render({ interruptedTurnIdsByTask: { 'task-a': ['turn-1'] } });
  expect(button()).not.toBeNull();
});

it('offers nothing after a completed Turn, over a draft, or while a message is being sent', async () => {
  await render({});
  expect(button()).toBeNull();
  await render({ ...ended('failed'), draftByTask: { 'task-a': '別の依頼' } });
  expect(button()).toBeNull();
  await render({ ...ended('failed'), sendingByTask: { 'task-a': true } });
  expect(button()).toBeNull();
});

const imageMessage = {
  id: 'message-1',
  taskId: 'task-a',
  turnId: 'turn-1',
  author: 'user' as const,
  content: 'この画面を直して',
  attachments: [
    {
      id: 'image-1',
      fileName: '画面.png',
      mimeType: 'image/png' as const,
      byteLength: 10,
      createdAt: '2026-12-22T00:00:00.000Z',
    },
  ],
  createdAt: '2026-12-22T00:00:00.000Z',
};
const imagesNotice = () => container.querySelector('[data-testid="resume-images-notice"]');

it('puts the request in the input, unsent, when the Turn had images', async () => {
  await render({
    ...ended('failed'),
    messagesByTask: {
      'task-a': [
        imageMessage,
        { ...imageMessage, id: 'message-2', author: 'assistant', content: '途中', attachments: [] },
      ],
    },
  });
  expect(imagesNotice()).toBeNull();
  await act(async () => button()!.click());
  expect(startTurn).not.toHaveBeenCalled();
  expect(useAppStore.getState().draftByTask['task-a']).toBe(RESUME_TURN_REQUEST);
  expect(imagesNotice()?.textContent).toContain('画像を付け直してから');
  expect(button()).toBeNull();
  await act(async () =>
    useAppStore.setState({ draftAttachmentsByTask: { 'task-a': imageMessage.attachments } }),
  );
  expect(imagesNotice()).toBeNull();
});

it('keeps a draft that arrives just before the click', async () => {
  await render({ ...ended('failed'), messagesByTask: { 'task-a': [imageMessage] } });
  const target = button()!;
  await act(async () => {
    useAppStore.setState({ draftByTask: { 'task-a': '書きかけ' } });
    target.click();
  });
  expect(startTurn).not.toHaveBeenCalled();
  expect(useAppStore.getState().draftByTask['task-a']).toBe('書きかけ');
});
