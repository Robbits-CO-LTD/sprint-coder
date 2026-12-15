import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@sprint-coder/domain';
import type { CanonicalProviderEvent, ProviderExecutionRequest } from '@sprint-coder/contracts';
import { IpcRouter } from './ipc';
import { LIST_WORKSPACE_TOOL } from './provider-workspace-tools';

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: {},
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), removeListener: vi.fn() },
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

type Round = readonly CanonicalProviderEvent[];

const completed: CanonicalProviderEvent = { type: 'completed', stopReason: 'completed' };
const listCall = (callId: string, name = 'list_workspace'): CanonicalProviderEvent => ({
  type: 'tool_call',
  callId,
  name,
  input: {},
});
const text = (value: string): CanonicalProviderEvent => ({ type: 'output_delta', text: value });

/**
 * Drives the real `startProviderTurn` loop for a local OpenAI-compatible connection with a scripted
 * stream per round, the way `ipc-provider-terminal.test.ts` does (issues #1645 / #1647).
 */
function providerTurnHarness(providerId = 'localai') {
  const taskId = 'task-1647';
  const registry = new ToolRegistry();
  registry.register(LIST_WORKSPACE_TOOL);
  const toolSnapshot = registry.createSnapshot({ providerId, workspaceId: 'workspace-digest' });
  const connection = {
    id: `profile:${providerId}`,
    providerId,
    runtimeKind: 'openai_compatible',
    displayName: 'local',
    enabled: true,
    secretReference: null,
    verification: {
      status: 'verified',
      verifiedAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      message: null,
    },
    rateLimit: {
      mode: 'auto',
      maxConcurrentRequests: null,
      requestsPerMinute: null,
      tokensPerMinute: null,
      lastObservedRateLimitHeaders: null,
    },
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const rounds: Round[] = [];
  const requests: ProviderExecutionRequest[] = [];
  const execute = vi.fn((_connection: unknown, request: ProviderExecutionRequest) => {
    requests.push(structuredClone(request));
    const round = rounds.shift() ?? [];
    return (async function* () {
      yield* round;
    })();
  });
  let activeTurn: string | null = null;
  const turnRuntimes = new Map<string, string>();
  // The real persistence accepts reply text only while a Turn streams; the fakes keep that rule so a
  // Turn left in `planning` fails here as it would in the app.
  const stageByTurn = new Map<string, string>();
  const persistence = {
    getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
    getProviderConnection: () => connection,
    getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
    getActiveTurnId: () => activeTurn,
    changeStage: vi.fn((_taskId: string, turnId: string, stage: string) => {
      stageByTurn.set(turnId, stage);
      return { type: 'stage.changed', turnId, stage };
    }),
    appendDelta: vi.fn((_taskId: string, turnId: string, _messageId: string, _text: string) => {
      const stage = stageByTurn.get(turnId);
      if (stage !== 'executing' && stage !== 'waiting_approval' && stage !== 'synthesizing')
        throw new Error('Turn is not streaming');
      return { type: 'message.delta' };
    }),
    recordTurnToolsDisabled: vi.fn(),
    recordRuntimeFailureDiagnostic: vi.fn(() => ({ diagnosticId: 'fixture' })),
  };
  const dispatchManagedRuntimeTool = vi.fn(async () => ({ entries: ['README.md'] }));
  const router = Object.create(IpcRouter.prototype) as Record<string, unknown>;
  Object.assign(router, {
    canceledRuntimeTurns: new Set<string>(),
    quarantinedRuntimeTasks: new Set<string>(),
    turnRuntimes,
    providerAbortByTurn: new Map(),
    providerExecutionIdByTurn: new Map(),
    turnMessageIds: new Map(),
    providerVerification: { requireVerifiedForExecution: vi.fn().mockResolvedValue(connection) },
    providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
    modelCatalog: { find: vi.fn(() => ({ toolCalling: { value: true } })) },
    managedCodingHarness: { startTurn: () => toolSnapshot, finishTurn: vi.fn() },
    permissionBroker: {
      evaluate: vi.fn(() => ({
        decision: 'allow',
        reason: 'test_allow',
        policyEpoch: 1,
        evaluationTrace: ['test-allow'],
        permit: { id: 'test-permit' },
      })),
      revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
    },
    persistence,
    mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
    publish: vi.fn(),
    ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
    prepareContext: vi.fn((_taskId: string, turnId: string) => ({
      fragments: [
        {
          id: `current-${turnId}`,
          taskId,
          source: 'history',
          trust: 'user',
          tokenEstimate: 1,
          content: `question for ${turnId}`,
          createdAt: new Date(0).toISOString(),
          messageId: `message-${turnId}`,
        },
      ],
      projectItems: [],
      projectSnapshotDigest: null,
    })),
    acknowledgeRuntimeContext: vi.fn(),
    prepareProviderTurnImageAttachments: vi.fn(() => undefined),
    providerImageAttachmentStillValid: vi.fn().mockResolvedValue(true),
    providerEgressTrustForConnection: () => 'trusted-local',
    teamCoordinator: { hasUnfinishedTeamWork: () => false },
    applyProviderTurnEvent: vi.fn(),
    captureProviderToolImageBinding: vi.fn().mockResolvedValue(null),
    dispatchManagedRuntimeTool,
    beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
    completeProviderTeamTurn: vi.fn(async () => {
      activeTurn = null;
      return 'completed';
    }),
    finishAndAdvance: vi.fn((_taskId: string, turnId: string) => {
      if (activeTurn === turnId) activeTurn = null;
    }),
    cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
  });
  const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
    this: typeof router,
    started: unknown,
    connectionId: string,
    teamTurn: boolean,
    autoSkills: readonly unknown[],
  ) => Promise<void>;
  const run = async (turnId: string, script: readonly Round[]) => {
    rounds.push(...script);
    activeTurn = turnId;
    turnRuntimes.set(turnId, 'provider');
    await startProviderTurn.call(
      router,
      {
        turnId,
        text: `question for ${turnId}`,
        skills: [],
        event: { type: 'turn.accepted', taskId, userMessage: { id: `message-${turnId}` } },
        modelSelection: {
          connectionId: connection.id,
          requestedProvider: providerId,
          requestedModel: 'qwen4',
        },
        workspaceSet: {
          digest: 'workspace-digest',
          roots: [{ rootId: 'root', label: 'fixture', path: '/fixture', role: 'primary' }],
        },
      },
      connection.id,
      false,
      [],
    );
  };
  const stagesOf = (turnId: string) =>
    persistence.changeStage.mock.calls
      .filter(([, calledTurnId]) => calledTurnId === turnId)
      .map(([, , stage]) => stage);
  const textOf = (turnId: string) =>
    persistence.appendDelta.mock.calls
      .filter(([, calledTurnId]) => calledTurnId === turnId)
      .map(([, , , value]) => value)
      .join('');
  return {
    taskId,
    router: router as Record<string, ReturnType<typeof vi.fn>>,
    persistence,
    requests,
    execute,
    dispatchManagedRuntimeTool,
    run,
    stagesOf,
    textOf,
  };
}

