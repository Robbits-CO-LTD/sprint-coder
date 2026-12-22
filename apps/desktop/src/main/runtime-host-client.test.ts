import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolRegistry, createToolDefinition, createToolId } from '@sprint-coder/domain';

class FakeUtilityProcess extends EventEmitter {
  readonly messages: unknown[] = [];
  readonly kill = vi.fn();

  postMessage(message: unknown): void {
    this.messages.push(message);
  }
}

const children: FakeUtilityProcess[] = [];

vi.mock('electron', () => ({
  utilityProcess: {
    fork: vi.fn(() => {
      const child = new FakeUtilityProcess();
      children.push(child);
      return child;
    }),
  },
}));

import { RuntimeHostClient } from './runtime-host';
import { ToolInputSchemaMismatchError } from './tool-broker';
import { whenToolResultDelivered } from './tool-result-delivery';

function emptyCatalog() {
  return new ToolRegistry().createSnapshot({ providerId: 'codex', workspaceId: null });
}

function managedCatalog() {
  const registry = new ToolRegistry();
  registry.register(
    createToolDefinition({
      toolId: createToolId({
        provider: 'builtin',
        namespace: 'workspace',
        name: 'read',
        version: '1',
      }),
      providerName: 'read_file',
      kind: 'fileRead',
      schemaVersion: 1,
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      outputSchema: { type: 'object' },
      sideEffect: 'read',
      risk: 'low',
      requiredCapabilities: ['workspace.read'],
      executionTarget: 'main',
      implementationKind: 'built-in',
      priority: 1,
      workspaceBinding: { kind: 'any' },
      providerCompatibility: ['*'],
    }),
  );
  return registry.createSnapshot({ providerId: 'codex', workspaceId: 'workspace-1' });
}

