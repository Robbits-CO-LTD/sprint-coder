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

it('validates the read response and never accepts evidence from a different task', async () => {
  const fixture = {
    taskId: 'a',
    turnId: 't',
    messageId: 'm',
    selected: 'test-model',
    reported: null,
  };
  const read = api.turns.listModelComparisons!;
  const good = (_channel: string, { requestId }: { requestId: string }) => ({
    requestId,
    ok: true,
    value: [fixture],
  });
  bridge.invoke.mockImplementationOnce(good);
  await expect(read('a')).resolves.toEqual([fixture]);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.turnsListModelComparisons,
    expect.objectContaining({ payload: { taskId: 'a' } }),
  );
  bridge.invoke.mockImplementationOnce((channel, input) => ({
    ...good(channel, input),
    value: [{ ...fixture, taskId: 'b' }],
  }));
  await expect(read('a')).rejects.toBeDefined();
  bridge.invoke.mockImplementationOnce((channel, input) => ({
    ...good(channel, input),
    requestId: 'unrelated',
  }));
  await expect(read('a')).rejects.toThrow('IPC response correlation failed');
});
