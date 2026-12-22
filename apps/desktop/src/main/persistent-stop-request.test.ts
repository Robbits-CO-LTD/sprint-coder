import { describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '@sprint-coder/contracts';
import { modelSelectionForRuntime } from './connection-identity';
import { ManagedCommandSessions } from './managed-command-sessions';
import { ManagedCodingHarness } from './provider-workspace-tools';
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
  const release = vi.fn(async () => {});
  const quarantine = new Set<string>();
  const gate = vi.fn();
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
  const recordEvidence = vi.fn();
  const lookup = vi.fn((who: string, task: string, channel: string, id: string, hash: string) => {
    const key = JSON.stringify([who, task, channel, id]);
    if (operations.has(key) && operations.get(key) !== hash) throw new OperationConflictError();
    return { found: operations.has(key) };
  });
  const history = vi.fn(() => [{ ...input, type: 'turn.completed', state: 'canceled', seq: 2 }]);
  const finish = vi.fn(() => {
    if (active !== input.turnId) return { task: null, event: null };
    active = null;
    return { task: null, event: { ...input, type: 'turn.completed', state: 'canceled', seq: 2 } };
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
    updateInstallMutationGate: { run: (run: () => unknown) => run(), assertAccepting: gate },
    githubActions: new Map(),
    canceledRuntimeTurns: new Set(),
    turnRuntimes: new Map([['turn', kind]]),
    runtimeCancelActions: new RetryableActionRegistry(),
    pendingTaskTitles: new Map(),
    runtimeFor: () => ({ cancel }),
    mockRuntime: { cancel },
    managedCodingHarness: { cancelTurn: cleanup, hasLiveTurnCommands: () => false },
    detachCanceledTurnBookkeeping: vi.fn(),
    releaseTurnAttachmentCustody: release,
    quarantinedRuntimeKinds: new Set(),
    quarantinedRuntimeTasks: quarantine,
    teamCoordinator: { revokePendingHires: vi.fn() },
    notifyTurnEnded: notify,
    dispatchQueueTransition: dispatch,
    publish: vi.fn(),
    persistence: {
      listEventsAfter: history,
      getTurnCreatedAt: turns.getTurnCreatedAt.bind(turns),
      getActiveTurnId: (taskId: string) => (taskId === input.taskId ? active : null),
      isAutoStartedTurn: () => false,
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
      recordPersistentStopOutcome: recordEvidence,
      startNextQueued: () => null,
    },
  });
  // Capture the registered mutation, retaining its mailbox, operation cache and cleanup path.
  expect(() => router.register()).toThrow(registered);
  const stop = (operationId: string, payload = input) =>
    handler(payload, {}, { payload, taskId: payload.taskId, operationId });
  return {
    router,
    history,
    readTurn,
    release,
    quarantine,
    gate,
    idle: () => {
      active = null;
    },
    lookup,
    saved,
    recordEvidence,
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
  it('records only the matching Stop receipt once before publishing the canceled turn', async () => {
    const f = fixture();
    await f.stop('matched');
    await f.stop('matched');
    expect(f.recordEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...input, type: 'turn.completed', state: 'canceled', seq: 2 }),
      'matched',
      'stop_confirmed',
      'execution',
    );
  });

  it('does not report a successful Stop from another task’s receipt', async () => {
    const f = fixture();
    f.cancel.mockResolvedValueOnce({
      ...receipt,
      persistentStop: { taskId: 'other', operationId: 'execution' },
    });
    await f.stop('foreign');
    expect(f.recordEvidence).not.toHaveBeenCalled();
  });

  it('records a failed runtime stop as unconfirmed, never confirmed', async () => {
    const f = fixture();
    f.cancel.mockRejectedValueOnce(new Error('stop unconfirmed'));
    await f.stop('unconfirmed');
    expect(f.recordEvidence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ...input, state: 'canceled', seq: 2 }),
      'unconfirmed',
      'stop_unconfirmed',
    );
    expect(f.dispatch).not.toHaveBeenCalled();
  });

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

