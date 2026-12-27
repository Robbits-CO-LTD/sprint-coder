// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type SprintCoderApi } from '@sprint-coder/contracts';

const bridge = vi.hoisted(() => ({
  expose: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: bridge.expose },
  ipcRenderer: bridge,
}));
await import('./index');
const api: SprintCoderApi = bridge.expose.mock.calls[0]![1];
const view = { taskId: 'a', revision: 1, messages: [], running: false };

it('validates side chat sends and scoped responses', async () => {
  bridge.invoke.mockImplementation(async (_: string, envelope: { requestId: string }) => ({
    ok: true,
    requestId: envelope.requestId,
    value: view,
  }));
  for (const text of [' ', 'x'.repeat(20001)])
    await expect(api.sideChat.send({ taskId: 'a', text })).rejects.toThrow();
  await expect(
    api.sideChat.send({ taskId: 'a', text: 'x', quote: 'q'.repeat(8001) }),
  ).rejects.toThrow();
  expect(bridge.invoke).not.toHaveBeenCalled();
  await expect(api.sideChat.send({ taskId: 'a', text: ' hello ' })).resolves.toEqual(view);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.sideChatSend,
    expect.objectContaining({ taskId: 'a', payload: { taskId: 'a', text: 'hello' } }),
  );
});
it('drops invalid push views and removes only the subscribed listener', () => {
  const listener = vi.fn();
  const unsubscribe = api.sideChat.subscribe(listener);
  const handler = bridge.on.mock.calls.find(([name]) => name === IPC_CHANNELS.sideChatUpdated)![1];
  handler({}, { ...view, revision: -1 });
  handler({}, { ...view, messages: [{ role: 'assistant', quote: 'x' }] });
  handler({}, view);
  expect(listener).toHaveBeenCalledExactlyOnceWith(view);
  unsubscribe();
  expect(bridge.removeListener).toHaveBeenCalledWith(IPC_CHANNELS.sideChatUpdated, handler);
});
