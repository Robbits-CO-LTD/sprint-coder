import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@sprint-coder/domain';

const electronMock = vi.hoisted(() => {
  type Handler = (...args: unknown[]) => void;
  class FakeUtilityProcess {
    readonly handlers = new Map<string, Handler[]>();
    readonly onceHandlers = new Map<string, Handler[]>();
    readonly messages: unknown[] = [];
    killed = false;

    once(event: string, handler: Handler): this {
      this.onceHandlers.set(event, [...(this.onceHandlers.get(event) ?? []), handler]);
      return this;
    }

    on(event: string, handler: Handler): this {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
      return this;
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.onceHandlers.get(event) ?? []) handler(...args);
      this.onceHandlers.delete(event);
      for (const handler of this.handlers.get(event) ?? []) handler(...args);
    }

    postMessage(message: unknown): void {
      this.messages.push(message);
    }

    kill(): boolean {
      this.killed = true;
      return true;
    }
  }

  const children: FakeUtilityProcess[] = [];
  const instances: string[] = [];
  return {
    children,
    instances,
    fork: vi.fn((_path: string, args: string[]) => {
      const child = new FakeUtilityProcess();
      children.push(child);
      instances.push(args[1]!);
      return child;
    }),
  };
});

vi.mock('electron', () => ({ utilityProcess: { fork: electronMock.fork } }));

import {
  RUNTIME_PROTOCOL_VERSION,
  runtimeImageManifestDigest,
  type RuntimeImageAttachmentManifestEntry,
} from '../runtime-host/protocol';
import { RuntimeHostClient } from './runtime-host';
import {
  toPublicImageAttachmentCapability,
  validateImageAttachmentCapabilitySnapshot,
} from './image-attachment-capability';
import { secureLogger } from './secure-logger';
import { RUNTIME_HOST_HELLO_TIMEOUT_MS } from '../runtime-host/probe-budget';

