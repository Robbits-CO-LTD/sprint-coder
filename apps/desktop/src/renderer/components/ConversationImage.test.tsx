// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GeneratedImageCard } from './GeneratedImageCard';
import { OrderedReply } from './MessageBubble';

let root: Root;
let container: HTMLDivElement;
const image = {
  taskId: 'task',
  turnId: 'turn',
  id: 'image',
  createdAt: '2026-10-18T00:00:00.000Z',
  byteLength: 3,
};
const bytes = { id: image.id, mimeType: 'image/png', base64: 'AAAA' };

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it.each(['Enter', ' '])(
  'opens a generated image with %j and restores focus on Escape',
  async (key) => {
    const read = vi.fn(async () => bytes);
    vi.stubGlobal('sprintCoder', { images: { read } });
    await act(async () =>
      root.render(<GeneratedImageCard image={{ ...image, mimeType: 'image/png' }} />),
    );
    expect(read).toHaveBeenCalledWith(image.taskId, image.id);
    const trigger = container.querySelector('button')!;
    const dialog = document.querySelector('dialog')!;
    // jsdom lacks the native top layer. Supply only the browser's open/close primitives.
    dialog.showModal = () => {
      dialog.open = true;
      dialog.querySelector('button')!.focus();
    };
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new Event('close'));
    };
    trigger.focus();
    const press = async (key: string) =>
      act(async () => {
        document.activeElement!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
      });
    await press(key);
    expect(dialog.open).toBe(true);
    expect(dialog.querySelector('img')?.src).toBe('data:image/png;base64,AAAA');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await press('Escape');
    expect(dialog.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(dialog.querySelector('img')).toBeNull();
  },
);

it('resolves a marker in the final answer after command cards without moving it to the end', async () => {
  vi.stubGlobal('sprintCoder', { images: { readShown: vi.fn(async () => bytes) } });
  const answer = '前 ![図](sprint-image:image) 後';
  await act(async () =>
    root.render(
      <OrderedReply
        source="作業"
        detachedAnswer={answer}
        finalSource={answer}
        cards={[{ offset: 2, element: <span key="command">実行</span> }]}
        images={[{ ...image, caption: null }]}
        isStreaming={false}
      />,
    ),
  );
  expect(container.textContent).toContain('作業実行前 作業フォルダーの画像 後');
  expect(container.querySelectorAll('img')).toHaveLength(1);
});
