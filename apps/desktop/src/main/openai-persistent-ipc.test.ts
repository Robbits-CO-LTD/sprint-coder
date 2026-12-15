import { describe, it, expect, vi } from 'vitest';
import type * as Undici from 'undici';
import {
  READ_FILE_TOOL,
  LIST_WORKSPACE_TOOL,
  SEARCH_WORKSPACE_TOOL,
} from './provider-workspace-tools';
import { ToolAuthorizationDeniedError } from './tool-broker';
import { IpcRouter } from './ipc';
import type { TurnStreamingResources } from './turn-streaming-resources';
import { OpenAIProviderClient } from './openai-provider-client';
import { IPC_CHANNELS, turnQueueInputSchema, turnStartInputSchema } from '@sprint-coder/contracts';

// Exercise the production endpoint policy without any real DNS or network traffic.
const { lookup, transport } = vi.hoisted(() => ({ lookup: vi.fn(), transport: vi.fn() }));
vi.mock('node:dns/promises', () => ({ lookup }));
vi.mock('undici', async (original) => ({
  ...(await original<typeof Undici>()),
  fetch: transport,
}));
vi.mock('electron', () => ({
  app: { isPackaged: false },
  ipcMain: { on: vi.fn() },
  clipboard: {},
  dialog: {},
  MessageChannelMain: class {},
  BrowserWindow: class {},
  nativeImage: {},
  shell: {},
  utilityProcess: {},
  session: {},
  safeStorage: {},
  screen: {},
  globalShortcut: {},
}));
const taskId = 'task-a',
  turnId = 'turn-a',
  modelId = 'gpt-6.3-astra',
  connectionId = 'openai:primary';