function emitReadyHello(
  index: number,
  emitSpawn = true,
  operationId = 'hello',
  overrides: Record<string, unknown> = {},
): void {
  const instanceId = electronMock.instances[index]!;
  if (emitSpawn) electronMock.children[index]!.emit('spawn');
  electronMock.children[index]!.emit('message', {
    protocolVersion: RUNTIME_PROTOCOL_VERSION,
    runtimeInstanceId: instanceId,
    taskId: '',
    turnId: '',
    seq: 1,
    operationId,
    type: 'hello',
    codexAvailable: true,
    codexReadiness: 'ready',
    codexModels: [{ id: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', description: 'test model' }],
    claudeAvailable: false,
    claudeReadiness: 'unavailable',
    claudeModels: [],
    ...overrides,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  electronMock.children.splice(0);
  electronMock.instances.splice(0);
  electronMock.fork.mockClear();
});

describe('RuntimeHostClient Grok capability', () => {
  it.each(['codex', 'claude'] as const)(
    'accepts %s initial and refreshed hello after a valid 10.7 second sequential probe',
    async (kind) => {
      vi.useFakeTimers();
      const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, kind);
      electronMock.children[0]!.emit('spawn');
      const initial = client.probe();
      await vi.advanceTimersByTimeAsync(10_700);
      const overrides =
        kind === 'claude'
          ? { claudeAvailable: true, claudeReadiness: 'ready', claudeModels: [] }
          : {};
      emitReadyHello(0, false, 'hello', overrides);
      await expect(initial).resolves.toMatchObject({ available: true, readiness: 'ready' });
      const refreshed = client.refreshCapabilityProbe();
      const operation = await pendingRefreshOperationId(client);
      await vi.advanceTimersByTimeAsync(10_700);
      emitReadyHello(0, false, operation, overrides);
      await expect(refreshed).resolves.toMatchObject({ available: true, readiness: 'ready' });
      client.dispose();
    },
  );

  it('keeps a bounded hello wait and refuses a late hello after expiry', async () => {
    vi.useFakeTimers();
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    electronMock.children[0]!.emit('spawn');
    const probe = client.probe();
    await vi.advanceTimersByTimeAsync(RUNTIME_HOST_HELLO_TIMEOUT_MS);
    await expect(probe).resolves.toMatchObject({ available: false });
    emitReadyHello(0, false);
    await expect(client.probe()).resolves.toMatchObject({ available: false });
    client.dispose();
  });

  it('launches Grok and selects only its capability fields', async () => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, 'grok');
    const models = [{ id: 'grok-code-fast-1', displayName: 'Grok', description: 'test' }];
    const cli = {
      source: 'path',
      executable: '/usr/local/bin/grok',
      version: 'grok 1.0.0 (abcdef1)',
      compatibility: 'verified',
      capabilities: ['version_probe'],
    };
    expect(electronMock.fork).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(['--runtime-kind', 'grok']),
      expect.objectContaining({ serviceName: 'Sprint Coder Runtime Host (Grok)' }),
    );
    emitReadyHello(0, true, 'hello', {
      grokAvailable: true,
      grokReadiness: 'authentication_required',
      grokModels: models,
      grokCli: cli,
    });
    await expect(client.probe()).resolves.toEqual({
      available: true,
      readiness: 'authentication_required',
      models,
      cli,
    });
    expect(await client.captureImageAttachmentCapability()).toMatchObject({
      runtimeKind: 'grok',
      modelIds: ['grok-code-fast-1'],
    });
    expect(client.currentImageAttachmentCapability().runtimeKind).toBe('grok');
    await expect(
      client.prepareImageAttachments({
        taskId: 'task-grok',
        turnId: 'turn-grok',
        selectionIdentity: 'a'.repeat(64),
        manifest: [],
        paths: [],
        manifestDigest: runtimeImageManifestDigest([]),
      }),
    ).rejects.toThrow();
    client.dispose();
  });

  it.each([false, true])(
    'never falls back to Codex when Grok is unavailable (legacy=%s)',
    async (legacy) => {
      const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, 'grok');
      emitReadyHello(0, true, 'hello', {
        codexCli: {
          source: 'path',
          executable: '/usr/local/bin/codex',
          version: 'codex 1.0.0',
          compatibility: 'verified',
          capabilities: ['app_server'],
        },
        ...(legacy ? {} : { grokAvailable: false, grokReadiness: 'unavailable', grokModels: [] }),
      });
      await expect(client.probe()).resolves.toEqual({
        ...(legacy ? {} : { cliNotDetected: true }),
        available: false,
        readiness: 'unavailable',
        models: [],
      });
      client.dispose();
    },
  );

  it('keeps the answered readiness when the probe could not confirm its CLI exit, and records one diagnostic (issue #581)', async () => {
    const warn = vi.spyOn(secureLogger, 'warn').mockImplementation(() => undefined);
    const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, 'grok');
    const models = [{ id: 'grok-4.7', displayName: 'Grok 4.7', description: 'test' }];
    emitReadyHello(0, true, 'hello', {
      grokAvailable: true,
      grokReadiness: 'ready',
      grokModels: models,
      grokProbeStopUnconfirmed: true,
    });
    await expect(client.probe()).resolves.toEqual({ available: true, readiness: 'ready', models });
    // A duplicate hello is ignored and does not add a second record.
    emitReadyHello(0, false, 'hello', {
      grokAvailable: true,
      grokReadiness: 'ready',
      grokModels: models,
      grokProbeStopUnconfirmed: true,
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      { readiness: 'ready' },
      expect.objectContaining({ event: 'runtime.probe.stop_unconfirmed', runtime: 'grok' }),
    );
    client.dispose();
  });

  it.each(['grok', 'codex', 'claude'] as const)(
    'detects the %s CLI again on request without restarting its host (issue #581)',
    async (kind) => {
      const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, kind);
      const fields = (readiness: string, models: unknown[]) =>
        kind === 'codex'
          ? { codexAvailable: true, codexReadiness: readiness, codexModels: models }
          : kind === 'claude'
            ? { claudeAvailable: true, claudeReadiness: readiness, claudeModels: models }
            : { grokAvailable: true, grokReadiness: readiness, grokModels: models };
      const models = [{ id: `${kind}-model`, displayName: 'Model', description: 'test' }];
      emitReadyHello(0, true, 'hello', fields('unavailable', []));
      await expect(client.probe()).resolves.toMatchObject({ readiness: 'unavailable' });

      const refreshed = client.refreshCapabilityProbe();
      const operationId = await pendingRefreshOperationId(client);
      await vi.waitFor(() =>
        expect(electronMock.children[0]!.messages).toContainEqual(
          expect.objectContaining({ type: 'hello', operationId }),
        ),
      );
      emitReadyHello(0, false, operationId, fields('ready', models));
      await expect(refreshed).resolves.toEqual({ available: true, readiness: 'ready', models });
      await expect(client.probe()).resolves.toEqual({
        available: true,
        readiness: 'ready',
        models,
      });
      expect(electronMock.fork).toHaveBeenCalledOnce();
      client.dispose();
    },
  );
});

