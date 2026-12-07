import { TurnStreamingResources } from './turn-streaming-resources';
import { expect, it, vi } from 'vitest';
import { IpcRouter } from './ipc';
import { ProviderVerificationRequiredError } from './provider-verification';
import { ExternalAcpError } from './external-acp-runtime';
import {
  LIST_WORKSPACE_TOOL,
  SKILL_DRAFT_TOOL,
  READ_EXTERNAL_FILE_TOOL,
  LIST_EXTERNAL_DIRECTORY_TOOL,
} from './provider-workspace-tools';
import { ToolRegistry } from '@sprint-coder/domain';
import { IPC_CHANNELS, type ProviderExecutionRequest } from '@sprint-coder/contracts';
import { GITHUB_WRITE_GUIDANCE, parseGithubActionInput } from '../github-issue-request';
import type { StartedTurn } from './persistence';
import type * as GithubIssueModule from './github-issue';

const { approve, login, fetchIssue } = vi.hoisted(() => ({
  approve: vi.fn<() => Promise<{ response: number }>>(),
  login: vi.fn<() => Promise<string>>(),
  fetchIssue: vi.fn<typeof fetch>(),
}));

vi.mock('./github-issue', async (importOriginal) => {
  const actual = await importOriginal<typeof GithubIssueModule>();
  return {
    ...actual,
    writeGithubContent: (...args: Parameters<typeof actual.writeGithubContent>) =>
      actual.writeGithubContent(args[0], args[1], args[2], {
        ...args[3],
        readToken: login,
        fetch: fetchIssue,
      }),
  };
});

