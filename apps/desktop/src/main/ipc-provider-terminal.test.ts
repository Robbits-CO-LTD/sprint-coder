import { TurnStreamingResources } from './turn-streaming-resources';
import { expect, it, vi } from 'vitest';
import { IpcRouter } from './ipc';
import { ProviderVerificationRequiredError } from './provider-verification';
import { LIST_WORKSPACE_TOOL, SKILL_DRAFT_TOOL } from './provider-workspace-tools';
import { ToolRegistry } from '@sprint-coder/domain';
import type { ProviderExecutionRequest } from '@sprint-coder/contracts';
import { GITHUB_WRITE_GUIDANCE, parseGithubActionInput } from '../github-issue-request';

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

it.each([
  { reasoning: false },
  { reasoning: true },
  { reasoning: false, verificationFailure: 'api_credentials' },
  { reasoning: false, verificationFailure: 'api_network' },
  { reasoning: false, verificationFailure: 'api_timeout' },
  { reasoning: false, rejectTools: 'draft' },
  { reasoning: false, rejectTools: 'ordinary' },
  { reasoning: false, slowAntigravityLeader: true },
  { reasoning: false, antigravityTimeout: true },
  { reasoning: false, githubIssueDraft: true },
] as const)(
  'settles the Provider Turn ($reasoning, $verificationFailure, $rejectTools, $slowAntigravityLeader, $antigravityTimeout, $githubIssueDraft)',
  async ({ reasoning, ...options }) => {
    const slowAntigravityLeader = 'slowAntigravityLeader' in options;
    const antigravityTimeout = 'antigravityTimeout' in options;
    const githubIssueDraft = 'githubIssueDraft' in options;
    const antigravity = slowAntigravityLeader || antigravityTimeout;
    const verificationFailure =
      'verificationFailure' in options ? options.verificationFailure : undefined;
    const rejectTools = 'rejectTools' in options ? options.rejectTools : undefined;
    const registry = new ToolRegistry();
    if (rejectTools !== undefined)
      registry.register(rejectTools === 'draft' ? SKILL_DRAFT_TOOL : LIST_WORKSPACE_TOOL);
    const toolSnapshot = registry.createSnapshot({
      providerId: 'ollama',
      workspaceId: rejectTools === 'ordinary' ? 'workspace-digest' : null,
    });
    const recordTurnToolsDisabled = vi.fn();
    const taskId = 'task-658';
    const turnId = 'turn-658';
    const userMessageId = 'message-658';
    const earlierReport = 'Windowsで設定を開くと画面が応答しなくなります。';
    const draftRequest = 'https://github.com/team/repo/issues?q=is%3Aissue\nに起票して';
    const draftText = [
      'https://github.com/team/repo に Issue を起票して',
      'タイトル: 設定を開くと応答しない',
      `本文: ${earlierReport}`,
    ].join('\n');
    const emit = vi.fn();
    const resources = new TurnStreamingResources(emit);
    if (reasoning) resources.begin(taskId, turnId);
    const connection = {
      id: antigravity ? 'builtin:antigravity-cli' : 'profile:ollama-658',
      providerId: antigravity ? 'antigravity' : 'ollama',
      runtimeKind: antigravity ? 'builtin_cli' : 'openai_compatible',
      displayName: 'terminal',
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
    let readAfterCompleted = false;
    let streamClosed = false;
    const execute = vi.fn((_connection: unknown, request: ProviderExecutionRequest) =>
      (async function* () {
        try {
          if (slowAntigravityLeader) await new Promise((resolve) => setTimeout(resolve, 100_000));
          if (antigravityTimeout) {
            yield {
              type: 'error' as const,
              error: {
                category: 'timeout' as const,
                message: 'raw CLI detail must not be shown',
                retryable: false,
                retryAfterMs: null,
                providerCode: 'request_timeout',
              },
            };
            return;
          }
          if (rejectTools !== undefined && request.tools?.length) {
            yield {
              type: 'error' as const,
              error: {
                category: 'invalid_request' as const,
                message: 'fixture does not accept tools',
                retryable: false,
                retryAfterMs: null,
                providerCode: null,
              },
            };
            return;
          }
          if (reasoning) {
            yield { type: 'reasoning_delta' as const, text: 'safe before release\n' };
            resources.release(turnId);
            yield { type: 'reasoning_delta' as const, text: 'late after release\n' };
          }
          yield {
            type: 'output_delta' as const,
            text: githubIssueDraft
              ? `\`\`\`text\n${draftText}\n\`\`\`\nこの文面だけを送ると承認したうえで起票できます。`
              : 'done',
          };
          yield { type: 'completed' as const, stopReason: 'completed' };
          // Only reached when the caller asks for another event after the terminal one.
          readAfterCompleted = true;
          await new Promise(() => undefined);
        } finally {
          streamClosed = true;
        }
      })(),
    );
    const appendDelta = vi.fn(
      (_taskId: string, _turnId: string, _messageId: string, _text: string) => ({
        type: 'message.delta',
      }),
    );
    const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown>;
    Object.assign(fakeRouter, {
      turnStreamingResources: resources,
      canceledRuntimeTurns: new Set<string>(),
      turnRuntimes: new Map([[turnId, 'provider']]),
      providerAbortByTurn: new Map(),
      providerExecutionIdByTurn: new Map(),
      turnMessageIds: new Map(),
      managedWorkerTurn: new Map(),
      managedWorkerCall: new Map(),
      providerVerification: {
        requireVerifiedForExecution:
          verificationFailure === undefined
            ? vi.fn().mockResolvedValue(connection)
            : vi
                .fn()
                .mockRejectedValue(
                  new ProviderVerificationRequiredError('raw-placeholder', verificationFailure),
                ),
      },
      providerRegistry: { resolve: vi.fn(() => ({ execute, cancel: vi.fn() })) },
      modelCatalog: {
        find: vi.fn(() => ({ toolCalling: { value: rejectTools === undefined ? false : null } })),
      },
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
      persistence: {
        getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
        getProviderConnection: () => connection,
        getPermissionPolicy: () => ({ policyEpoch: 1 }),
        getActiveTurnId: () => turnId,
        readTurnWorkspaceSetForTask: () => null,
        changeStage: vi.fn(() => ({ type: 'stage.changed' })),
        appendDelta,
        recordTurnToolsDisabled,
        recordRuntimeFailureDiagnostic: vi.fn(() => ({ diagnosticId: 'fixture' })),
      },
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
      prepareContext: vi.fn(() => ({
        fragments: [
          ...(githubIssueDraft
            ? [
                {
                  id: 'earlier',
                  taskId,
                  source: 'history',
                  trust: 'user',
                  tokenEstimate: 10,
                  content: earlierReport,
                  createdAt: new Date(0).toISOString(),
                  messageId: 'previous-message',
                },
              ]
            : []),
          {
            id: 'current',
            taskId,
            source: 'history',
            trust: 'user',
            tokenEstimate: 1,
            content: githubIssueDraft ? draftRequest : 'hello',
            createdAt: new Date(0).toISOString(),
            messageId: userMessageId,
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
      beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
      completeProviderTeamTurn: vi.fn().mockResolvedValue('completed'),
      finishAndAdvance: vi.fn(),
      cancelProviderExecution: vi.fn().mockResolvedValue(undefined),
    });
    const started = {
      turnId,
      text: githubIssueDraft ? draftRequest : 'hello',
      skills:
        rejectTools === 'draft'
          ? [{ selection: { ref: { source: 'builtin', skillId: 'skill-creator' } } }]
          : [],
      event: { type: 'turn.accepted', taskId, userMessage: { id: userMessageId } },
      modelSelection: {
        connectionId: connection.id,
        requestedProvider: connection.providerId,
        requestedModel: 'model-658',
      },
      workspaceSet: {
        digest: 'workspace-digest',
        roots:
          rejectTools === 'ordinary'
            ? [{ rootId: 'root', label: 'fixture', path: '/fixture', role: 'primary' }]
            : [],
      },
    };
    const startProviderTurn = Reflect.get(IpcRouter.prototype, 'startProviderTurn') as (
      this: typeof fakeRouter,
      started: unknown,
      connectionId: string,
      teamTurn: boolean,
      autoSkills: readonly unknown[],
    ) => Promise<void>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (slowAntigravityLeader) vi.useFakeTimers();
    try {
      const settled = Promise.race([
        startProviderTurn.call(fakeRouter, started, connection.id, slowAntigravityLeader, []),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Provider Turn still waiting after completed')),
            slowAntigravityLeader ? 110_000 : 1_000,
          );
        }),
      ]);
      if (slowAntigravityLeader) await vi.advanceTimersByTimeAsync(100_000);
      await settled;
    } finally {
      clearTimeout(timer);
      resources.dispose();
      if (slowAntigravityLeader) vi.useRealTimers();
    }
    if (slowAntigravityLeader) {
      expect(fakeRouter.completeProviderTeamTurn).toHaveBeenCalledOnce();
      expect(fakeRouter.cancelProviderExecution).not.toHaveBeenCalled();
    }
    if (antigravityTimeout) {
      expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
        taskId,
        turnId,
        expect.any(String),
        expect.stringContaining('制限時間'),
      );
      expect(fakeRouter.finishAndAdvance).toHaveBeenCalledWith(
        taskId,
        turnId,
        'failed',
        undefined,
        'cli_failed',
      );
      expect(execute).toHaveBeenCalledOnce();
      return;
    }
    if (verificationFailure !== undefined) {
      expect(execute).not.toHaveBeenCalled();
      expect(fakeRouter.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
        taskId,
        turnId,
        'failed',
        undefined,
        verificationFailure,
      );
      expect(appendDelta).not.toHaveBeenCalled();
      return;
    }
    if (rejectTools === 'draft') {
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[1].tools?.map(({ name }) => name)).toEqual([
        'skill_draft_create',
      ]);
      expect(execute.mock.calls[0]?.[1].messages).toContainEqual(
        expect.objectContaining({
          role: 'system',
          content: expect.stringContaining('Skillの下書きは、利用できる skill_draft_create'),
        }),
      );
      expect(recordTurnToolsDisabled).not.toHaveBeenCalled();
      expect(fakeRouter.finishAndAdvance).toHaveBeenCalledWith(taskId, turnId, 'failed');
      expect(appendDelta).toHaveBeenCalledWith(
        taskId,
        turnId,
        expect.any(String),
        expect.stringContaining('この接続ではSkillを作れません'),
      );
      return;
    }
    if (rejectTools === 'ordinary') {
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[0]?.[1].tools?.map(({ name }) => name)).toEqual(['list_workspace']);
      expect(execute.mock.calls[1]?.[1].tools).toBeUndefined();
      expect(recordTurnToolsDisabled).toHaveBeenCalledOnce();
      return;
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(execute.mock.calls[0]?.[1].messages).toContainEqual({
      role: 'system',
      content: GITHUB_WRITE_GUIDANCE,
    });
    if (githubIssueDraft) {
      const messages = execute.mock.calls[0]?.[1].messages;
      expect(messages).toEqual(
        expect.arrayContaining([
          { role: 'user', content: earlierReport },
          { role: 'user', content: draftRequest },
        ]),
      );
      expect(appendDelta).toHaveBeenCalledOnce();
      const output = appendDelta.mock.calls[0]?.[3];
      const copiedDraft = /^```text\n([\s\S]*?)\n```/u.exec(output ?? '')?.[1];
      expect(copiedDraft).toBe(draftText);
      expect(parseGithubActionInput(copiedDraft ?? '')).toEqual({
        kind: 'create',
        request: {
          action: 'issue',
          repository: 'team/repo',
          title: '設定を開くと応答しない',
          body: earlierReport,
        },
      });
    }
    expect(readAfterCompleted).toBe(false);
    expect(streamClosed).toBe(true);
    expect(resources.size).toBe(0);
    if (reasoning)
      expect(emit).toHaveBeenCalledExactlyOnceWith(taskId, turnId, {
        text: 'safe before release\n',
        truncated: false,
      });
    else expect(emit).not.toHaveBeenCalled();
  },
);