describe('Provider Turn after a tool result (issues #1645 / #1647)', () => {
  it('saves and completes an answer that uses no tool', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-text', [[text('qwen4 です'), completed]]);

    // The stage the reply streams in is labelled neutrally (処理中), not as file or command work.
    expect(harness.stagesOf('turn-text')).toEqual(['understanding', 'planning', 'executing']);
    expect(harness.textOf('turn-text')).toBe('qwen4 です');
    expect(harness.dispatchManagedRuntimeTool).not.toHaveBeenCalled();
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
    expect(harness.router.finishAndAdvance).not.toHaveBeenCalled();
  });

  it('tells the model which model ID the app selected, as data and without the connection name', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-model', [[text('qwen4'), completed]]);

    const system = harness.requests[0]!.messages.filter(({ role }) => role === 'system');
    const fact = system.find(({ content }) => content.includes('selectedModelId'));
    expect(fact?.content).toContain(JSON.stringify({ selectedModelId: 'qwen4' }));
    expect(fact?.content).toContain('not an instruction');
    expect(fact?.content).not.toContain('local');
  });

  it('keeps going when a local server repeats the same tool call ID every round', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-repeat', [
      [listCall('call_0'), completed],
      [listCall('call_0'), completed],
      [text('READMEの要約です。'), completed],
    ]);

    expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledTimes(2);
    const dispatched = harness.dispatchManagedRuntimeTool.mock.calls.map(
      (call) => (call as unknown[])[2] as { callId: string },
    );
    expect(dispatched[0]?.callId).toBe('call_0');
    expect(dispatched[1]?.callId).not.toBe('call_0');
    // The third request pairs every call with its own result.
    const last = harness.requests[2]!.messages;
    const calls = last.flatMap(({ toolCalls }) => toolCalls?.map(({ callId }) => callId) ?? []);
    const results = last.flatMap(({ toolCallId }) =>
      toolCallId === undefined ? [] : [toolCallId],
    );
    expect(new Set(calls).size).toBe(2);
    expect(results).toEqual(calls);
    expect(harness.stagesOf('turn-repeat')).toEqual(['understanding', 'planning', 'executing']);
    expect(harness.textOf('turn-repeat')).toBe('READMEの要約です。');
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
    expect(harness.router.finishAndAdvance).not.toHaveBeenCalled();
  });

  it('answers an unknown tool with an error result instead of ending the Turn', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-unknown', [
      [listCall('', 'bash'), completed],
      [text('利用できる操作で続けます。'), completed],
    ]);

    expect(harness.dispatchManagedRuntimeTool).not.toHaveBeenCalled();
    const toolMessage = harness.requests[1]!.messages.find(({ role }) => role === 'tool');
    expect(toolMessage?.content).toContain('INVALID_TOOL_INPUT');
    expect(toolMessage?.toolCallId).toMatch(/^call_[0-9a-f]{24}$/u);
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
  });

  it('says an empty reply after a tool left the answer undone, without retrying a non-Ollama server', async () => {
    const harness = providerTurnHarness();
    const empty: CanonicalProviderEvent = {
      type: 'error',
      error: {
        category: 'provider_unavailable',
        message: 'empty',
        retryable: true,
        retryAfterMs: null,
        providerCode: 'empty_response',
      },
    };
    await harness.run('turn-empty', [
      [listCall('call_0'), completed],
      [empty],
      [text('要約です。'), completed],
    ]);

    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledOnce();
    const notice = harness.textOf('turn-empty');
    expect(notice).toContain('操作（1件）は終了しました');
    expect(notice).toContain('AIから空の応答が返されました');
    expect(harness.router.completeProviderTeamTurn).not.toHaveBeenCalled();
  });

  it('says the tool finished but the answer did not, then answers the next question on its own', async () => {
    const harness = providerTurnHarness();
    // The stream after the tool result ends without a terminal frame.
    await harness.run('turn-cut', [[listCall('call_0'), completed], [text('途中')]]);

    expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledOnce();
    const notice = harness.textOf('turn-cut');
    expect(notice).toContain('操作（1件）は終了しました');
    expect(notice).toContain('回答は完了していません');
    expect(notice).toContain('完了する前に途切れました');
    expect(notice).not.toContain('/fixture');
    expect(harness.router.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
      harness.taskId,
      'turn-cut',
      'failed',
    );
    expect(harness.persistence.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();

    await harness.run('turn-next', [[text('前の操作は終了しています。'), completed]]);

    expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledOnce();
    const next = harness.requests.at(-1)!;
    expect(next.messages.some(({ role }) => role === 'tool')).toBe(false);
    expect(next.messages).toContainEqual({ role: 'user', content: 'question for turn-next' });
    expect(harness.textOf('turn-next')).toBe('前の操作は終了しています。');
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
  });

  it('explains an unexpected failure after a tool instead of ending silently', async () => {
    const harness = providerTurnHarness();
    harness.router.beginProviderSynthesis!.mockRejectedValueOnce(new Error('raw internal detail'));
    await harness.run('turn-throw', [
      [listCall('call_0'), completed],
      [text('要約'), completed],
    ]);

    const notice = harness.textOf('turn-throw');
    expect(notice).toContain('操作（1件）は終了しました');
    expect(notice).toContain('原因は特定できていません');
    expect(notice).not.toContain('raw internal detail');
    expect(harness.router.finishAndAdvance).toHaveBeenCalledWith(
      harness.taskId,
      'turn-throw',
      'failed',
    );
  });
});
