import { describe, expect, it, vi } from 'vitest';
import { ToolRegistry } from '@sprint-coder/domain';
import type { CanonicalProviderEvent, ProviderExecutionRequest } from '@sprint-coder/contracts';
import { mkdtemp, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IpcRouter } from './ipc';
import {
  assessProviderDisclosure,
  assessStrictProviderDisclosure,
} from './provider-disclosure-classifier';
import { LIST_WORKSPACE_TOOL, READ_FILE_TOOL } from './provider-workspace-tools';
import type { TeamCoordinator } from './team-coordinator';
import { executeTeamTool, TEAM_WAIT_REPORTS_TOOL } from './team-tools';
import { whenToolResultDelivered } from './tool-result-delivery';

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

type Round = readonly CanonicalProviderEvent[] | Promise<readonly CanonicalProviderEvent[]>;

const completed: CanonicalProviderEvent = { type: 'completed', stopReason: 'completed' };
const listCall = (callId: string): CanonicalProviderEvent => ({
  type: 'tool_call',
  callId,
  name: 'list_workspace',
  input: {},
});
const text = (value: string): CanonicalProviderEvent => ({ type: 'output_delta', text: value });

function providerTurnHarness() {
  const taskId = 'task-1647';
  const providerId = 'localai';
  const registry = new ToolRegistry();
  registry.register(LIST_WORKSPACE_TOOL);
  registry.register(READ_FILE_TOOL);
  registry.register(TEAM_WAIT_REPORTS_TOOL);
  const toolSnapshot = registry.createSnapshot({ providerId, workspaceId: 'workspace-digest' });
  const connection = {
    id: 'profile:localai',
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
      yield* await round;
    })();
  });
  let activeTurn: string | null = null;
  const turnRuntimes = new Map<string, string>();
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
    modelCatalog: { revision: 1, find: vi.fn(() => ({ toolCalling: { value: true } })) },
    window: { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: vi.fn() } },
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
  const run = async (turnId: string, script: readonly Round[], teamTurn = false) => {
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
          source: 'task',
          projectId: null,
          primaryRootId: 'root',
          digest: 'a'.repeat(64),
          roots: [
            {
              rootId: 'root',
              label: 'fixture',
              path: join(process.cwd(), '.missing-provider-test-workspace'),
              role: 'primary',
              status: 'available',
            },
          ],
        },
      },
      connection.id,
      teamTurn,
      [],
    );
  };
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
    dispatchManagedRuntimeTool,
    run,
    textOf,
  };
}

