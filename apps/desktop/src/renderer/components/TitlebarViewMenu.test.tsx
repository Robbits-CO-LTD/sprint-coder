// @vitest-environment jsdom
import type { ZoomAction } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeZoom } from '../lib/window-zoom';
import { AppTitlebar } from './AppTitlebar';

vi.mock('../lib/logo-glyph', () => ({ useLogoGlyph: () => null }));

const storageKey = 'sprint-coder:zoom-percent';
let container: HTMLDivElement;
let root: Root;
let setPercent: ReturnType<typeof vi.fn>;
let shortcut: (action: ZoomAction) => void;
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(0), 0),
  );
  setPercent = vi.fn();
  vi.stubGlobal('sprintCoder', {
    zoom: {
      setPercent,
      onShortcut: (listener: typeof shortcut) => {
        shortcut = listener;
        return () => undefined;
      },
    },
    windowControls: {
      platform: 'win32',
      isMaximized: async () => false,
      onMaximizedChanged: () => () => undefined,
      minimize: vi.fn(),
      toggleMaximize: vi.fn(),
      close: vi.fn(),
    },
  });
  localStorage.removeItem(storageKey);
  unsubscribe = initializeZoom();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  unsubscribe?.();
  localStorage.removeItem(storageKey);
  vi.unstubAllGlobals();
});

const button = () =>
  container.querySelector<HTMLButtonElement>('[data-testid="titlebar-view-button"]')!;
const menu = () => container.querySelector<HTMLElement>('[data-testid="titlebar-view-menu"]');
const item = (action: ZoomAction) =>
  menu()!.querySelector<HTMLButtonElement>(`[data-zoom-action="${action}"]`)!;
const frame = () => act(async () => new Promise((resolve) => window.setTimeout(resolve, 0)));
const key = (target: Element, name: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
  });

// Issue #1636: zoom from the 表示 menu at the window's top left.
it('zooms through the same path as the shortcuts and shows the current percentage', async () => {
  await act(async () => root.render(<AppTitlebar />));
  expect(button().getAttribute('aria-label')).toBe('表示（倍率 100%）');
  expect(button().textContent).toBe('表示100%');
  expect(menu()).toBeNull();

  await act(async () => button().click());
  await frame();
  expect(button().getAttribute('aria-expanded')).toBe('true');
  expect([...menu()!.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent)).toEqual([
    '拡大Ctrl ＋',
    '縮小Ctrl −',
    '100% に戻すCtrl 0',
  ]);
  expect(document.activeElement).toBe(item('in'));
  expect(item('reset').getAttribute('aria-disabled')).toBe('true');

  await act(async () => item('in').click());
  expect(setPercent).toHaveBeenLastCalledWith(110);
  expect(localStorage.getItem(storageKey)).toBe('110');
  expect(menu()?.querySelector('output')?.textContent).toBe('110%');
  expect(button().textContent).toBe('表示110%');

  // A shortcut changes what the menu and its button show.
  await act(async () => shortcut('in'));
  expect(menu()?.querySelector('output')?.textContent).toBe('120%');
  expect(button().getAttribute('aria-label')).toBe('表示（倍率 120%）');

  await act(async () => item('reset').click());
  expect(setPercent).toHaveBeenLastCalledWith(100);
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(button());
});

it('holds the zoom at its bounds', async () => {
  await act(async () => root.render(<AppTitlebar />));
  await act(async () => {
    for (let i = 0; i < 20; i++) shortcut('out');
  });
  expect(button().textContent).toBe('表示50%');
  await act(async () => button().click());
  expect(item('out').getAttribute('aria-disabled')).toBe('true');
  setPercent.mockClear();
  await act(async () => item('out').click());
  expect(setPercent).not.toHaveBeenCalled();
  await act(async () => {
    for (let i = 0; i < 20; i++) shortcut('in');
  });
  expect(item('in').getAttribute('aria-disabled')).toBe('true');
  expect(menu()?.querySelector('output')?.textContent).toBe('200%');
});

it('works from the keyboard and closes on Escape or a press elsewhere', async () => {
  await act(async () => root.render(<AppTitlebar />));
  button().focus();
  await key(button(), 'ArrowDown');
  await frame();
  expect(document.activeElement).toBe(item('in'));
  await key(document.activeElement!, 'ArrowDown');
  expect(document.activeElement).toBe(item('out'));
  await key(document.activeElement!, 'ArrowUp');
  await key(document.activeElement!, 'ArrowUp');
  expect(document.activeElement).toBe(item('reset'));
  await key(document.activeElement!, 'Escape');
  expect(menu()).toBeNull();
  expect(document.activeElement).toBe(button());

  await act(async () => button().click());
  expect(menu()).not.toBeNull();
  await act(async () => {
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  });
  expect(menu()).toBeNull();
});

it('is not offered without the zoom bridge', async () => {
  vi.stubGlobal('sprintCoder', { windowControls: { platform: 'darwin' } });
  await act(async () => root.render(<AppTitlebar />));
  expect(container.querySelector('[data-testid="titlebar-view-button"]')).toBeNull();
});