describe('retrying cleanup after a committed explicit cancellation', () => {
  it.each(['A', 'B'])('retries just the failed command cleanup on %s', async (id) => {
    const f = fixture();
    const stop = observe(f.router);
    f.cleanup.mockRejectedValueOnce(new Error('pending'));
    await f.stop('A');
    await Promise.all([f.stop(id), f.stop(id)]);
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(f.quarantine.has('task')).toBe(true);
  });
  it('retains only unfinished owners through another rejection', async () => {
    const f = fixture();
    f.cancel.mockRejectedValueOnce(Error('runtime'));
    f.cleanup.mockRejectedValueOnce(Error('command')).mockRejectedValueOnce(Error('again'));
    await f.stop('A');
    await f.stop('B');
    await f.stop('C');
    await f.stop('C');
    expect(f.cancel).toHaveBeenCalledTimes(2);
    expect(f.cleanup).toHaveBeenCalledTimes(3);
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it('does not consume the original retry on a conflict, wrong owner or closed gate', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValueOnce(Error('pending'));
    await f.stop('A');
    await expect(f.stop('A', { ...input, turnId: 'changed' })).rejects.toThrow(
      OperationConflictError,
    );
    await expect(f.stop('B', { ...input, taskId: 'other' })).rejects.toThrow(NotFoundError);
    f.gate.mockImplementationOnce(() => {
      throw Error('gate');
    });
    await expect(f.stop('A')).rejects.toThrow('gate');
    expect(f.cleanup).toHaveBeenCalledOnce();
    await f.stop('A');
    expect(f.cleanup).toHaveBeenCalledTimes(2);
  });
  it('retires a stale retry when a replacement owns the task', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValueOnce(Error('pending'));
    await f.stop('A');
    f.replace();
    await f.stop('A');
    f.idle();
    await f.stop('B');
    expect(f.cleanup).toHaveBeenCalledOnce();
  });
  it('does not arm a retry without a stored cancellation', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValueOnce(Error('pending'));
    f.finish.mockImplementationOnce(() => {
      f.idle();
      return { task: null, event: null };
    });
    await f.stop('A');
    await f.stop('A');
    expect(f.cleanup).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    'only releases the original lease after a false release (replacement %s)',
    async (replace) => {
      const f = fixture();
      const { lease: original, leases, release } = custodyFixture(f.router);
      const replacement = { id: 2 };
      await f.stop('A');
      expect(leases.get(input.turnId)).toBe(original);
      if (replace) leases.set(input.turnId, replacement);
      await f.stop('A');
      await f.stop('B');
      expect(leases.get(input.turnId)).toBe(replace ? replacement : undefined);
      expect(release).toHaveBeenCalledTimes(replace ? 1 : 2);
      expect(f.cancel).toHaveBeenCalledOnce();
      expect(f.cleanup).toHaveBeenCalledOnce();
      expect(f.dispatch).toHaveBeenCalledOnce();
    },
  );

  it.each(['missing', 'newer', 'different'])(
    'retires an invalidated cancellation (%s)',
    async (reason) => {
      const f = fixture();
      f.cleanup.mockRejectedValueOnce(Error('pending'));
      await f.stop('A');
      const terminal = f.history()[0]!;
      if (reason === 'missing') f.readTurn.mockReturnValueOnce(undefined);
      else if (reason === 'newer')
        f.history.mockReturnValueOnce([terminal, { ...terminal, type: 'turn.accepted', seq: 3 }]);
      else f.history.mockReturnValueOnce([{ ...terminal, state: 'completed' }]);
      await f.stop('A');
      await f.stop('A');
      expect(f.cleanup).toHaveBeenCalledOnce();
    },
  );
  it('keeps a failed action on a transient lookup error', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValueOnce(Error('pending'));
    await f.stop('A');
    f.history.mockImplementationOnce(() => {
      throw Error('read');
    });
    await expect(f.stop('A')).rejects.toThrow('read');
    expect(f.cleanup).toHaveBeenCalledOnce();
    await f.stop('A');
    expect(f.cleanup).toHaveBeenCalledTimes(2);
  });
});
function custodyFixture(router: IpcRouter, fail = true) {
  const lease = { id: 1 };
  const leases = new Map([[input.turnId, lease]]);
  const capabilities = new Map([[input.turnId, {}]]);
  const release = vi.fn(async () => true).mockResolvedValueOnce(!fail);
  Object.assign(router, {
    attachmentCustodyByTurn: leases,
    attachmentCapabilityByTurn: capabilities,
    attachmentCustodyStore: { release },
    releaseTurnAttachmentCustody: Reflect.get(IpcRouter.prototype, 'releaseTurnAttachmentCustody'),
  });
  return { lease, leases, capabilities, release };
}

