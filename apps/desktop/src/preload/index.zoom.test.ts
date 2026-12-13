// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import type { SprintCoderApi } from '@sprint-coder/contracts';
import { WINDOW_CONTROL_CHANNELS } from '../window-controls';
const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: bridge,
}));
await import('./index');
const api: SprintCoderApi = bridge.expose.mock.calls[0]![1];

it('validates zoom percentages and forwards only recognized shortcut actions', () => {
  bridge.send.mockClear();
  for (const value of [100, 333, 0, NaN, 95]) api.zoom.setPercent(value);
  expect(bridge.send).toHaveBeenCalledExactlyOnceWith(WINDOW_CONTROL_CHANNELS.setZoom, 100);
  const listener = vi.fn();
  const off = api.zoom.onShortcut(listener);
  const [channel, receive] = bridge.on.mock.lastCall!;
  expect(channel).toBe(WINDOW_CONTROL_CHANNELS.zoomShortcut);
  receive({}, 'invalid');
  receive({}, 'in');
  expect(listener).toHaveBeenCalledExactlyOnceWith('in');
  off();
  expect(bridge.removeListener).toHaveBeenCalledWith(channel, receive);
});
