import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import { IpcRouter, TaskMailbox } from './ipc';
import {
  NotFoundError,
  OperationConflictError,
  OperationInProgressError,
  SqlitePersistenceClient,
} from './persistence';
import { RetryableActionRegistry } from './retryable-action';
import type { RuntimeStopReceipt } from './runtime-host';

vi.mock('electron', () => ({ ipcMain: { on: vi.fn(), handle: vi.fn() } }));
vi.mock('./secure-logger', () => ({ secureLogger: { warn: vi.fn() } }));

const input = { taskId: 'task', turnId: 'turn' };
const receipt: RuntimeStopReceipt = {
  turnId: 'turn',
  stoppedAt: '2026-01-01T00:00:00Z',
  forced: false,
  persistentStop: { taskId: 'task', operationId: 'execution' },
};

function fixture(kind = 'codex') {
  let active: string | null = input.turnId;
  const cancel = vi.fn(async (): Promise<RuntimeStopReceipt> => receipt);
  const cleanup = vi.fn(async () => {});
  const notify = vi.fn();
  const dispatch = vi.fn();
  // Use the production task-scoped Turn lookup with synthetic rows only.
  const turns = Object.create(SqlitePersistenceClient.prototype) as SqlitePersistenceClient;
  const readTurn = vi.fn((turnId: string, taskId: string) =>
    taskId === input.taskId && turnId === input.turnId
      ? { created_at: '2026-01-01T00:00:00Z' }
      : undefined,
  );
  Object.assign(turns, { db: { prepare: () => ({ get: readTurn }) } });
  const operations = new Map<string, string>();
  const saved = vi.fn();
  const lookup = vi.fn((who: string, task: string, channel: string, id: string, hash: string) => {
    const key = JSON.stringify([who, task, channel, id]);
    if (operations.has(key) && operations.get(key) !== hash) throw new OperationConflictError();
    return { found: operations.has(key) };
  });
  const finish = vi.fn(() => {
    if (active !== input.turnId) return { task: null, event: null };
    active = null;
    return { task: null, event: { ...input, type: 'turn.completed', state: 'canceled' } };
  });
  type Handler = (payload: typeof input, event: object, envelope: object) => Promise<void>;
  let handler!: Handler;
  const router = Object.create(IpcRouter.prototype) as IpcRouter;
  const registered = new Error('registered turnsCancel');
  Object.assign(router, {
    handle(channel: string, _in: unknown, _out: unknown, callback: Handler) {
      if (channel !== IPC_CHANNELS.turnsCancel) return;
      handler = callback;
      throw registered;
    },
    mailbox: new TaskMailbox(),
    updateInstallMutationGate: { run: (run: () => unknown) => run(), assertAccepting: vi.fn() },
    githubActions: new Map(),
    canceledRuntimeTurns: new Set(),
    turnRuntimes: new Map([['turn', kind]]),
    runtimeCancelActions: new RetryableActionRegistry(),
    pendingTaskTitles: new Map(),
    runtimeFor: () => ({ cancel }),
    mockRuntime: { cancel },
    managedCodingHarness: { cancelTurn: cleanup },
    detachCanceledTurnBookkeeping: vi.fn(),
    releaseTurnAttachmentCustody: async () => {},
    quarantinedRuntimeKinds: new Set(),
    quarantinedRuntimeTasks: new Set(),
    teamCoordinator: { revokePendingHires: vi.fn() },
    notifyTurnEnded: notify,
    dispatchQueueTransition: dispatch,
    publish: vi.fn(),
    persistence: {
      getTurnCreatedAt: turns.getTurnCreatedAt.bind(turns),
      getActiveTurnId: (taskId: string) => (taskId === input.taskId ? active : null),
      getOperationResult: lookup,
      executeOperation(
        _who: string,
        _task: string,
        _kind: string,
        id: string,
        hash: string,
        run: () => void,
      ) {
        run();
        operations.set(JSON.stringify([_who, _task, _kind, id]), hash);
        saved(_who, _task, _kind, id);
      },
      cancelTurnAndFinishGoal: finish,
      startNextQueued: () => null,
    },
  });
  // Capture the registered mutation, retaining its mailbox, operation cache and cleanup path.
  expect(() => router.register()).toThrow(registered);
  const stop = (operationId: string, payload = input) =>
    handler(payload, {}, { payload, taskId: payload.taskId, operationId });
  return {
    router,
    readTurn,
    lookup,
    saved,
    stop,
    cancel,
    cleanup,
    dispatch,
    finish,
    notify,
    replace: () => {
      active = 'next';
    },
  };
}