// Exercise the real start guard. The synthetic Turn goes inactive at the
// workspace check, before any runtime or workspace access.
async function blockedAtStart(router: IpcRouter, taskId: string) {
  const target = router as unknown as {
    persistence: { getActiveTurnId: (id: string) => string | null };
    startSelectedRuntime: (turn: object, userChatInput: boolean) => Promise<void>;
  };
  const original = target.persistence.getActiveTurnId;
  const blocked = vi.fn();
  const check = vi.fn(async () => {
    target.persistence.getActiveTurnId = original;
  });
  Object.assign(router, {
    finishQuarantinedRuntimeStart: blocked,
    assertTurnWorkspaceHealthy: check,
  });
  target.persistence.getActiveTurnId = () => 'candidate';
  try {
    await target.startSelectedRuntime(
      {
        event: { taskId },
        turnId: 'candidate',
        runtimeKind: 'codex',
        skills: [],
        modelSelection: modelSelectionForRuntime('codex', 'synthetic'),
      },
      false,
    );
    expect(blocked.mock.calls.length + check.mock.calls.length).toBe(1);
    return blocked.mock.calls.length === 1;
  } finally {
    target.persistence.getActiveTurnId = original;
  }
}

describe('Stop quarantine scope', () => {
  it.each([
    [false, false, false],
    [false, false, true],
    [false, true, false],
    [false, true, true],
    [true, false, false],
    [true, false, true],
    [true, true, false],
    [true, true, true],
  ] as const)(
    'runtime failure %s, command failure %s, custody failure %s',
    async (runtime, command, custody) => {
      const f = fixture();
      const observed = observe(f.router);
      if (runtime) f.cancel.mockRejectedValueOnce(Error('runtime'));
      if (command) f.cleanup.mockRejectedValueOnce(Error('command'));
      const { leases, capabilities, release } = custodyFixture(f.router, custody);
      const router = f.router as unknown as {
        persistence: object;
        managedCodingHarness: object;
        taskRunningWork(task: string): { stopUnconfirmed?: boolean } | null;
      };
      Object.assign(router.persistence, { getTaskRecordedWork: () => ({}) });
      Object.assign(router.managedCodingHarness, { activeTaskCommandCount: () => 0 });
      Object.assign(router, { cliTeamWorkerRuntime: { unsettledWorkerCount: () => 0 } });
      await f.stop('A');
      expect(await blockedAtStart(f.router, 'other')).toBe(runtime);
      expect(await blockedAtStart(f.router, input.taskId)).toBe(runtime || command);
      expect(capabilities.size).toBe(0);
      expect(router.taskRunningWork(input.taskId)?.stopUnconfirmed ?? false).toBe(
        runtime || command,
      );
      expect(leases.has(input.turnId)).toBe(custody);
      expect(await observed.mock.results[0]?.value).toEqual({
        runtimeStopped: !runtime && !command,
        persistentStop:
          runtime || command
            ? undefined
            : { ...input, requestOperationId: 'A', runtimeOperationId: 'execution' },
      });
      await f.stop('A');
      await f.stop('B');
      expect(await blockedAtStart(f.router, 'other')).toBe(runtime);
      expect(await blockedAtStart(f.router, input.taskId)).toBe(runtime || command);
      expect(capabilities.size).toBe(0);
      expect(router.taskRunningWork(input.taskId)?.stopUnconfirmed ?? false).toBe(
        runtime || command,
      );
      expect(f.cancel).toHaveBeenCalledTimes(runtime ? 2 : 1);
      expect(f.cleanup).toHaveBeenCalledTimes(command ? 2 : 1);
      expect(release).toHaveBeenCalledTimes(custody ? 2 : 1);
      expect(leases.size).toBe(0);
      expect(f.dispatch).toHaveBeenCalledTimes(runtime || command ? 0 : 1);
      expect(observed).toHaveBeenCalledOnce();
      expect(f.notify).toHaveBeenCalledOnce();
    },
  );

  it('leaves custody with the store when a queued successor has already started', async () => {
    const f = fixture();
    const { lease, leases, capabilities, release } = custodyFixture(f.router);
    const queued = vi.fn(() => {
      f.replace();
      return null;
    });
    Object.assign(Reflect.get(f.router, 'persistence'), { startNextQueued: queued });
    await f.stop('A');
    await f.stop('A');
    f.idle();
    await f.stop('B');
    expect(queued).toHaveBeenCalledOnce();
    expect(leases.get(input.turnId)).toBe(lease);
    expect(capabilities.size).toBe(0);
    expect(release).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledOnce();
  });
  it('does not arm an implicit cancellation for cleanup replay', async () => {
    const f = fixture();
    const { leases, release } = custodyFixture(f.router);
    const cancel = Reflect.get(f.router, 'cancelRuntime');
    expect(await cancel.call(f.router, input.taskId, input.turnId)).toBe(true);
    f.idle();
    await f.stop('A');
    expect(leases.size).toBe(1);
    expect(release).toHaveBeenCalledOnce();
    expect(f.quarantine.size).toBe(0);
  });
  it('retains a rejected release without masking command failure', async () => {
    const f = fixture();
    f.cleanup.mockRejectedValueOnce(Error('command'));
    f.release.mockRejectedValueOnce(Error('cleanup')).mockRejectedValueOnce(Error('again'));
    await f.stop('A');
    expect(await blockedAtStart(f.router, 'other')).toBe(false);
    await f.stop('A');
    await f.stop('B');
    await f.stop('B');
    expect(f.cancel).toHaveBeenCalledOnce();
    expect(f.cleanup).toHaveBeenCalledTimes(2);
    expect(f.release).toHaveBeenCalledTimes(3);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.quarantine.has(input.taskId)).toBe(true);
  });
});