describe('RuntimeHostClient start acknowledgement', () => {
  it('tells the host when the first tool of a Turn starts and the last one ends', async () => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, 'claude');
    const child = children[0]!;
    child.emit('spawn');
    expect(client.hostToolStarted('turn-1')).toBeUndefined();
    client.start('task-1', 'turn-1', 'inspect', null, 'auto', emptyCatalog());
    const sent = async () => {
      await Promise.resolve();
      return child.messages.flatMap((message) =>
        messageType(message) === 'host_tools' ? [(message as { running: boolean }).running] : [],
      );
    };
    const first = client.hostToolStarted('turn-1')!;
    const second = client.hostToolStarted('turn-1')!;
    first();
    expect(await sent()).toEqual([true]);
    second();
    expect(await sent()).toEqual([true, false]);
    client.dispose();
  });

  it.each(['codex', 'claude'] as const)(
    'retains %s failed-turn ownership until stop confirmation and rejects uncertainty',
    async (kind) => {
      vi.useFakeTimers();
      const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, kind);
      const child = children[0]!;
      child.emit('spawn');
      client.start('task-error', 'turn-error', 'inspect', null, 'auto', emptyCatalog());
      await Promise.resolve();
      const start = child.messages.find((message) => messageType(message) === 'start') as Record<
        string,
        unknown
      >;
      child.emit('message', {
        ...start,
        type: 'error',
        seq: 1,
        error: { code: 'RUNTIME_FAILED', userMessage: 'synthetic failure', retryable: true },
      });
      let settled = false;
      const stopped = client.cancel('task-error', 'turn-error').finally(() => {
        settled = true;
      });
      const rejected = expect(stopped).rejects.toThrow('stop could not be confirmed');
      await Promise.resolve();
      expect(settled).toBe(false);
      child.emit('message', {
        ...start,
        type: 'error',
        seq: 2,
        error: {
          code: 'RUNTIME_STOP_UNCONFIRMED',
          userMessage: 'synthetic uncertainty',
          retryable: false,
        },
      });
      await rejected;
      expect(client.start('task-new', 'turn-new', 'retry', null, 'auto', emptyCatalog())).toBe(
        false,
      );
      client.dispose();
    },
  );
  it.each(['forced', 'dispose', 'timeout'] as const)(
    'rejects all joined cancellation callers after %s without leaving pending work',
    async (mode) => {
      vi.useFakeTimers();
      const client = new RuntimeHostClient(vi.fn(), vi.fn());
      const child = children[0]!;
      child.emit('spawn');
      client.start('task-stop', 'turn-stop', 'inspect', null, 'auto', emptyCatalog());
      await Promise.resolve();
      const start = child.messages.find((message) => messageType(message) === 'start') as Record<
        string,
        unknown
      >;
      const results = [
        client.cancel('task-stop', 'turn-stop'),
        client.cancel('task-stop', 'turn-stop'),
      ].map((promise) =>
        promise.then(
          () => 'resolved',
          () => 'rejected',
        ),
      );
      let settled: string[] | undefined;
      void Promise.all(results).then((value) => {
        settled = value;
      });
      if (mode === 'forced')
        child.emit('message', { ...start, type: 'stopped', seq: 1, forced: true });
      if (mode === 'dispose') client.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(settled).toEqual(['rejected', 'rejected']);
      child.emit('message', { ...start, type: 'stopped', seq: 2, forced: false });
      client.dispose();
    },
  );
  afterEach(() => {
    children.length = 0;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('fails once, requests cancellation, and kills a host that never acknowledges either', async () => {
    vi.useFakeTimers();
    const failed = vi.fn();
    const client = new RuntimeHostClient(vi.fn(), failed);
    const child = children[0]!;
    child.emit('spawn');

    expect(client.start('task-1', 'turn-1', 'hello', null, 'auto', emptyCatalog())).toBe(true);
    await Promise.resolve();
    expect(child.messages.map(messageType)).toEqual(['hello', 'start']);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0]?.[2]).toMatchObject({ code: 'RUNTIME_PROTOCOL_ERROR' });
    expect(failed.mock.calls[0]?.[3]).toMatchObject({
      failureStage: 'protocol_error',
      runtimeKind: 'codex',
      reasonCode: 'runtime_start_timeout',
    });
    expect(child.messages.map(messageType)).toEqual(['hello', 'start', 'cancel']);

    const stopTimeout =
      process.platform === 'linux' || process.platform === 'darwin' ? 9_000 : 5_000;
    await vi.advanceTimersByTimeAsync(stopTimeout - 1);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
    client.dispose();
  });

  it('does not include the removed Codex user-config policy in start envelopes', async () => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn());
    const child = children[0]!;
    child.emit('spawn');

    client.start('task-policy', 'turn-policy', 'hello', null, 'auto', emptyCatalog());
    await Promise.resolve();
    const first = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    expect(first).not.toHaveProperty('codexConfigPolicy');
    client.dispose();
  });

  it.each(['codex', 'claude', 'grok'] as const)(
    'fails a rejected %s start once and ignores late or duplicate terminal responses',
    async (runtimeKind) => {
      vi.useFakeTimers();
      const failed = vi.fn();
      const client = new RuntimeHostClient(vi.fn(), failed, undefined, undefined, runtimeKind);
      const child = children[0]!;
      child.emit('spawn');

      client.start(
        'task-reject',
        'turn-reject',
        'PROMPT_CANARY_182 TOKEN_CANARY_182 ENV_CANARY_182 CREDENTIAL_CANARY_182',
        null,
        'auto',
        emptyCatalog(),
      );
      await Promise.resolve();
      const start = child.messages.find((message) => messageType(message) === 'start') as Record<
        string,
        unknown
      >;
      const rejected = {
        protocolVersion: start['protocolVersion'],
        runtimeInstanceId: start['runtimeInstanceId'],
        taskId: start['taskId'],
        turnId: start['turnId'],
        operationId: start['operationId'],
        seq: 1,
        type: 'error',
        error: {
          code: 'RUNTIME_PROTOCOL_ERROR',
          userMessage: 'Runtime HostがTurn開始入力を拒否しました。',
          retryable: false,
        },
        rejection: {
          reasonCode: 'invalid_project_context_authority',
          itemKind: 'instruction',
          authority: 'none',
        },
      };

      child.emit('message', rejected);
      child.emit('message', rejected);
      child.emit('message', { ...rejected, seq: 2, type: 'exit', code: 1, canceled: false });
      await vi.advanceTimersByTimeAsync(20_000);

      expect(failed).toHaveBeenCalledOnce();
      expect(failed.mock.calls[0]?.[3]).toMatchObject({
        failureStage: 'protocol_error',
        runtimeKind,
        reasonCode: 'invalid_project_context_authority',
      });
      const diagnosticJson = JSON.stringify(failed.mock.calls[0]?.[3]);
      for (const canary of [
        'PROMPT_CANARY_182',
        'TOKEN_CANARY_182',
        'ENV_CANARY_182',
        'CREDENTIAL_CANARY_182',
      ])
        expect(diagnosticJson).not.toContain(canary);
      client.dispose();
    },
  );

  it.each(['codex', 'claude', 'grok'] as const)(
    'posts assistant and user Memory as valid %s starts without authority upgrades',
    async (runtimeKind) => {
      const failed = vi.fn();
      const client = new RuntimeHostClient(vi.fn(), failed, undefined, undefined, runtimeKind);
      const child = children[0]!;
      child.emit('spawn');
      const projectItems = [
        {
          id: 'assistant-memory',
          kind: 'memory' as const,
          authority: 'none' as const,
          localOnly: false,
          content: 'assistant memory',
          sealedDigest: 'a'.repeat(64),
          sourceTaskId: null,
          sourceTurnId: null,
          sourceReferenceId: null,
          capturedAt: '2026-08-11T00:00:00.000Z',
        },
        {
          id: 'user-memory',
          kind: 'memory' as const,
          authority: 'user' as const,
          localOnly: false,
          content: 'user memory',
          sealedDigest: 'b'.repeat(64),
          sourceTaskId: null,
          sourceTurnId: null,
          sourceReferenceId: null,
          capturedAt: '2026-08-11T00:00:00.000Z',
        },
      ];

      expect(
        client.start('task-memory', 'turn-memory', 'hello', null, 'auto', emptyCatalog(), {
          fragments: [],
          projectItems,
          projectSnapshotDigest: 'c'.repeat(64),
          usageEvents: [],
          compacted: false,
        }),
      ).toBe(true);
      await Promise.resolve();

      const start = child.messages.find((message) => messageType(message) === 'start') as {
        projectItems: typeof projectItems;
      };
      expect(start.projectItems.map(({ kind, authority }) => ({ kind, authority }))).toEqual([
        { kind: 'memory', authority: 'none' },
        { kind: 'memory', authority: 'user' },
      ]);
      expect(failed).not.toHaveBeenCalled();
      client.dispose();
    },
  );

  it('clears the deadline after a matching started acknowledgement', async () => {
    vi.useFakeTimers();
    const failed = vi.fn();
    const client = new RuntimeHostClient(vi.fn(), failed);
    const child = children[0]!;
    child.emit('spawn');

    client.start('task-1', 'turn-1', 'hello', null, 'auto', emptyCatalog());
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    child.emit('message', {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
      seq: 1,
      type: 'started',
      acceptedContextFragmentIds: (start['contextFragments'] as Array<{ id: string }>).map(
        ({ id }) => id,
      ),
      acceptedProjectItemIds: [],
      acceptedProjectSnapshotDigest: null,
      acceptedPayloadDigest: start['payloadDigest'],
    });

    await vi.advanceTimersByTimeAsync(20_000);
    expect(failed).not.toHaveBeenCalled();
    expect(child.messages.map(messageType)).toEqual(['hello', 'start']);
    client.dispose();
  });

  it('reports Grok on start timeout and unavailable failures', async () => {
    vi.useFakeTimers();
    const failed = vi.fn();
    const client = new RuntimeHostClient(vi.fn(), failed, undefined, undefined, 'grok');
    children[0]!.emit('spawn');
    client.start('task-grok', 'turn-grok', 'inspect', null, 'auto', emptyCatalog());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(failed).toHaveBeenCalledOnce();
    expect(failed.mock.calls[0]?.[3]).toMatchObject({
      runtimeKind: 'grok',
      reasonCode: 'runtime_start_timeout',
    });
    client.dispose();
    expect(client.start('task-grok', 'turn-next', 'inspect', null, 'auto', emptyCatalog())).toBe(
      false,
    );
    expect(failed.mock.lastCall?.[2]).toMatchObject({
      code: 'RUNTIME_UNAVAILABLE',
      userMessage: 'Grok runtimeを利用できません。',
    });
  });

  it('labels abnormal Grok exits without naming Codex', async () => {
    const failed = vi.fn();
    const client = new RuntimeHostClient(vi.fn(), failed, undefined, undefined, 'grok');
    const child = children[0]!;
    child.emit('spawn');
    client.start('task-grok', 'turn-grok', 'inspect', null, 'auto', emptyCatalog());
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    child.emit('message', { ...start, type: 'exit', seq: 1, code: 1, canceled: false });
    expect(failed.mock.lastCall?.[2]).toMatchObject({
      code: 'RUNTIME_FAILED',
      userMessage: 'Grok runtimeが異常終了しました。',
    });
    client.dispose();
  });

  it.each(['active', 'canceling', 'start-timeout', 'already-failed'] as const)(
    'quarantines an unconfirmed Grok stop even when %s and blocks a distinct turn',
    async (phase) => {
      vi.useFakeTimers();
      const failed = vi.fn();
      const event = vi.fn();
      const client = new RuntimeHostClient(event, failed, undefined, undefined, 'grok');
      const child = children[0]!;
      child.emit('spawn');
      client.start('task-old', 'turn-old', 'inspect', null, 'auto', emptyCatalog());
      await Promise.resolve();
      const start = child.messages.find((message) => messageType(message) === 'start') as Record<
        string,
        unknown
      >;
      const hello = {
        ...start,
        type: 'hello',
        operationId: 'hello',
        codexAvailable: false,
        codexReadiness: 'unavailable',
        codexModels: [],
        claudeAvailable: false,
        claudeReadiness: 'unavailable',
        claudeModels: [],
        grokAvailable: true,
        grokReadiness: 'ready',
        grokModels: [],
      };
      // Also cover an in-flight hello so quarantine cannot leave probe() pending.
      if (phase !== 'active') {
        child.emit('message', hello);
        expect(await client.probe()).toMatchObject({ available: true });
      }
      const pendingProbe = client.probe();
      let cancelCheck: Promise<unknown> | undefined;
      if (phase === 'canceling')
        cancelCheck = expect(client.cancel('task-old', 'turn-old')).rejects.toThrow();
      if (phase === 'start-timeout') await vi.advanceTimersByTimeAsync(15_000);
      if (phase === 'already-failed')
        child.emit('message', {
          ...start,
          type: 'error',
          seq: 1,
          error: { code: 'RUNTIME_FAILED', userMessage: 'failed', retryable: true },
        });
      const failureCount = failed.mock.calls.length;
      const previousCapability = client.currentImageAttachmentCapability();
      const failure = {
        ...start,
        type: 'error',
        seq: 2,
        error: {
          code: 'RUNTIME_STOP_UNCONFIRMED',
          userMessage: 'Runtime stop could not be confirmed',
          retryable: false,
        },
      };
      child.emit('message', failure);
      await cancelCheck;
      if (phase === 'active') expect(await pendingProbe).toMatchObject({ available: false });
      expect(failed).toHaveBeenCalledTimes(failureCount + 1);
      expect(failed.mock.lastCall?.[2]).toEqual(failure.error);
      child.emit('message', failure);
      child.emit('message', hello);
      child.emit('message', {
        ...start,
        type: 'event',
        seq: 3,
        event: { type: 'completed', finalText: 'late completion' },
      });
      child.emit('message', {
        ...start,
        type: 'event',
        seq: 4,
        event: { type: 'delta', messageId: 'message-old', delta: 'late text' },
      });
      expect(event).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledTimes(failureCount + 1);
      if (phase !== 'already-failed')
        expect(Reflect.get(client, 'active').has('turn-old')).toBe(true);
      await expect(client.cancel('task-old', 'turn-old')).rejects.toThrow();
      expect(await client.probe()).toMatchObject({ available: false, readiness: 'unavailable' });
      expect(await client.captureImageAttachmentCapability()).toMatchObject({ available: false });
      expect(client.currentImageAttachmentCapability().readinessRevision).toBeGreaterThan(
        previousCapability.readinessRevision,
      );
      expect(client.start('task-new', 'turn-new', 'retry', null, 'auto', emptyCatalog())).toBe(
        false,
      );
      await Promise.resolve();
      expect(child.messages.filter((message) => messageType(message) === 'start')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(child.kill).not.toHaveBeenCalled();
      child.emit('exit');
      expect(await client.probe()).toMatchObject({ available: false });
      expect(
        client.start('task-new', 'turn-after-exit', 'retry', null, 'auto', emptyCatalog()),
      ).toBe(false);
      expect(children).toHaveLength(1);
      client.dispose();
    },
  );

  it('allows a distinct Grok turn after an ordinary runtime failure', async () => {
    const client = new RuntimeHostClient(vi.fn(), vi.fn(), undefined, undefined, 'grok');
    const child = children[0]!;
    child.emit('spawn');
    client.start('task-old', 'turn-old', 'inspect', null, 'auto', emptyCatalog());
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    child.emit('message', {
      ...start,
      type: 'error',
      seq: 1,
      error: { code: 'RUNTIME_FAILED', userMessage: 'failed', retryable: true },
    });
    await expect(client.cancel('task-old', 'turn-old')).resolves.toMatchObject({ forced: false });
    expect(client.start('task-new', 'turn-new', 'retry', null, 'auto', emptyCatalog())).toBe(true);
    await Promise.resolve();
    expect(child.messages.filter((message) => messageType(message) === 'start')).toHaveLength(2);
    client.dispose();
  });

  it.each([false, true])(
    'fails all concurrent Tasks once on host quarantine (trigger already failed: %s)',
    async (triggerAlreadyFailed) => {
      const failed = vi.fn();
      const event = vi.fn();
      const client = new RuntimeHostClient(event, failed, undefined, undefined, 'grok');
      const child = children[0]!;
      child.emit('spawn');
      client.start('task-one', 'turn-one', 'first', null, 'auto', emptyCatalog());
      client.start('task-two', 'turn-two', 'second', null, 'auto', emptyCatalog());
      await Promise.resolve();
      const starts = child.messages.filter((message) => messageType(message) === 'start') as Array<
        Record<string, unknown>
      >;
      if (triggerAlreadyFailed) {
        child.emit('message', {
          ...starts[0],
          type: 'error',
          seq: 1,
          error: { code: 'RUNTIME_FAILED', userMessage: 'failed', retryable: true },
        });
        failed.mockClear();
      }
      const failure = {
        ...starts[0],
        type: 'error',
        seq: 2,
        error: {
          code: 'RUNTIME_STOP_UNCONFIRMED',
          userMessage: 'Runtime stop could not be confirmed',
          retryable: false,
        },
      };
      child.emit('message', failure);
      expect(
        failed.mock.calls.map(([taskId, turnId, error]) => [taskId, turnId, error.code]).sort(),
      ).toEqual([
        ['task-one', 'turn-one', 'RUNTIME_STOP_UNCONFIRMED'],
        ['task-two', 'turn-two', 'RUNTIME_STOP_UNCONFIRMED'],
      ]);
      for (const start of starts) {
        child.emit('message', { ...failure, ...start, type: 'error', seq: 3 });
        child.emit('message', {
          ...start,
          type: 'event',
          seq: 4,
          event: { type: 'completed', finalText: 'late completion' },
        });
      }
      expect(failed).toHaveBeenCalledTimes(2);
      expect(event).not.toHaveBeenCalled();
      await expect(client.cancel('task-two', 'turn-two')).rejects.toThrow();
      client.dispose();
    },
  );

  it('dispatches a catalog-bound Runtime tool request and returns its result', async () => {
    const delivered = vi.fn();
    const handleTool = vi.fn(async (_taskId, _turnId, request) =>
      whenToolResultDelivered({ path: request.arguments.path }, delivered),
    );
    const failed = vi.fn();
    const client = new RuntimeHostClient(
      vi.fn(),
      failed,
      undefined,
      undefined,
      'codex',
      undefined,
      undefined,
      handleTool,
    );
    const child = children[0]!;
    child.emit('spawn');
    const catalog = managedCatalog();
    client.start('task-tools', 'turn-tools', 'hello', null, 'auto', catalog);
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    child.emit('message', {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
      seq: 1,
      type: 'started',
      // Names what Main sent: an answer that does not match makes the client cancel the Turn.
      acceptedContextFragmentIds: (start['contextFragments'] as Array<{ id: string }>).map(
        ({ id }) => id,
      ),
      acceptedProjectItemIds: [],
      acceptedProjectSnapshotDigest: null,
      acceptedPayloadDigest: start['payloadDigest'],
    });
    expect(failed).not.toHaveBeenCalled();
    child.emit('message', {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
      seq: 2,
      type: 'tool_request',
      request: {
        callId: 'call-read',
        toolName: 'read_file',
        arguments: { path: 'README.md' },
        catalogDigest: catalog.digest,
      },
    });
    await vi.waitFor(() => expect(handleTool).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(
        child.messages.find((message) => messageType(message) === 'tool_result'),
      ).toMatchObject({
        callId: 'call-read',
        success: true,
        output: { path: 'README.md' },
      }),
    );
    expect(delivered).toHaveBeenCalledOnce();
    client.dispose();
  });

  // The runtime drops a tool_result over its bound unread, and the call would hang; Main sends a
  // failure it can read instead.
  it('never sends the CLI Runtime a tool result larger than it reads', async () => {
    const delivered = vi.fn();
    const handleTool = vi.fn(async () =>
      whenToolResultDelivered({ stdout: 'x'.repeat(1024 * 1024) }, delivered),
    );
    const failed = vi.fn();
    const client = new RuntimeHostClient(
      vi.fn(),
      failed,
      undefined,
      undefined,
      'codex',
      undefined,
      undefined,
      handleTool,
    );
    const child = children[0]!;
    child.emit('spawn');
    const catalog = managedCatalog();
    client.start('task-tools', 'turn-tools', 'hello', null, 'auto', catalog);
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    const envelope = {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
    };
    child.emit('message', {
      ...envelope,
      seq: 1,
      type: 'started',
      // Names what Main sent: an answer that does not match makes the client cancel the Turn.
      acceptedContextFragmentIds: (start['contextFragments'] as Array<{ id: string }>).map(
        ({ id }) => id,
      ),
      acceptedProjectItemIds: [],
      acceptedProjectSnapshotDigest: null,
      acceptedPayloadDigest: start['payloadDigest'],
    });
    expect(failed).not.toHaveBeenCalled();
    child.emit('message', {
      ...envelope,
      seq: 2,
      type: 'tool_request',
      request: {
        callId: 'call-read',
        toolName: 'read_file',
        arguments: { path: 'README.md' },
        catalogDigest: catalog.digest,
      },
    });
    await vi.waitFor(() =>
      expect(
        child.messages.find((message) => messageType(message) === 'tool_result'),
      ).toMatchObject({
        callId: 'call-read',
        success: false,
        output: { code: 'TOOL_RESULT_TOO_LARGE' },
      }),
    );
    expect(delivered).not.toHaveBeenCalled();
    client.dispose();
  });

  // Issue #870: the Codex / Claude CLI path keeps its wording; the hint already rides in the message.
  it('returns a schema mismatch to the CLI Runtime with its existing code and wording', async () => {
    const mismatch = new ToolInputSchemaMismatchError('$: missing required key "edits"');
    const handleTool = vi.fn(async () => {
      throw mismatch;
    });
    const failed = vi.fn();
    const client = new RuntimeHostClient(
      vi.fn(),
      failed,
      undefined,
      undefined,
      'codex',
      undefined,
      undefined,
      handleTool,
    );
    const child = children[0]!;
    child.emit('spawn');
    const catalog = managedCatalog();
    client.start('task-tools', 'turn-tools', 'hello', null, 'auto', catalog);
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    const envelope = {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
    };
    child.emit('message', {
      ...envelope,
      seq: 1,
      type: 'started',
      // Names what Main sent: an answer that does not match makes the client cancel the Turn.
      acceptedContextFragmentIds: (start['contextFragments'] as Array<{ id: string }>).map(
        ({ id }) => id,
      ),
      acceptedProjectItemIds: [],
      acceptedProjectSnapshotDigest: null,
      acceptedPayloadDigest: start['payloadDigest'],
    });
    expect(failed).not.toHaveBeenCalled();
    child.emit('message', {
      ...envelope,
      seq: 2,
      type: 'tool_request',
      request: {
        callId: 'call-read',
        toolName: 'read_file',
        arguments: { path: 'README.md' },
        catalogDigest: catalog.digest,
      },
    });
    await vi.waitFor(() =>
      expect(
        child.messages.find((message) => messageType(message) === 'tool_result'),
      ).toMatchObject({
        callId: 'call-read',
        success: false,
        output: {
          code: 'TOOL_EXECUTION_FAILED',
          message: 'Tool input does not match the pinned schema: $: missing required key "edits"',
        },
      }),
    );
    client.dispose();
  });

  it.each([
    {
      type: 'error' as const,
      error: { code: 'RUNTIME_FAILED' as const, userMessage: 'late error', retryable: true },
    },
    { type: 'exit' as const, code: 1, canceled: false },
  ])('does not report a second failure for a late $type response', async (lateResponse) => {
    vi.useFakeTimers();
    const failed = vi.fn();
    const client = new RuntimeHostClient(vi.fn(), failed);
    const child = children[0]!;
    child.emit('spawn');

    client.start('task-1', 'turn-1', 'hello', null, 'auto', emptyCatalog());
    await Promise.resolve();
    const start = child.messages.find((message) => messageType(message) === 'start') as Record<
      string,
      unknown
    >;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(failed).toHaveBeenCalledOnce();

    child.emit('message', {
      protocolVersion: start['protocolVersion'],
      runtimeInstanceId: start['runtimeInstanceId'],
      taskId: start['taskId'],
      turnId: start['turnId'],
      operationId: start['operationId'],
      seq: 1,
      ...lateResponse,
    });
    expect(failed).toHaveBeenCalledOnce();
    client.dispose();
  });
});

function messageType(message: unknown): unknown {
  return typeof message === 'object' && message !== null
    ? (message as Record<string, unknown>)['type']
    : undefined;
}
