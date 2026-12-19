import type { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { IPC_CHANNELS, type SprintCoderApi } from '@sprint-coder/contracts';

const bridge = vi.hoisted(() => ({ exposeInMainWorld: vi.fn(), invoke: vi.fn() }));
vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    contextBridge: bridge,
    ipcRenderer: Object.assign(new EventEmitter(), { invoke: bridge.invoke }),
  };
});
afterEach(() => vi.unstubAllGlobals());

it('passes only valid persistent acceptances for the subscribed task while attached', async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  let requestId = '';
  bridge.invoke.mockImplementation((_channel: string, input: { requestId: string }) => {
    requestId = input.requestId;
    return new Promise(() => {});
  });
  await import('./index');
  const api = bridge.exposeInMainWorld.mock.calls[0]![1] as SprintCoderApi;
  const receive = vi.fn();
  const unsubscribe = api.turns.subscribe('task', receive, { afterSeq: 1 });
  const port = { close: vi.fn(), postMessage: vi.fn(), start: vi.fn(), onmessage: vi.fn() };
  const { ipcRenderer } = await import('electron');
  (ipcRenderer as unknown as EventEmitter).emit(
    IPC_CHANNELS.turnsPort,
    { ports: [port] },
    { requestId, taskId: 'task' },
  );
  const data = {
    type: 'turn.codex_persistent_accepted',
    taskId: 'task',
    turnId: 'turn',
    seq: 2,
    startedAtMs: 20,
  };
  port.onmessage({ data: { ...data, taskId: 'other' } });
  port.onmessage({ data: { ...data, deadlineAtMs: 10 } });
  port.onmessage({ data });
  unsubscribe();
  port.onmessage({ data });
  expect(receive).toHaveBeenCalledExactlyOnceWith(data);
});