function withSessions() {
  const f = fixture();
  const make = (turnId: string, taskId = input.taskId) => {
    const entry = {
      turnId,
      taskId,
      state: 'running',
      terminationUnconfirmed: false,
      completion: Promise.resolve(),
      controller: { abort: vi.fn() },
    };
    entry.controller.abort.mockImplementation(() => {
      entry.state = 'canceled';
    });
    return entry;
  };
  const target = make(input.turnId),
    later = make('next'),
    foreign = make(input.turnId, 'other');
  const sessions = new Map([
    ['own', target],
    ['later', later],
    ['foreign', foreign],
  ]);
  const commands = Object.create(ManagedCommandSessions.prototype) as ManagedCommandSessions;
  Object.assign(commands, { sessions });
  const terminate = vi.spyOn(commands, 'terminateTurn');
  const harness = Object.create(ManagedCodingHarness.prototype) as ManagedCodingHarness;
  const finish = vi.fn();
  Object.assign(harness, { commandSessions: commands, finishTurn: finish });
  Object.assign(f.router, { managedCodingHarness: harness });
  return { ...f, target, later, foreign, sessions, make, terminate, finishTools: finish };
}

describe('commands left running after the answer', () => {
  it.each([false, true])('stops only the original owner, with successor %s', async (next) => {
    const f = withSessions();
    if (next) f.replace();
    else f.idle();
    await Promise.all([f.stop('A'), f.stop('A'), f.stop('B')]);
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    expect(f.later.controller.abort).not.toHaveBeenCalled();
    expect(f.foreign.controller.abort).not.toHaveBeenCalled();
    expect(f.terminate).toHaveBeenCalledExactlyOnceWith(input);
    for (const fn of [f.finishTools, f.cancel, f.notify, f.dispatch, f.finish, f.release])
      expect(fn).not.toHaveBeenCalled();
  });
  it('does not fall through to another cancellation after a rejected command attempt', async () => {
    const f = withSessions();
    f.terminate.mockRejectedValueOnce(Error('first')).mockRejectedValueOnce(Error('still running'));
    await f.stop('A');
    await f.stop('A');
    expect(f.terminate).toHaveBeenCalledTimes(2);
    expect(f.target.controller.abort).not.toHaveBeenCalled();
    await f.stop('B');
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    expect(f.quarantine.has(input.taskId)).toBe(true);
  });
  it('can reach the command when tool cleanup rejects before termination', async () => {
    const f = withSessions();
    f.finishTools
      .mockImplementationOnce(() => {
        throw Error('first');
      })
      .mockImplementationOnce(() => {
        throw Error('second');
      });
    await f.stop('A');
    await f.stop('A');
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    await f.stop('B');
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    expect(f.notify).toHaveBeenCalledOnce();
    expect(f.dispatch).not.toHaveBeenCalled();
  });
  it('only stops a command registered after the snapshot on another request', async () => {
    const f = withSessions();
    f.idle();
    let resolve!: () => void;
    f.target.completion = new Promise<void>((done) => {
      resolve = done;
    });
    let entered!: () => void;
    const stopping = new Promise<void>((done) => {
      entered = done;
    });
    f.target.controller.abort.mockImplementation(() => {
      f.target.state = 'canceled';
      entered();
    });
    const first = f.stop('A');
    await Promise.race([stopping, first]);
    const late = f.make(input.turnId);
    f.sessions.set('late', late);
    resolve();
    await first;
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    expect(late.controller.abort).not.toHaveBeenCalled();
    await f.stop('B');
    expect(late.controller.abort).toHaveBeenCalledOnce();
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
  });
  it('does not let a failed host retry conceal a different live command', async () => {
    const f = withSessions();
    f.cancel.mockRejectedValueOnce(Error('host'));
    await f.stop('A');
    const late = f.make(input.turnId);
    f.sessions.set('late', late);
    await f.stop('A');
    expect(late.controller.abort).toHaveBeenCalledOnce();
    expect(f.target.controller.abort).toHaveBeenCalledOnce();
    expect(f.cancel).toHaveBeenCalledTimes(2);
  });
});