describe('explicit persistent Stop', () => {
  it('records an already finished turn once before a competing Stop can target its replacement', async () => {
    const f = fixture();
    f.replace();
    const first = f.stop('X');
    const replay = f.stop('X');
    const different = f.stop('X', { ...input, turnId: 'next' });
    await expect(Promise.all([first, replay])).resolves.toEqual([undefined, undefined]);
    await expect(different).rejects.toThrow(OperationConflictError);
    expect(f.saved).toHaveBeenCalledExactlyOnceWith(
      'local-desktop',
      input.taskId,
      IPC_CHANNELS.turnsCancel,
      'X',
    );
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('commits a no-op even when no replacement is running', async () => {
    const f = fixture();
    await f.stop('active');
    await f.stop('late');
    await f.stop('late');
    expect(f.saved.mock.calls.map((args) => args[3])).toEqual(['active', 'late']);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledOnce();
  });

  it('rejects an operation already in progress before notification or cancellation', async () => {
    const f = fixture();
    f.lookup.mockImplementationOnce(() => {
      throw new OperationInProgressError();
    });
    await expect(f.stop('X')).rejects.toThrow(OperationInProgressError);
    expect(f.saved).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
  });

  it('does not let a conflicting payload overtake a pending active Stop', async () => {
    const f = fixture();
    let release!: (value: RuntimeStopReceipt) => void;
    const pending = new Promise<RuntimeStopReceipt>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.cancel.mockImplementationOnce(() => {
      entered();
      return pending;
    });
    const first = f.stop('X');
    await started;
    const conflict = f.stop('X', { ...input, turnId: 'next' });
    expect(f.saved).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    release(receipt);
    await first;
    await expect(conflict).rejects.toThrow(OperationConflictError);
    expect(f.saved).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledOnce();
  });
  it('serializes repeats and a competing Stop without repeating side effects', async () => {
    const f = fixture();
    await Promise.all([f.stop('A'), f.stop('A'), f.stop('B')]);
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
  });

  it('checks the operation payload before replaying any side effects', async () => {
    const f = fixture();
    await f.stop('A');
    await expect(f.stop('A', { ...input, turnId: 'next' })).rejects.toThrow(OperationConflictError);
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ['foreign', { ...input, taskId: 'other' }],
    ['missing', { ...input, turnId: 'missing' }],
  ] as const)('rejects a %s turn without committing a successful Stop', async (_, payload) => {
    const f = fixture();
    await expect(f.stop('X', payload)).rejects.toThrow(NotFoundError);
    await expect(f.stop('X', payload)).rejects.toThrow(NotFoundError);
    expect(f.saved).not.toHaveBeenCalled();
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
    expect(f.cleanup).not.toHaveBeenCalled();
    expect(f.finish).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('does not reserve the operation ID on a missing turn before a valid Stop', async () => {
    const f = fixture();
    await expect(f.stop('X', { ...input, turnId: 'missing' })).rejects.toThrow(NotFoundError);
    await f.stop('X');
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.saved).toHaveBeenCalledOnce();
  });

  it('validates an owned terminal turn once and replays the saved no-op', async () => {
    const f = fixture();
    f.replace();
    await f.stop('X');
    await f.stop('X');
    expect(f.readTurn).toHaveBeenCalledExactlyOnceWith(input.turnId, input.taskId);
    expect(f.saved).toHaveBeenCalledOnce();
    expect(f.notify).not.toHaveBeenCalled();
    expect(f.cancel).not.toHaveBeenCalled();
  });
});

// Observe the private result without publishing it to the renderer or the database.
function observe(router: IpcRouter) {
  const target = router as unknown as {
    cancelExplicitRuntime(task: string, turn: string, operation: string): Promise<unknown>;
  };
  return vi.spyOn(target, 'cancelExplicitRuntime');
}

describe('persistent Stop receipt attribution', () => {
  it('keeps the IPC request and the runtime execution distinct and internal', async () => {
    const f = fixture();
    const observed = observe(f.router);
    await expect(f.stop('A')).resolves.toBeUndefined();
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: true,
      persistentStop: { ...input, requestOperationId: 'A', runtimeOperationId: 'execution' },
    });
    expect(f.finish).toHaveBeenCalledExactlyOnceWith(input.taskId, input.turnId, undefined);
  });

  it.each([
    ['inactive', { turnId: 'turn', forced: false, stoppedAt: receipt.stoppedAt }],
    ['wrong turn', { ...receipt, turnId: 'other' }],
    ['wrong task', { ...receipt, persistentStop: { taskId: 'other', operationId: 'execution' } }],
    ['forced', { ...receipt, forced: true }],
    ['missing execution', { ...receipt, persistentStop: { taskId: 'task', operationId: '' } }],
  ] as const)('does not infer confirmation from a successful %s receipt', async (_, value) => {
    const f = fixture();
    const observed = observe(f.router);
    f.cancel.mockResolvedValueOnce(value);
    await f.stop('A');
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: true,
      persistentStop: undefined,
    });
  });

  it('keeps a different CLI on the ordinary cancellation path', async () => {
    const f = fixture('claude');
    const observed = observe(f.router);
    await f.stop('A');
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: true,
      persistentStop: undefined,
    });
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.dispatch).toHaveBeenCalledOnce();
  });

  it('does not claim a receipt when final cleanup fails after a matching Stop', async () => {
    const f = fixture();
    const observed = observe(f.router);
    f.cleanup.mockRejectedValueOnce(new Error('cleanup failed'));
    await f.stop('A');
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: false,
      persistentStop: undefined,
    });
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it('expires a late matching receipt after another turn took ownership', async () => {
    const f = fixture();
    const observed = observe(f.router);
    f.cancel.mockImplementationOnce(async () => {
      f.replace();
      return receipt;
    });
    await f.stop('A');
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: true,
      persistentStop: undefined,
    });
  });

  it.each(['A', 'B'])('never transfers a retained cleanup receipt into retry %s', async (id) => {
    const f = fixture();
    const observed = observe(f.router);
    f.cleanup.mockRejectedValueOnce(new Error('cleanup failed'));
    f.finish.mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    await expect(f.stop('A')).rejects.toThrow('write failed');
    await f.stop(id);
    expect(f.cancel).toHaveBeenCalledTimes(2);
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: false,
      persistentStop: undefined,
    });
    expect(await observed.mock.results[1]?.value).toEqual({
      runtimeStopped: true,
      persistentStop: undefined,
    });
  });

  it('preserves logical cancellation without queue dispatch on runtime failure', async () => {
    const f = fixture();
    const observed = observe(f.router);
    f.cancel.mockRejectedValueOnce(new Error('stop unconfirmed'));
    await f.stop('A');
    expect(await observed.mock.results[0]?.value).toEqual({
      runtimeStopped: false,
      persistentStop: undefined,
    });
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
});