const selection = { connectionId, requestedProvider: 'openai', requestedModel: modelId };
const connection = {
  id: connectionId,
  enabled: true,
  verification: { status: 'verified' },
  runtimeKind: 'official_api',
  providerId: 'openai',
};
const deadline = {
  type: 'reasoning_deadline',
  reason: 'activated',
  deadline: '2099-01-01T00:00:00Z',
};
function response(id: string, output: unknown[]) {
  const frames = [
    { type: 'response.created', response: { id } },
    {
      type: 'response.completed',
      response: {
        id,
        status: 'completed',
        model: modelId,
        usage: { input_tokens: 4, output_tokens: 2 },
        output,
      },
    },
  ];
  return new Response(frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join(''));
}
function setup(credential = () => ({ apiKey: 'synthetic' }), useEndpointPolicy = false) {
  const post = vi.fn(
    async (_url: unknown, _init?: RequestInit) => new Response(null, { status: 400 }),
  );
  const runtime = new OpenAIProviderClient(credential, useEndpointPolicy ? undefined : post);
  const catalog = {
    revision: 1,
    checkedAt: 1,
    available: true,
    find: () => ({
      connectionId,
      providerId: 'openai',
      modelId,
      availabilityCheckedAt: catalog.checkedAt,
      available: catalog.available,
      toolCalling: { value: true },
    }),
  };
  const active = vi.fn((): string | null => null);
  const appendDelta = vi.fn();
  const usage = vi.fn();
  const dispatch = vi.fn(async () => ({ content: 'ok', path: 'a', truncated: false }));
  const complete = vi.fn();
  const failed = vi.fn();
  const progress = vi.fn();
  const router = Object.create(IpcRouter.prototype) as {
    createTurnStreamingResources(): TurnStreamingResources;
    register(): void;
    issueOfficialOffer(id: string, selection: unknown): { token: string } | undefined;
    consumeOfficialOffer(id: string, token: string): unknown;
    startSelectedRuntime(start: unknown, chat: boolean, offer: unknown): Promise<void>;
  };
  const quarantinedRuntimeTasks = new Set<string>();
  const healthy = vi.fn(async () => {});
  const refused = vi.fn();
  const streaming = router.createTurnStreamingResources();
  const window = {
    isDestroyed: () => false,
    webContents: { isDestroyed: () => false, send: progress, once: vi.fn() },
  };
  Object.assign(router, {
    quarantinedRuntimeTasks,
    quarantinedRuntimeKinds: new Set(),
    canceledRuntimeTurns: new Set(),
    finishQuarantinedRuntimeStart: refused,
    assertTurnWorkspaceHealthy: healthy,
    turnWorkspaceByTurn: new Map(),
    window,
    turnStreamingResources: streaming,
    selectionEpoch: 0,
    providerRegistry: { resolve: () => runtime },
    modelCatalog: catalog,
    persistence: {
      getTaskModelSelection: () => selection,
      getTask: () => ({ id: taskId, localOnly: false, projectId: null }),
      getActiveTurnId: active,
      getProviderConnection: () => connection,
      getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
      changeStage: vi.fn(),
      appendDelta,
      recordTurnProviderUsage: usage,
      recordRuntimeFailureDiagnostic: () => ({ diagnosticId: 'diagnostic' }),
    },
    providerVerification: { requireVerifiedForExecution: async () => connection },
    ensureProviderEndpointConsent: vi.fn(),
    turnRuntimes: new Map([[turnId, 'provider']]),
    providerAbortByTurn: new Map(),
    providerExecutionIdByTurn: new Map(),
    turnMessageIds: new Map(),
    permissionBroker: {
      evaluate: () => ({ decision: 'allow', permit: {} }),
      revalidate: () => ({ valid: true }),
    },
    prepareContext: () => ({
      fragments: [
        { id: 'f', source: 'history', trust: 'user', messageId: 'msg', content: 'hello' },
      ],
      projectItems: [],
    }),
    mailbox: { run: async (_task: string, fn: () => unknown) => fn() },
    publish: vi.fn(),
    prepareProviderTurnImageAttachments: () => undefined,
    workspaceRuleReadPolicy: () => undefined,
    settingsProposalTurnAvailable: () => false,
    githubSkillInstallAvailable: () => false,
    managedCodingHarness: {
      startTurn: () => ({
        entries: [READ_FILE_TOOL, LIST_WORKSPACE_TOOL, SEARCH_WORKSPACE_TOOL],
      }),
      finishTurn: vi.fn(),
    },
    dispatchManagedRuntimeTool: dispatch,
    beginProviderSynthesis: vi.fn(),
    completeProviderTeamTurn: complete,
    finishAndAdvance: failed,
    cancelProviderExecution: vi.fn(async () => {}),
  });
  const issue = () => router.issueOfficialOffer(taskId, selection);
  const consume = (token: string) => router.consumeOfficialOffer(taskId, token);
  const run = async (offerAgeMs = 0) => {
    const token = issue()!.token;
    if (offerAgeMs) vi.setSystemTime(Date.now() + offerAgeMs);
    const grant = consume(token);
    active.mockReturnValue(turnId);
    await router.startSelectedRuntime(
      {
        turnId,
        runtimeKind: 'codex',
        teamTurn: false,
        autoSkills: [],
        text: 'hello',
        skills: [],
        event: { type: 'turn.accepted', taskId, userMessage: { id: 'msg' } },
        modelSelection: selection,
        workspaceSet: {
          roots: [],
          primaryRootId: null,
          source: 'task',
          projectId: null,
          digest: 'a'.repeat(64),
        },
      },
      false,
      grant,
    );
    streaming.release(turnId);
  };
  return {
    run,
    router,
    quarantinedRuntimeTasks,
    refused,
    healthy,
    active,
    issue,
    consume,
    post,
    usage,
    appendDelta,
    dispatch,
    complete,
    failed,
    progress,
    catalog,
  };
}
describe('official persistent IPC', () => {
  it('routes runtime settings through the registered direct handler to exactly one approved Responses POST', async () => {
    const { router, post, active, complete } = setup();
    const handlers = new Map<string, (payload: unknown) => Promise<unknown>>();
    const register = (
      channel: string,
      schema: { parse(input: unknown): unknown },
      result: { parse(output: unknown): unknown },
      invoke: (input: unknown, event: unknown, envelope: unknown) => Promise<unknown>,
    ) => {
      handlers.set(channel, async (input) =>
        result.parse(await invoke(schema.parse(input), {}, {})),
      );
    };
    const probe = async () => ({ available: false, readiness: 'unavailable', models: [] });
    Object.assign(router, {
      handle: register,
      handleMutation: register,
      codexRuntime: { probe },
      claudeRuntime: { probe },
      grokRuntime: { probe },
      reconcileBuiltinCapability: vi.fn(),
      turnLogCategoryByTurn: new Map(),
      turnLogStartedAtByTurn: new Map(),
      turnLogRuntimeByTurn: new Map(),
      refreshTeamOfferWorkspace: vi.fn(),
      assertChatAiConnected: vi.fn(),
      resolveTurnSkills: async () => [],
      runMutation: (
        _e: unknown,
        _env: unknown,
        _id: unknown,
        _ch: unknown,
        run: () => unknown,
      ) => ({ executed: true, value: run() }),
    });
    Object.assign(Reflect.get(router, 'persistence'), {
      getRuntime: () => 'codex',
      getModel: () => 'auto',
      getEffort: () => 'medium',
      getCodexEffort: () => '',
      takeModelFallbackNotice: () => null,
      startTurn: (...args: unknown[]) => {
        expect(args[7]).toBe(true);
        const started = {
          turnId,
          runtimeKind: 'codex',
          teamTurn: false,
          autoSkills: [],
          skills: [],
          text: 'hello',
          event: { type: 'turn.accepted', taskId, userMessage: { id: 'msg' } },
          contextUsageEvents: [],
          modelSelection: selection,
          workspaceSet: {
            roots: [],
            primaryRootId: null,
            source: 'task',
            projectId: null,
            digest: 'a'.repeat(64),
          },
        };
        (args[6] as (turn: unknown) => void)(started);
        active.mockReturnValue(turnId);
        return started;
      },
    });
    router.register();
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    Object.assign(router, {
      codexRuntime: {
        probe: vi.fn(probe).mockImplementationOnce(async () => {
          await slow;
          return probe();
        }),
      },
    });
    const stale = handlers.get(IPC_CHANNELS.settingsGetRuntime)!({ taskId: 'earlier-task' });
    const settings = (await handlers.get(IPC_CHANNELS.settingsGetRuntime)!({ taskId })) as {
      officialPersistentOffer: { token: string };
      persistentOffer?: unknown;
    };
    release();
    await stale;
    expect(settings.persistentOffer).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
    const input = {
      taskId,
      text: 'hello',
      attachmentIds: [],
      attachmentSelectionIdentity: null,
      officialPersistentToken: settings.officialPersistentOffer.token,
    };
    const send = handlers.get(IPC_CHANNELS.turnsStart)!;
    await expect(
      send({ ...input, persistentToken: input.officialPersistentToken }),
    ).rejects.toThrow();
    await expect(send({ ...input, persistentTimeoutMs: 60_000 })).rejects.toThrow();
    await expect(
      send({
        ...input,
        persistentToken: input.officialPersistentToken,
        persistentTimeoutMs: 60_000,
      }),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    // Main consumes the offer before even an ordinary start can fail its connection check.
    Object.assign(router, {
      assertChatAiConnected: vi.fn().mockRejectedValueOnce(new Error('offline')),
    });
    await expect(send({ ...input, officialPersistentToken: undefined })).rejects.toThrow('offline');
    await expect(send(input)).rejects.toThrow('持続推論の選択');
    expect(post).not.toHaveBeenCalled();
    const renewed = (await handlers.get(IPC_CHANNELS.settingsGetRuntime)!({
      taskId,
    })) as typeof settings;
    expect(renewed.officialPersistentOffer.token).not.toBe(input.officialPersistentToken);
    input.officialPersistentToken = renewed.officialPersistentOffer.token;
    post.mockResolvedValueOnce(
      response('final', [
        deadline,
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
      ]),
    );
    await expect(send(input)).resolves.toMatchObject({ turnId });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/responses');
    expect(JSON.parse(String(post.mock.calls[0]?.[1]?.body))).toMatchObject({
      model: modelId,
      store: false,
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
    });
  });
  it.each([true, false])(
    'checks the sealed direct turn inside admission (team=%s)',
    async (teamTurn) => {
      const { router, issue, post } = setup();
      let handle!: (payload: unknown, event: unknown, envelope: unknown) => Promise<unknown>;
      const dispatchStarted = vi.fn();
      const register = (
        channel: string,
        schema: { parse(value: unknown): unknown },
        _output: unknown,
        handler: typeof handle,
      ) => {
        if (channel === IPC_CHANNELS.turnsStart)
          handle = (payload, event, envelope) => handler(schema.parse(payload), event, envelope);
      };
      const startTurn = vi.fn((...args: unknown[]) => {
        const started = { teamTurn, turnId, modelSelection: selection, event: { taskId } };
        (args[6] as (turn: unknown) => void)(started);
        return started;
      });
      Object.assign(router, {
        handle: register,
        handleMutation: register,
        assertChatAiConnected: vi.fn(),
        resolveTurnSkills: async () => [],
        refreshTeamOfferWorkspace: vi.fn(),
        runMutation: (
          _e: unknown,
          _env: unknown,
          _task: unknown,
          _channel: unknown,
          run: () => unknown,
        ) => ({ executed: true, value: run() }),
        dispatchStarted,
      });
      Object.assign(Reflect.get(router, 'persistence'), { startTurn });
      router.register();
      const token = issue()!.token;
      const send = () =>
        handle(
          {
            taskId,
            text: 'hello',
            attachmentIds: [],
            attachmentSelectionIdentity: null,
            officialPersistentToken: token,
          },
          {},
          {},
        );
      const first = send();
      await expect(send()).rejects.toThrow();
      if (teamTurn) {
        await expect(first).rejects.toThrow();
        expect(dispatchStarted).not.toHaveBeenCalled();
      } else {
        await expect(first).resolves.toMatchObject({ turnId });
        expect(dispatchStarted).toHaveBeenCalledOnce();
      }
      expect(startTurn).toHaveBeenCalledOnce();
      expect(post).not.toHaveBeenCalled();
    },
  );
  it('honors the existing runtime quarantine before official dispatch', async () => {
    const { quarantinedRuntimeTasks, run, refused, post } = setup();
    quarantinedRuntimeTasks.add(taskId);
    await run();
    expect(refused).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });
  it('does not start after cancellation during workspace validation', async () => {
    const { active, healthy, post, run } = setup();
    healthy.mockImplementation(async () => {
      active.mockReturnValue(null);
    });
    await run();
    expect(healthy).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });
  it('checks consent expiration after credentials resolve', async () => {
    vi.useFakeTimers();
    try {
      const { post, run, failed } = setup(() => {
        vi.setSystemTime(Date.now() + 300001);
        return { apiKey: 'synthetic' };
      });
      await run();
      expect(post).not.toHaveBeenCalled();
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
  it('posts real workspace schemas without requiring optional arguments and still validates locally', async () => {
    const { run, post, dispatch } = setup();
    post.mockResolvedValueOnce(
      response('r1', [
        deadline,
        {
          type: 'function_call',
          call_id: 'a',
          name: 'read_file',
          arguments: '{"path":"a","lineStart":0}',
        },
      ]),
    );
    await run();
    expect(post).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    const { tools } = JSON.parse(String(post.mock.calls[0]?.[1]?.body));
    expect(tools).toContainEqual(
      expect.objectContaining({
        name: 'read_file',
        strict: false,
        parameters: READ_FILE_TOOL.inputSchema as unknown,
      }),
    );
    expect(
      tools
        .filter((t: { type: string }) => t.type === 'function')
        .every((t: { strict: boolean }) => t.strict === false),
    ).toBe(true);
  });
  it('returns a safe permission denial to the model without rerunning the tool', async () => {
    const { run, post, dispatch, complete } = setup();
    dispatch.mockRejectedValueOnce(
      new ToolAuthorizationDeniedError({ decision: 'deny', reason: 'permission_denied' }),
    );
    post
      .mockResolvedValueOnce(
        response('r1', [
          deadline,
          { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
        ]),
      )
      .mockResolvedValueOnce(
        response('r2', [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
        ]),
      );
    await run();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledTimes(2);
    expect(String(post.mock.calls[1]?.[1]?.body)).toContain('PERMISSION_DENIED');
    expect(complete).toHaveBeenCalledOnce();
  });
  it('offers the official entry without sending a request', () => {
    const { issue, post } = setup();
    expect(issue()).toBeDefined();
    expect(post).not.toHaveBeenCalled();
  });
  it('binds a one-use offer to catalog revision and direct submission', () => {
    const { issue, consume, catalog } = setup();
    const token = issue()!.token;
    const input = {
      taskId,
      text: 'hello',
      attachmentIds: [],
      attachmentSelectionIdentity: null,
      officialPersistentToken: token,
    };
    expect(turnStartInputSchema.safeParse(input).success).toBe(true);
    expect(turnStartInputSchema.safeParse({ ...input, persistentToken: token }).success).toBe(
      false,
    );
    expect(
      turnQueueInputSchema.safeParse({ taskId, text: 'hello', officialPersistentToken: token })
        .success,
    ).toBe(false);
    expect(consume(token)).toBeTruthy();
    expect(() => consume(token)).toThrow();
    const stale = issue()!.token;
    catalog.revision++;
    expect(() => consume(stale)).toThrow();
  });
  it.each(['refresh', 'other selection', 'unavailable'])(
    'rechecks the chosen model after a tool: %s',
    async (change) => {
      const { catalog, router, run, post, dispatch, complete, appendDelta } = setup();
      dispatch.mockImplementation(async () => {
        if (change === 'refresh') {
          catalog.checkedAt++;
          catalog.revision++;
        }
        if (change === 'other selection')
          Reflect.get(router, 'invalidatePersistentOffer').call(router, 'other-task');
        if (change === 'unavailable') catalog.available = false;
        return { content: 'ok', path: 'a', truncated: false };
      });
      post
        .mockResolvedValueOnce(
          response('r1', [
            deadline,
            { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
          ]),
        )
        .mockResolvedValueOnce(
          response('r2', [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'done' }],
            },
          ]),
        );
      await run();
      expect(dispatch).toHaveBeenCalledOnce();
      expect(post).toHaveBeenCalledTimes(change === 'unavailable' ? 1 : 2);
      expect(complete).toHaveBeenCalledTimes(change === 'unavailable' ? 0 : 1);
      if (change !== 'unavailable')
        expect(appendDelta).toHaveBeenCalledWith(taskId, turnId, expect.any(String), 'done');
    },
  );
  it('expires before admission', () => {
    const { issue, consume } = setup();
    vi.useFakeTimers();
    try {
      const token = issue()!.token;
      vi.advanceTimersByTime(300000);
      expect(() => consume(token)).toThrow();
    } finally {
      vi.useRealTimers();
    }
  });
  it('consumes completed calls, reports UTC and accumulates usage without replaying raw data to chat', async () => {
    const { run, post, usage, dispatch, appendDelta, complete, progress } = setup();
    post
      .mockResolvedValueOnce(
        response('r1', [
          deadline,
          { type: 'reasoning', encrypted_content: 'opaque' },
          { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
        ]),
      )
      .mockResolvedValueOnce(
        response('r2', [
          {
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [{ type: 'output_text', text: 'answer' }],
          },
        ]),
      );
    await run();
    expect(post).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(usage).toHaveBeenLastCalledWith(
      taskId,
      turnId,
      expect.objectContaining({ inputTokens: 8, outputTokens: 4 }),
    );
    expect(appendDelta).toHaveBeenCalledWith(taskId, turnId, expect.any(String), 'answer');
    expect(progress).toHaveBeenCalledExactlyOnceWith(IPC_CHANNELS.reasoningEvent, {
      taskId,
      turnId,
      truncated: false,
      text: expect.stringContaining('持続推論の期限（UTC） 2099-01-01T00:00:00.000Z'),
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(
      JSON.stringify([appendDelta.mock.calls, progress.mock.calls, usage.mock.calls]),
    ).not.toContain('opaque');
  });
  const toolRound = (n: number) =>
    response('r' + n, [
      ...(n === 1 ? [deadline] : []),
      { type: 'function_call', call_id: 'a' + n, name: 'read_file', arguments: '{"path":"a"}' },
    ]);
  it.each(['call', 'turn', 'quota', 'tool'] as const)(
    'reports the remote state at the %s limit',
    async (limit) => {
      vi.useFakeTimers();
      try {
        const { run, post, dispatch, appendDelta, progress, failed } = setup();
        let stream!: ReadableStreamDefaultController<Uint8Array>;
        const emit = (frame: unknown) =>
          stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
        if (limit === 'turn' || limit === 'tool') {
          post.mockResolvedValueOnce(toolRound(1));
          dispatch.mockImplementationOnce(async () => {
            await new Promise<void>((resolve) =>
              setTimeout(resolve, limit === 'turn' ? 1799000 : 1800001),
            );
            return { content: 'ok', path: 'a', truncated: false };
          });
        }
        post.mockImplementationOnce(async () => {
          if (limit === 'quota') vi.setSystemTime(Date.now() + 900001);
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller;
                emit({ type: 'response.created', response: { id: 'live' } });
                emit({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg' } });
              },
            }),
          );
        });
        const pending = run();
        if (limit === 'call') {
          for (let i = 1; i < 15; i++) {
            await vi.advanceTimersByTimeAsync(60000);
            emit({
              type: 'response.output_text.delta',
              output_index: 0,
              item_id: 'msg',
              sequence_number: i,
              delta: 'private',
            });
          }
          await vi.advanceTimersByTimeAsync(60000);
        } else if (limit !== 'quota') {
          await vi.advanceTimersByTimeAsync(120);
          expect(progress).toHaveBeenCalledExactlyOnceWith(
            IPC_CHANNELS.reasoningEvent,
            expect.objectContaining({ text: expect.stringContaining('2099-01-01T00:00:00.000Z') }),
          );
          await vi.advanceTimersByTimeAsync(1800000 - 120);
        }
        await pending;
        expect(post).toHaveBeenCalledTimes(limit === 'turn' ? 2 : 1);
        expect(failed).toHaveBeenCalledOnce();
        expect(appendDelta).toHaveBeenCalledOnce();
        const text = appendDelta.mock.calls[0]?.[3];
        expect(text).toContain('実行上限');
        expect(text).not.toContain('private');
        if (limit === 'tool') expect(text).not.toMatch(/未確認|費用/);
        else {
          expect(text).toContain('停止は未確認');
          expect(text).toContain('費用');
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('reports the local round limit after 32 completed responses without a pending request', async () => {
    const { run, post, dispatch, appendDelta, progress } = setup();
    let count = 0;
    post.mockImplementation(async () => toolRound(++count));
    await run();
    expect(post).toHaveBeenCalledTimes(32);
    expect(dispatch).toHaveBeenCalledTimes(31);
    expect(progress).toHaveBeenCalledOnce();
    expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
      taskId,
      turnId,
      expect.any(String),
      'アプリの実行上限に達しました。',
    );
  });
  it('treats excess tool calls in an already completed response as a local limit', async () => {
    const { run, post, dispatch, appendDelta } = setup();
    post.mockResolvedValueOnce(
      response('done', [
        deadline,
        ...Array.from({ length: 129 }, (_, i) => ({
          type: 'function_call',
          call_id: 'a' + i,
          name: 'read_file',
          arguments: '{"path":"a"}',
        })),
      ]),
    );
    await run();
    expect(post).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
    expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
      taskId,
      turnId,
      expect.any(String),
      'アプリの実行上限に達しました。',
    );
  });
  it.each(['valid', 'expired', 'changed', 'deadline', 'inactive'])(
    'checks the %s grant after endpoint preparation',
    async (scenario) => {
      vi.useFakeTimers();
      try {
        const { run, catalog, dispatch, active } = setup(undefined, true);
        const addresses = [{ address: '93.184.216.34', family: 4 }];
        lookup.mockReset();
        transport.mockReset();
        if (scenario === 'deadline') {
          lookup.mockResolvedValueOnce(addresses);
          transport.mockResolvedValueOnce(
            response('first', [
              { ...deadline, deadline: new Date(Date.now() + 1000).toISOString() },
              { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
            ]),
          );
        }
        lookup.mockImplementationOnce(async () => {
          if (scenario === 'expired') vi.setSystemTime(Date.now() + 1001);
          if (scenario === 'inactive') active.mockReturnValue(null);
          if (scenario === 'changed') catalog.available = false;
          if (scenario === 'deadline') vi.setSystemTime(Date.now() + 1001);
          return addresses;
        });
        transport.mockResolvedValueOnce(new Response(null, { status: 400 }));
        await run(scenario === 'expired' ? 299000 : 0);
        expect(lookup).toHaveBeenCalledTimes(scenario === 'deadline' ? 2 : 1);
        expect(dispatch).toHaveBeenCalledTimes(scenario === 'deadline' ? 1 : 0);
        expect(transport).toHaveBeenCalledTimes(
          scenario === 'valid' || scenario === 'deadline' ? 1 : 0,
        );
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it.each([0, 1, 2])('checks the last millisecond of consent after a %ims audit', async (delay) => {
    vi.useFakeTimers();
    try {
      const { router, run } = setup(undefined, true);
      lookup.mockReset().mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
      transport.mockReset().mockResolvedValueOnce(new Response(null, { status: 400 }));
      const evaluate = vi.fn(() => {
        vi.setSystemTime(Date.now() + delay);
        return { decision: 'allow', permit: {} };
      });
      Object.assign(router, {
        permissionBroker: { evaluate, revalidate: () => ({ valid: true }) },
      });
      await run(299999);
      expect(evaluate).toHaveBeenCalledOnce();
      expect(transport).toHaveBeenCalledTimes(delay === 0 ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(['continue', 'deadline', 'turn', 'stop'])(
    'checks %s at the second audit after initial consent has expired',
    async (scenario) => {
      vi.useFakeTimers();
      try {
        const { router, run, dispatch, complete } = setup(undefined, true);
        lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
        const offerAgeMs = 299999;
        const cutoff = Date.now() + offerAgeMs + 1000;
        transport
          .mockReset()
          .mockResolvedValueOnce(
            response('first', [
              { ...deadline, deadline: new Date(cutoff).toISOString() },
              { type: 'function_call', call_id: 'a', name: 'read_file', arguments: '{"path":"a"}' },
            ]),
          )
          .mockResolvedValueOnce(
            response('second', [
              {
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: 'answer' }],
              },
            ]),
          );
        const evaluate = vi.fn(() => ({ decision: 'allow', permit: {} }));
        const revalidate = vi.fn(() => {
          if (evaluate.mock.calls.length === 2) {
            if (scenario === 'deadline') vi.setSystemTime(cutoff);
            if (scenario === 'turn') vi.setSystemTime(Date.now() + 1800000);
            if (scenario === 'stop') Reflect.get(router, 'providerAbortByTurn').get(turnId).abort();
          }
          return { valid: true };
        });
        Object.assign(router, { permissionBroker: { evaluate, revalidate } });
        dispatch.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 2);
          return { content: 'ok', path: 'a', truncated: false };
        });
        await run(offerAgeMs);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(revalidate).toHaveBeenCalledTimes(2);
        expect(dispatch).toHaveBeenCalledOnce();
        expect(transport).toHaveBeenCalledTimes(scenario === 'continue' ? 2 : 1);
        expect(complete).toHaveBeenCalledTimes(scenario === 'continue' ? 1 : 0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
  it('does not send on cancellation during the audit and admits only a fresh grant', async () => {
    const { router, run, complete, active } = setup(undefined, true);
    lookup.mockReset().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    transport
      .mockReset()
      .mockResolvedValueOnce(
        response('fresh', [
          deadline,
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'fresh' }] },
        ]),
      );
    const evaluate = vi.fn(() => ({ decision: 'allow', permit: {} }));
    const revalidate = vi
      .fn(() => ({ valid: true }))
      .mockImplementationOnce(() => {
        Reflect.get(router, 'providerAbortByTurn').get(turnId).abort();
        return { valid: true };
      });
    Object.assign(router, { permissionBroker: { evaluate, revalidate } });
    await run();
    expect(evaluate).toHaveBeenCalledOnce();
    expect(transport).not.toHaveBeenCalled();
    active.mockReturnValue(null); // The canceled turn has ended before the next explicit request.
    await run();
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(revalidate).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
  });
  it('does not retry a rejected persistent request without tools', async () => {
    const { run, post, failed, complete } = setup();
    await run();
    expect(post).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });
});
