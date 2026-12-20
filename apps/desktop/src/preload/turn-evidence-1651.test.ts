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
    acceptance: { type: 'turn.codex_persistent_accepted', taskId: 'a', turnId: 't', seq: 3 },
  };
  const read = api.turns.readPersistentHistory!;
  const good = (_channel: string, { requestId }: { requestId: string }) => ({
    requestId,
    ok: true,
    value: [fixture],
  });
  bridge.invoke.mockImplementationOnce(good);
  await expect(read('a')).resolves.toEqual([fixture]);
  expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith(
    IPC_CHANNELS.turnsReadPersistentHistory,
    expect.objectContaining({ payload: { taskId: 'a' } }),
  );
  bridge.invoke.mockImplementationOnce((channel, input) => ({
    ...good(channel, input),
    value: [{ acceptance: { ...fixture.acceptance, taskId: 'b' } }],
  }));
  await expect(read('a')).rejects.toBeDefined();
  bridge.invoke.mockImplementationOnce((channel, input) => ({
    ...good(channel, input),
    requestId: 'unrelated',
  }));
  await expect(read('a')).rejects.toThrow('IPC response correlation failed');
});
