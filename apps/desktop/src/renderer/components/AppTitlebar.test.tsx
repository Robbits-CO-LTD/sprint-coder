// @vitest-environment jsdom
import type { SprintCoderApi, UpdateInstallState, ZoomAction } from '@sprint-coder/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { initializeZoom } from '../lib/window-zoom';
import { AppTitlebar } from './AppTitlebar';
import { ZoomSetting } from './ZoomSetting';

vi.mock('../lib/logo-glyph', () => ({ useLogoGlyph: () => null }));

it('only shows the update in the titlebar once downloaded and never requests restart while busy', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let publish: (state: UpdateInstallState) => void = () => undefined;
  let resolveSnapshot: (state: UpdateInstallState) => void = () => undefined;
  const restartToInstall = vi.fn(async () => undefined);
  const unsubscribe = vi.fn();
  const updates = {
    subscribeInstallState(listener) {
      publish = listener;
      return unsubscribe;
    },
    getInstallState: () =>
      new Promise<UpdateInstallState>((resolve) => (resolveSnapshot = resolve)),
    restartToInstall,
  } satisfies Pick<
    SprintCoderApi['updates'],
    'subscribeInstallState' | 'getInstallState' | 'restartToInstall'
  >;
  vi.stubGlobal('sprintCoder', { updates, windowControls: { platform: 'darwin' } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const button = () => container.querySelector<HTMLButtonElement>('.titlebar-update-button');

  try {
    await act(async () => root.render(<AppTitlebar />));
    expect(button()).toBeNull();

    await act(async () => publish('busy'));
    await act(async () => resolveSnapshot('unavailable'));
    expect(button()?.textContent).toBe('再起動して更新');
    expect(button()?.getAttribute('aria-disabled')).toBe('true');
    expect(button()?.title).toBe('作業が終わると更新できます。');
    await act(async () => button()?.click());
    expect(restartToInstall).not.toHaveBeenCalled();

    await act(async () => publish('ready'));
    expect(button()?.getAttribute('aria-disabled')).toBe('false');
    await act(async () => button()?.click());
    expect(restartToInstall).toHaveBeenCalledOnce();

    await act(async () => publish('restarting'));
    expect(button()?.getAttribute('aria-disabled')).toBe('true');
    expect(button()?.textContent).toBe('更新を開始中…');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it('uses the saved zoom and shares changes with settings and shortcuts', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const setPercent = vi.fn();
  let shortcut!: (action: ZoomAction) => void;
  vi.stubGlobal('sprintCoder', {
    windowControls: { platform: 'darwin' },
    zoom: {
      setPercent,
      onShortcut: (listener: typeof shortcut) => {
        shortcut = listener;
        return () => undefined;
      },
    },
  });
  const storageKey = 'sprint-coder:zoom-percent';
  localStorage.setItem(storageKey, '190');
  const unsubscribe = initializeZoom();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <>
          <AppTitlebar />
          <ZoomSetting />
        </>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>('.titlebar-zoom-trigger')!;
    expect(trigger.textContent).toBe('表示 190%');
    await act(async () => trigger.click());
    const [zoomIn, zoomOut, reset] =
      container.querySelectorAll<HTMLButtonElement>('.titlebar-zoom-action');
    const setting = container.querySelector('output');
    expect(zoomIn?.querySelector('kbd')?.textContent).toBe('⌘ ＋');
    await act(async () => zoomIn!.click());
    expect(trigger.textContent).toBe('表示 200%');
    expect(setting?.textContent).toBe('200%');
    expect(zoomIn?.getAttribute('aria-disabled')).toBe('true');
    setPercent.mockClear();
    await act(async () => zoomIn!.click());
    expect(setPercent).not.toHaveBeenCalled();
    await act(async () => zoomOut!.click());
    expect(trigger.textContent).toBe('表示 190%');
    await act(async () => {
      for (let i = 0; i < 14; i++) shortcut('out');
    });
    expect(trigger.textContent).toBe('表示 50%');
    expect(zoomOut?.getAttribute('aria-disabled')).toBe('true');
    await act(async () => reset!.click());
    expect(setting?.textContent).toBe('100%');
    expect(reset?.getAttribute('aria-disabled')).toBe('true');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="画面を拡大"]')!.click(),
    );
    expect(trigger.textContent).toBe('表示 110%');
    expect(localStorage.getItem(storageKey)).toBe('110');
  } finally {
    await act(async () => root.unmount());
    unsubscribe?.();
    localStorage.removeItem(storageKey);
    vi.unstubAllGlobals();
  }
});

it('returns focus on Escape and dismisses when focus or a pointer leaves the zoom controls', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('sprintCoder', { windowControls: { platform: 'darwin' }, zoom: {} });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <>
          <button id="before">前</button>
          <AppTitlebar />
          <button id="after">次</button>
        </>,
      ),
    );
    const trigger = container.querySelector<HTMLButtonElement>('.titlebar-zoom-trigger')!;
    const panel = () => container.querySelector('.titlebar-zoom-panel');
    const firstAction = () => panel()!.querySelector('button')!;
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    expect(document.activeElement).toBe(trigger);
    await act(async () => firstAction().focus());
    await act(async () => {
      firstAction().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    for (const target of ['#before', '#after']) {
      await act(async () => {
        trigger.focus();
        trigger.click();
      });
      await act(async () => firstAction().focus());
      const outside = container.querySelector<HTMLButtonElement>(target)!;
      await act(async () => outside.focus());
      expect(panel()).toBeNull();
      expect(document.activeElement).toBe(outside);
    }
    await act(async () => trigger.click());
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(panel()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