describe('RuntimeHostClient image attachment capability state', () => {
  it('accepts one exact prepared receipt and emits a bound commit envelope', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const failures: unknown[] = [];
    const client = new RuntimeHostClient(
      () => undefined,
      (_taskId, _turnId, error) => failures.push(error),
    );
    emitReadyHello(0);
    const manifest: RuntimeImageAttachmentManifestEntry[] = [
      {
        id: 'attachment-1',
        mimeType: 'image/png',
        byteLength: 128,
        sha256: 'a'.repeat(64),
      },
    ];
    const manifestDigest = runtimeImageManifestDigest(manifest);
    const receiptPromise = client.prepareImageAttachments({
      taskId: 'task-1',
      turnId: 'turn-1',
      selectionIdentity: 'b'.repeat(64),
      manifest,
      paths: ['/custody/turn/001.png'],
      manifestDigest,
    });
    await Promise.resolve();
    const prepare = electronMock.children[0]!.messages.find(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'prepare_images',
    ) as { operationId: string } | undefined;
    expect(prepare).toBeDefined();
    electronMock.children[0]!.emit('message', {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: electronMock.instances[0],
      taskId: 'task-1',
      turnId: 'turn-1',
      seq: 1,
      operationId: prepare!.operationId,
      type: 'images_prepared',
      selectionIdentity: 'b'.repeat(64),
      manifestDigest,
      decodedByteLength: 128,
    });
    const receipt = await receiptPromise;
    client.start(
      'task-1',
      'turn-1',
      'inspect',
      null,
      'gpt-5.6-sol',
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
      undefined,
      undefined,
      undefined,
      'read-only',
      [],
      undefined,
      receipt,
    );
    await Promise.resolve();
    expect(
      electronMock.children[0]!.messages.some(
        (message) =>
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'commit_images' &&
          'operationId' in message &&
          message.operationId === prepare!.operationId &&
          'selectionIdentity' in message &&
          message.selectionIdentity === 'b'.repeat(64) &&
          'manifestDigest' in message &&
          message.manifestDigest === manifestDigest,
      ),
    ).toBe(true);
    client.start(
      'task-1',
      'turn-1',
      'duplicate',
      null,
      'gpt-5.6-sol',
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
      undefined,
      undefined,
      undefined,
      'read-only',
      [],
      undefined,
      receipt,
    );
    expect(failures).toHaveLength(1);
    client.dispose();
  });

  it('cancels a prepared pre-commit phase and invalidates its receipt', async () => {
    const failures: unknown[] = [];
    const client = new RuntimeHostClient(
      () => undefined,
      (_taskId, _turnId, error) => failures.push(error),
    );
    emitReadyHello(0);
    const manifest: RuntimeImageAttachmentManifestEntry[] = [
      {
        id: 'attachment-1',
        mimeType: 'image/png',
        byteLength: 128,
        sha256: 'a'.repeat(64),
      },
    ];
    const manifestDigest = runtimeImageManifestDigest(manifest);
    const receiptPromise = client.prepareImageAttachments({
      taskId: 'task-cancel',
      turnId: 'turn-cancel',
      selectionIdentity: 'b'.repeat(64),
      manifest,
      paths: ['/custody/turn/001.png'],
      manifestDigest,
    });
    await Promise.resolve();
    const prepare = electronMock.children[0]!.messages.find(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        message.type === 'prepare_images',
    ) as { operationId: string } | undefined;
    electronMock.children[0]!.emit('message', {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: electronMock.instances[0],
      taskId: 'task-cancel',
      turnId: 'turn-cancel',
      seq: 1,
      operationId: prepare!.operationId,
      type: 'images_prepared',
      selectionIdentity: 'b'.repeat(64),
      manifestDigest,
      decodedByteLength: 128,
    });
    const receipt = await receiptPromise;
    client.start(
      'task-cancel',
      'turn-cancel',
      'plain start must fail',
      null,
      'gpt-5.6-sol',
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
    );
    expect(failures).toHaveLength(1);
    let settledCancels = 0;
    const firstCancel = client.cancel('task-cancel', 'turn-cancel').then((receipt) => {
      settledCancels += 1;
      return receipt;
    });
    const secondCancel = client.cancel('task-cancel', 'turn-cancel').then((receipt) => {
      settledCancels += 1;
      return receipt;
    });
    await Promise.resolve();
    expect(settledCancels).toBe(0);
    electronMock.children[0]!.emit('message', {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: electronMock.instances[0],
      taskId: 'task-cancel',
      turnId: 'turn-cancel',
      seq: 2,
      operationId: prepare!.operationId,
      type: 'stopped',
      forced: false,
    });
    await expect(Promise.all([firstCancel, secondCancel])).resolves.toEqual([
      expect.objectContaining({ turnId: 'turn-cancel', forced: false }),
      expect.objectContaining({ turnId: 'turn-cancel', forced: false }),
    ]);
    client.start(
      'task-cancel',
      'turn-cancel',
      'inspect',
      null,
      'gpt-5.6-sol',
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
      undefined,
      undefined,
      undefined,
      'read-only',
      [],
      undefined,
      receipt,
    );
    expect(failures).toHaveLength(2);
    client.dispose();
  });

  it('ignores duplicate hello and asynchronously refreshes an expired observation', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const client = new RuntimeHostClient(
      () => undefined,
      () => undefined,
    );
    emitReadyHello(0);
    const first = await client.captureImageAttachmentCapability();
    expect(first).toMatchObject({
      available: true,
      readiness: 'ready',
      runtimeInstanceId: electronMock.instances[0],
      capturedAtMs: 1_000,
    });

    emitReadyHello(0, false);
    expect(client.currentImageAttachmentCapability().readinessRevision).toBe(
      first.readinessRevision,
    );
    vi.mocked(Date.now).mockReturnValue(20_000);
    const refreshedCapture = client.captureImageAttachmentCapability();
    const refreshOperationId = await pendingRefreshOperationId(client);
    emitReadyHello(0, false, refreshOperationId);
    const second = await refreshedCapture;
    expect(second).toMatchObject({ capturedAtMs: 20_000, runtimeKind: 'codex' });
    expect(second.readinessRevision).toBeGreaterThan(first.readinessRevision);
    client.dispose();
  });

  it('settles a pending probe unavailable on dispose and ignores a late hello', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const client = new RuntimeHostClient(
      () => undefined,
      () => undefined,
    );
    const capture = client.captureImageAttachmentCapability();
    client.dispose();
    const disposed = await capture;
    expect(disposed).toMatchObject({ available: false, readiness: 'unavailable' });
    const revision = client.currentImageAttachmentCapability().readinessRevision;
    emitReadyHello(0);
    expect(client.currentImageAttachmentCapability().readinessRevision).toBe(revision);
  });

  it('settles an expired refresh when an unconfirmed stop restarts the host', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const client = new RuntimeHostClient(
      () => undefined,
      () => undefined,
    );
    emitReadyHello(0);
    await client.captureImageAttachmentCapability();
    vi.mocked(Date.now).mockReturnValue(20_000);
    const capture = client.captureImageAttachmentCapability();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    (
      client as unknown as {
        restartHostAfterUnconfirmedStop(error: Error): void;
      }
    ).restartHostAfterUnconfirmedStop(new Error('injected restart'));
    await expect(capture).resolves.toMatchObject({
      available: false,
      readiness: 'unavailable',
      runtimeInstanceId: electronMock.instances[1],
    });
    client.dispose();
  });

  it('invalidates on dispose and publishes one coherent replacement instance after exit', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const client = new RuntimeHostClient(
      () => undefined,
      () => undefined,
    );
    emitReadyHello(0);
    const first = await client.captureImageAttachmentCapability();

    electronMock.children[0]!.emit('exit', 1);
    const replacementCapture = client.captureImageAttachmentCapability();
    expect(electronMock.children).toHaveLength(2);
    vi.mocked(Date.now).mockReturnValue(2_000);
    emitReadyHello(1);
    const replacement = await replacementCapture;
    expect(replacement).toMatchObject({
      available: true,
      runtimeInstanceId: electronMock.instances[1],
      capturedAtMs: 2_000,
    });
    expect(replacement.runtimeInstanceId).not.toBe(first.runtimeInstanceId);
    expect(replacement.readinessRevision).toBeGreaterThan(first.readinessRevision);

    client.dispose();
    const invalidated = client.currentImageAttachmentCapability();
    expect(invalidated.runtimeInstanceId).toBe(replacement.runtimeInstanceId);
    expect(invalidated.readinessRevision).toBeGreaterThan(replacement.readinessRevision);
    expect(electronMock.children[1]!.killed).toBe(true);
  });

  it('ignores a late response from a timed-out refresh generation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const client = new RuntimeHostClient(
      () => undefined,
      () => undefined,
    );
    emitReadyHello(0);
    await client.captureImageAttachmentCapability();

    vi.setSystemTime(20_000);
    const firstCapture = client.captureImageAttachmentCapability();
    const firstOperation = await pendingRefreshOperationId(client);
    await vi.advanceTimersByTimeAsync(RUNTIME_HOST_HELLO_TIMEOUT_MS);
    await expect(firstCapture).resolves.toMatchObject({ available: false });

    vi.setSystemTime(80_000);
    let secondSettled = false;
    const secondCapture = client.captureImageAttachmentCapability().then((value) => {
      secondSettled = true;
      return value;
    });
    const secondOperation = await pendingRefreshOperationId(client);
    expect(secondOperation).not.toBe(firstOperation);
    emitReadyHello(0, false, firstOperation);
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    emitReadyHello(0, false, secondOperation);
    await expect(secondCapture).resolves.toMatchObject({
      available: true,
      capturedAtMs: 80_000,
    });
    client.dispose();
  });
});

