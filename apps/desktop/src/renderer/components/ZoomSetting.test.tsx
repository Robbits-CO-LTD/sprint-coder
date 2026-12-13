// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { ZoomAction } from '@sprint-coder/contracts';
import { initializeZoom } from '../lib/window-zoom';
import { ZoomSetting } from './ZoomSetting';

it('shares zoom between settings and shortcuts, clamps both ends and remembers the choice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const setPercent = vi.fn();
  let shortcut!: (action: ZoomAction) => void;
  const remove = vi.fn();
  vi.stubGlobal('sprintCoder', {
    zoom: {
      setPercent,
      onShortcut: (fn: typeof shortcut) => {
        shortcut = fn;
        return remove;
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const key = 'sprint-coder:zoom-percent';
  try {
    localStorage.setItem(key, '999');
    const unsubscribe = initializeZoom();
    await act(async () => root.render(<ZoomSetting />));
    expect(setPercent).toHaveBeenLastCalledWith(100);
    const buttons = container.querySelectorAll('button');
    await act(async () => buttons[1]!.click());
    expect(container.querySelector('output')?.textContent).toBe('110%');
    expect(localStorage.getItem(key)).toBe('110');
    await act(async () => {
      for (let i = 0; i < 20; i++) shortcut('out');
    });
    expect(setPercent).toHaveBeenLastCalledWith(50);
    expect(buttons[0]!.disabled).toBe(true);
    await act(async () => {
      for (let i = 0; i < 20; i++) shortcut('in');
    });
    expect(setPercent).toHaveBeenLastCalledWith(200);
    expect(buttons[1]!.disabled).toBe(true);
    await act(async () => buttons[2]!.click());
    expect(setPercent).toHaveBeenLastCalledWith(100);
    expect(buttons[2]!.disabled).toBe(true);
    unsubscribe?.();
    expect(remove).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    localStorage.removeItem(key);
    vi.unstubAllGlobals();
  }
});

it('restores the saved percentage when the app starts', () => {
  const setPercent = vi.fn();
  vi.stubGlobal('sprintCoder', { zoom: { setPercent, onShortcut: vi.fn() } });
  localStorage.setItem('sprint-coder:zoom-percent', '150');
  try {
    initializeZoom();
    expect(setPercent).toHaveBeenCalledExactlyOnceWith(150);
  } finally {
    localStorage.removeItem('sprint-coder:zoom-percent');
    vi.unstubAllGlobals();
  }
});