describe('Provider tool-call continuation (issue #1647)', () => {
  it('does not dispatch any tool while a text-only answer is delayed or generated', async () => {
    const harness = providerTurnHarness();
    let release!: (events: readonly CanonicalProviderEvent[]) => void;
    const held = new Promise<readonly CanonicalProviderEvent[]>((resolve) => {
      release = resolve;
    });
    const running = harness.run('turn-plain-text', [held]);
    try {
      await vi.waitFor(() => expect(harness.requests).toHaveLength(1));
      expect(harness.dispatchManagedRuntimeTool).not.toHaveBeenCalled();
      expect(harness.textOf('turn-plain-text')).toBe('');
    } finally {
      release([text('Fixture answer'), completed]);
      await running;
    }
    expect(harness.dispatchManagedRuntimeTool).not.toHaveBeenCalled();
    expect(harness.textOf('turn-plain-text')).toBe('Fixture answer');
  });

  it('requests one read-only listing and delivers its result before the next model round', async () => {
    const harness = providerTurnHarness();
    const directory = await mkdtemp(join(tmpdir(), 'sc-1645-fixture-'));
    try {
      await writeFile(join(directory, 'sample.txt'), 'Fixture only', 'utf8');
      const delivered = vi.fn();
      harness.dispatchManagedRuntimeTool.mockImplementationOnce(async () =>
        whenToolResultDelivered({ entries: await readdir(directory) }, delivered),
      );
      await harness.run('turn-listing', [
        [listCall('only-read'), completed],
        [text('Done'), completed],
      ]);
      expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledOnce();
      expect(delivered).toHaveBeenCalledOnce();
      expect(harness.requests).toHaveLength(2);
      expect(JSON.stringify(harness.requests[1]!.messages)).toContain('sample.txt');
      expect(harness.textOf('turn-listing')).toBe('Done');
    } finally {
      await rm(join(directory, 'sample.txt'), { force: true });
      await rmdir(directory);
    }
  });

  it('sends the next round with a masked file in it, and never an unmasked secret', async () => {
    const readCall: CanonicalProviderEvent = {
      type: 'tool_call',
      callId: 'read',
      name: 'read_file',
      input: { path: 'src/login.ts' },
    };
    const run = async (turnId: string, answer: string, strict?: { path: string; text: string }) => {
      const harness = providerTurnHarness();
      // The gate's own rule: a blocked secret scan is refused.
      harness.router['permissionBroker'] = {
        evaluate: vi.fn(({ request }: { request: { resource: { secretScan: string } } }) =>
          request.resource.secretScan === 'clean'
            ? {
                decision: 'allow',
                reason: 'test_allow',
                policyEpoch: 1,
                evaluationTrace: [],
                permit: { id: 'test-permit' },
              }
            : { decision: 'deny', reason: 'secret', policyEpoch: 1, evaluationTrace: [] },
        ),
        revalidate: vi.fn(() => ({ valid: true, reason: 'test_valid' })),
      } as never;
      const { redactedContent } = assessProviderDisclosure(
        [
          'type Login = { password: string; clientSecret: string };',
          'const refreshToken = await load();',
          'const password = "hunter22";',
          'const clientSecret = "hunter22";',
        ].join('\n'),
        'src/login.ts',
      );
      harness.dispatchManagedRuntimeTool.mockImplementation(
        async () =>
          ({
            rootId: 'root',
            path: 'src/login.ts',
            revision: { version: 1, tokenId: 'token' },
            truncated: false,
            content: redactedContent,
            ...(strict === undefined ? {} : strictRead(strict)),
          }) as never,
      );
      await harness.run(turnId, [
        [text(answer), readCall, completed],
        [text('Done'), completed],
      ]);
      return harness;
    };
    const strictRead = ({ path, text }: { path: string; text: string }) => {
      const { redactedContent, copiedAs } = assessStrictProviderDisclosure(text, path);
      return { path, content: redactedContent, copiedAs };
    };
    const game = await run('turn-game', '直します。', {
      path: 'coin.gd',
      text: 'func add_token(token: int) -> void:\n\tgive("hunter22")\n',
    });
    expect(game.requests).toHaveLength(2);
    expect(JSON.stringify(game.requests[1]!.messages)).toContain('add_token(token: int) -> void:');
    expect(JSON.stringify(game.requests[1]!.messages)).not.toContain('hunter22');
    expect(game.textOf('turn-game')).toContain('Done');

    const sent = await run('turn-masked', '`password: string` を直します。');
    expect(sent.requests).toHaveLength(2);
    const carried = JSON.stringify(sent.requests[1]!.messages);
    expect(carried).toContain('password: string; clientSecret: string');
    expect(carried).toContain('password = [REDACTED]');
    expect(carried).not.toContain('hunter22');
    expect(sent.textOf('turn-masked')).toContain('Done');
    expect(sent.router.finishAndAdvance).not.toHaveBeenCalled();

    // The tool has already run, so what the model wrote goes back masked and the Turn goes on.
    const masked = await run('turn-raw', 'password = "hunter22"');
    expect(masked.requests).toHaveLength(2);
    expect(JSON.stringify(masked.requests[1]!.messages)).not.toContain('hunter22');
  });

  it('pairs repeated IDs with unique results and delivers the final answer', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-repeat', [
      [listCall('call_0'), completed],
      [listCall('call_0'), completed],
      [text('READMEの要約です。'), completed],
    ]);

    expect(
      harness.dispatchManagedRuntimeTool,
      JSON.stringify({
        requests: harness.requests.length,
        diagnostics: harness.persistence.recordRuntimeFailureDiagnostic.mock.calls,
        finished: harness.router.finishAndAdvance?.mock.calls,
      }),
    ).toHaveBeenCalledTimes(2);
    const lastMessages = harness.requests[2]!.messages;
    const callIds = lastMessages.flatMap(
      ({ toolCalls }) => toolCalls?.map(({ callId }) => callId) ?? [],
    );
    const resultIds = lastMessages.flatMap(({ toolCallId }) =>
      toolCallId === undefined ? [] : [toolCallId],
    );
    expect(new Set(callIds).size).toBe(2);
    expect(resultIds).toEqual(callIds);
    expect(harness.textOf('turn-repeat')).toContain('READMEの要約です。');
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
    expect(harness.router.finishAndAdvance).not.toHaveBeenCalled();
  });

  it('reports an interrupted answer after a tool and keeps the next turn independent', async () => {
    const harness = providerTurnHarness();
    await harness.run('turn-cut', [[listCall('call_0'), completed], [text('途中')]] as const);

    const failureNotice = harness.textOf('turn-cut');
    expect(failureNotice).toContain('操作（1件）は終了しました');
    expect(failureNotice).toContain('回答は完了していません');
    expect(failureNotice).toContain('完了する前に途切れました');
    expect(failureNotice).not.toContain('/fixture');
    expect(harness.router.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
      harness.taskId,
      'turn-cut',
      'failed',
    );
    expect(harness.persistence.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
    expect(
      JSON.stringify(harness.persistence.recordRuntimeFailureDiagnostic.mock.calls),
    ).not.toContain('途中');

    await harness.run('turn-next', [[text('別の質問への回答です。'), completed]]);

    const nextRequest = harness.requests.at(-1)!;
    expect(nextRequest.messages.some(({ role }) => role === 'tool')).toBe(false);
    expect(nextRequest.messages).toContainEqual({
      role: 'user',
      content: 'question for turn-next',
    });
    expect(harness.dispatchManagedRuntimeTool).toHaveBeenCalledOnce();
    expect(harness.textOf('turn-next')).toContain('別の質問への回答です。');
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
  });

  describe('担当を待つだけの回', () => {
    const waitCall = (callId: string): CanonicalProviderEvent => ({
      type: 'tool_call',
      callId,
      name: TEAM_WAIT_REPORTS_TOOL.providerName,
      input: {},
    });
    const waitFor = (busy: boolean) => async () =>
      (await executeTeamTool(
        {
          listWorkerReports: () => [],
          hasBusyWorkers: () => busy,
          hasRespondingWorkers: () => busy,
          quietWorkers: () => [],
          takeOverdueWork: () => [],
          teamLimitNotice: () => null,
        } as unknown as TeamCoordinator,
        'task-1647',
        'team_wait_reports',
        {},
        { longPoll: true, longPollTimeoutMs: 0 },
      )) as { entries: string[] };

    it('動いている担当を待つ間は、呼び出しの上限を使い切らない', async () => {
      const harness = providerTurnHarness();
      harness.dispatchManagedRuntimeTool.mockImplementation(waitFor(true));
      await harness.run(
        'turn-wait',
        [
          ...Array.from({ length: 60 }, (_, index) => [
            waitCall(`wait-${String(index)}`),
            completed,
          ]),
          [text('全部終わりました。'), completed],
        ],
        true,
      );
      expect(harness.requests).toHaveLength(61);
      expect(harness.textOf('turn-wait')).toContain('全部終わりました。');
      expect(harness.router.finishAndAdvance).not.toHaveBeenCalled();
    });

    it('待つ相手がいないのに待ち続ける時は、上限で止まる', async () => {
      const harness = providerTurnHarness();
      harness.dispatchManagedRuntimeTool.mockImplementation(waitFor(false));
      await harness.run(
        'turn-spin',
        Array.from({ length: 60 }, (_, index) => [waitCall(`wait-${String(index)}`), completed]),
        true,
      );
      expect(harness.requests).toHaveLength(32);
      expect(harness.router.finishAndAdvance).toHaveBeenCalledWith(
        harness.taskId,
        'turn-spin',
        'failed',
      );
    });

    it('待つ以外の作業をした回は数える', async () => {
      const harness = providerTurnHarness();
      let calls = 0;
      harness.dispatchManagedRuntimeTool.mockImplementation(async () =>
        (calls += 1) % 2 === 0 ? { entries: [] } : waitFor(true)(),
      );
      await harness.run(
        'turn-work',
        Array.from({ length: 60 }, (_, index) => [
          waitCall(`wait-${String(index)}`),
          listCall(`list-${String(index)}`),
          completed,
        ]),
        true,
      );
      expect(harness.requests).toHaveLength(32);
    });
  });

  it.each([
    ['人の再開を待つだけ', false, 1],
    ['担当が動いている', true, 2],
  ] as const)('完了の関門: %s（差し戻し %s）', async (_name, progressing, requests) => {
    const harness = providerTurnHarness();
    // 再開待ちも含めた「未完」は true のまま。関門は、進んでいる作業だけを見る。
    const hasUnfinishedTeamWork = vi
      .fn<(taskId: string, options?: { progressingOnly?: boolean }) => boolean>()
      .mockReturnValue(false)
      .mockImplementationOnce((_taskId, options) =>
        options?.progressingOnly === true ? progressing : true,
      );
    harness.router.teamCoordinator = { hasUnfinishedTeamWork } as never;
    await harness.run(
      'turn-team',
      [
        [text('再開待ちの理由をまとめました。'), completed],
        ...(progressing ? [[text('まとめ直しました。'), completed] as const] : []),
      ],
      true,
    );
    expect(harness.requests).toHaveLength(requests);
    expect(harness.router.completeProviderTeamTurn).toHaveBeenCalledOnce();
  });
});