it('clamps a saved Codex effort for the actual model of each dispatched turn', async () => {
  const client = new RuntimeHostClient(vi.fn(), vi.fn());
  const high = { id: 'high', description: '' };
  const ultra = { id: 'ultra', description: '' };
  emitReadyHello(0, true, 'hello', {
    codexModels: [
      {
        id: 'gpt-basic',
        displayName: 'Basic',
        description: '',
        defaultEffort: 'high',
        efforts: [high],
      },
      { id: 'gpt-advanced', displayName: 'Advanced', description: '', efforts: [high, ultra] },
    ],
  });
  const catalog = new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null });
  try {
    for (const model of ['gpt-advanced', 'gpt-basic']) {
      expect(
        client.start(
          'task-a',
          `turn-${model}`,
          'Test',
          null,
          model,
          catalog,
          undefined,
          undefined,
          'ultra',
        ),
      ).toBe(true);
    }
    await Promise.resolve();
    expect(electronMock.children[0]!.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'start', model: 'gpt-advanced', effort: 'ultra' }),
        expect.objectContaining({ type: 'start', model: 'gpt-basic', effort: 'high' }),
      ]),
    );
  } finally {
    client.dispose();
  }
});

describe('RuntimeHostClient Team process binding', () => {
  async function startTeamTurn(client: RuntimeHostClient): Promise<Record<string, unknown>> {
    const accepted = client.start(
      'task-team',
      'turn-team',
      'coordinate',
      null,
      'gpt-5.6-sol',
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
      undefined,
      {
        socketPath: '/tmp/team.sock',
        token: 'a'.repeat(64),
        guidance: 'team',
        toolNames: ['team_get_status'],
      },
    );
    expect(accepted).toBe(true);
    await Promise.resolve();
    const start = electronMock.children[0]!.messages.find(
      (message) =>
        typeof message === 'object' &&
        message !== null &&
        'turnId' in message &&
        message.turnId === 'turn-team',
    ) as Record<string, unknown> | undefined;
    expect(start).toBeDefined();
    return start!;
  }

  it('binds the reported CLI identity before accepting a Team runtime start', async () => {
    const failures: unknown[] = [];
    const bindings: unknown[] = [];
    const client = new RuntimeHostClient(
      () => undefined,
      (_taskId, _turnId, error) => failures.push(error),
      undefined,
      undefined,
      'codex',
      undefined,
      (taskId, turnId, identity) => {
        bindings.push({ taskId, turnId, identity });
        return true;
      },
    );
    emitReadyHello(0);
    const start = await startTeamTurn(client);
    const common = {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: electronMock.instances[0],
      taskId: 'task-team',
      turnId: 'turn-team',
      operationId: start['operationId'],
    };
    electronMock.children[0]!.emit('message', {
      ...common,
      seq: 1,
      type: 'runtime_process',
      processIdentity: { pid: 123, parentPid: 12, startIdentity: 'start-123' },
    });
    electronMock.children[0]!.emit('message', {
      ...common,
      seq: 2,
      type: 'started',
      acceptedContextFragmentIds: (start['contextFragments'] as Array<{ id: string }>).map(
        ({ id }) => id,
      ),
      acceptedProjectItemIds: (start['projectItems'] as Array<{ id: string }>).map(({ id }) => id),
      acceptedProjectSnapshotDigest: start['projectSnapshotDigest'],
      acceptedPayloadDigest: start['payloadDigest'],
    });

    expect(bindings).toEqual([
      {
        taskId: 'task-team',
        turnId: 'turn-team',
        identity: { pid: 123, parentPid: 12, startIdentity: 'start-123' },
      },
    ]);
    expect(failures).toEqual([]);
    client.dispose();
  });

  it('fails closed when started arrives before a peer-bound runtime identity', async () => {
    const failures: Array<{ code?: string }> = [];
    const client = new RuntimeHostClient(
      () => undefined,
      (_taskId, _turnId, error) => failures.push(error),
      undefined,
      undefined,
      'codex',
      undefined,
      () => true,
    );
    emitReadyHello(0);
    const start = await startTeamTurn(client);
    electronMock.children[0]!.emit('message', {
      protocolVersion: RUNTIME_PROTOCOL_VERSION,
      runtimeInstanceId: electronMock.instances[0],
      taskId: 'task-team',
      turnId: 'turn-team',
      operationId: start['operationId'],
      seq: 1,
      type: 'started',
      acceptedContextFragmentIds: [],
      acceptedProjectItemIds: [],
      acceptedProjectSnapshotDigest: null,
      acceptedPayloadDigest: start['payloadDigest'],
    });

    expect(failures).toEqual([expect.objectContaining({ code: 'RUNTIME_PROTOCOL_ERROR' })]);
    await Promise.resolve();
    expect(
      electronMock.children[0]!.messages.some(
        (message) =>
          typeof message === 'object' &&
          message !== null &&
          'type' in message &&
          message.type === 'cancel' &&
          'turnId' in message &&
          message.turnId === 'turn-team',
      ),
    ).toBe(true);
    client.dispose();
  });
});