vi.mock('electron', () => ({
  app: { isPackaged: false },
  clipboard: {},
  dialog: { showMessageBox: approve },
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
  { reasoning: false, rejectTools: 'external' },
  { reasoning: false, slowAntigravityLeader: true },
  { reasoning: false, antigravityTimeout: true },
  { reasoning: false, antigravityIncomplete: true },
  { reasoning: false, antigravityStop: 'stop_unconfirmed' },
  { reasoning: false, antigravityStop: 'runtime_quarantined' },
  { reasoning: false, antigravityQuarantinedImage: true },
  { reasoning: false, githubIssueDraft: true },
] as const)(
  'settles the Provider Turn ($reasoning, $verificationFailure, $rejectTools, $slowAntigravityLeader, $antigravityTimeout, $antigravityIncomplete, $antigravityStop, $antigravityQuarantinedImage, $githubIssueDraft)',
  async ({ reasoning, ...options }) => {
    const slowAntigravityLeader = 'slowAntigravityLeader' in options;
    const antigravityTimeout = 'antigravityTimeout' in options;
    const antigravityIncomplete = 'antigravityIncomplete' in options;
    const antigravityStop = 'antigravityStop' in options ? options.antigravityStop : undefined;
    const antigravityQuarantinedImage = 'antigravityQuarantinedImage' in options;
    const githubIssueDraft = 'githubIssueDraft' in options;
    const antigravity =
      slowAntigravityLeader ||
      antigravityTimeout ||
      antigravityIncomplete ||
      antigravityStop !== undefined ||
      antigravityQuarantinedImage;
    const verificationFailure =
      'verificationFailure' in options ? options.verificationFailure : undefined;
    const rejectTools = 'rejectTools' in options ? options.rejectTools : undefined;
    const registry = new ToolRegistry();
    if (rejectTools === 'external') {
      registry.register(READ_EXTERNAL_FILE_TOOL);
      registry.register(LIST_EXTERNAL_DIRECTORY_TOOL);
    } else if (rejectTools !== undefined)
      registry.register(rejectTools === 'draft' ? SKILL_DRAFT_TOOL : LIST_WORKSPACE_TOOL);
    const toolSnapshot = registry.createSnapshot({
      providerId: 'ollama',
      workspaceId: rejectTools === 'ordinary' ? 'workspace-digest' : null,
    });
    const recordTurnToolsDisabled = vi.fn();
    const taskId = 'task-658';
    const turnId = 'turn-658';
    const userMessageId = 'message-658';
    const continuationTurnId = 'turn-manual-continuation';
    const continuationMessageId = 'message-manual-continuation';
    const continuationText = '残りの手順だけを説明してください。';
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
          const incomplete = antigravityIncomplete && activeTurn === turnId;
          if (antigravityTimeout || antigravityStop !== undefined || incomplete) {
            yield {
              type: 'error' as const,
              error: {
                category: antigravityTimeout
                  ? ('timeout' as const)
                  : ('provider_unavailable' as const),
                message: 'raw CLI detail must not be shown',
                retryable: false,
                retryAfterMs: null,
                providerCode: incomplete
                  ? 'incomplete_response'
                  : (antigravityStop ?? 'request_timeout'),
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
    let activeTurn: string | null = githubIssueDraft ? null : turnId;
    const turnRuntimes = new Map([[turnId, 'provider']]);
    const fakeRouter = Object.create(IpcRouter.prototype) as Record<string, unknown> & {
      register(): void;
      startSelectedRuntime(turn: StartedTurn, userChatInput: boolean): Promise<void>;
      startProviderTurn(
        turn: StartedTurn,
        connectionId: string,
        teamTurn: boolean,
        autoSkills: readonly unknown[],
      ): Promise<void>;
    };
    const persistence = {
      getTask: () => ({ id: taskId, projectId: null, localOnly: false }),
      getProviderConnection: () => connection,
      getPermissionPolicy: () => ({ policyEpoch: 1, revokedCapabilities: [] }),
      getActiveTurnId: () => activeTurn,
      readTurnWorkspaceSetForTask: () => null,
      changeStage: vi.fn(() => ({ type: 'stage.changed' })),
      appendDelta,
      recordTurnToolsDisabled,
      recordRuntimeFailureDiagnostic: vi.fn(() => ({ diagnosticId: 'fixture' })),
    };
    const quarantinedRuntimeTasks = new Set<string>();
    Object.assign(fakeRouter, {
      turnStreamingResources: resources,
      canceledRuntimeTurns: new Set<string>(),
      quarantinedRuntimeTasks,
      turnRuntimes,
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
      persistence,
      mailbox: { run: async (_taskId: string, action: () => unknown) => action() },
      publish: vi.fn(),
      ensureProviderEndpointConsent: vi.fn().mockResolvedValue(undefined),
      prepareContext: vi.fn((_taskId: string, contextTurnId: string) => ({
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
            content:
              contextTurnId === continuationTurnId
                ? continuationText
                : githubIssueDraft
                  ? draftRequest
                  : 'hello',
            createdAt: new Date(0).toISOString(),
            messageId: contextTurnId === continuationTurnId ? continuationMessageId : userMessageId,
          },
        ],
        projectItems: [],
        projectSnapshotDigest: null,
      })),
      acknowledgeRuntimeContext: vi.fn(),
      prepareProviderTurnImageAttachments: vi.fn(() =>
        antigravityQuarantinedImage
          ? {
              binding: {},
              inlineImages: [{ mimeType: 'image/png', base64: 'QUJD' }],
              auditImages: [
                {
                  id: 'fixture-image',
                  mimeType: 'image/png',
                  byteLength: 3,
                  sha256: 'a'.repeat(64),
                },
              ],
              manifestDigest: 'b'.repeat(64),
              byteCount: 3,
            }
          : undefined,
      ),
      providerImageAttachmentStillValid: antigravityQuarantinedImage
        ? vi.fn().mockRejectedValue(new ExternalAcpError('runtime_quarantined'))
        : vi.fn().mockResolvedValue(true),
      providerEgressTrustForConnection: () => 'trusted-local',
      teamCoordinator: { hasUnfinishedTeamWork: () => false },
      applyProviderTurnEvent: vi.fn(),
      captureProviderToolImageBinding: vi.fn().mockResolvedValue(null),
      beginProviderSynthesis: vi.fn().mockResolvedValue(undefined),
      completeProviderTeamTurn: vi.fn(async () => {
        if (githubIssueDraft) activeTurn = null;
        return 'completed';
      }),
      finishAndAdvance: vi.fn((_taskId: string, completedTurnId: string) => {
        if ((githubIssueDraft || antigravityIncomplete) && activeTurn === completedTurnId) {
          activeTurn = null;
          if (antigravityIncomplete) turnRuntimes.delete(completedTurnId);
        }
      }),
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
    type Handler = (input: object, event: object, envelope: object) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    const startSelected = vi.spyOn(fakeRouter, 'startSelectedRuntime');
    const startProvider = vi.spyOn(fakeRouter, 'startProviderTurn');
    let postTurnNumber = 0;
    const send = (text: string, operationId: string) => {
      const payload = { taskId, text, skills: [], attachmentIds: [] };
      return handlers.get(IPC_CHANNELS.turnsStart)!(payload, {}, { payload, operationId });
    };
    if (githubIssueDraft) {
      const register = (channel: string, _input: unknown, _output: unknown, handler: Handler) =>
        handlers.set(channel, handler);
      Object.assign(persistence, {
        startTurn: (_taskId: string, text: string) => {
          expect(activeTurn).toBeNull();
          activeTurn = text === draftRequest ? turnId : `github-post-${++postTurnNumber}`;
          return {
            ...started,
            turnId: activeTurn,
            text,
            skills: [],
            autoSkills: [],
            teamTurn: false,
            runtimeKind: 'mock',
            contextUsageEvents: [],
          };
        },
      });
      Object.assign(fakeRouter, {
        handle: register,
        handleMutation: register,
        window: { webContents: { once: vi.fn() } },
        githubActions: new Map(),
        pendingTaskTitles: new Map(),
        attachmentCapabilityByTurn: new Map(),
        turnWorkspaceByTurn: new Map(),
        turnLogCategoryByTurn: new Map(),
        turnLogStartedAtByTurn: new Map(),
        turnLogRuntimeByTurn: new Map(),
        refreshTeamOfferWorkspace: vi.fn(),
        rememberTaskTitleRequest: vi.fn(),
        runMutation: (
          _event: unknown,
          _envelope: unknown,
          _taskId: unknown,
          _channel: unknown,
          action: () => unknown,
        ) => ({ executed: true, value: action() }),
      });
      fakeRouter.register();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (slowAntigravityLeader) vi.useFakeTimers();
    try {
      const settled = Promise.race([
        githubIssueDraft
          ? (async () => {
              await expect(send(draftRequest, 'draft-original')).resolves.toEqual({ turnId });
              await startSelected.mock.results[0]?.value;
              expect(startProvider).toHaveBeenCalledOnce();
              await startProvider.mock.results[0]?.value;
            })()
          : startProviderTurn.call(fakeRouter, started, connection.id, slowAntigravityLeader, []),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('Provider Turn still waiting after completed')),
            slowAntigravityLeader ? 110_000 : 1_000,
          );
        }),
      ]);
      if (slowAntigravityLeader) await vi.advanceTimersByTimeAsync(100_000);
      await settled;
      if (antigravityIncomplete) {
        expect(appendDelta).toHaveBeenCalledExactlyOnceWith(
          taskId,
          turnId,
          expect.any(String),
          expect.stringContaining('直前の操作結果を確認し、残りだけを短く依頼'),
        );
        expect(persistence.recordRuntimeFailureDiagnostic).toHaveBeenCalledExactlyOnceWith(
          taskId,
          turnId,
          expect.objectContaining({ providerCode: 'incomplete_response', retryable: false }),
        );
        expect(JSON.stringify(persistence.recordRuntimeFailureDiagnostic.mock.calls)).not.toContain(
          'raw CLI detail',
        );
        expect(JSON.stringify(appendDelta.mock.calls)).not.toContain('raw CLI detail');
        expect(fakeRouter.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
          taskId,
          turnId,
          'failed',
          undefined,
          'cli_failed',
        );
        expect(activeTurn).toBeNull();
        expect(execute).toHaveBeenCalledOnce();

        activeTurn = continuationTurnId;
        turnRuntimes.set(continuationTurnId, 'provider');
        await startProviderTurn.call(
          fakeRouter,
          {
            ...started,
            turnId: continuationTurnId,
            text: continuationText,
            event: { ...started.event, userMessage: { id: continuationMessageId } },
          },
          connection.id,
          false,
          [],
        );
        expect(execute).toHaveBeenCalledTimes(2);
        const [first, manual] = execute.mock.calls.map(([, request]) => request);
        expect(manual?.executionId).not.toBe(first?.executionId);
        expect(manual?.messages).toContainEqual({ role: 'user', content: continuationText });
        expect(fakeRouter.completeProviderTeamTurn).toHaveBeenCalledExactlyOnceWith(
          taskId,
          continuationTurnId,
          continuationText,
          expect.any(String),
          true,
          undefined,
        );
        expect(persistence.recordRuntimeFailureDiagnostic).toHaveBeenCalledOnce();
      }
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
    if (antigravityIncomplete) return;
    if (antigravityStop !== undefined) {
      expect(fakeRouter.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
        taskId,
        turnId,
        'failed',
        undefined,
        'cli_stop_unconfirmed',
      );
      expect(quarantinedRuntimeTasks.has(taskId)).toBe(antigravityStop === 'stop_unconfirmed');
      expect(execute).toHaveBeenCalledOnce();
      return;
    }
    if (antigravityQuarantinedImage) {
      expect(fakeRouter.providerImageAttachmentStillValid).toHaveBeenCalledOnce();
      expect(fakeRouter.finishAndAdvance).toHaveBeenCalledExactlyOnceWith(
        taskId,
        turnId,
        'failed',
        undefined,
        'cli_stop_unconfirmed',
      );
      expect(quarantinedRuntimeTasks.has(taskId)).toBe(false);
      expect(execute).not.toHaveBeenCalled();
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
    if (rejectTools === 'external') {
      const first = execute.mock.calls[0]![1].messages.map(({ content }) => content).join('\n');
      expect(first).toContain('Project外のファイルは read_external_file / list_external_directory');
      expect(first).not.toContain('参照フォルダーを追加してください。');
      expect(first).not.toContain('参照フォルダーを登録する手順');
      const retried = execute.mock.calls[1]![1];
      expect(retried.tools).toBeUndefined();
      expect(retried.messages.map(({ content }) => content).join('\n')).not.toContain(
        'Project外のファイルは read_external_file',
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
      if (copiedDraft === undefined) throw new Error('Provider did not return a copyable draft');
      expect(parseGithubActionInput(copiedDraft)).toEqual({
        kind: 'create',
        request: {
          action: 'issue',
          repository: 'team/repo',
          title: '設定を開くと応答しない',
          body: earlierReport,
        },
      });
      expect(approve).not.toHaveBeenCalled();
      expect(login).not.toHaveBeenCalled();
      expect(fetchIssue).not.toHaveBeenCalled();

      approve.mockResolvedValueOnce({ response: 0 });
      await expect(send(copiedDraft, 'draft-cancel')).resolves.toEqual({ turnId: 'github-post-1' });
      await startSelected.mock.results[1]?.value;
      expect(approve).toHaveBeenCalledOnce();
      expect(login).not.toHaveBeenCalled();
      expect(fetchIssue).not.toHaveBeenCalled();
      expect(appendDelta).toHaveBeenLastCalledWith(
        taskId,
        'github-post-1',
        expect.any(String),
        expect.stringContaining('取り消しました'),
      );

      let approvePost!: () => void;
      approve.mockReturnValueOnce(
        new Promise((resolve) => {
          approvePost = () => resolve({ response: 1 });
        }),
      );
      login.mockResolvedValueOnce('fixture-token');
      const issueUrl = 'https://github.com/team/repo/issues/42';
      fetchIssue.mockResolvedValueOnce(
        Response.json(
          { number: 42, repository_url: 'https://api.github.com/repos/team/repo' },
          { status: 201 },
        ),
      );
      await expect(send(copiedDraft, 'draft-approve')).resolves.toEqual({
        turnId: 'github-post-2',
      });
      expect(approve).toHaveBeenCalledTimes(2);
      expect(approve).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          defaultId: 0,
          detail: [
            '送信先: https://github.com/team/repo',
            'タイトル: 設定を開くと応答しない',
            `本文:\n${earlierReport}`,
          ].join('\n\n'),
        }),
      );
      expect(login).not.toHaveBeenCalled();
      expect(fetchIssue).not.toHaveBeenCalled();
      approvePost();
      await startSelected.mock.results[2]?.value;
      expect(login).toHaveBeenCalledOnce();
      expect(fetchIssue).toHaveBeenCalledExactlyOnceWith(
        'https://api.github.com/repos/team/repo/issues',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ title: '設定を開くと応答しない', body: earlierReport }),
        }),
      );
      expect(appendDelta).toHaveBeenLastCalledWith(
        taskId,
        'github-post-2',
        expect.any(String),
        expect.stringContaining(issueUrl),
      );
      expect(activeTurn).toBeNull();
      expect(execute).toHaveBeenCalledOnce();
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
