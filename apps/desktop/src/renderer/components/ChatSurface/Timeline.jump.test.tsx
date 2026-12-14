// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../types/sprint-coder';
import { useAppStore } from '../../store/appStore';
import { Timeline } from './Timeline';

const initial = useAppStore.getState();

afterEach(() => {
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

function message(id: string, content: string): ChatMessage {
  return {
    id,
    taskId: 'task-1',
    turnId: `turn-${id}`,
    author: 'user',
    content,
    attachments: [],
    createdAt: '2026-12-14T00:00:00.000Z',
  };
}

function setScroll(node: HTMLElement, scrollTop: number): void {
  Object.defineProperty(node, 'scrollHeight', { configurable: true, value: 2_000 });
  Object.defineProperty(node, 'clientHeight', { configurable: true, value: 400 });
  node.scrollTop = scrollTop;
}

// Issue #1626: the jump button must never lie over the conversation, and toggling it must not move
// what is being read.
it('keeps 最新へ in its own strip outside the scrollport and out of reach while hidden', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  useAppStore.setState({
    messagesByTask: {
      'task-1': [message('a', '長い依頼の本文'), message('b', 'npm test --watch')],
    },
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Timeline taskId="task-1" />));
    const scroll = container.querySelector<HTMLElement>('[data-testid="timeline-scroll"]')!;
    const strip = container.querySelector<HTMLElement>('[data-testid="timeline-jump"]')!;
    const button = container.querySelector<HTMLButtonElement>(
      '[data-testid="timeline-jump-latest"]',
    )!;

    // The strip is a sibling after the scrollport, never inside it.
    expect(scroll.contains(strip)).toBe(false);
    expect(scroll.nextElementSibling).toBe(strip);
    // Following the tail: the strip stays, the button is hidden and cannot take focus.
    expect(button.hidden).toBe(true);
    expect(button.tabIndex).toBe(-1);

    // Reading above the tail shows the button in the same strip, with no change to the
    // scrollport's children or its scroll position.
    const childrenBefore = scroll.childElementCount;
    setScroll(scroll, 300);
    await act(async () => scroll.dispatchEvent(new Event('scroll')));
    expect(button.hidden).toBe(false);
    expect(button.tabIndex).toBe(0);
    expect(scroll.scrollTop).toBe(300);
    expect(scroll.childElementCount).toBe(childrenBefore);
    expect(container.querySelector('[data-testid="timeline-jump"]')).toBe(strip);

    // 最新へ goes back to the tail and resumes following.
    await act(async () => button.click());
    expect(scroll.scrollTop).toBe(2_000);
    expect(button.hidden).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