async function pendingRefreshOperationId(client: RuntimeHostClient): Promise<string> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await Promise.resolve();
    const operationId = (client as unknown as { expectedProbeOperationId: string | null })
      .expectedProbeOperationId;
    if (operationId?.startsWith('capability-refresh:')) return operationId;
  }
  throw new Error('refresh probe did not start');
}

describe('Codex persistent dispatch', () => {
  const model = 'gpt-6.3-astra';
  const astra = {
    id: model,
    displayName: 'Astra',
    description: 'test',
    efforts: [
      { id: 'persistent', description: 'long' },
      { id: 'high', description: 'normal' },
    ],
    defaultEffort: 'persistent',
  };
  it.each([
    { models: [] },
    { models: [{ ...astra, id: 'other' }] },
    { models: [{ ...astra, efforts: undefined, defaultEffort: undefined }] },
  ])('does not issue a revision for an unsupported catalog %j', ({ models }) => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    emitReadyHello(0, true, 'hello', { codexModels: models });
    expect(client.persistentRevision()).toBeUndefined();
    client.dispose();
  });
  it('binds a reselected persistent image commit to the refreshed CLI and image generation', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    const child = electronMock.children[0]!;
    const selection = {
      taskId: 'task',
      runtimeKind: 'codex' as const,
      model,
      modelSelection: {
        connectionId: 'builtin:codex-cli',
        requestedProvider: 'openai',
        requestedModel: model,
      },
    };
    emitReadyHello(0, true, 'hello', { codexModels: [astra] });
    const previous = client.persistentRevision();
    const imageIdentity = async () =>
      toPublicImageAttachmentCapability(
        selection,
        await client.captureImageAttachmentCapability(),
        client.currentImageAttachmentCapability(),
        Date.now(),
      ).selectionIdentity;
    const oldImage = await imageIdentity();
    expect(oldImage).toBeTruthy();
    clock.mockReturnValue(6001);
    const refresh = imageIdentity();
    emitReadyHello(0, false, await pendingRefreshOperationId(client), { codexModels: [astra] });
    const current = await refresh;
    if (!current) throw new Error('missing refreshed image selection');
    expect(current).not.toBe(oldImage);
    const revision = client.persistentRevision();
    expect(revision).toBeTruthy();
    expect(revision).not.toBe(previous);
    clock.mockReturnValue(11000);
    const snapshot = await client.captureImageAttachmentCapability();
    const valid = (expectedSelectionIdentity: string, nowMs = Date.now()) =>
      validateImageAttachmentCapabilitySnapshot({
        selection,
        snapshot,
        current: client.currentImageAttachmentCapability(),
        expectedSelectionIdentity,
        nowMs,
      });
    expect(valid(oldImage!)).toBe(false);
    expect(valid(current, 11002)).toBe(false);
    expect(valid(current)).toBe(true);
    const manifest = [
      { id: 'one', mimeType: 'image/png' as const, byteLength: 128, sha256: 'a'.repeat(64) },
    ];
    const manifestDigest = runtimeImageManifestDigest(manifest);
    const receipt = client.prepareImageAttachments({
      taskId: 'task',
      turnId: 'turn',
      selectionIdentity: current,
      manifest,
      manifestDigest,
      paths: ['/custody/turn/001.png'],
    });
    await Promise.resolve();
    const prepare = child.messages.at(-1);
    expect(prepare).toMatchObject({ type: 'prepare_images', selectionIdentity: current });
    child.emit('message', {
      ...(prepare as object),
      type: 'images_prepared',
      decodedByteLength: 128,
      seq: 1,
    });
    const prepared = await receipt;
    const catalog = new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null });
    const send = (generation: string | undefined) =>
      client.start(
        'task',
        'turn',
        'image',
        null,
        model,
        catalog,
        undefined,
        undefined,
        'high',
        'read-only',
        [],
        undefined,
        prepared,
        undefined,
        generation,
      );
    expect(() => send(previous)).toThrow();
    expect(send(revision)).toBe(true);
    await Promise.resolve();
    expect(child.messages.at(-1)).toMatchObject({
      type: 'commit_images',
      selectionIdentity: current,
      effort: 'persistent',
      manifestDigest,
    });
    client.dispose();
  });

  it('does not reject Auto because of another model default or forward a stored persistent effort', async () => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    emitReadyHello(0, true, 'hello', {
      codexModels: [astra, { id: 'standard', description: '', displayName: 'Standard' }],
    });
    const catalog = new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null });
    expect(
      client.start(
        'task',
        'auto-turn',
        'text',
        null,
        'auto',
        catalog,
        undefined,
        undefined,
        'persistent',
      ),
    ).toBe(true);
    await Promise.resolve();
    const message = electronMock.children[0]!.messages.at(-1);
    expect(message).toMatchObject({ type: 'start', model: 'auto' });
    expect(message).not.toHaveProperty('effort');
    client.dispose();
  });

  it.each([
    'stopped',
    'exit',
    'stale',
    'completed',
    'ordinary',
    'pending',
    'forced',
    'timeout',
    'exit-only',
    'no-waiter',
    'uncanceled',
    'completed-exit',
    'ordinary-exit',
    'pending-exit',
    'automatic-exit',
    'automatic-stopped',
  ] as const)('only confirms a fresh matching persistent stop (%s)', async (scenario) => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    const child = electronMock.children[0]!;
    emitReadyHello(0, true, 'hello', { codexModels: [astra] });
    const revision = client.persistentRevision();
    expect(revision).toBeTruthy();
    await expect(client.cancel('task', 'absent')).resolves.not.toHaveProperty('persistentStop');
    client.start(
      'task',
      'turn',
      'text',
      null,
      model,
      new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null }),
      undefined,
      undefined,
      'persistent',
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      scenario.startsWith('ordinary') ? undefined : revision,
    );
    await Promise.resolve();
    const start = child.messages.at(-1) as Record<string, unknown>;
    expect(start).toMatchObject({ type: 'start', turnId: 'turn' });
    const send = (seq: number, fields: Record<string, unknown>) =>
      child.emit('message', { ...start, seq, ...fields });
    const accepted = { type: 'event', event: { type: 'persistent_accepted', startedAtMs: 10 } };
    if (!scenario.startsWith('pending')) send(1, accepted);
    const exit = { type: 'exit', canceled: true, code: -1 };
    if (scenario === 'no-waiter') {
      send(2, exit);
      await expect(client.cancel('task', 'turn')).resolves.not.toHaveProperty('persistentStop');
      client.dispose();
      return;
    }
    if (scenario.startsWith('automatic')) {
      send(2, {
        type: 'started',
        acceptedContextFragmentIds: ['mismatch'],
        acceptedProjectItemIds: [],
        acceptedProjectSnapshotDigest: null,
        acceptedPayloadDigest: start['payloadDigest'],
      });
      await Promise.resolve();
      expect(child.messages.at(-1)).toMatchObject({ type: 'cancel' });
    }
    if (scenario === 'timeout') vi.useFakeTimers();
    const first = client.cancel('task', 'turn');
    const second = client.cancel('task', 'turn');
    if (scenario.startsWith('pending')) send(1, accepted);
    if (scenario.startsWith('completed'))
      send(2, { type: 'event', event: { type: 'completed', finalText: 'done' } });
    const stopped = { type: 'stopped', forced: false };
    const resolved = vi.fn();
    void first.then(resolved, resolved);
    send(3, { ...stopped, operationId: 'wrong' });
    send(3, { ...exit, operationId: 'wrong' });
    send(3, { ...exit, taskId: 'other' });
    send(3, { ...exit, turnId: 'other' });
    send(1, exit);
    await Promise.resolve();
    expect(resolved).not.toHaveBeenCalled();
    if (scenario === 'forced' || scenario === 'timeout') {
      if (scenario === 'forced') send(4, { ...stopped, forced: true });
      else {
        vi.advanceTimersByTime(10000);
        vi.useRealTimers();
      }
      send(5, exit);
      await expect(first).rejects.toThrow(/not .*confirmed/);
      await expect(second).rejects.toThrow(/not .*confirmed/);
      client.dispose();
      return;
    }
    if (scenario === 'uncanceled') send(3, { ...exit, canceled: false, code: 0 });
    else if (scenario.startsWith('exit') || scenario.endsWith('-exit')) send(3, exit);
    if (scenario !== 'exit-only') send(scenario === 'stale' ? 1 : 4, stopped);
    if (scenario === 'stopped') send(5, exit);
    for (const receipt of await Promise.all([first, second])) {
      if (scenario === 'stopped' || scenario === 'exit' || scenario === 'exit-only')
        expect(receipt).toMatchObject({
          persistentStop: { taskId: 'task', operationId: start['operationId'] },
        });
      else expect(receipt).not.toHaveProperty('persistentStop');
    }
    client.dispose();
  });

  it('rejects stale generations and only accepts the matching operation once', async () => {
    const emit = vi.fn();
    const client = new RuntimeHostClient(emit, vi.fn());
    const child = electronMock.children[0]!;
    const catalog = new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null });
    emitReadyHello(0, true, 'hello', { codexModels: [astra] });
    const revision = client.persistentRevision();
    expect(revision).toBeTruthy();
    const start = (id: string, rev?: string, limit?: number) =>
      client.start(
        'task',
        id,
        'text',
        null,
        model,
        catalog,
        undefined,
        undefined,
        'persistent',
        undefined,
        [],
        undefined,
        undefined,
        undefined,
        rev,
        limit,
      );
    expect(() => start('invalid', undefined, 120000)).toThrow();
    expect(() => start('zero', revision, 0)).toThrow();
    start('normal');
    start('direct', revision, 120000);
    start('long', revision, 86400000);
    start('next');
    await Promise.resolve();
    const starts = child.messages.filter(
      (msg): msg is Record<string, unknown> =>
        typeof msg === 'object' && msg !== null && 'type' in msg && msg.type === 'start',
    );
    expect(starts.map((s) => s['effort'])).toEqual(['high', 'persistent', 'persistent', 'high']);
    expect(starts.map((s) => s['persistentTotalMs'])).toEqual([
      undefined,
      120000,
      86400000,
      undefined,
    ]);
    const event = { type: 'persistent_accepted', deadlineAtMs: Date.now() + 120000 };
    for (const raw of [starts[0], { ...starts[1], operationId: 'wrong' }, starts[1]])
      child.emit('message', { ...raw, seq: 1, type: 'event', event });
    child.emit('message', { ...starts[1], seq: 2, type: 'event', event });
    expect(emit).toHaveBeenCalledExactlyOnceWith('task', 'direct', event);
    const refreshed = client.refreshCapabilityProbe();
    expect(() => start('during', revision)).toThrow();
    emitReadyHello(0, false, await pendingRefreshOperationId(client), { codexModels: [astra] });
    await refreshed;
    expect(client.persistentRevision()).not.toBe(revision);
    expect(() => start('stale', revision)).toThrow();
    client.dispose();
  });
});
