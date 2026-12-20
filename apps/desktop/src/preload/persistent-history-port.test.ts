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

it('re-subscribes after the saved sequence without selecting a task and discards obsolete ports', async () => {
  vi.stubGlobal('window', { addEventListener: vi.fn() });
  bridge.invoke.mockImplementation(async (_channel: string, input: { requestId: string }) => ({
    requestId: input.requestId,
    ok: true,
    value: undefined,
  }));
  await import('./index');
  const api = bridge.exposeInMainWorld.mock.calls[0]![1] as SprintCoderApi;
  const { ipcRenderer } = await import('electron');
  function deliver(requestId: string, taskId = 'A') {
    const port = { close: vi.fn(), start: vi.fn(), postMessage: vi.fn(), onmessage: vi.fn() };
    (ipcRenderer as unknown as EventEmitter).emit(
      IPC_CHANNELS.turnsPort,
      { ports: [port] },
      { requestId, taskId },
    );
    return port;
  }
  const receive = vi.fn();
  const old = api.turns.subscribe('A', receive, { afterSeq: 0 });
  old();
  const detach = api.turns.subscribe('A', receive, { afterSeq: 12 });
  const [first, second] = bridge.invoke.mock.calls;
  expect(first![1].payload).toEqual({ taskId: 'A', afterSeq: 0 });
  expect(second![1].payload).toEqual({ taskId: 'A', afterSeq: 12 });
  expect(first![1].requestId).not.toBe(second![1].requestId);
  const stale = deliver(first![1].requestId);
  expect(stale.close).toHaveBeenCalledOnce();
  expect(stale.start).not.toHaveBeenCalled();
  expect(deliver(second![1].requestId, 'B').start).not.toHaveBeenCalled();
  const current = deliver(second![1].requestId);
  expect(current.start).toHaveBeenCalledOnce();
  const data = { taskId: 'A', turnId: 'T', seq: 13, type: 'turn.codex_persistent_accepted' };
  current.onmessage({ data: { ...data, taskId: 'B' } });
  current.onmessage({ data });
  detach();
  const next = api.turns.subscribe('A', receive, { afterSeq: 13 });
  const replacement = deliver(bridge.invoke.mock.calls[2]![1].requestId);
  expect(replacement.start).toHaveBeenCalledOnce();
  current.onmessage({ data });
  expect(current.postMessage).toHaveBeenCalledWith({ type: 'unsubscribe' });
  expect(current.close).toHaveBeenCalledOnce();
  expect(receive).toHaveBeenCalledExactlyOnceWith(data);
  const terminal = {
    type: 'turn.completed',
    taskId: 'A',
    turnId: 'T',
    seq: 14,
    state: 'interrupted',
    diff: [],
  };
  current.onmessage({ data: terminal });
  replacement.onmessage({ data: { ...terminal, taskId: 'B' } });
  expect(receive).toHaveBeenCalledOnce();
  replacement.onmessage({ data: terminal });
  expect(receive.mock.calls).toEqual([[data], [terminal]]);
  next();
  expect(bridge.invoke.mock.calls.map(([channel]) => channel)).toEqual([
    IPC_CHANNELS.turnsSubscribe,
    IPC_CHANNELS.turnsSubscribe,
    IPC_CHANNELS.turnsSubscribe,
  ]);
});
